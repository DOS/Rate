'use client';

import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { IntentLink } from '@/components/elementary/IntentLink';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { authorizedJsonHeaders } from '@/lib/auth/access-token';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
} from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import { buildShoppingIntentSummary } from '@/lib/shopping-intent-summary';
import type {
  SavedShoppingIntent,
  ShoppingIntentCheckPayload,
  ShoppingIntentCheckResultItem,
  ShoppingIntentCriteria,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
  ShoppingIntentParsePayload,
  ShoppingIntentSummaryChip,
} from '@/lib/shopping-intent-types';
import {
  MAX_BATCH_CHECK_SHOPPING_INTENTS,
  MAX_SAVED_SHOPPING_INTENTS,
  MAX_SHOPPING_INTENT_QUERY_LENGTH,
  SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS,
  buildCriteriaSignature,
  buildShoppingIntentPricesSnapshot,
  countPausedShoppingIntents,
  getSavedShoppingIntents,
  hasActiveShoppingIntentCriteria,
  recordShoppingIntentCheckSnapshots,
  removeShoppingIntent,
  saveShoppingIntent,
  selectAllIntentsForManualCheck,
  selectIntentsForBackgroundCheck,
  setShoppingIntentAlertsEnabled,
  setShoppingIntentPaused,
  subscribeShoppingIntents,
  updateSavedShoppingIntent,
} from './shopping-intent-store';
import {
  MAX_AUTO_REFRESHES_PER_SESSION,
  SHOPPING_INTENT_STALE_REFRESH_MS,
  buildDiffSummaryFromDeltas,
  computeShoppingIntentDeltas,
  countActionableIntentDeltas,
  createShoppingIntentVisibilityRefreshController,
  extractShoppingIntentSnapshot,
  getDealDeltaFromDiff,
  getShoppingIntentFreshnessStatus,
} from './shopping-intent-deltas';
import {
  applyWatchlistIntentHandoffOverrides,
  type AssistantIntentWatchHandoffParams,
} from '@/components/assistant/assistant-intent-handoff';
import {
  MAX_COMPARE_ITEMS,
  type CompareTrayItem,
  getCompareTray,
  isCanonicalTrayCategorySlug,
  sanitizeTraySlug,
  subscribeCompareTray,
  toggleCompareTrayItem,
} from '@/components/compare/compare-tray';
import {
  computeWatchlistTargetPrice,
  getWatchlist,
  subscribeWatchlist,
  upsertWatchlistItem,
} from './watchlist-store';

export type ShoppingIntentDrawerSortMode =
  'default' | 'price_asc' | 'discount_desc' | 'rating_desc';

export const SHOPPING_INTENT_DRAWER_SORT_MODES: readonly ShoppingIntentDrawerSortMode[] =
  ['default', 'price_asc', 'discount_desc', 'rating_desc'] as const;

export interface ShoppingIntentDrawerCompareFeedback {
  readonly intentId: string;
  readonly kind: 'limit_reached' | 'category_switched';
}

export interface ShoppingIntentCompareToggleOutcome {
  readonly inCompare: boolean;
  readonly added: boolean;
  readonly removed: boolean;
  readonly limitReached: boolean;
  readonly categorySwitched: boolean;
  readonly persisted: boolean;
  readonly compareSlugs: Set<string>;
}

const DRAWER_SORT_LOCALE_KEY: Readonly<
  Record<
    ShoppingIntentDrawerSortMode,
    | 'intentDrawerSortDefault'
    | 'intentDrawerSortPriceAsc'
    | 'intentDrawerSortDiscountDesc'
    | 'intentDrawerSortRatingDesc'
  >
> = {
  default: 'intentDrawerSortDefault',
  price_asc: 'intentDrawerSortPriceAsc',
  discount_desc: 'intentDrawerSortDiscountDesc',
  rating_desc: 'intentDrawerSortRatingDesc',
};

function normalizeDrawerSortMode(raw: unknown): ShoppingIntentDrawerSortMode {
  if (raw === 'price_asc' || raw === 'discount_desc' || raw === 'rating_desc') {
    return raw;
  }
  return 'default';
}

export interface ShoppingIntentPanelProps {
  readonly locale?: string;
  readonly initialQuery?: string;
  readonly initialMatchedQuery?: string;
  readonly initialSavedIntents?: readonly SavedShoppingIntent[];
  readonly initialCriteria?: ShoppingIntentCriteria | null;
  readonly initialSummaryChips?: readonly ShoppingIntentSummaryChip[];
  readonly initialMatchResult?: ShoppingIntentMatchPayload | null;
  readonly initialWatchedSlugs?: readonly string[];
  readonly initialCompareSlugs?: readonly string[];
  readonly initialActiveSavedIntentId?: string | null;
  readonly initialIntentDiffsById?: Readonly<
    Record<string, ShoppingIntentDiffSummary>
  >;
  readonly initialIsBatchChecking?: boolean;
  readonly initialBatchCheckProgress?: {
    readonly checked: number;
    readonly total: number;
  } | null;
  readonly initialEditingSavedIntentId?: string | null;
  readonly initialExpandedSavedIntentIds?: readonly string[];
  readonly initialSavedMatchesById?: Readonly<
    Record<string, readonly ShoppingIntentMatchItem[]>
  >;
  readonly initialDrawerSortById?: Readonly<
    Record<string, ShoppingIntentDrawerSortMode>
  >;
  readonly initialDrawerCompareFeedback?: ShoppingIntentDrawerCompareFeedback | null;
  readonly initialBatchSkippedPausedSummary?: {
    readonly checked: number;
    readonly paused: number;
  } | null;
  readonly initialErrorKind?: IntentErrorKind;
  readonly initialLastFailedAction?: ShoppingIntentRetryAction | null;
  readonly handoffIntent?: AssistantIntentWatchHandoffParams | null;
  readonly onHandoffConsumed?: () => void;
}

export type IntentErrorKind = 'none' | 'invalid' | 'rate_limit' | 'generic';

export type ShoppingIntentRetryAction =
  'parse_and_match' | 'match_criteria' | 'check_all';

type ShoppingIntentRetryPayload =
  | {
      readonly kind: 'parse_and_match';
      readonly query: string;
      readonly handoffOverrides?: AssistantIntentWatchHandoffParams | null;
    }
  | {
      readonly kind: 'match_criteria';
      readonly criteria: ShoppingIntentCriteria;
      readonly fromSaved?: boolean;
      readonly savedIntent?: SavedShoppingIntent;
      readonly criteriaModified?: boolean;
    }
  | {
      readonly kind: 'check_all';
    };

export function isRetryableIntentError(
  errorKind: IntentErrorKind,
  lastFailedAction: ShoppingIntentRetryAction | null | undefined
): lastFailedAction is ShoppingIntentRetryAction {
  const isValidAction =
    lastFailedAction === 'parse_and_match' ||
    lastFailedAction === 'match_criteria' ||
    lastFailedAction === 'check_all';
  if (!isValidAction) {
    return false;
  }
  return errorKind === 'generic' || errorKind === 'rate_limit';
}

export function resolveNextRetryActionForError(
  errorKind: IntentErrorKind,
  action: ShoppingIntentRetryAction
): ShoppingIntentRetryAction | null {
  return isRetryableIntentError(errorKind, action) ? action : null;
}

export function dispatchShoppingIntentRetryAction(input: {
  readonly errorKind: IntentErrorKind;
  readonly lastFailedAction: ShoppingIntentRetryAction | null | undefined;
  readonly isBusy: boolean;
  readonly handlers: {
    readonly onParseAndMatch: () => void;
    readonly onMatchCriteria: () => void;
    readonly onCheckAll: () => void;
  };
}): boolean {
  if (input.isBusy) {
    return false;
  }
  if (!isRetryableIntentError(input.errorKind, input.lastFailedAction)) {
    return false;
  }
  switch (input.lastFailedAction) {
    case 'parse_and_match':
      input.handlers.onParseAndMatch();
      return true;
    case 'match_criteria':
      input.handlers.onMatchCriteria();
      return true;
    case 'check_all':
      input.handlers.onCheckAll();
      return true;
    default:
      return false;
  }
}

export function resolveMatchCriteriaRetryTarget(input: {
  readonly criteria: ShoppingIntentCriteria;
  readonly fromSaved?: boolean;
  readonly savedIntent?: SavedShoppingIntent;
  readonly criteriaModified?: boolean;
  readonly currentSavedIntents: readonly SavedShoppingIntent[];
}): {
  readonly criteria: ShoppingIntentCriteria;
  readonly options: {
    readonly fromSaved?: boolean;
    readonly savedIntent?: SavedShoppingIntent;
    readonly criteriaModified?: boolean;
  };
} {
  if (input.fromSaved && input.savedIntent) {
    const latest = input.currentSavedIntents.find(
      (item) => item.id === input.savedIntent!.id
    );
    if (latest) {
      return {
        criteria: latest.criteria,
        options: {
          fromSaved: true,
          savedIntent: latest,
          criteriaModified: input.criteriaModified,
        },
      };
    }
    return {
      criteria: input.criteria,
      options: {
        criteriaModified: input.criteriaModified ?? false,
      },
    };
  }
  return {
    criteria: input.criteria,
    options: {
      fromSaved: input.fromSaved,
      savedIntent: input.savedIntent,
      criteriaModified: input.criteriaModified,
    },
  };
}

const PANEL_UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
]);

function isSafeRecordKey(key: string): boolean {
  return (
    key.length >= 1 &&
    key.length <= 96 &&
    !PANEL_UNSAFE_KEYS.has(key.toLowerCase())
  );
}

function setOwnRecordProp<V>(
  target: Record<string, V>,
  key: string,
  value: V
): void {
  if (!isSafeRecordKey(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function mergeSafeRecord<V>(
  base: Readonly<Record<string, V>>,
  patch: Readonly<Record<string, V>>
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const key of Object.keys(base)) {
    if (isSafeRecordKey(key) && Object.hasOwn(base, key)) {
      setOwnRecordProp(out, key, base[key]!);
    }
  }
  for (const key of Object.keys(patch)) {
    if (isSafeRecordKey(key) && Object.hasOwn(patch, key)) {
      setOwnRecordProp(out, key, patch[key]!);
    }
  }
  return out;
}

function omitSafeRecordKey<V>(
  base: Readonly<Record<string, V>>,
  keyToRemove: string
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const key of Object.keys(base)) {
    if (
      key !== keyToRemove &&
      isSafeRecordKey(key) &&
      Object.hasOwn(base, key)
    ) {
      setOwnRecordProp(out, key, base[key]!);
    }
  }
  return out;
}

const BUDGET_STEP_VND = 5_000_000;
const MIN_STEP_BUDGET_VND = 2_000_000;
const DEFAULT_PRESET_BUDGET_VND = 20_000_000;
const MATCH_RESULT_LIMIT = 6;

const VIETNAMESE_PLATFORM_TOKENS: ReadonlySet<string> = new Set([
  'cellphones',
  'dienmayxanh',
  'fptshop',
  'hoanghamobile',
  'nguyenkim',
  'phongvu',
  'thegioididong',
  'tiki',
]);

function sanitizeExternalOfferUrl(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeInternalProductHref(
  rawHref: string | null | undefined,
  categorySlug: string,
  slug: string
): string {
  if (typeof rawHref === 'string') {
    const trimmed = rawHref.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      return trimmed;
    }
  }
  return `/${encodeURIComponent(categorySlug)}/${encodeURIComponent(slug)}`;
}

function formatPlatformLabel(platform: string): string {
  const clean = platform.trim().toLowerCase();
  switch (clean) {
    case 'shopee':
      return 'Shopee';
    case 'lazada':
      return 'Lazada';
    case 'tiki':
      return 'Tiki';
    case 'tiktok':
    case 'tiktok_shop':
      return 'TikTok Shop';
    case 'cellphones':
      return 'CellphoneS';
    case 'fptshop':
      return 'FPT Shop';
    case 'thegioididong':
      return 'The Gioi Di Dong';
    case 'dienmayxanh':
      return 'Dien May Xanh';
    case 'hoanghamobile':
      return 'Hoang Ha Mobile';
    case 'phongvu':
      return 'Phong Vu';
    case 'gearvn':
      return 'GearVN';
    case 'hacom':
      return 'HACOM';
    default:
      return platform.trim().toUpperCase();
  }
}

function cycleRamRequirement(current: number | null): number | null {
  if (current === null) return 16;
  if (current < 16) return 16;
  if (current === 16) return 32;
  if (current === 32) return 64;
  return null;
}

function cycleStorageRequirement(current: number | null): number | null {
  if (current === null) return 256;
  if (current < 256) return 256;
  if (current === 256) return 512;
  if (current === 512) return 1024;
  return null;
}

function formatStorageToggleValue(gb: number): string {
  if (gb >= 1024 && gb % 1024 === 0) {
    return `${gb / 1024}TB`;
  }
  return `${gb}GB`;
}

export function adjustShoppingIntentBudget(
  criteria: ShoppingIntentCriteria,
  deltaVnd: number
): ShoppingIntentCriteria {
  if (criteria.maxPriceVnd === null) {
    const nextMax = DEFAULT_PRESET_BUDGET_VND;
    const nextMin =
      criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
        ? null
        : criteria.minPriceVnd;
    return {
      ...criteria,
      minPriceVnd: nextMin,
      maxPriceVnd: nextMax,
    };
  }
  const nextMax = Math.max(
    MIN_STEP_BUDGET_VND,
    Math.min(MAX_VALID_VND_PRICE, criteria.maxPriceVnd + deltaVnd)
  );
  const nextMin =
    criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
      ? null
      : criteria.minPriceVnd;
  return {
    ...criteria,
    minPriceVnd: nextMin,
    maxPriceVnd: nextMax,
  };
}

export function removeChipFromShoppingIntentCriteria(
  criteria: ShoppingIntentCriteria,
  chip: ShoppingIntentSummaryChip
): ShoppingIntentCriteria {
  switch (chip.kind) {
    case 'category':
      return { ...criteria, categorySlug: null };
    case 'budget':
      return { ...criteria, minPriceVnd: null, maxPriceVnd: null };
    case 'ram':
      return { ...criteria, minRamGb: null };
    case 'storage':
      return { ...criteria, minStorageGb: null };
    case 'trusted':
      return { ...criteria, trustedMerchantsOnly: false };
    case 'deal':
      return { ...criteria, genuineDealsOnly: false };
    case 'rating':
      return { ...criteria, minStars5: null };
    case 'brand': {
      const target = chip.key.startsWith('brand:')
        ? chip.key.slice('brand:'.length).toLowerCase()
        : chip.label.toLowerCase();
      return {
        ...criteria,
        brands: criteria.brands.filter((b) => b.toLowerCase() !== target),
      };
    }
    case 'keyword': {
      const target = chip.key.startsWith('keyword:')
        ? chip.key.slice('keyword:'.length).toLowerCase()
        : chip.label.replace(/^"|"$/g, '').toLowerCase();
      return {
        ...criteria,
        keywords: criteria.keywords.filter((kw) => kw.toLowerCase() !== target),
      };
    }
    default:
      return criteria;
  }
}

function normalizeResolvedLocale(raw: string | undefined): 'vi' | 'en' {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean.startsWith('en')) return 'en';
  return 'vi';
}

function normalizeGoalQueryText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SHOPPING_INTENT_QUERY_LENGTH);
}

export function computeCompactDiscountPct(
  match: ShoppingIntentMatchItem
): number | null {
  if (
    typeof match.savingsVsMedianPct === 'number' &&
    Number.isFinite(match.savingsVsMedianPct) &&
    match.savingsVsMedianPct >= 1
  ) {
    return Math.min(95, Math.round(match.savingsVsMedianPct));
  }
  const offer = match.bestOffer;
  if (
    offer &&
    !offer.baitPriceWarning &&
    typeof offer.originalPriceVnd === 'number' &&
    Number.isFinite(offer.originalPriceVnd) &&
    offer.originalPriceVnd > match.lowestVerifiedPriceVnd &&
    match.lowestVerifiedPriceVnd > 0
  ) {
    const pct = Math.round(
      ((offer.originalPriceVnd - match.lowestVerifiedPriceVnd) /
        offer.originalPriceVnd) *
        100
    );
    if (pct >= 1 && pct <= 95) {
      return pct;
    }
  }
  return null;
}

function resolveSortablePrice(match: ShoppingIntentMatchItem): number | null {
  const price = match.lowestVerifiedPriceVnd;
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  return price;
}

function resolveSortableDiscountPct(
  match: ShoppingIntentMatchItem
): number | null {
  if (
    typeof match.savingsVsMedianPct === 'number' &&
    Number.isFinite(match.savingsVsMedianPct) &&
    match.savingsVsMedianPct >= 1
  ) {
    return Math.min(95, match.savingsVsMedianPct);
  }
  const offer = match.bestOffer;
  const lowestPrice = resolveSortablePrice(match);
  if (
    offer &&
    !offer.baitPriceWarning &&
    lowestPrice !== null &&
    typeof offer.originalPriceVnd === 'number' &&
    Number.isFinite(offer.originalPriceVnd) &&
    offer.originalPriceVnd > lowestPrice
  ) {
    const pct =
      ((offer.originalPriceVnd - lowestPrice) / offer.originalPriceVnd) * 100;
    const rounded = Math.round(pct);
    if (rounded >= 1 && rounded <= 95) {
      return Math.min(95, pct);
    }
  }
  return null;
}

function normalizePositiveStars5(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return Math.min(5, raw);
}

function resolveSortableStars5(match: ShoppingIntentMatchItem): {
  readonly stars: number;
  readonly fromBuyer: boolean;
  readonly reviewCount: number;
  readonly expertStars: number;
} | null {
  const buyer = normalizePositiveStars5(match.buyerStars5);
  const expert = normalizePositiveStars5(match.expertStars5);
  const fallback = normalizePositiveStars5(match.ratingStars5);
  const reviewCount =
    typeof match.reviewCount === 'number' &&
    Number.isFinite(match.reviewCount) &&
    match.reviewCount > 0
      ? match.reviewCount
      : 0;
  if (buyer !== null) {
    return {
      stars: buyer,
      fromBuyer: true,
      reviewCount,
      expertStars: expert ?? 0,
    };
  }
  if (expert !== null) {
    return {
      stars: expert,
      fromBuyer: false,
      reviewCount: 0,
      expertStars: expert,
    };
  }
  if (fallback !== null) {
    return {
      stars: fallback,
      fromBuyer: false,
      reviewCount,
      expertStars: 0,
    };
  }
  return null;
}

export function shouldShowShoppingIntentStaleBadge(
  saved: SavedShoppingIntent,
  hydratedNowMs: number | null
): boolean {
  if (hydratedNowMs === null || !Number.isFinite(hydratedNowMs)) {
    return false;
  }
  const isPaused = saved.paused === true;
  const alertsOn = saved.alertsEnabled !== false;
  if (isPaused || !alertsOn) {
    return false;
  }
  return (
    getShoppingIntentFreshnessStatus(saved, { nowMs: hydratedNowMs }).status ===
    'stale'
  );
}

export function sortShoppingIntentMatchedDeals(
  matches: readonly ShoppingIntentMatchItem[],
  sortMode: ShoppingIntentDrawerSortMode,
  diff?: ShoppingIntentDiffSummary
): ShoppingIntentMatchItem[] {
  if (matches.length <= 1) {
    return [...matches];
  }
  const mode = normalizeDrawerSortMode(sortMode);
  if (mode === 'default') {
    if (!diff || countActionableIntentDeltas(diff) === 0) {
      return [...matches];
    }
    const indexed = matches.map((item, index) => ({
      item,
      index,
      delta: getDealDeltaFromDiff(diff, item),
    }));
    indexed.sort((a, b) => {
      const aHasDrop = a.delta.priceDropVnd > 0;
      const bHasDrop = b.delta.priceDropVnd > 0;
      if (aHasDrop !== bHasDrop) {
        return aHasDrop ? -1 : 1;
      }
      if (aHasDrop && bHasDrop) {
        if (b.delta.priceDropVnd !== a.delta.priceDropVnd) {
          return b.delta.priceDropVnd - a.delta.priceDropVnd;
        }
        return a.index - b.index;
      }
      if (a.delta.isNew !== b.delta.isNew) {
        return a.delta.isNew ? -1 : 1;
      }
      return a.index - b.index;
    });
    return indexed.map((entry) => entry.item);
  }

  const indexed = matches.map((item, index) => ({ item, index }));

  indexed.sort((a, b) => {
    if (mode === 'price_asc') {
      const priceA = resolveSortablePrice(a.item);
      const priceB = resolveSortablePrice(b.item);
      if (priceA === null && priceB === null) return a.index - b.index;
      if (priceA === null) return 1;
      if (priceB === null) return -1;
      if (priceA !== priceB) return priceA - priceB;
      return a.index - b.index;
    }

    if (mode === 'discount_desc') {
      const discA = resolveSortableDiscountPct(a.item);
      const discB = resolveSortableDiscountPct(b.item);
      if (discA === null && discB === null) return a.index - b.index;
      if (discA === null) return 1;
      if (discB === null) return -1;
      if (discB !== discA) return discB - discA;
      return a.index - b.index;
    }

    // rating_desc: strict 5-star ordering (buyer-first, fallback expert 5-star)
    const ratingA = resolveSortableStars5(a.item);
    const ratingB = resolveSortableStars5(b.item);
    if (ratingA === null && ratingB === null) return a.index - b.index;
    if (ratingA === null) return 1;
    if (ratingB === null) return -1;
    if (ratingB.stars !== ratingA.stars) return ratingB.stars - ratingA.stars;
    if (ratingA.fromBuyer !== ratingB.fromBuyer) {
      return ratingA.fromBuyer ? -1 : 1;
    }
    if (ratingB.reviewCount !== ratingA.reviewCount) {
      return ratingB.reviewCount - ratingA.reviewCount;
    }
    if (ratingB.expertStars !== ratingA.expertStars) {
      return ratingB.expertStars - ratingA.expertStars;
    }
    return a.index - b.index;
  });

  return indexed.map((entry) => entry.item);
}

export function buildCompareTrayItemFromShoppingIntentMatch(
  match: ShoppingIntentMatchItem
): CompareTrayItem {
  const categorySlug = isCanonicalTrayCategorySlug(match.categorySlug)
    ? match.categorySlug
    : undefined;
  return {
    slug: sanitizeTraySlug(match.slug),
    name: match.displayName || match.name,
    brand: match.brand,
    thumbnail: match.imageUrl,
    min_price: match.lowestVerifiedPriceVnd,
    currency: match.currency,
    ...(categorySlug ? { categorySlug, categoryPath: `/${categorySlug}` } : {}),
  };
}

function readCompareSlugSet(items: readonly CompareTrayItem[]): Set<string> {
  const slugs = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const slug = sanitizeTraySlug(items[i]?.slug);
    if (slug) {
      slugs.add(slug);
    }
  }
  return slugs;
}

export function toggleShoppingIntentMatchCompare(
  match: ShoppingIntentMatchItem
): ShoppingIntentCompareToggleOutcome {
  const trayItem = buildCompareTrayItemFromShoppingIntentMatch(match);
  const current = getCompareTray();
  const currentSlugs = readCompareSlugSet(current);
  if (!trayItem.slug || !trayItem.name) {
    return {
      inCompare: false,
      added: false,
      removed: false,
      limitReached: false,
      categorySwitched: false,
      persisted: false,
      compareSlugs: currentSlugs,
    };
  }
  const wasInCompare = currentSlugs.has(trayItem.slug);
  try {
    const res = toggleCompareTrayItem(trayItem);
    const nextSlugs = readCompareSlugSet(res.items);
    const inCompare = nextSlugs.has(trayItem.slug);
    const persisted = res.persisted !== false;
    return {
      inCompare,
      added: !wasInCompare && inCompare && res.added === true,
      removed: wasInCompare && !inCompare && persisted,
      limitReached: Boolean(res.limitReached),
      categorySwitched: Boolean(res.categorySwitched),
      persisted,
      compareSlugs: nextSlugs,
    };
  } catch {
    const fallbackSlugs = readCompareSlugSet(getCompareTray());
    return {
      inCompare: fallbackSlugs.has(trayItem.slug),
      added: false,
      removed: false,
      limitReached: false,
      categorySwitched: false,
      persisted: false,
      compareSlugs: fallbackSlugs,
    };
  }
}

function mergeTokenListEdit(
  original: readonly string[],
  edited: readonly string[],
  parsedFromQuery: readonly string[]
): string[] {
  const toKey = (token: string) => token.trim().toLowerCase();
  const originalKeys = new Set(original.map(toKey).filter(Boolean));
  const editedKeys = new Set(edited.map(toKey).filter(Boolean));

  const removedKeys = new Set<string>();
  for (const key of originalKeys) {
    if (!editedKeys.has(key)) {
      removedKeys.add(key);
    }
  }

  const result: string[] = [];
  const seenKeys = new Set<string>();
  for (const token of parsedFromQuery) {
    const key = toKey(token);
    if (!key || removedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    result.push(token);
  }
  for (const token of edited) {
    const key = toKey(token);
    if (!key || originalKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    result.push(token);
  }
  return result;
}

export function mergeInlineEditCriteria(input: {
  readonly original: ShoppingIntentCriteria;
  readonly edited: ShoppingIntentCriteria;
  readonly parsedFromQuery: ShoppingIntentCriteria | null;
  readonly queryChanged: boolean;
  readonly criteriaTouched: boolean;
}): ShoppingIntentCriteria {
  if (!input.queryChanged || !input.parsedFromQuery) {
    return input.edited;
  }
  if (!input.criteriaTouched) {
    return input.parsedFromQuery;
  }
  const base = input.parsedFromQuery;
  const maxChanged = input.edited.maxPriceVnd !== input.original.maxPriceVnd;
  const minChanged = input.edited.minPriceVnd !== input.original.minPriceVnd;
  const nextMaxPriceVnd = maxChanged
    ? input.edited.maxPriceVnd
    : base.maxPriceVnd;
  let nextMinPriceVnd = minChanged
    ? input.edited.minPriceVnd
    : base.minPriceVnd;
  if (
    nextMinPriceVnd !== null &&
    nextMaxPriceVnd !== null &&
    nextMinPriceVnd > nextMaxPriceVnd
  ) {
    nextMinPriceVnd = null;
  }

  return {
    ...base,
    categorySlug:
      input.edited.categorySlug !== input.original.categorySlug
        ? input.edited.categorySlug
        : base.categorySlug,
    minPriceVnd: nextMinPriceVnd,
    maxPriceVnd: nextMaxPriceVnd,
    minRamGb:
      input.edited.minRamGb !== input.original.minRamGb
        ? input.edited.minRamGb
        : base.minRamGb,
    minStorageGb:
      input.edited.minStorageGb !== input.original.minStorageGb
        ? input.edited.minStorageGb
        : base.minStorageGb,
    brands: mergeTokenListEdit(
      input.original.brands,
      input.edited.brands,
      base.brands
    ),
    trustedMerchantsOnly:
      input.edited.trustedMerchantsOnly !== input.original.trustedMerchantsOnly
        ? input.edited.trustedMerchantsOnly
        : base.trustedMerchantsOnly,
    genuineDealsOnly:
      input.edited.genuineDealsOnly !== input.original.genuineDealsOnly
        ? input.edited.genuineDealsOnly
        : base.genuineDealsOnly,
    minStars5:
      input.edited.minStars5 !== input.original.minStars5
        ? input.edited.minStars5
        : base.minStars5,
    keywords: mergeTokenListEdit(
      input.original.keywords,
      input.edited.keywords,
      base.keywords
    ),
  };
}

export function computeCanSaveActiveIntent(input: {
  readonly activeCriteria: ShoppingIntentCriteria | null;
  readonly isMatching: boolean;
  readonly hasUnparsedQueryDraft: boolean;
  readonly errorKind: IntentErrorKind;
  readonly matchResult: ShoppingIntentMatchPayload | null;
}): boolean {
  return (
    input.activeCriteria !== null &&
    hasActiveShoppingIntentCriteria(input.activeCriteria) &&
    !input.isMatching &&
    !input.hasUnparsedQueryDraft &&
    input.errorKind === 'none' &&
    input.matchResult !== null
  );
}

export function reconcileActivePanelStateOnInlineEdit(input: {
  readonly activeSavedIntentId: string | null;
  readonly updatedItem: SavedShoppingIntent;
  readonly locale: 'vi' | 'en';
  readonly current: {
    readonly query: string;
    readonly matchedQuery: string;
    readonly criteriaModifiedFromQuery: boolean;
    readonly activeCriteria: ShoppingIntentCriteria | null;
    readonly summaryChips: readonly ShoppingIntentSummaryChip[];
    readonly matchResult: ShoppingIntentMatchPayload | null;
    readonly errorKind: IntentErrorKind;
  };
}): {
  readonly matchedActiveIntent: boolean;
  readonly query: string;
  readonly matchedQuery: string;
  readonly criteriaModifiedFromQuery: boolean;
  readonly activeCriteria: ShoppingIntentCriteria | null;
  readonly summaryChips: readonly ShoppingIntentSummaryChip[];
  readonly matchResult: ShoppingIntentMatchPayload | null;
  readonly errorKind: IntentErrorKind;
} {
  if (input.activeSavedIntentId !== input.updatedItem.id) {
    return {
      matchedActiveIntent: false,
      ...input.current,
    };
  }
  return {
    matchedActiveIntent: true,
    query: input.updatedItem.query,
    matchedQuery: normalizeGoalQueryText(input.updatedItem.query),
    criteriaModifiedFromQuery: false,
    activeCriteria: input.updatedItem.criteria,
    summaryChips: buildShoppingIntentSummary(
      input.updatedItem.criteria,
      input.locale
    ),
    matchResult: null,
    errorKind: 'none',
  };
}

export const MAX_SHOPPING_INTENT_RESPONSE_BYTES = 512 * 1024;
const MAX_SHOPPING_INTENT_CONTENT_TYPE_LENGTH = 512;
const MAX_SHOPPING_INTENT_PAYLOAD_ITEMS = 100;
const SHOPPING_INTENT_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const SHOPPING_INTENT_CONTENT_LENGTH_RE = /^\d+$/;
const SHOPPING_INTENT_ABORTED_RACE = Symbol('shopping_intent_aborted_race');

function noopShoppingIntent(): void {}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function classifyHttpErrorKind(status: number): IntentErrorKind {
  if (typeof status !== 'number' || !Number.isInteger(status)) {
    return 'generic';
  }
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 413) return 'invalid';
  return 'generic';
}

function isAbortLikeError(err: unknown, signal?: AbortSignal | null): boolean {
  if (isSignalAbortedSafe(signal)) return true;
  if (err === null || typeof err !== 'object') return false;
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasUnsafeOwnProtoKey(record: Record<string, unknown>): boolean {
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

function readOwnDataProperty(
  record: Record<string, unknown>,
  key: string
): {
  readonly present: boolean;
  readonly valid: boolean;
  readonly value: unknown;
} {
  try {
    if (!Object.hasOwn(record, key)) {
      return { present: false, valid: true, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || !('value' in desc)) {
      return { present: true, valid: false, value: undefined };
    }
    return { present: true, valid: true, value: desc.value };
  } catch {
    return { present: false, valid: false, value: undefined };
  }
}

function readDensePlainRecordArray(
  raw: unknown,
  maxLength: number
): readonly Record<string, unknown>[] | null {
  if (!safeIsArray(raw)) return null;
  let len: number;
  try {
    len = raw.length;
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(len) || len < 0 || len > maxLength) {
    return null;
  }
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      if (!Object.hasOwn(raw, i)) return null;
      const desc = Object.getOwnPropertyDescriptor(raw, i);
      if (!desc || !('value' in desc)) return null;
      if (!isPlainRecord(desc.value) || hasUnsafeOwnProtoKey(desc.value)) {
        return null;
      }
      out.push(desc.value);
    } catch {
      return null;
    }
  }
  return out;
}

async function racePromiseWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopShoppingIntent, noopShoppingIntent);
  if (isSignalAbortedSafe(signal)) {
    const raced = await Promise.race([
      promise,
      Promise.resolve(SHOPPING_INTENT_ABORTED_RACE),
    ]);
    if (raced === SHOPPING_INTENT_ABORTED_RACE) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof SHOPPING_INTENT_ABORTED_RACE>(
    (resolve) => {
      onAbort = () => resolve(SHOPPING_INTENT_ABORTED_RACE);
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        resolve(SHOPPING_INTENT_ABORTED_RACE);
      }
    }
  );
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === SHOPPING_INTENT_ABORTED_RACE) {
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

function inspectShoppingIntentHttpResponse(res: unknown): {
  readonly status: number;
  readonly isSuccess: boolean;
} {
  if (res === null || res === undefined || typeof res !== 'object') {
    return { status: 0, isSuccess: false };
  }
  let resType: unknown;
  let resOk: unknown;
  let resStatus: unknown;
  try {
    resType = (res as { type?: unknown }).type;
    resOk = (res as { ok?: unknown }).ok;
    resStatus = (res as { status?: unknown }).status;
  } catch {
    return { status: 0, isSuccess: false };
  }
  if (resType !== undefined) {
    if (typeof resType !== 'string') {
      return { status: 0, isSuccess: false };
    }
    const normalizedType = resType.trim().toLowerCase();
    if (
      normalizedType !== 'basic' &&
      normalizedType !== 'cors' &&
      normalizedType !== 'default'
    ) {
      return { status: 0, isSuccess: false };
    }
  }
  if (
    typeof resOk !== 'boolean' ||
    typeof resStatus !== 'number' ||
    !Number.isInteger(resStatus) ||
    resStatus < 100 ||
    resStatus > 599
  ) {
    return { status: 0, isSuccess: false };
  }
  const isSuccess =
    resOk &&
    resStatus >= 200 &&
    resStatus < 300 &&
    resStatus !== 204 &&
    resStatus !== 205;
  return { status: resStatus, isSuccess };
}

function readShoppingIntentHeaderSafe(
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
    const raw = (headers as { get: (headerName: string) => unknown }).get(name);
    if (raw === null || raw === undefined) {
      return { ok: true, value: null };
    }
    return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function isShoppingIntentJsonContentType(res: unknown): boolean {
  const header = readShoppingIntentHeaderSafe(res, 'content-type');
  if (!header.ok || header.value === null) return false;
  const raw = header.value;
  if (
    raw.length === 0 ||
    raw.length > MAX_SHOPPING_INTENT_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return SHOPPING_INTENT_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isShoppingIntentBoundedContentLength(
  res: unknown,
  maxBytes: number
): boolean {
  const header = readShoppingIntentHeaderSafe(res, 'content-length');
  if (!header.ok) return false;
  if (header.value === null) return true;
  const trimmed = header.value.trim();
  if (trimmed === '') return true;
  if (!SHOPPING_INTENT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

async function readShoppingIntentBoundedJson(
  res: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }

  let capturedBody: ReadableStream<Uint8Array> | null | undefined;
  let hasReadableBody = false;
  try {
    capturedBody = (res as { body?: ReadableStream<Uint8Array> | null }).body;
    hasReadableBody =
      capturedBody != null && typeof capturedBody.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: isSignalAbortedSafe(signal) };
  }

  if (hasReadableBody && capturedBody != null) {
    const bounded = await readBoundedJsonResponse(
      { body: capturedBody } as unknown as Response,
      maxBytes,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody({ body: capturedBody });
      return {
        ok: false,
        aborted: bounded.aborted || isSignalAbortedSafe(signal),
      };
    }
    return { ok: true, value: bounded.value };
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
    cancelUnreadResponseBody({ body: capturedBody });
    return { ok: false, aborted: isSignalAbortedSafe(signal) };
  }

  if (textFn) {
    try {
      const textPromise = Promise.resolve().then(() => textFn.call(res));
      const racedText = await racePromiseWithAbortSignal(textPromise, signal);
      if (racedText.aborted || isSignalAbortedSafe(signal)) {
        cancelUnreadResponseBody({ body: capturedBody });
        return { ok: false, aborted: true };
      }
      const rawText = racedText.value;
      if (
        typeof rawText !== 'string' ||
        rawText.trim().length === 0 ||
        rawText.length > maxBytes ||
        utf8ByteLength(rawText) > maxBytes
      ) {
        cancelUnreadResponseBody({ body: capturedBody });
        return { ok: false, aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch (err) {
      cancelUnreadResponseBody({ body: capturedBody });
      return { ok: false, aborted: isAbortLikeError(err, signal) };
    }
  }

  if (jsonFn) {
    try {
      const jsonPromise = Promise.resolve().then(() => jsonFn.call(res));
      const racedJson = await racePromiseWithAbortSignal(jsonPromise, signal);
      if (racedJson.aborted || isSignalAbortedSafe(signal)) {
        cancelUnreadResponseBody({ body: capturedBody });
        return { ok: false, aborted: true };
      }
      return { ok: true, value: racedJson.value };
    } catch (err) {
      cancelUnreadResponseBody({ body: capturedBody });
      return { ok: false, aborted: isAbortLikeError(err, signal) };
    }
  }

  cancelUnreadResponseBody({ body: capturedBody });
  return { ok: false, aborted: false };
}

function extractShoppingIntentEnvelopeData(
  raw: unknown
): Record<string, unknown> | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnProtoKey(raw)) {
    return null;
  }
  const okProp = readOwnDataProperty(raw, 'ok');
  const dataProp = readOwnDataProperty(raw, 'data');
  if (
    !okProp.present ||
    !okProp.valid ||
    okProp.value !== true ||
    !dataProp.present ||
    !dataProp.valid ||
    !isPlainRecord(dataProp.value) ||
    hasUnsafeOwnProtoKey(dataProp.value)
  ) {
    return null;
  }
  return dataProp.value;
}

export async function fetchShoppingIntentParse(input: {
  readonly query: string;
  readonly locale: 'vi' | 'en';
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | { readonly ok: true; readonly data: ShoppingIntentParsePayload }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
    }
> {
  if (isSignalAbortedSafe(input.signal)) {
    return { ok: false, aborted: true, errorKind: 'none' };
  }
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const fetchPromise = Promise.resolve(
      doFetch('/api/v1/rate/watchlist/intent-parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: input.query,
          locale: input.locale,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: input.signal,
      })
    );
    const racedFetch = await racePromiseWithAbortSignal(
      fetchPromise,
      input.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopShoppingIntent);
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const parseRes = racedFetch.value;
    if (isSignalAbortedSafe(input.signal)) {
      cancelUnreadResponseBody(parseRes);
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const responseMeta = inspectShoppingIntentHttpResponse(parseRes);
    if (!responseMeta.isSuccess) {
      cancelUnreadResponseBody(parseRes);
      return {
        ok: false,
        errorKind: classifyHttpErrorKind(responseMeta.status),
      };
    }

    if (
      !isShoppingIntentJsonContentType(parseRes) ||
      !isShoppingIntentBoundedContentLength(
        parseRes,
        MAX_SHOPPING_INTENT_RESPONSE_BYTES
      )
    ) {
      cancelUnreadResponseBody(parseRes);
      return { ok: false, errorKind: 'generic' };
    }

    const bodyRead = await readShoppingIntentBoundedJson(
      parseRes,
      MAX_SHOPPING_INTENT_RESPONSE_BYTES,
      input.signal
    );
    if (!bodyRead.ok) {
      if (bodyRead.aborted || isSignalAbortedSafe(input.signal)) {
        return { ok: false, aborted: true, errorKind: 'none' };
      }
      return { ok: false, errorKind: 'generic' };
    }
    if (isSignalAbortedSafe(input.signal)) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const data = extractShoppingIntentEnvelopeData(bodyRead.value);
    if (!data) {
      return { ok: false, errorKind: 'generic' };
    }
    const criteriaProp = readOwnDataProperty(data, 'criteria');
    if (
      !criteriaProp.present ||
      !criteriaProp.valid ||
      !isPlainRecord(criteriaProp.value) ||
      hasUnsafeOwnProtoKey(criteriaProp.value)
    ) {
      return { ok: false, errorKind: 'generic' };
    }
    const brandsProp = readOwnDataProperty(criteriaProp.value, 'brands');
    const keywordsProp = readOwnDataProperty(criteriaProp.value, 'keywords');
    const summaryChipsProp = readOwnDataProperty(data, 'summaryChips');
    if (
      !brandsProp.present ||
      !brandsProp.valid ||
      !safeIsArray(brandsProp.value) ||
      !keywordsProp.present ||
      !keywordsProp.valid ||
      !safeIsArray(keywordsProp.value) ||
      !summaryChipsProp.present ||
      !summaryChipsProp.valid ||
      !readDensePlainRecordArray(
        summaryChipsProp.value,
        MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
      )
    ) {
      return { ok: false, errorKind: 'generic' };
    }

    return { ok: true, data: data as unknown as ShoppingIntentParsePayload };
  } catch (err) {
    if (isAbortLikeError(err, input.signal)) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }
    return { ok: false, errorKind: 'generic' };
  }
}

export async function fetchShoppingIntentMatch(input: {
  readonly criteria: ShoppingIntentCriteria;
  readonly locale: 'vi' | 'en';
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | { readonly ok: true; readonly data: ShoppingIntentMatchPayload }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
    }
> {
  if (isSignalAbortedSafe(input.signal)) {
    return { ok: false, aborted: true, errorKind: 'none' };
  }
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const fetchPromise = Promise.resolve(
      doFetch('/api/v1/rate/watchlist/intent-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          criteria: input.criteria,
          locale: input.locale,
          limit: MATCH_RESULT_LIMIT,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: input.signal,
      })
    );
    const racedFetch = await racePromiseWithAbortSignal(
      fetchPromise,
      input.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopShoppingIntent);
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const response = racedFetch.value;
    if (isSignalAbortedSafe(input.signal)) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const responseMeta = inspectShoppingIntentHttpResponse(response);
    if (!responseMeta.isSuccess) {
      cancelUnreadResponseBody(response);
      return {
        ok: false,
        errorKind: classifyHttpErrorKind(responseMeta.status),
      };
    }

    if (
      !isShoppingIntentJsonContentType(response) ||
      !isShoppingIntentBoundedContentLength(
        response,
        MAX_SHOPPING_INTENT_RESPONSE_BYTES
      )
    ) {
      cancelUnreadResponseBody(response);
      return { ok: false, errorKind: 'generic' };
    }

    const bodyRead = await readShoppingIntentBoundedJson(
      response,
      MAX_SHOPPING_INTENT_RESPONSE_BYTES,
      input.signal
    );
    if (!bodyRead.ok) {
      if (bodyRead.aborted || isSignalAbortedSafe(input.signal)) {
        return { ok: false, aborted: true, errorKind: 'none' };
      }
      return { ok: false, errorKind: 'generic' };
    }
    if (isSignalAbortedSafe(input.signal)) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const data = extractShoppingIntentEnvelopeData(bodyRead.value);
    if (!data) {
      return { ok: false, errorKind: 'generic' };
    }
    const matchesProp = readOwnDataProperty(data, 'matches');
    if (
      !matchesProp.present ||
      !matchesProp.valid ||
      !readDensePlainRecordArray(
        matchesProp.value,
        MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
      )
    ) {
      return { ok: false, errorKind: 'generic' };
    }
    const criteriaProp = readOwnDataProperty(data, 'criteria');
    const summaryChipsProp = readOwnDataProperty(data, 'summaryChips');
    if (
      !criteriaProp.present ||
      !criteriaProp.valid ||
      !isPlainRecord(criteriaProp.value) ||
      hasUnsafeOwnProtoKey(criteriaProp.value) ||
      !summaryChipsProp.present ||
      !summaryChipsProp.valid ||
      !readDensePlainRecordArray(
        summaryChipsProp.value,
        MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
      )
    ) {
      return { ok: false, errorKind: 'generic' };
    }

    return { ok: true, data: data as unknown as ShoppingIntentMatchPayload };
  } catch (err) {
    if (isAbortLikeError(err, input.signal)) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }
    return { ok: false, errorKind: 'generic' };
  }
}

export async function executeShoppingIntentBatchCheck(input: {
  readonly intents: readonly SavedShoppingIntent[];
  readonly currentSavedIntents?: readonly SavedShoppingIntent[];
  readonly getCurrentSavedIntents?: () => readonly SavedShoppingIntent[];
  readonly locale: 'vi' | 'en';
  readonly includePaused?: boolean;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | {
      readonly ok: true;
      readonly payload: ShoppingIntentCheckPayload;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
      readonly skippedPausedCount: number;
    }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
      readonly skippedPausedCount: number;
    }
> {
  const includePaused = input.includePaused === true;
  let skippedPausedCount = 0;
  const eligible: SavedShoppingIntent[] = [];
  for (let i = 0; i < input.intents.length; i += 1) {
    const item = input.intents[i];
    if (!item) continue;
    if (!includePaused && item.paused === true) {
      skippedPausedCount += 1;
      continue;
    }
    eligible.push(item);
  }
  const batch = eligible.slice(0, MAX_BATCH_CHECK_SHOPPING_INTENTS);
  if (batch.length === 0) {
    return { ok: false, errorKind: 'none', skippedPausedCount };
  }
  if (isSignalAbortedSafe(input.signal)) {
    return {
      ok: false,
      aborted: true,
      errorKind: 'none',
      skippedPausedCount,
    };
  }
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const fetchPromise = Promise.resolve(
      doFetch('/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intents: batch.map((item) => ({
            id: item.id,
            criteria: item.criteria,
          })),
          locale: input.locale,
          limit: MATCH_RESULT_LIMIT,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: input.signal,
      })
    );
    const racedFetch = await racePromiseWithAbortSignal(
      fetchPromise,
      input.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopShoppingIntent);
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        skippedPausedCount,
      };
    }

    const response = racedFetch.value;
    if (isSignalAbortedSafe(input.signal)) {
      cancelUnreadResponseBody(response);
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        skippedPausedCount,
      };
    }

    const responseMeta = inspectShoppingIntentHttpResponse(response);
    const statusErrorKind = classifyHttpErrorKind(responseMeta.status);
    if (!responseMeta.isSuccess) {
      cancelUnreadResponseBody(response);
      return { ok: false, errorKind: statusErrorKind, skippedPausedCount };
    }

    if (
      !isShoppingIntentJsonContentType(response) ||
      !isShoppingIntentBoundedContentLength(
        response,
        MAX_SHOPPING_INTENT_RESPONSE_BYTES
      )
    ) {
      cancelUnreadResponseBody(response);
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }

    const bodyRead = await readShoppingIntentBoundedJson(
      response,
      MAX_SHOPPING_INTENT_RESPONSE_BYTES,
      input.signal
    );
    if (!bodyRead.ok) {
      if (bodyRead.aborted || isSignalAbortedSafe(input.signal)) {
        return {
          ok: false,
          aborted: true,
          errorKind: 'none',
          skippedPausedCount,
        };
      }
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }
    if (isSignalAbortedSafe(input.signal)) {
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        skippedPausedCount,
      };
    }

    const data = extractShoppingIntentEnvelopeData(bodyRead.value);
    if (!data) {
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }
    const resultsProp = readOwnDataProperty(data, 'results');
    if (
      !resultsProp.present ||
      !resultsProp.valid ||
      !safeIsArray(resultsProp.value)
    ) {
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }

    let resultsLen: number;
    try {
      resultsLen = resultsProp.value.length;
    } catch {
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }
    if (
      !Number.isSafeInteger(resultsLen) ||
      resultsLen < 0 ||
      resultsLen > MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
    ) {
      return { ok: false, errorKind: 'generic', skippedPausedCount };
    }

    const savedById = new Map<string, SavedShoppingIntent>();
    const expectedSigById = new Map<string, string>();
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      if (isSafeRecordKey(item.id)) {
        savedById.set(item.id, item);
        expectedSigById.set(item.id, buildCriteriaSignature(item.criteria));
      }
    }

    const diffsById: Record<string, ShoppingIntentDiffSummary> = {};
    const resultsById: Record<string, ShoppingIntentCheckResultItem> = {};
    const snapshotUpdates: Array<{
      readonly id: string;
      readonly checkedAt: string;
      readonly matches: readonly ShoppingIntentMatchItem[];
      readonly expectedCriteriaSignature: string;
    }> = [];

    const checkedAtProp = readOwnDataProperty(data, 'checkedAt');
    const checkedAt =
      checkedAtProp.present &&
      checkedAtProp.valid &&
      typeof checkedAtProp.value === 'string' &&
      checkedAtProp.value.trim()
        ? checkedAtProp.value
        : new Date().toISOString();

    for (let i = 0; i < resultsLen; i += 1) {
      let rawItem: unknown;
      try {
        if (!Object.hasOwn(resultsProp.value, i)) continue;
        const desc = Object.getOwnPropertyDescriptor(resultsProp.value, i);
        if (!desc || !('value' in desc)) continue;
        rawItem = desc.value;
      } catch {
        continue;
      }
      if (!isPlainRecord(rawItem) || hasUnsafeOwnProtoKey(rawItem)) {
        continue;
      }
      const idProp = readOwnDataProperty(rawItem, 'id');
      const matchesProp = readOwnDataProperty(rawItem, 'matches');
      const criteriaProp = readOwnDataProperty(rawItem, 'criteria');
      const summaryChipsProp = readOwnDataProperty(rawItem, 'summaryChips');
      if (
        !idProp.present ||
        !idProp.valid ||
        typeof idProp.value !== 'string' ||
        !isSafeRecordKey(idProp.value) ||
        !matchesProp.present ||
        !matchesProp.valid ||
        !readDensePlainRecordArray(
          matchesProp.value,
          MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
        ) ||
        !criteriaProp.present ||
        !criteriaProp.valid ||
        !isPlainRecord(criteriaProp.value) ||
        hasUnsafeOwnProtoKey(criteriaProp.value) ||
        !summaryChipsProp.present ||
        !summaryChipsProp.valid ||
        !readDensePlainRecordArray(
          summaryChipsProp.value,
          MAX_SHOPPING_INTENT_PAYLOAD_ITEMS
        )
      ) {
        continue;
      }
      const resItemId = idProp.value;
      const resMatches = matchesProp.value as ShoppingIntentMatchItem[];
      const resItem = rawItem as unknown as ShoppingIntentCheckResultItem;
      const saved = savedById.get(resItemId);
      const expectedSig = expectedSigById.get(resItemId);
      if (!saved || !expectedSig) continue;
      const deltaResult = computeShoppingIntentDeltas({
        previousSnapshot: extractShoppingIntentSnapshot(saved),
        matches: resMatches,
        checkedAt,
      });
      const diff = buildDiffSummaryFromDeltas(deltaResult);
      setOwnRecordProp(diffsById, resItemId, diff);
      setOwnRecordProp(resultsById, resItemId, resItem);
      snapshotUpdates.push({
        id: resItemId,
        checkedAt,
        matches: resMatches,
        expectedCriteriaSignature: expectedSig,
      });
    }

    const writeResult = recordShoppingIntentCheckSnapshots(snapshotUpdates);
    const fallbackBaseList = writeResult.storageReadable
      ? writeResult.items
      : (input.getCurrentSavedIntents?.() ??
        input.currentSavedIntents ??
        input.intents);
    const updatedSavedIntents = writeResult.persisted
      ? writeResult.items
      : fallbackBaseList.map((item) => {
          if (!Object.hasOwn(diffsById, item.id)) return item;
          const expectedSig = expectedSigById.get(item.id);
          if (
            expectedSig &&
            buildCriteriaSignature(item.criteria) !== expectedSig
          ) {
            return item;
          }
          return {
            ...item,
            lastCheckedAt: checkedAt,
            lastSeenPricesByProductId:
              diffsById[item.id]!.nextPricesByProductId,
          };
        });

    const survivingSigById = new Map<string, string>();
    for (let i = 0; i < updatedSavedIntents.length; i += 1) {
      const item = updatedSavedIntents[i]!;
      survivingSigById.set(item.id, buildCriteriaSignature(item.criteria));
    }
    const filteredDiffsById: Record<string, ShoppingIntentDiffSummary> = {};
    const filteredResultsById: Record<string, ShoppingIntentCheckResultItem> =
      {};
    for (const key of Object.keys(diffsById)) {
      if (
        Object.hasOwn(diffsById, key) &&
        survivingSigById.get(key) === expectedSigById.get(key)
      ) {
        setOwnRecordProp(filteredDiffsById, key, diffsById[key]!);
      }
    }
    for (const key of Object.keys(resultsById)) {
      if (
        Object.hasOwn(resultsById, key) &&
        survivingSigById.get(key) === expectedSigById.get(key)
      ) {
        setOwnRecordProp(filteredResultsById, key, resultsById[key]!);
      }
    }

    return {
      ok: true,
      payload: data as unknown as ShoppingIntentCheckPayload,
      diffsById: filteredDiffsById,
      resultsById: filteredResultsById,
      updatedSavedIntents,
      skippedPausedCount,
    };
  } catch (err) {
    if (isAbortLikeError(err, input.signal)) {
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        skippedPausedCount,
      };
    }
    return { ok: false, errorKind: 'generic', skippedPausedCount };
  }
}

export interface ShoppingIntentMultiBatchProgress {
  readonly checked: number;
  readonly total: number;
  readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
  readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
  readonly updatedSavedIntents: SavedShoppingIntent[];
}

export async function executeShoppingIntentMultiBatchCheck(input: {
  readonly intents: readonly SavedShoppingIntent[];
  readonly currentSavedIntents?: readonly SavedShoppingIntent[];
  readonly getCurrentSavedIntents?: () => readonly SavedShoppingIntent[];
  readonly locale: 'vi' | 'en';
  readonly includePaused?: boolean;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly onChunkSuccess?: (
    progress: ShoppingIntentMultiBatchProgress
  ) => void;
}): Promise<
  | {
      readonly ok: true;
      readonly checkedCount: number;
      readonly totalCount: number;
      readonly skippedPausedCount: number;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
    }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
      readonly checkedCount: number;
      readonly totalCount: number;
      readonly skippedPausedCount: number;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
    }
> {
  const includePaused = input.includePaused === true;
  const queue: SavedShoppingIntent[] = [];
  const seenQueueIds = new Set<string>();
  let skippedPausedCount = 0;
  for (
    let i = 0;
    i < input.intents.length && queue.length < MAX_SAVED_SHOPPING_INTENTS;
    i += 1
  ) {
    const item = input.intents[i];
    if (!item || !isSafeRecordKey(item.id) || seenQueueIds.has(item.id)) {
      continue;
    }
    seenQueueIds.add(item.id);
    if (!includePaused && item.paused === true) {
      skippedPausedCount += 1;
      continue;
    }
    queue.push(item);
  }

  let latestSavedIntents: SavedShoppingIntent[] = [
    ...(input.getCurrentSavedIntents
      ? input.getCurrentSavedIntents()
      : (input.currentSavedIntents ?? input.intents)),
  ];
  if (queue.length === 0) {
    return {
      ok: false,
      errorKind: 'none',
      checkedCount: 0,
      totalCount: 0,
      skippedPausedCount,
      diffsById: {},
      resultsById: {},
      updatedSavedIntents: latestSavedIntents,
    };
  }

  let accumulatedDiffsById: Record<string, ShoppingIntentDiffSummary> = {};
  let accumulatedResultsById: Record<string, ShoppingIntentCheckResultItem> =
    {};
  const checkedSnapshotsById: Record<
    string,
    {
      readonly checkedAt: string;
      readonly prices: Readonly<Record<string, number>>;
      readonly criteriaSignature: string;
    }
  > = {};
  let checkedCount = 0;
  let totalCount = queue.length;

  for (
    let offset = 0;
    offset < queue.length;
    offset += MAX_BATCH_CHECK_SHOPPING_INTENTS
  ) {
    if (input.signal.aborted) {
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        checkedCount,
        totalCount,
        skippedPausedCount,
        diffsById: accumulatedDiffsById,
        resultsById: accumulatedResultsById,
        updatedSavedIntents: latestSavedIntents,
      };
    }

    const currentList = input.getCurrentSavedIntents
      ? input.getCurrentSavedIntents()
      : latestSavedIntents;
    const liveById = new Map<string, SavedShoppingIntent>();
    for (let i = 0; i < currentList.length; i += 1) {
      const item = currentList[i]!;
      if (isSafeRecordKey(item.id)) {
        liveById.set(item.id, item);
      }
    }

    const rawSlice = queue.slice(
      offset,
      offset + MAX_BATCH_CHECK_SHOPPING_INTENTS
    );
    const liveChunk: SavedShoppingIntent[] = [];
    for (let i = 0; i < rawSlice.length; i += 1) {
      const candidate = rawSlice[i]!;
      const liveItem = liveById.get(candidate.id);
      if (liveItem && (includePaused || liveItem.paused !== true)) {
        liveChunk.push(liveItem);
      } else {
        if (liveItem && !includePaused && liveItem.paused === true) {
          skippedPausedCount += 1;
        }
        totalCount = Math.max(checkedCount, totalCount - 1);
      }
    }
    if (liveChunk.length === 0) {
      latestSavedIntents = [...currentList];
      input.onChunkSuccess?.({
        checked: checkedCount,
        total: totalCount,
        diffsById: {},
        resultsById: {},
        updatedSavedIntents: latestSavedIntents,
      });
      continue;
    }

    const chunkExpectedSigById = new Map<string, string>();
    for (let i = 0; i < liveChunk.length; i += 1) {
      const liveItem = liveChunk[i]!;
      chunkExpectedSigById.set(
        liveItem.id,
        buildCriteriaSignature(liveItem.criteria)
      );
    }

    const outcome = await executeShoppingIntentBatchCheck({
      intents: liveChunk,
      currentSavedIntents: currentList,
      getCurrentSavedIntents: input.getCurrentSavedIntents,
      locale: input.locale,
      includePaused,
      signal: input.signal,
      fetchImpl: input.fetchImpl,
    });

    if (!outcome.ok) {
      return {
        ok: false,
        aborted: outcome.aborted,
        errorKind: outcome.errorKind,
        checkedCount,
        totalCount,
        skippedPausedCount,
        diffsById: accumulatedDiffsById,
        resultsById: accumulatedResultsById,
        updatedSavedIntents: latestSavedIntents,
      };
    }

    const chunkCheckedAt =
      typeof outcome.payload.checkedAt === 'string' &&
      outcome.payload.checkedAt.trim()
        ? outcome.payload.checkedAt
        : new Date().toISOString();
    for (const key of Object.keys(outcome.diffsById)) {
      const expectedSig = chunkExpectedSigById.get(key);
      if (
        isSafeRecordKey(key) &&
        expectedSig &&
        Object.hasOwn(outcome.diffsById, key)
      ) {
        setOwnRecordProp(checkedSnapshotsById, key, {
          checkedAt: chunkCheckedAt,
          prices: outcome.diffsById[key]!.nextPricesByProductId,
          criteriaSignature: expectedSig,
        });
      }
    }

    const postChunkList = input.getCurrentSavedIntents
      ? input.getCurrentSavedIntents()
      : outcome.updatedSavedIntents;
    const postChunkSigById = new Map<string, string>();
    for (let i = 0; i < postChunkList.length; i += 1) {
      const item = postChunkList[i]!;
      postChunkSigById.set(item.id, buildCriteriaSignature(item.criteria));
    }

    const mergedSavedIntents = outcome.updatedSavedIntents.map((item) => {
      if (
        !isSafeRecordKey(item.id) ||
        !Object.hasOwn(checkedSnapshotsById, item.id)
      ) {
        return item;
      }
      const snap = checkedSnapshotsById[item.id]!;
      const itemSig = buildCriteriaSignature(item.criteria);
      if (
        itemSig !== snap.criteriaSignature ||
        postChunkSigById.get(item.id) !== snap.criteriaSignature
      ) {
        return item;
      }
      if (item.lastCheckedAt === snap.checkedAt) {
        return item;
      }
      const itemCheckedMs = item.lastCheckedAt
        ? Date.parse(item.lastCheckedAt)
        : Number.NEGATIVE_INFINITY;
      const snapCheckedMs = Date.parse(snap.checkedAt);
      if (
        Number.isFinite(itemCheckedMs) &&
        Number.isFinite(snapCheckedMs) &&
        itemCheckedMs >= snapCheckedMs
      ) {
        return item;
      }
      return {
        ...item,
        lastCheckedAt: snap.checkedAt,
        lastSeenPricesByProductId: snap.prices,
      };
    });

    const survivingSigById = new Map<string, string>();
    for (let i = 0; i < mergedSavedIntents.length; i += 1) {
      const item = mergedSavedIntents[i]!;
      survivingSigById.set(item.id, buildCriteriaSignature(item.criteria));
    }
    const isFreshForKey = (key: string): boolean => {
      const snap = Object.hasOwn(checkedSnapshotsById, key)
        ? checkedSnapshotsById[key]
        : undefined;
      if (!snap) return false;
      return (
        survivingSigById.get(key) === snap.criteriaSignature &&
        postChunkSigById.get(key) === snap.criteriaSignature
      );
    };

    const nextDiffs = mergeSafeRecord(accumulatedDiffsById, outcome.diffsById);
    const nextResults = mergeSafeRecord(
      accumulatedResultsById,
      outcome.resultsById
    );
    const filteredDiffs: Record<string, ShoppingIntentDiffSummary> = {};
    const filteredResults: Record<string, ShoppingIntentCheckResultItem> = {};
    const chunkFilteredDiffs: Record<string, ShoppingIntentDiffSummary> = {};
    const chunkFilteredResults: Record<string, ShoppingIntentCheckResultItem> =
      {};
    for (const key of Object.keys(nextDiffs)) {
      if (isFreshForKey(key) && Object.hasOwn(nextDiffs, key)) {
        setOwnRecordProp(filteredDiffs, key, nextDiffs[key]!);
      }
    }
    for (const key of Object.keys(nextResults)) {
      if (isFreshForKey(key) && Object.hasOwn(nextResults, key)) {
        setOwnRecordProp(filteredResults, key, nextResults[key]!);
      }
    }
    for (const key of Object.keys(outcome.diffsById)) {
      if (isFreshForKey(key) && Object.hasOwn(outcome.diffsById, key)) {
        setOwnRecordProp(chunkFilteredDiffs, key, outcome.diffsById[key]!);
      }
    }
    for (const key of Object.keys(outcome.resultsById)) {
      if (isFreshForKey(key) && Object.hasOwn(outcome.resultsById, key)) {
        setOwnRecordProp(chunkFilteredResults, key, outcome.resultsById[key]!);
      }
    }

    latestSavedIntents = mergedSavedIntents;
    accumulatedDiffsById = filteredDiffs;
    accumulatedResultsById = filteredResults;
    checkedCount = Math.min(totalCount, checkedCount + liveChunk.length);

    input.onChunkSuccess?.({
      checked: checkedCount,
      total: totalCount,
      diffsById: chunkFilteredDiffs,
      resultsById: chunkFilteredResults,
      updatedSavedIntents: latestSavedIntents,
    });
  }

  return {
    ok: true,
    checkedCount,
    totalCount,
    skippedPausedCount,
    diffsById: accumulatedDiffsById,
    resultsById: accumulatedResultsById,
    updatedSavedIntents: latestSavedIntents,
  };
}

export function scheduleShoppingIntentAutoCheck(input: {
  readonly triggeredRef: { current: boolean };
  readonly sourceIntents: readonly SavedShoppingIntent[];
  readonly startCheck: (
    staleBatch: readonly SavedShoppingIntent[],
    onSettled: () => void
  ) => AbortController | null;
}): () => void {
  if (input.triggeredRef.current) {
    return () => {};
  }
  const staleBatch = selectIntentsForBackgroundCheck(input.sourceIntents, {
    forceAll: false,
  });
  input.triggeredRef.current = true;
  if (staleBatch.length === 0) {
    return () => {};
  }
  let settled = false;
  const controller = input.startCheck(staleBatch, () => {
    settled = true;
  });
  return () => {
    if (!settled) {
      controller?.abort();
      input.triggeredRef.current = false;
    }
  };
}

export function reconcileSavedIntentSingleRefresh(input: {
  readonly savedIntent: SavedShoppingIntent;
  readonly currentSavedIntents: readonly SavedShoppingIntent[];
  readonly payload: ShoppingIntentMatchPayload;
  readonly checkedAt?: string;
}): {
  readonly surviving: boolean;
  readonly staleCriteria: boolean;
  readonly diff: ShoppingIntentDiffSummary | null;
  readonly updatedSavedIntents: SavedShoppingIntent[];
} {
  const { savedIntent, currentSavedIntents, payload } = input;
  if (!isSafeRecordKey(savedIntent.id)) {
    return {
      surviving: false,
      staleCriteria: false,
      diff: null,
      updatedSavedIntents: [...currentSavedIntents],
    };
  }
  const expectedCriteriaSignature = buildCriteriaSignature(
    savedIntent.criteria
  );
  const existingCurrent = currentSavedIntents.find(
    (item) => item.id === savedIntent.id
  );
  if (
    existingCurrent &&
    buildCriteriaSignature(existingCurrent.criteria) !==
      expectedCriteriaSignature
  ) {
    return {
      surviving: false,
      staleCriteria: true,
      diff: null,
      updatedSavedIntents: [...currentSavedIntents],
    };
  }

  const latestSaved = existingCurrent ?? savedIntent;
  const checkedAt =
    typeof input.checkedAt === 'string' && input.checkedAt.trim()
      ? input.checkedAt
      : new Date().toISOString();
  const deltaResult = computeShoppingIntentDeltas({
    previousSnapshot: extractShoppingIntentSnapshot(latestSaved),
    matches: payload.matches,
    checkedAt,
  });
  const diff = buildDiffSummaryFromDeltas(deltaResult);

  const writeResult = recordShoppingIntentCheckSnapshots([
    {
      id: savedIntent.id,
      checkedAt,
      matches: payload.matches,
      expectedCriteriaSignature,
    },
  ]);

  const fallbackBaseList = writeResult.storageReadable
    ? writeResult.items
    : currentSavedIntents;
  const updatedSavedIntents = writeResult.persisted
    ? writeResult.items
    : fallbackBaseList.map((item) => {
        if (item.id !== savedIntent.id) return item;
        if (
          buildCriteriaSignature(item.criteria) !== expectedCriteriaSignature
        ) {
          return item;
        }
        return {
          ...item,
          lastCheckedAt: checkedAt,
          lastSeenPricesByProductId: diff.nextPricesByProductId,
        };
      });

  const finalItem = updatedSavedIntents.find(
    (item) => item.id === savedIntent.id
  );
  const staleCriteria = Boolean(
    finalItem &&
    buildCriteriaSignature(finalItem.criteria) !== expectedCriteriaSignature
  );
  const surviving = Boolean(finalItem && !staleCriteria);
  return {
    surviving,
    staleCriteria,
    diff: surviving ? diff : null,
    updatedSavedIntents,
  };
}

export async function promoteShoppingIntentMatchToWatchlist(input: {
  readonly match: ShoppingIntentMatchItem;
  readonly locale: 'vi' | 'en';
  readonly alreadyWatchedSlugs?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly onLocalPersisted?: (watchedSlugs: Set<string>) => void;
  readonly getAuthHeaders?: () => Promise<Record<string, string> | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly promoted: boolean;
  readonly alreadyWatched: boolean;
  readonly syncedCloud: boolean;
  readonly watchedSlugs: Set<string>;
}> {
  const { match } = input;
  const normalizedSlug = match.slug.trim().toLowerCase();
  if (!normalizedSlug) {
    return {
      promoted: false,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs: new Set(),
    };
  }

  const existingLocal = getWatchlist();
  if (
    input.alreadyWatchedSlugs?.has(normalizedSlug) ||
    existingLocal.some(
      (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
    )
  ) {
    return {
      promoted: false,
      alreadyWatched: true,
      syncedCloud: false,
      watchedSlugs: new Set(existingLocal.map((e) => e.slug.toLowerCase())),
    };
  }

  const targetPrice = computeWatchlistTargetPrice(
    match.lowestVerifiedPriceVnd,
    5,
    match.currency
  );

  upsertWatchlistItem({
    slug: match.slug,
    name: match.displayName || match.name,
    brand: match.brand,
    categoryPath: `/${match.categorySlug}`,
    thumbnail: match.imageUrl,
    priceWhenAdded: match.lowestVerifiedPriceVnd,
    targetPrice,
    currency: match.currency,
    addedAt: new Date().toISOString(),
    ...(match.buyerStars5 !== null ? { buyerRating: match.buyerStars5 } : {}),
    ...(match.reviewCount !== null ? { reviewCount: match.reviewCount } : {}),
    ...(match.expertStars5 !== null
      ? { expertScore10: Math.round(match.expertStars5 * 2 * 100) / 100 }
      : {}),
    ...(match.expertScoreOrigin
      ? { expertScoreOrigin: match.expertScoreOrigin }
      : {}),
  });

  const persistedWatchlist = getWatchlist();
  const didPersist = persistedWatchlist.some(
    (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
  );
  const watchedSlugs = new Set(
    persistedWatchlist.map((entry) => entry.slug.toLowerCase())
  );
  if (!didPersist) {
    return {
      promoted: false,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs,
    };
  }

  input.onLocalPersisted?.(watchedSlugs);

  if (isSignalAbortedSafe(input.signal)) {
    return {
      promoted: true,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs,
    };
  }

  let syncedCloud = false;
  const resolveAuthHeaders = input.getAuthHeaders ?? authorizedJsonHeaders;
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const headers = await resolveAuthHeaders();
    if (headers && !isSignalAbortedSafe(input.signal)) {
      const fetchPromise = Promise.resolve(
        doFetch('/api/v1/rate/watchlist', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            slug: match.slug,
            targetPrice,
            locale: input.locale,
          }),
          cache: 'no-store',
          redirect: 'error',
          signal: input.signal,
        })
      );
      const racedFetch = await racePromiseWithAbortSignal(
        fetchPromise,
        input.signal
      );
      if (racedFetch.aborted) {
        fetchPromise.then((lateRes) => {
          cancelUnreadResponseBody(lateRes);
        }, noopShoppingIntent);
      } else {
        const res = racedFetch.value;
        if (!isSignalAbortedSafe(input.signal)) {
          const responseMeta = inspectShoppingIntentHttpResponse(res);
          syncedCloud = responseMeta.isSuccess;
        }
        cancelUnreadResponseBody(res);
      }
    }
  } catch {
    // Local watchlist entry is already persisted; ignore optional cloud sync failure.
  }

  return {
    promoted: true,
    alreadyWatched: false,
    syncedCloud,
    watchedSlugs,
  };
}

export type ShoppingIntentHandoffAction =
  | {
      readonly mode: 'criteria';
      readonly query: string;
      readonly matchedQuery: string;
      readonly criteria: ShoppingIntentCriteria;
      readonly summaryChips: ShoppingIntentSummaryChip[];
      readonly criteriaModifiedFromQuery: boolean;
    }
  | {
      readonly mode: 'parse';
      readonly query: string;
      readonly handoffOverrides: AssistantIntentWatchHandoffParams;
    };

export function resolveShoppingIntentHandoffAction(
  handoffIntent: AssistantIntentWatchHandoffParams,
  locale: 'vi' | 'en'
): ShoppingIntentHandoffAction {
  if (
    handoffIntent.criteria &&
    hasActiveShoppingIntentCriteria(handoffIntent.criteria)
  ) {
    return {
      mode: 'criteria',
      query: handoffIntent.query,
      matchedQuery: normalizeGoalQueryText(handoffIntent.query),
      criteria: handoffIntent.criteria,
      summaryChips: buildShoppingIntentSummary(handoffIntent.criteria, locale),
      criteriaModifiedFromQuery: Boolean(handoffIntent.edited),
    };
  }
  return {
    mode: 'parse',
    query: handoffIntent.query,
    handoffOverrides: handoffIntent,
  };
}

export default function ShoppingIntentPanel({
  locale: localeProp,
  initialQuery = '',
  initialMatchedQuery,
  initialSavedIntents,
  initialCriteria = null,
  initialSummaryChips,
  initialMatchResult = null,
  initialWatchedSlugs,
  initialCompareSlugs,
  initialActiveSavedIntentId = null,
  initialIntentDiffsById,
  initialIsBatchChecking = false,
  initialBatchCheckProgress = null,
  initialEditingSavedIntentId = null,
  initialExpandedSavedIntentIds,
  initialSavedMatchesById,
  initialDrawerSortById,
  initialDrawerCompareFeedback = null,
  initialBatchSkippedPausedSummary = null,
  initialErrorKind = 'none',
  initialLastFailedAction = null,
  handoffIntent = null,
  onHandoffConsumed,
}: ShoppingIntentPanelProps) {
  const intlLocale = useLocale();
  const resolvedLocale = normalizeResolvedLocale(localeProp ?? intlLocale);
  const t = useTranslations('watchlist');
  const tStarRating = useTranslations('starRating');
  const userEmptyAriaLabel = `${resolvedLocale === 'en' ? 'User' : 'Người dùng'}: ${tStarRating('empty')}`;
  const sectionId = useId();

  const initialHandoffAction =
    !initialCriteria && !initialMatchResult && handoffIntent
      ? resolveShoppingIntentHandoffAction(handoffIntent, resolvedLocale)
      : null;
  const initialHandoffCriteriaAction =
    initialHandoffAction?.mode === 'criteria' ? initialHandoffAction : null;

  const initialEditingTarget =
    initialEditingSavedIntentId && initialSavedIntents
      ? (initialSavedIntents.find(
          (item) => item.id === initialEditingSavedIntentId
        ) ?? null)
      : null;

  const [query, setQuery] = useState<string>(
    initialQuery || handoffIntent?.query || ''
  );
  const [matchedQuery, setMatchedQuery] = useState<string>(() =>
    normalizeGoalQueryText(
      initialMatchedQuery ??
        (initialQuery || initialHandoffCriteriaAction?.matchedQuery || '')
    )
  );
  const [activeCriteria, setActiveCriteria] =
    useState<ShoppingIntentCriteria | null>(
      initialCriteria ??
        initialMatchResult?.criteria ??
        initialHandoffCriteriaAction?.criteria ??
        null
    );
  const [summaryChips, setSummaryChips] = useState<
    readonly ShoppingIntentSummaryChip[]
  >(
    initialSummaryChips ??
      initialMatchResult?.summaryChips ??
      initialHandoffCriteriaAction?.summaryChips ??
      []
  );
  const [matchResult, setMatchResult] =
    useState<ShoppingIntentMatchPayload | null>(initialMatchResult);
  const [savedIntents, setSavedIntents] = useState<
    readonly SavedShoppingIntent[]
  >(initialSavedIntents ?? []);
  const [watchedSlugs, setWatchedSlugs] = useState<ReadonlySet<string>>(
    () => new Set((initialWatchedSlugs ?? []).map((s) => s.toLowerCase()))
  );
  const [compareSlugs, setCompareSlugs] = useState<ReadonlySet<string>>(() => {
    const slugs = new Set<string>();
    for (const raw of initialCompareSlugs ?? []) {
      const clean = sanitizeTraySlug(raw);
      if (clean) slugs.add(clean);
    }
    return slugs;
  });
  const [isMatching, setIsMatching] = useState<boolean>(false);
  const [isBatchChecking, setIsBatchChecking] = useState<boolean>(
    initialIsBatchChecking
  );
  const [batchCheckProgress, setBatchCheckProgress] = useState<{
    readonly checked: number;
    readonly total: number;
  } | null>(initialBatchCheckProgress);
  const [batchSkippedPausedSummary, setBatchSkippedPausedSummary] = useState<{
    readonly checked: number;
    readonly paused: number;
  } | null>(initialBatchSkippedPausedSummary);
  const [activeSavedIntentId, setActiveSavedIntentId] = useState<string | null>(
    initialActiveSavedIntentId
  );
  const [intentDiffsById, setIntentDiffsById] = useState<
    Readonly<Record<string, ShoppingIntentDiffSummary>>
  >(() =>
    initialIntentDiffsById ? mergeSafeRecord({}, initialIntentDiffsById) : {}
  );
  const [savedMatchesById, setSavedMatchesById] = useState<
    Readonly<Record<string, readonly ShoppingIntentMatchItem[]>>
  >(() =>
    initialSavedMatchesById ? mergeSafeRecord({}, initialSavedMatchesById) : {}
  );
  const [drawerSortById, setDrawerSortById] = useState<
    Readonly<Record<string, ShoppingIntentDrawerSortMode>>
  >(() => {
    if (!initialDrawerSortById) return {};
    const normalized: Record<string, ShoppingIntentDrawerSortMode> = {};
    for (const key of Object.keys(initialDrawerSortById)) {
      if (isSafeRecordKey(key) && Object.hasOwn(initialDrawerSortById, key)) {
        setOwnRecordProp(
          normalized,
          key,
          normalizeDrawerSortMode(initialDrawerSortById[key])
        );
      }
    }
    return normalized;
  });
  const [drawerCompareFeedback, setDrawerCompareFeedback] =
    useState<ShoppingIntentDrawerCompareFeedback | null>(
      initialDrawerCompareFeedback
    );
  const [expandedSavedIntentIds, setExpandedSavedIntentIds] = useState<
    ReadonlySet<string>
  >(() => new Set(initialExpandedSavedIntentIds ?? []));
  const [loadingDrawerById, setLoadingDrawerById] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [drawerErrorById, setDrawerErrorById] = useState<
    Readonly<Record<string, IntentErrorKind>>
  >({});
  const [editingSavedIntentId, setEditingSavedIntentId] = useState<
    string | null
  >(initialEditingTarget?.id ?? null);
  const [editQuery, setEditQuery] = useState<string>(
    initialEditingTarget?.query ?? ''
  );
  const [editCriteria, setEditCriteria] =
    useState<ShoppingIntentCriteria | null>(
      initialEditingTarget?.criteria ?? null
    );
  const [editCriteriaTouched, setEditCriteriaTouched] =
    useState<boolean>(false);
  const [editErrorKind, setEditErrorKind] = useState<IntentErrorKind>('none');
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);
  const [errorKind, setErrorKind] = useState<IntentErrorKind>(initialErrorKind);
  const [lastFailedAction, setLastFailedAction] =
    useState<ShoppingIntentRetryAction | null>(initialLastFailedAction);
  const [savedFeedback, setSavedFeedback] = useState<boolean>(false);
  const [handoffNotice, setHandoffNotice] = useState<boolean>(
    Boolean(handoffIntent)
  );
  const [criteriaModifiedFromQuery, setCriteriaModifiedFromQuery] =
    useState<boolean>(
      initialHandoffCriteriaAction?.criteriaModifiedFromQuery ?? false
    );
  const [hydratedNowMs, setHydratedNowMs] = useState<number | null>(null);

  useEffect(() => {
    setHydratedNowMs(Date.now());
  }, []);

  const abortRef = useRef<AbortController | null>(null);
  const consumedHandoffSigRef = useRef<string | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const editAbortRef = useRef<AbortController | null>(null);
  const drawerAbortControllersRef = useRef<Map<string, AbortController>>(
    new Map()
  );
  const promoAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const batchResultsByIdRef = useRef<
    Record<
      string,
      {
        readonly item: ShoppingIntentCheckResultItem;
        readonly cachedAtMs: number;
      }
    >
  >({});
  const savedIntentsRef = useRef<readonly SavedShoppingIntent[]>(savedIntents);
  savedIntentsRef.current = savedIntents;
  const isBatchCheckingRef = useRef<boolean>(initialIsBatchChecking);
  isBatchCheckingRef.current = isBatchChecking;
  const autoRefreshCountRef = useRef<number>(0);
  const activeSavedIntentIdRef = useRef<string | null>(
    initialActiveSavedIntentId
  );
  activeSavedIntentIdRef.current = activeSavedIntentId;
  const isMatchingRef = useRef<boolean>(false);
  isMatchingRef.current = isMatching;
  const lastFailedRetryPayloadRef = useRef<ShoppingIntentRetryPayload | null>(
    null
  );
  const goalInputRef = useRef<HTMLInputElement | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const compareFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  useEffect(() => {
    const promoSet = promoAbortControllersRef.current;
    const drawerMap = drawerAbortControllersRef.current;
    return () => {
      abortRef.current?.abort();
      batchAbortRef.current?.abort();
      editAbortRef.current?.abort();
      for (const ctrl of drawerMap.values()) {
        ctrl.abort();
      }
      drawerMap.clear();
      for (const ctrl of promoSet) {
        ctrl.abort();
      }
      promoSet.clear();
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
      if (compareFeedbackTimerRef.current !== null) {
        clearTimeout(compareFeedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialSavedIntents !== undefined) return;
    const loaded = getSavedShoppingIntents();
    savedIntentsRef.current = loaded;
    setSavedIntents(loaded);
    return subscribeShoppingIntents(() => {
      const updated = getSavedShoppingIntents();
      savedIntentsRef.current = updated;
      setSavedIntents(updated);
    });
  }, [initialSavedIntents]);

  useEffect(() => {
    if (initialWatchedSlugs !== undefined) return;
    const syncWatched = () => {
      setWatchedSlugs(
        new Set(getWatchlist().map((item) => item.slug.toLowerCase()))
      );
    };
    syncWatched();
    return subscribeWatchlist(syncWatched);
  }, [initialWatchedSlugs]);

  useEffect(() => {
    if (initialCompareSlugs !== undefined) return;
    const syncCompare = () => {
      setCompareSlugs(readCompareSlugSet(getCompareTray()));
    };
    syncCompare();
    try {
      return subscribeCompareTray(syncCompare);
    } catch {
      return undefined;
    }
  }, [initialCompareSlugs]);

  const startBatchCheck = useCallback(
    (
      intentsToCheck: readonly SavedShoppingIntent[],
      options?: {
        readonly manual?: boolean;
        readonly pausedCount?: number;
        readonly onSettled?: () => void;
      }
    ): AbortController | null => {
      if (intentsToCheck.length === 0) return null;
      if (!options?.manual && isBatchCheckingRef.current) return null;
      batchAbortRef.current?.abort();
      const controller = new AbortController();
      batchAbortRef.current = controller;
      isBatchCheckingRef.current = true;
      setIsBatchChecking(true);
      setBatchCheckProgress({
        checked: 0,
        total: intentsToCheck.length,
      });
      if (options?.manual) {
        setErrorKind('none');
        setLastFailedAction(null);
        lastFailedRetryPayloadRef.current = null;
        setBatchSkippedPausedSummary(null);
      }

      void (async () => {
        try {
          const outcome = await executeShoppingIntentMultiBatchCheck({
            intents: intentsToCheck,
            getCurrentSavedIntents: () => savedIntentsRef.current,
            locale: resolvedLocale,
            signal: controller.signal,
            onChunkSuccess: (progress) => {
              if (
                batchAbortRef.current !== controller ||
                controller.signal.aborted
              ) {
                return;
              }
              setBatchCheckProgress({
                checked: progress.checked,
                total: progress.total,
              });
              const nowMs = Date.now();
              const latestSigById = new Map<string, string>();
              for (let i = 0; i < progress.updatedSavedIntents.length; i += 1) {
                const entry = progress.updatedSavedIntents[i]!;
                latestSigById.set(
                  entry.id,
                  buildCriteriaSignature(entry.criteria)
                );
              }
              const stampedResults: Record<
                string,
                {
                  readonly item: ShoppingIntentCheckResultItem;
                  readonly cachedAtMs: number;
                }
              > = {};
              const matchesPatch: Record<
                string,
                readonly ShoppingIntentMatchItem[]
              > = {};
              const freshDiffsPatch: Record<string, ShoppingIntentDiffSummary> =
                {};
              for (const key of Object.keys(progress.resultsById)) {
                if (Object.hasOwn(progress.resultsById, key)) {
                  const resItem = progress.resultsById[key]!;
                  if (
                    latestSigById.get(key) !==
                    buildCriteriaSignature(resItem.criteria)
                  ) {
                    continue;
                  }
                  setOwnRecordProp(stampedResults, key, {
                    item: resItem,
                    cachedAtMs: nowMs,
                  });
                  setOwnRecordProp(matchesPatch, key, resItem.matches);
                  if (Object.hasOwn(progress.diffsById, key)) {
                    setOwnRecordProp(
                      freshDiffsPatch,
                      key,
                      progress.diffsById[key]!
                    );
                  }
                }
              }
              batchResultsByIdRef.current = mergeSafeRecord(
                batchResultsByIdRef.current,
                stampedResults
              );
              setSavedMatchesById((prev) =>
                mergeSafeRecord(prev, matchesPatch)
              );
              setIntentDiffsById((prev) =>
                mergeSafeRecord(prev, freshDiffsPatch)
              );
              savedIntentsRef.current = progress.updatedSavedIntents;
              setSavedIntents(progress.updatedSavedIntents);

              const currentActiveId = activeSavedIntentIdRef.current;
              if (
                currentActiveId &&
                !isMatchingRef.current &&
                isSafeRecordKey(currentActiveId) &&
                Object.hasOwn(stampedResults, currentActiveId)
              ) {
                const fresh = stampedResults[currentActiveId]!.item;
                setActiveCriteria(fresh.criteria);
                setSummaryChips(fresh.summaryChips);
                setMatchResult({
                  locale: resolvedLocale,
                  criteria: fresh.criteria,
                  summaryChips: fresh.summaryChips,
                  totalCandidatesScanned: fresh.totalCandidatesScanned,
                  count: fresh.count,
                  matches: fresh.matches,
                  freshness: fresh.freshness,
                });
              }
            },
          });
          if (
            batchAbortRef.current !== controller ||
            controller.signal.aborted
          ) {
            return;
          }
          if (!outcome.ok && !outcome.aborted && options?.manual) {
            setErrorKind(outcome.errorKind);
            const nextAction = resolveNextRetryActionForError(
              outcome.errorKind,
              'check_all'
            );
            setLastFailedAction(nextAction);
            lastFailedRetryPayloadRef.current =
              nextAction === 'check_all' ? { kind: 'check_all' } : null;
          } else if (outcome.ok && options?.manual) {
            const totalPausedSkipped =
              (options.pausedCount ?? 0) + outcome.skippedPausedCount;
            if (totalPausedSkipped > 0) {
              setBatchSkippedPausedSummary({
                checked: outcome.checkedCount,
                paused: totalPausedSkipped,
              });
            }
          }
        } finally {
          if (
            !controller.signal.aborted ||
            batchAbortRef.current !== controller
          ) {
            options?.onSettled?.();
          }
          if (batchAbortRef.current === controller) {
            isBatchCheckingRef.current = false;
            setIsBatchChecking(false);
            setBatchCheckProgress(null);
          }
        }
      })();

      return controller;
    },
    [resolvedLocale]
  );

  useEffect(() => {
    let autoAbortController: AbortController | null = null;
    const controller = createShoppingIntentVisibilityRefreshController({
      getSourceIntents: () =>
        initialSavedIntents !== undefined
          ? savedIntentsRef.current
          : getSavedShoppingIntents(),
      getIsInFlight: () => isBatchCheckingRef.current,
      getIsVisible: () =>
        typeof document === 'undefined' ||
        document.visibilityState !== 'hidden',
      staleAfterMs: SHOPPING_INTENT_STALE_REFRESH_MS,
      maxAutoRefreshesPerSession: MAX_AUTO_REFRESHES_PER_SESSION,
      sessionRefreshCountRef: autoRefreshCountRef,
      startCheck: (staleBatch, onSettled) => {
        const started = startBatchCheck(staleBatch, {
          manual: false,
          onSettled: () => {
            if (autoAbortController === started) {
              autoAbortController = null;
            }
            onSettled();
          },
        });
        autoAbortController = started;
        return started;
      },
    });

    controller.maybeTrigger('mount');

    const handleVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        setHydratedNowMs(Date.now());
        controller.maybeTrigger('visibility');
      }
    };
    const handleWindowFocus = () => {
      setHydratedNowMs(Date.now());
      controller.maybeTrigger('focus');
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange
        );
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
      }
      const abortedController = autoAbortController;
      autoAbortController = null;
      controller.dispose();
      if (abortedController && batchAbortRef.current === abortedController) {
        isBatchCheckingRef.current = false;
      }
    };
  }, [initialSavedIntents, startBatchCheck]);

  const examplePresets = useMemo(
    () => [t('intentExample1'), t('intentExample2'), t('intentExample3')],
    [t]
  );

  const executeMatchRequest = useCallback(
    async (
      criteriaToMatch: ShoppingIntentCriteria,
      controller: AbortController,
      savedIntent?: SavedShoppingIntent,
      retryPayload?: ShoppingIntentRetryPayload
    ) => {
      const outcome = await fetchShoppingIntentMatch({
        criteria: criteriaToMatch,
        locale: resolvedLocale,
        signal: controller.signal,
      });
      if (abortRef.current !== controller || controller.signal.aborted) {
        return;
      }
      if (!outcome.ok) {
        if (!outcome.aborted) {
          setErrorKind(outcome.errorKind);
          const nextAction = retryPayload
            ? resolveNextRetryActionForError(
                outcome.errorKind,
                retryPayload.kind
              )
            : null;
          setLastFailedAction(nextAction);
          lastFailedRetryPayloadRef.current =
            nextAction && retryPayload ? retryPayload : null;
        }
        return;
      }

      if (savedIntent && isSafeRecordKey(savedIntent.id)) {
        const reconciled = reconcileSavedIntentSingleRefresh({
          savedIntent,
          currentSavedIntents: savedIntentsRef.current,
          payload: outcome.data,
        });
        if (reconciled.staleCriteria) {
          return;
        }
        setActiveCriteria(outcome.data.criteria);
        setSummaryChips(outcome.data.summaryChips);
        setMatchResult(outcome.data);
        setErrorKind('none');
        setLastFailedAction(null);
        lastFailedRetryPayloadRef.current = null;
        savedIntentsRef.current = reconciled.updatedSavedIntents;
        setSavedIntents(reconciled.updatedSavedIntents);
        batchResultsByIdRef.current = omitSafeRecordKey(
          batchResultsByIdRef.current,
          savedIntent.id
        );
        if (reconciled.surviving && reconciled.diff) {
          const freshDiff = reconciled.diff;
          setIntentDiffsById((prev) => {
            const patch: Record<string, ShoppingIntentDiffSummary> = {};
            setOwnRecordProp(patch, savedIntent.id, freshDiff);
            return mergeSafeRecord(prev, patch);
          });
          setSavedMatchesById((prev) => {
            const patch: Record<string, readonly ShoppingIntentMatchItem[]> =
              {};
            setOwnRecordProp(patch, savedIntent.id, outcome.data.matches);
            return mergeSafeRecord(prev, patch);
          });
        } else {
          setIntentDiffsById((prev) => omitSafeRecordKey(prev, savedIntent.id));
          setSavedMatchesById((prev) =>
            omitSafeRecordKey(prev, savedIntent.id)
          );
        }
        return;
      }

      setActiveCriteria(outcome.data.criteria);
      setSummaryChips(outcome.data.summaryChips);
      setMatchResult(outcome.data);
      setErrorKind('none');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;
    },
    [resolvedLocale]
  );

  const runMatchForCriteria = useCallback(
    async (
      nextCriteria: ShoppingIntentCriteria,
      options?: {
        readonly fromSaved?: boolean;
        readonly savedIntent?: SavedShoppingIntent;
        readonly criteriaModified?: boolean;
      }
    ) => {
      abortRef.current?.abort();
      setSavedFeedback(false);
      setCriteriaModifiedFromQuery(
        options?.criteriaModified ?? !options?.fromSaved
      );
      const targetSavedIntent = options?.fromSaved
        ? options.savedIntent
        : undefined;
      setActiveSavedIntentId(targetSavedIntent?.id ?? null);

      if (!hasActiveShoppingIntentCriteria(nextCriteria)) {
        isMatchingRef.current = false;
        setActiveCriteria(null);
        setSummaryChips([]);
        setMatchResult(null);
        setMatchedQuery('');
        setIsMatching(false);
        setErrorKind('none');
        setLastFailedAction(null);
        lastFailedRetryPayloadRef.current = null;
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      isMatchingRef.current = true;
      setActiveCriteria(nextCriteria);
      setSummaryChips(buildShoppingIntentSummary(nextCriteria, resolvedLocale));
      setMatchResult(null);
      setIsMatching(true);
      setErrorKind('none');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;

      const retryPayload: ShoppingIntentRetryPayload = {
        kind: 'match_criteria',
        criteria: nextCriteria,
        fromSaved: options?.fromSaved,
        savedIntent: options?.savedIntent,
        criteriaModified: options?.criteriaModified,
      };

      try {
        await executeMatchRequest(
          nextCriteria,
          controller,
          targetSavedIntent,
          retryPayload
        );
      } catch (err) {
        if (
          abortRef.current !== controller ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        setErrorKind('generic');
        setLastFailedAction('match_criteria');
        lastFailedRetryPayloadRef.current = retryPayload;
      } finally {
        if (abortRef.current === controller) {
          isMatchingRef.current = false;
          setIsMatching(false);
        }
      }
    },
    [executeMatchRequest, resolvedLocale]
  );

  const runParseAndMatch = useCallback(
    async (
      rawGoal: string,
      handoffOverrides?: AssistantIntentWatchHandoffParams | null
    ) => {
      const trimmed = rawGoal
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_SHOPPING_INTENT_QUERY_LENGTH);
      if (!trimmed) {
        setErrorKind('invalid');
        setLastFailedAction(null);
        lastFailedRetryPayloadRef.current = null;
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      isMatchingRef.current = true;
      setSavedFeedback(false);
      setCriteriaModifiedFromQuery(false);
      setActiveSavedIntentId(null);
      setSummaryChips([]);
      setMatchResult(null);
      setIsMatching(true);
      setErrorKind('none');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;

      const parseRetryPayload: ShoppingIntentRetryPayload = {
        kind: 'parse_and_match',
        query: trimmed,
        handoffOverrides,
      };
      let activeRetryPayload: ShoppingIntentRetryPayload = parseRetryPayload;

      try {
        const parseOutcome = await fetchShoppingIntentParse({
          query: trimmed,
          locale: resolvedLocale,
          signal: controller.signal,
        });
        if (abortRef.current !== controller || controller.signal.aborted) {
          return;
        }
        if (!parseOutcome.ok) {
          if (!parseOutcome.aborted) {
            setErrorKind(parseOutcome.errorKind);
            const nextAction = resolveNextRetryActionForError(
              parseOutcome.errorKind,
              'parse_and_match'
            );
            setLastFailedAction(nextAction);
            lastFailedRetryPayloadRef.current = nextAction
              ? parseRetryPayload
              : null;
          }
          return;
        }

        const overridden = applyWatchlistIntentHandoffOverrides(
          parseOutcome.data.criteria,
          handoffOverrides
        );
        const nextCriteria = overridden.criteria;
        if (!hasActiveShoppingIntentCriteria(nextCriteria)) {
          setActiveCriteria(null);
          setSummaryChips([]);
          setMatchResult(null);
          setMatchedQuery('');
          setErrorKind('invalid');
          setLastFailedAction(null);
          lastFailedRetryPayloadRef.current = null;
          return;
        }

        setMatchedQuery(trimmed);
        setActiveCriteria(nextCriteria);
        if (overridden.modified) {
          setCriteriaModifiedFromQuery(true);
          setSummaryChips(
            buildShoppingIntentSummary(nextCriteria, resolvedLocale)
          );
        } else {
          setSummaryChips(parseOutcome.data.summaryChips);
        }

        activeRetryPayload = {
          kind: 'match_criteria',
          criteria: nextCriteria,
          criteriaModified: overridden.modified,
        };
        await executeMatchRequest(
          nextCriteria,
          controller,
          undefined,
          activeRetryPayload
        );
      } catch (err) {
        if (
          abortRef.current !== controller ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        setErrorKind('generic');
        setLastFailedAction(activeRetryPayload.kind);
        lastFailedRetryPayloadRef.current = activeRetryPayload;
      } finally {
        if (abortRef.current === controller) {
          isMatchingRef.current = false;
          setIsMatching(false);
        }
      }
    },
    [executeMatchRequest, resolvedLocale]
  );

  useEffect(() => {
    if (!handoffIntent) {
      consumedHandoffSigRef.current = null;
      return;
    }
    const sig = JSON.stringify([
      handoffIntent.query,
      Boolean(handoffIntent.edited),
      handoffIntent.criteria ?? null,
      handoffIntent.maxPriceVnd ?? null,
      handoffIntent.trustedMerchantsOnly ?? null,
      handoffIntent.genuineDealsOnly ?? null,
    ]);
    if (consumedHandoffSigRef.current === sig) {
      return;
    }
    consumedHandoffSigRef.current = sig;
    const action = resolveShoppingIntentHandoffAction(
      handoffIntent,
      resolvedLocale
    );
    setQuery(action.query);
    setHandoffNotice(true);
    if (action.mode === 'criteria') {
      setMatchedQuery(action.matchedQuery);
      setSummaryChips(action.summaryChips);
      setCriteriaModifiedFromQuery(action.criteriaModifiedFromQuery);
      void runMatchForCriteria(action.criteria, {
        criteriaModified: action.criteriaModifiedFromQuery,
      });
    } else {
      void runParseAndMatch(action.query, action.handoffOverrides);
    }
    onHandoffConsumed?.();
  }, [
    handoffIntent,
    onHandoffConsumed,
    resolvedLocale,
    runMatchForCriteria,
    runParseAndMatch,
  ]);

  const handleSubmitForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setHandoffNotice(false);
    void runParseAndMatch(query);
  };

  const handleSelectExample = (preset: string) => {
    setHandoffNotice(false);
    setQuery(preset);
    void runParseAndMatch(preset);
  };

  const handleClearAll = () => {
    abortRef.current?.abort();
    isMatchingRef.current = false;
    setQuery('');
    setMatchedQuery('');
    setActiveCriteria(null);
    setActiveSavedIntentId(null);
    setSummaryChips([]);
    setMatchResult(null);
    setIsMatching(false);
    setErrorKind('none');
    setLastFailedAction(null);
    lastFailedRetryPayloadRef.current = null;
    setSavedFeedback(false);
    setHandoffNotice(false);
    setCriteriaModifiedFromQuery(false);
  };

  const normalizedDraftQuery = normalizeGoalQueryText(query);
  const hasUnparsedQueryDraft = normalizedDraftQuery !== matchedQuery;

  const handleSaveIntent = () => {
    if (
      isMatching ||
      hasUnparsedQueryDraft ||
      errorKind !== 'none' ||
      matchResult === null ||
      !activeCriteria ||
      !hasActiveShoppingIntentCriteria(activeCriteria)
    ) {
      return;
    }
    const fallbackLabel = summaryChips.map((chip) => chip.label).join(', ');
    const preferredLabel =
      criteriaModifiedFromQuery && fallbackLabel
        ? fallbackLabel
        : matchedQuery || fallbackLabel;
    const effectiveQuery = preferredLabel.slice(
      0,
      MAX_SHOPPING_INTENT_QUERY_LENGTH
    );
    if (!effectiveQuery) return;

    const writeResult = saveShoppingIntent({
      query: effectiveQuery,
      criteria: activeCriteria,
      lastCheckedAt: new Date().toISOString(),
      lastSeenPricesByProductId: buildShoppingIntentPricesSnapshot(
        matchResult.matches
      ),
    });
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setSavedFeedback(false);
      setErrorKind('generic');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;
      return;
    }
    const savedId = writeResult.items[0]?.id ?? null;
    setActiveSavedIntentId(savedId);
    if (savedId && isSafeRecordKey(savedId)) {
      setIntentDiffsById((prev) => omitSafeRecordKey(prev, savedId));
      setSavedMatchesById((prev) => {
        const patch: Record<string, readonly ShoppingIntentMatchItem[]> = {};
        setOwnRecordProp(patch, savedId, matchResult.matches);
        return mergeSafeRecord(prev, patch);
      });
    }

    if (criteriaModifiedFromQuery) {
      setQuery(effectiveQuery);
      setMatchedQuery(normalizeGoalQueryText(effectiveQuery));
      setCriteriaModifiedFromQuery(false);
    }

    setErrorKind('none');
    setLastFailedAction(null);
    lastFailedRetryPayloadRef.current = null;
    setHandoffNotice(false);
    setSavedFeedback(true);
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setSavedFeedback(false);
    }, 2500);
  };

  const handleCheckAllSaved = () => {
    if (isBatchChecking || savedIntents.length === 0) return;
    const activeIntents = selectAllIntentsForManualCheck(savedIntents);
    const pausedCount = countPausedShoppingIntents(savedIntents);
    if (activeIntents.length > 0) {
      startBatchCheck(activeIntents, { manual: true, pausedCount });
    }
  };

  const handleCancelBatchCheck = () => {
    const activeController = batchAbortRef.current;
    if (!activeController) return;
    batchAbortRef.current = null;
    activeController.abort();
    isBatchCheckingRef.current = false;
    setIsBatchChecking(false);
    setBatchCheckProgress(null);
  };

  const handleRetryFailedAction = () => {
    const isBusy =
      isMatchingRef.current ||
      isBatchCheckingRef.current ||
      isMatching ||
      isBatchChecking;
    const payload = lastFailedRetryPayloadRef.current;
    const dispatched = dispatchShoppingIntentRetryAction({
      errorKind,
      lastFailedAction,
      isBusy,
      handlers: {
        onParseAndMatch: () => {
          if (payload?.kind === 'parse_and_match') {
            setQuery(payload.query);
            void runParseAndMatch(payload.query, payload.handoffOverrides);
          }
        },
        onMatchCriteria: () => {
          if (payload?.kind === 'match_criteria') {
            const target = resolveMatchCriteriaRetryTarget({
              criteria: payload.criteria,
              fromSaved: payload.fromSaved,
              savedIntent: payload.savedIntent,
              criteriaModified: payload.criteriaModified,
              currentSavedIntents: savedIntentsRef.current,
            });
            void runMatchForCriteria(target.criteria, target.options);
          }
        },
        onCheckAll: () => {
          handleCheckAllSaved();
        },
      },
    });
    if (dispatched) {
      goalInputRef.current?.focus({ preventScroll: true });
    }
  };

  const handleToggleSavedAlerts = (item: SavedShoppingIntent) => {
    const nextEnabled = item.alertsEnabled === false;
    const writeResult = setShoppingIntentAlertsEnabled(item.id, nextEnabled);
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setErrorKind('generic');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;
    }
  };

  const handleToggleSavedPaused = (item: SavedShoppingIntent) => {
    const nextPaused = item.paused !== true;
    const writeResult = setShoppingIntentPaused(item.id, nextPaused);
    if (!writeResult.persisted) {
      setErrorKind('generic');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;
      return;
    }
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    setBatchSkippedPausedSummary(null);
  };

  const fetchMatchesForSavedCard = useCallback(
    async (savedItem: SavedShoppingIntent) => {
      if (!isSafeRecordKey(savedItem.id)) return;
      const drawerMap = drawerAbortControllersRef.current;
      drawerMap.get(savedItem.id)?.abort();
      const controller = new AbortController();
      drawerMap.set(savedItem.id, controller);

      setLoadingDrawerById((prev) => {
        const patch: Record<string, boolean> = {};
        setOwnRecordProp(patch, savedItem.id, true);
        return mergeSafeRecord(prev, patch);
      });
      setDrawerErrorById((prev) => omitSafeRecordKey(prev, savedItem.id));

      try {
        const outcome = await fetchShoppingIntentMatch({
          criteria: savedItem.criteria,
          locale: resolvedLocale,
          signal: controller.signal,
        });
        if (
          drawerMap.get(savedItem.id) !== controller ||
          controller.signal.aborted
        ) {
          return;
        }
        if (!outcome.ok) {
          if (!outcome.aborted) {
            setDrawerErrorById((prev) => {
              const patch: Record<string, IntentErrorKind> = {};
              setOwnRecordProp(patch, savedItem.id, outcome.errorKind);
              return mergeSafeRecord(prev, patch);
            });
          }
          return;
        }

        const reconciled = reconcileSavedIntentSingleRefresh({
          savedIntent: savedItem,
          currentSavedIntents: savedIntentsRef.current,
          payload: outcome.data,
        });
        if (reconciled.staleCriteria) {
          return;
        }
        savedIntentsRef.current = reconciled.updatedSavedIntents;
        setSavedIntents(reconciled.updatedSavedIntents);
        batchResultsByIdRef.current = omitSafeRecordKey(
          batchResultsByIdRef.current,
          savedItem.id
        );

        if (reconciled.surviving) {
          setSavedMatchesById((prev) => {
            const patch: Record<string, readonly ShoppingIntentMatchItem[]> =
              {};
            setOwnRecordProp(patch, savedItem.id, outcome.data.matches);
            return mergeSafeRecord(prev, patch);
          });
          if (reconciled.diff) {
            const freshDiff = reconciled.diff;
            setIntentDiffsById((prev) => {
              const patch: Record<string, ShoppingIntentDiffSummary> = {};
              setOwnRecordProp(patch, savedItem.id, freshDiff);
              return mergeSafeRecord(prev, patch);
            });
          }
          if (
            activeSavedIntentIdRef.current === savedItem.id &&
            !isMatchingRef.current
          ) {
            setActiveCriteria(outcome.data.criteria);
            setSummaryChips(outcome.data.summaryChips);
            setMatchResult(outcome.data);
            setErrorKind('none');
            setLastFailedAction(null);
            lastFailedRetryPayloadRef.current = null;
          }
        } else {
          setSavedMatchesById((prev) => omitSafeRecordKey(prev, savedItem.id));
          setIntentDiffsById((prev) => omitSafeRecordKey(prev, savedItem.id));
        }
      } finally {
        if (drawerMap.get(savedItem.id) === controller) {
          drawerMap.delete(savedItem.id);
          setLoadingDrawerById((prev) => omitSafeRecordKey(prev, savedItem.id));
        }
      }
    },
    [resolvedLocale]
  );

  const handleToggleExpandSaved = (item: SavedShoppingIntent) => {
    if (!isSafeRecordKey(item.id)) return;
    const isCurrentlyExpanded = expandedSavedIntentIds.has(item.id);
    if (isCurrentlyExpanded) {
      drawerAbortControllersRef.current.get(item.id)?.abort();
      drawerAbortControllersRef.current.delete(item.id);
      setLoadingDrawerById((prev) => omitSafeRecordKey(prev, item.id));
      setExpandedSavedIntentIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      return;
    }

    setExpandedSavedIntentIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });

    if (Object.hasOwn(savedMatchesById, item.id)) {
      return;
    }

    if (Object.hasOwn(batchResultsByIdRef.current, item.id)) {
      const cachedEntry = batchResultsByIdRef.current[item.id]!;
      if (
        Date.now() - cachedEntry.cachedAtMs <
        SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS
      ) {
        setSavedMatchesById((prev) => {
          const patch: Record<string, readonly ShoppingIntentMatchItem[]> = {};
          setOwnRecordProp(patch, item.id, cachedEntry.item.matches);
          return mergeSafeRecord(prev, patch);
        });
        return;
      }
    }

    void fetchMatchesForSavedCard(item);
  };

  const handleCancelInlineEdit = () => {
    editAbortRef.current?.abort();
    editAbortRef.current = null;
    setEditingSavedIntentId(null);
    setEditQuery('');
    setEditCriteria(null);
    setEditCriteriaTouched(false);
    setEditErrorKind('none');
    setIsSavingEdit(false);
  };

  const handleStartEditSaved = (item: SavedShoppingIntent) => {
    if (editingSavedIntentId === item.id) {
      handleCancelInlineEdit();
      return;
    }
    editAbortRef.current?.abort();
    editAbortRef.current = null;
    setEditingSavedIntentId(item.id);
    setEditQuery(item.query);
    setEditCriteria(item.criteria);
    setEditCriteriaTouched(false);
    setEditErrorKind('none');
    setIsSavingEdit(false);
  };

  const handleSaveInlineEdit = async (
    event: React.FormEvent<HTMLFormElement>,
    item: SavedShoppingIntent
  ) => {
    event.preventDefault();
    if (isSavingEdit || !editCriteria) return;
    const normalizedQuery = normalizeGoalQueryText(editQuery);
    if (!normalizedQuery) {
      setEditErrorKind('invalid');
      return;
    }

    editAbortRef.current?.abort();
    const controller = new AbortController();
    editAbortRef.current = controller;
    setIsSavingEdit(true);
    setEditErrorKind('none');

    try {
      const queryChanged =
        normalizedQuery !== normalizeGoalQueryText(item.query);
      let finalCriteria: ShoppingIntentCriteria = editCriteria;

      if (queryChanged) {
        const parseOutcome = await fetchShoppingIntentParse({
          query: normalizedQuery,
          locale: resolvedLocale,
          signal: controller.signal,
        });
        if (editAbortRef.current !== controller || controller.signal.aborted) {
          return;
        }
        if (!parseOutcome.ok) {
          if (!parseOutcome.aborted) {
            setEditErrorKind(parseOutcome.errorKind);
          }
          return;
        }
        finalCriteria = mergeInlineEditCriteria({
          original: item.criteria,
          edited: editCriteria,
          parsedFromQuery: parseOutcome.data.criteria,
          queryChanged: true,
          criteriaTouched: editCriteriaTouched,
        });
      }

      if (!hasActiveShoppingIntentCriteria(finalCriteria)) {
        setEditErrorKind('invalid');
        return;
      }

      const writeResult = updateSavedShoppingIntent({
        id: item.id,
        query: normalizedQuery,
        criteria: finalCriteria,
      });
      if (!writeResult.persisted || !writeResult.updatedItem) {
        setEditErrorKind('generic');
        return;
      }

      const updatedItem = writeResult.updatedItem;
      savedIntentsRef.current = writeResult.items;
      setSavedIntents(writeResult.items);

      if (isSafeRecordKey(updatedItem.id)) {
        batchResultsByIdRef.current = omitSafeRecordKey(
          batchResultsByIdRef.current,
          updatedItem.id
        );
        setSavedMatchesById((prev) => omitSafeRecordKey(prev, updatedItem.id));
        setIntentDiffsById((prev) => omitSafeRecordKey(prev, updatedItem.id));
      }

      const nextActivePanel = reconcileActivePanelStateOnInlineEdit({
        activeSavedIntentId: activeSavedIntentIdRef.current,
        updatedItem,
        locale: resolvedLocale,
        current: {
          query,
          matchedQuery,
          criteriaModifiedFromQuery,
          activeCriteria,
          summaryChips,
          matchResult,
          errorKind,
        },
      });
      if (nextActivePanel.matchedActiveIntent) {
        abortRef.current?.abort();
        isMatchingRef.current = false;
        setIsMatching(false);
        setSavedFeedback(false);
        setQuery(nextActivePanel.query);
        setMatchedQuery(nextActivePanel.matchedQuery);
        setCriteriaModifiedFromQuery(nextActivePanel.criteriaModifiedFromQuery);
        setActiveCriteria(nextActivePanel.activeCriteria);
        setSummaryChips(nextActivePanel.summaryChips);
        setMatchResult(nextActivePanel.matchResult);
        setErrorKind(nextActivePanel.errorKind);
        if (nextActivePanel.errorKind === 'none') {
          setLastFailedAction(null);
          lastFailedRetryPayloadRef.current = null;
        }
      }

      setEditingSavedIntentId(null);
      setEditQuery('');
      setEditCriteria(null);
      setEditCriteriaTouched(false);
      setEditErrorKind('none');
      setExpandedSavedIntentIds((prev) => {
        const next = new Set(prev);
        next.add(updatedItem.id);
        return next;
      });
      void fetchMatchesForSavedCard(updatedItem);
    } finally {
      if (editAbortRef.current === controller) {
        editAbortRef.current = null;
        setIsSavingEdit(false);
      }
    }
  };

  const handleRefreshSaved = (item: SavedShoppingIntent) => {
    setQuery(item.query);
    setMatchedQuery(normalizeGoalQueryText(item.query));
    if (
      activeSavedIntentId !== item.id &&
      isSafeRecordKey(item.id) &&
      Object.hasOwn(batchResultsByIdRef.current, item.id)
    ) {
      const cachedEntry = batchResultsByIdRef.current[item.id]!;
      if (
        Date.now() - cachedEntry.cachedAtMs <
        SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS
      ) {
        abortRef.current?.abort();
        const cached = cachedEntry.item;
        setActiveSavedIntentId(item.id);
        setActiveCriteria(cached.criteria);
        setSummaryChips(cached.summaryChips);
        setMatchResult({
          locale: resolvedLocale,
          criteria: cached.criteria,
          summaryChips: cached.summaryChips,
          totalCandidatesScanned: cached.totalCandidatesScanned,
          count: cached.count,
          matches: cached.matches,
          freshness: cached.freshness,
        });
        setIsMatching(false);
        isMatchingRef.current = false;
        setCriteriaModifiedFromQuery(false);
        setErrorKind('none');
        setLastFailedAction(null);
        lastFailedRetryPayloadRef.current = null;
        return;
      }
    }
    void runMatchForCriteria(item.criteria, {
      fromSaved: true,
      savedIntent: item,
    });
  };

  const handleRemoveSaved = (id: string) => {
    const writeResult = removeShoppingIntent(id);
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (isSafeRecordKey(id)) {
      drawerAbortControllersRef.current.get(id)?.abort();
      drawerAbortControllersRef.current.delete(id);
      batchResultsByIdRef.current = omitSafeRecordKey(
        batchResultsByIdRef.current,
        id
      );
      setIntentDiffsById((prev) => omitSafeRecordKey(prev, id));
      setSavedMatchesById((prev) => omitSafeRecordKey(prev, id));
      setDrawerSortById((prev) => omitSafeRecordKey(prev, id));
      setLoadingDrawerById((prev) => omitSafeRecordKey(prev, id));
      setDrawerErrorById((prev) => omitSafeRecordKey(prev, id));
      setDrawerCompareFeedback((prev) => (prev?.intentId === id ? null : prev));
      setExpandedSavedIntentIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
    if (editingSavedIntentId === id) {
      handleCancelInlineEdit();
    }
    if (activeSavedIntentId === id) {
      setActiveSavedIntentId(null);
    }
    setBatchSkippedPausedSummary(null);
    if (!writeResult.persisted) {
      setErrorKind('generic');
      setLastFailedAction(null);
      lastFailedRetryPayloadRef.current = null;
    }
  };

  const handlePinMatchToWatchlist = (match: ShoppingIntentMatchItem) => {
    const controller = new AbortController();
    promoAbortControllersRef.current.add(controller);
    void promoteShoppingIntentMatchToWatchlist({
      match,
      locale: resolvedLocale,
      alreadyWatchedSlugs: watchedSlugs,
      signal: controller.signal,
      onLocalPersisted: (nextWatchedSlugs) => {
        setWatchedSlugs(nextWatchedSlugs);
      },
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res.promoted && !res.alreadyWatched) {
          setErrorKind('generic');
          setLastFailedAction(null);
          lastFailedRetryPayloadRef.current = null;
        }
      })
      .finally(() => {
        promoAbortControllersRef.current.delete(controller);
      });
  };

  const handleSetDrawerSort = (
    intentId: string,
    mode: ShoppingIntentDrawerSortMode
  ) => {
    if (!isSafeRecordKey(intentId)) return;
    setDrawerSortById((prev) => {
      const patch: Record<string, ShoppingIntentDrawerSortMode> = {};
      setOwnRecordProp(patch, intentId, normalizeDrawerSortMode(mode));
      return mergeSafeRecord(prev, patch);
    });
  };

  const handleToggleMatchCompare = (
    intentId: string,
    deal: ShoppingIntentMatchItem
  ) => {
    const outcome = toggleShoppingIntentMatchCompare(deal);
    setCompareSlugs(outcome.compareSlugs);
    if (compareFeedbackTimerRef.current !== null) {
      clearTimeout(compareFeedbackTimerRef.current);
      compareFeedbackTimerRef.current = null;
    }
    if (outcome.limitReached) {
      setDrawerCompareFeedback({ intentId, kind: 'limit_reached' });
      compareFeedbackTimerRef.current = setTimeout(() => {
        compareFeedbackTimerRef.current = null;
        setDrawerCompareFeedback(null);
      }, 3500);
      return;
    }
    if (outcome.categorySwitched) {
      setDrawerCompareFeedback({ intentId, kind: 'category_switched' });
      compareFeedbackTimerRef.current = setTimeout(() => {
        compareFeedbackTimerRef.current = null;
        setDrawerCompareFeedback(null);
      }, 3500);
      return;
    }
    setDrawerCompareFeedback(null);
  };

  const hasActiveFilters =
    activeCriteria !== null && hasActiveShoppingIntentCriteria(activeCriteria);
  const canSaveActiveIntent = computeCanSaveActiveIntent({
    activeCriteria,
    isMatching,
    hasUnparsedQueryDraft,
    errorKind,
    matchResult,
  });
  const pausedSavedCount = useMemo(
    () => countPausedShoppingIntents(savedIntents),
    [savedIntents]
  );
  const activeSavedCount = Math.max(0, savedIntents.length - pausedSavedCount);
  const canRetryFailedAction =
    isRetryableIntentError(errorKind, lastFailedAction) &&
    (lastFailedAction !== 'check_all' || activeSavedCount > 0);

  return (
    <section
      id="shopping-intent"
      aria-labelledby={`${sectionId}-title`}
      aria-busy={isMatching}
      data-testid="watchlist-shopping-intent"
      className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[540px] p-[16px] sm:min-h-[450px] md:p-[24px] lg:min-h-[410px]"
    >
      {/* Header */}
      <div className="mb-[12px] flex flex-col items-start justify-between gap-[12px] lg:flex-row lg:items-center">
        <h2
          id={`${sectionId}-title`}
          className="mt-[0px]! mb-[0px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary!"
        >
          {t('intentTitle')}
        </h2>

        {hasActiveFilters && (
          <div className="flex shrink-0 flex-wrap gap-[8px]">
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              wrap
              disabled={!canSaveActiveIntent}
              onClick={handleSaveIntent}
              data-testid="shopping-intent-save-btn"
              className="min-h-11 motion-reduce:transition-none sm:min-h-9"
            >
              <CatalogUiIcon name="bell" aria-hidden="true" />
              {t('intentSaveBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              onClick={handleClearAll}
              data-testid="shopping-intent-clear-btn"
              className="min-h-11 motion-reduce:transition-none sm:min-h-9"
            >
              {t('intentClearBtn')}
            </Button>
          </div>
        )}
      </div>

      {/* Natural-Language Goal Form + Presets */}
      <div className="mb-[16px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]">
        <form
          onSubmit={handleSubmitForm}
          className="flex flex-col gap-[8px] sm:flex-row sm:items-end"
        >
          <div className="min-w-0 flex-1">
            <label htmlFor={`${sectionId}-goal-input`} className="sr-only">
              {t('intentInputLabel')}
            </label>
            <Input
              ref={goalInputRef}
              id={`${sectionId}-goal-input`}
              type="text"
              maxLength={MAX_SHOPPING_INTENT_QUERY_LENGTH}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('intentInputPlaceholder')}
              data-testid="shopping-intent-input"
              className="min-h-11 sm:min-h-10"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="default"
            wrap
            disabled={isMatching || query.trim().length === 0}
            className="min-h-11 w-full shrink-0 motion-reduce:transition-none sm:min-h-10 sm:w-auto"
            data-testid="shopping-intent-submit-btn"
          >
            <CatalogUiIcon name="search" aria-hidden="true" />
            {isMatching ? t('intentMatchingBtn') : t('intentMatchBtn')}
          </Button>
        </form>

        {handoffNotice && (
          <div
            role="status"
            className="mt-[8px] flex items-center gap-[6px] text-[13px] font-medium text-ink-info"
            data-testid="shopping-intent-handoff-notice"
          >
            <CatalogUiIcon name="bell" aria-hidden="true" />
            {t('intentFromAssistantNotice')}
          </div>
        )}

        {savedFeedback && (
          <div
            role="status"
            className="mt-[8px] flex items-center gap-[6px] text-[13px] font-medium text-ink-success"
            data-testid="shopping-intent-saved-feedback"
          >
            <CatalogUiIcon name="checkCircle" aria-hidden="true" />
            {t('intentSavedFeedback')}
          </div>
        )}

        {/* 3 Clickable Example Presets */}
        <div className="mt-[12px]">
          <div className="mb-[6px] text-[12px] font-medium text-fg-secondary">
            {t('intentExamplesLabel')}
          </div>
          <div
            className="flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            data-testid="shopping-intent-presets"
          >
            {examplePresets.map((preset, index) => (
              <Button
                key={index}
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => handleSelectExample(preset)}
                className="min-h-11 max-w-full shrink-0 snap-start text-left motion-reduce:transition-none sm:min-h-9"
                data-testid={`shopping-intent-preset-${index}`}
              >
                {preset}
              </Button>
            ))}
          </div>
        </div>
      </div>

      {/* Parsed Criteria Chips & Quick Toggle Adjustments */}
      {activeCriteria && hasActiveFilters && (
        <div
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
          data-testid="shopping-intent-criteria-bar"
        >
          <div className="mb-[8px] text-[13px] font-semibold text-fg-primary">
            {t('intentCriteriaLabel')}
          </div>

          {summaryChips.length > 0 && (
            <div
              className="mb-[12px] flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
              data-testid="shopping-intent-chips"
            >
              {summaryChips.map((chip) => (
                <Badge
                  key={chip.key}
                  variant="brand"
                  className="inline-flex shrink-0 snap-start items-center gap-[6px] py-[4px] pr-[6px] pl-[10px]"
                >
                  <span>{chip.label}</span>
                  <button
                    type="button"
                    onClick={() =>
                      void runMatchForCriteria(
                        removeChipFromShoppingIntentCriteria(
                          activeCriteria,
                          chip
                        )
                      )
                    }
                    aria-label={t('intentRemoveChipAria', {
                      label: chip.label,
                    })}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[4px] bg-[transparent] p-[0px] text-ink-primary transition-colors hover:bg-brand-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:h-7 sm:min-h-0 sm:w-7 sm:min-w-0"
                  >
                    <CatalogUiIcon name="x" size={14} aria-hidden="true" />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {/* Quick Adjustment Toggles */}
          <div
            className="flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            data-testid="shopping-intent-toggles"
          >
            {activeCriteria.maxPriceVnd !== null ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={activeCriteria.maxPriceVnd <= MIN_STEP_BUDGET_VND}
                  onClick={() =>
                    void runMatchForCriteria(
                      adjustShoppingIntentBudget(
                        activeCriteria,
                        -BUDGET_STEP_VND
                      )
                    )
                  }
                  data-testid="shopping-intent-toggle-budget-down"
                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentToggleBudgetDown')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void runMatchForCriteria(
                      adjustShoppingIntentBudget(
                        activeCriteria,
                        BUDGET_STEP_VND
                      )
                    )
                  }
                  data-testid="shopping-intent-toggle-budget-up"
                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentToggleBudgetUp')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void runMatchForCriteria(
                    adjustShoppingIntentBudget(activeCriteria, 0)
                  )
                }
                data-testid="shopping-intent-toggle-budget-preset"
                className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
              >
                {t('intentToggleBudgetSet20M')}
              </Button>
            )}

            <Button
              type="button"
              variant={
                activeCriteria.minRamGb !== null ? 'outline-primary' : 'outline'
              }
              size="sm"
              aria-pressed={activeCriteria.minRamGb !== null}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  minRamGb: cycleRamRequirement(activeCriteria.minRamGb),
                })
              }
              data-testid="shopping-intent-toggle-ram"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
            >
              {activeCriteria.minRamGb !== null
                ? t('intentToggleRamValue', { gb: activeCriteria.minRamGb })
                : t('intentToggleRamAny')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.minStorageGb !== null
                  ? 'outline-primary'
                  : 'outline'
              }
              size="sm"
              aria-pressed={activeCriteria.minStorageGb !== null}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  minStorageGb: cycleStorageRequirement(
                    activeCriteria.minStorageGb
                  ),
                })
              }
              data-testid="shopping-intent-toggle-storage"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
            >
              {activeCriteria.minStorageGb !== null
                ? t('intentToggleStorageValue', {
                    label: formatStorageToggleValue(
                      activeCriteria.minStorageGb
                    ),
                  })
                : t('intentToggleStorageAny')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.trustedMerchantsOnly
                  ? 'outline-success'
                  : 'outline'
              }
              size="sm"
              aria-pressed={activeCriteria.trustedMerchantsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  trustedMerchantsOnly: !activeCriteria.trustedMerchantsOnly,
                })
              }
              data-testid="shopping-intent-toggle-trusted"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
            >
              <CatalogUiIcon name="shieldCheck" aria-hidden="true" />
              {t('intentToggleTrusted')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.genuineDealsOnly ? 'outline-success' : 'outline'
              }
              size="sm"
              aria-pressed={activeCriteria.genuineDealsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  genuineDealsOnly: !activeCriteria.genuineDealsOnly,
                })
              }
              data-testid="shopping-intent-toggle-genuine-deal"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
            >
              <CatalogUiIcon name="graphDownArrow" aria-hidden="true" />
              {t('intentToggleGenuineDeal')}
            </Button>
          </div>
        </div>
      )}

      {/* Saved Shopping Intents List (localStorage, zero PII) */}
      {savedIntents.length > 0 && (
        <div
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
          data-testid="shopping-intent-saved-list"
        >
          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <span className="text-[13px] font-semibold text-fg-primary">
                {t('intentSavedListTitle', { count: savedIntents.length })}
              </span>
              {pausedSavedCount > 0 && (
                <Badge
                  variant="warning"
                  data-testid="shopping-intent-paused-summary"
                >
                  {t('intentPausedSummary', { count: pausedSavedCount })}
                </Badge>
              )}
              <span className="text-[12px] text-fg-secondary">
                {t('intentSavedLocalHint')}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-[8px]">
              <Button
                type="button"
                variant="outline-primary"
                size="sm"
                wrap
                disabled={
                  isBatchChecking || isMatching || activeSavedCount === 0
                }
                onClick={handleCheckAllSaved}
                data-testid="shopping-intent-check-all-btn"
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
              >
                <CatalogUiIcon name="search" aria-hidden="true" />
                {isBatchChecking
                  ? batchCheckProgress &&
                    batchCheckProgress.total > MAX_BATCH_CHECK_SHOPPING_INTENTS
                    ? `${t('intentCheckingAllBtn')} (${batchCheckProgress.checked}/${batchCheckProgress.total})`
                    : t('intentCheckingAllBtn')
                  : t('intentCheckAllBtn')}
              </Button>
              {isBatchChecking && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleCancelBatchCheck}
                  data-testid="shopping-intent-cancel-check-btn"
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentCancelCheckBtn')}
                </Button>
              )}
            </div>
          </div>

          {batchSkippedPausedSummary &&
            batchSkippedPausedSummary.paused > 0 && (
              <div
                role="status"
                className="mb-[10px] rounded-[6px] border-[1px] border-solid border-border-subtle bg-surface px-[10px] py-[6px] text-[12px] text-fg-secondary"
                data-testid="shopping-intent-batch-paused-notice"
              >
                {t('intentBatchSkippedPausedNotice', {
                  checked: batchSkippedPausedSummary.checked,
                  paused: batchSkippedPausedSummary.paused,
                })}
              </div>
            )}

          <ul className="m-[0px]! flex list-none flex-col gap-[8px] p-[0px]">
            {savedIntents.map((saved) => {
              const alertsOn = saved.alertsEnabled !== false;
              const isPaused = saved.paused === true;
              const isEditing =
                editingSavedIntentId === saved.id && editCriteria !== null;
              const isExpanded = expandedSavedIntentIds.has(saved.id);
              const safeId = isSafeRecordKey(saved.id);
              const diff =
                safeId && Object.hasOwn(intentDiffsById, saved.id)
                  ? intentDiffsById[saved.id]
                  : undefined;
              const actionableDeltaCount = countActionableIntentDeltas(diff);
              const hasCachedMatches =
                safeId && Object.hasOwn(savedMatchesById, saved.id);
              const cachedMatches = hasCachedMatches
                ? savedMatchesById[saved.id]!
                : undefined;
              const drawerSortMode: ShoppingIntentDrawerSortMode =
                safeId && Object.hasOwn(drawerSortById, saved.id)
                  ? normalizeDrawerSortMode(drawerSortById[saved.id])
                  : 'default';
              const sortedDrawerMatches = cachedMatches
                ? sortShoppingIntentMatchedDeals(
                    cachedMatches,
                    drawerSortMode,
                    diff
                  )
                : undefined;
              const showStaleBadge =
                hydratedNowMs !== null &&
                !isPaused &&
                alertsOn &&
                shouldShowShoppingIntentStaleBadge(saved, hydratedNowMs);
              const isDrawerLoading =
                safeId &&
                Object.hasOwn(loadingDrawerById, saved.id) &&
                loadingDrawerById[saved.id] === true;
              const drawerError =
                safeId && Object.hasOwn(drawerErrorById, saved.id)
                  ? drawerErrorById[saved.id]!
                  : 'none';
              const drawerId = `${sectionId}-saved-drawer-${saved.id}`;
              const editorId = `${sectionId}-saved-editor-${saved.id}`;
              const editChips =
                isEditing && editCriteria
                  ? buildShoppingIntentSummary(editCriteria, resolvedLocale)
                  : [];

              return (
                <li
                  key={saved.id}
                  className="flex flex-col gap-[10px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]"
                  data-testid="shopping-intent-saved-item"
                  data-paused={isPaused ? 'true' : 'false'}
                >
                  <div
                    className="flex flex-col gap-[10px]"
                    data-testid="shopping-intent-saved-header"
                  >
                    <div
                      className={isPaused ? 'min-w-0 opacity-75' : 'min-w-0'}
                    >
                      <div className="flex flex-wrap items-center gap-[6px]">
                        <span className="text-[14px] font-semibold leading-snug text-fg-primary">
                          {saved.query}
                        </span>
                        {actionableDeltaCount > 0 && (
                          <Badge
                            variant="brand"
                            data-testid="shopping-intent-header-delta-badge"
                          >
                            {t('intentHeaderNewDealsBadge', {
                              count: actionableDeltaCount,
                            })}
                          </Badge>
                        )}
                        {isPaused && (
                          <Badge
                            variant="warning"
                            data-testid="shopping-intent-paused-badge"
                          >
                            {t('intentPausedBadge')}
                          </Badge>
                        )}
                        {showStaleBadge && (
                          <Badge
                            variant="secondary"
                            data-testid="shopping-intent-stale-badge"
                          >
                            {t('intentStaleBadge')}
                          </Badge>
                        )}
                      </div>
                      {diff && (
                        <div
                          className="mt-[6px] flex flex-wrap gap-[6px]"
                          data-testid="shopping-intent-diff-badges"
                        >
                          {diff.newMatchesCount > 0 && (
                            <Badge
                              variant="success"
                              data-testid="shopping-intent-new-matches-badge"
                            >
                              {t('intentNewMatchesBadge', {
                                count: diff.newMatchesCount,
                              })}
                            </Badge>
                          )}
                          {diff.newPriceDropsCount > 0 && (
                            <Badge
                              variant="info"
                              data-testid="shopping-intent-price-drops-badge"
                            >
                              {t('intentPriceDropsBadge', {
                                count: diff.newPriceDropsCount,
                              })}
                            </Badge>
                          )}
                          {diff.newMatchesCount === 0 &&
                            diff.newPriceDropsCount === 0 && (
                              <Badge
                                variant="secondary"
                                data-testid="shopping-intent-no-new-deals-badge"
                              >
                                {t('intentNoNewDealsBadge')}
                              </Badge>
                            )}
                        </div>
                      )}
                    </div>
                    <div
                      className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]"
                      data-testid="shopping-intent-saved-actions"
                    >
                      <div className="flex flex-wrap items-center gap-[8px]">
                        <Button
                          type="button"
                          variant={isExpanded ? 'outline-primary' : 'outline'}
                          size="sm"
                          wrap
                          aria-expanded={isExpanded}
                          aria-controls={drawerId}
                          aria-label={t('intentExpandDealsAria', {
                            query: saved.query,
                          })}
                          onClick={() => handleToggleExpandSaved(saved)}
                          data-testid="shopping-intent-expand-deals-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          <CatalogUiIcon
                            name="chevronDown"
                            aria-hidden="true"
                            className={
                              isExpanded
                                ? 'rotate-180 transition-transform motion-reduce:transition-none'
                                : 'transition-transform motion-reduce:transition-none'
                            }
                          />
                          {hasCachedMatches
                            ? t('intentExpandDealsWithCountBtn', {
                                count: cachedMatches!.length,
                              })
                            : t('intentExpandDealsBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline-primary"
                          size="sm"
                          wrap
                          onClick={() => handleRefreshSaved(saved)}
                          data-testid="shopping-intent-refresh-saved-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('intentRefreshSavedBtn')}
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-[8px]">
                        <Button
                          type="button"
                          variant={alertsOn ? 'outline-success' : 'outline'}
                          size="sm"
                          wrap
                          aria-pressed={alertsOn}
                          aria-label={t('intentAlertsToggleAria', {
                            query: saved.query,
                          })}
                          onClick={() => handleToggleSavedAlerts(saved)}
                          data-testid="shopping-intent-toggle-alerts-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          <CatalogUiIcon name="bell" aria-hidden="true" />
                          {alertsOn
                            ? t('intentAlertsOnBtn')
                            : t('intentAlertsOffBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant={isPaused ? 'warning' : 'outline'}
                          size="sm"
                          wrap
                          aria-pressed={isPaused}
                          aria-label={
                            isPaused
                              ? t('intentResumeSavedAria', {
                                  query: saved.query,
                                })
                              : t('intentPauseSavedAria', {
                                  query: saved.query,
                                })
                          }
                          onClick={() => handleToggleSavedPaused(saved)}
                          data-testid="shopping-intent-toggle-pause-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {isPaused
                            ? t('intentResumeSavedBtn')
                            : t('intentPauseSavedBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant={isEditing ? 'outline-primary' : 'outline'}
                          size="sm"
                          wrap
                          aria-expanded={isEditing}
                          aria-controls={editorId}
                          aria-label={t('intentEditSavedAria', {
                            query: saved.query,
                          })}
                          onClick={() => handleStartEditSaved(saved)}
                          data-testid="shopping-intent-edit-saved-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('intentEditSavedBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          wrap
                          aria-label={t('intentRemoveSavedAria', {
                            query: saved.query,
                          })}
                          onClick={() => handleRemoveSaved(saved.id)}
                          data-testid="shopping-intent-remove-saved-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('intentRemoveSavedBtn')}
                        </Button>
                      </div>
                    </div>
                  </div>

                  {/* Inline Saved Intent Editor */}
                  {isEditing && editCriteria && (
                    <form
                      id={editorId}
                      onSubmit={(event) =>
                        void handleSaveInlineEdit(event, saved)
                      }
                      className="rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated p-[12px]"
                      data-testid="shopping-intent-inline-editor"
                    >
                      <div className="mb-[10px]">
                        <label
                          htmlFor={`${editorId}-query`}
                          className="mb-[6px] block text-[12px] font-semibold text-fg-primary"
                        >
                          {t('intentEditQueryLabel')}
                        </label>
                        <Input
                          id={`${editorId}-query`}
                          type="text"
                          disabled={isSavingEdit}
                          maxLength={MAX_SHOPPING_INTENT_QUERY_LENGTH}
                          value={editQuery}
                          onChange={(event) => setEditQuery(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              handleCancelInlineEdit();
                            }
                          }}
                          placeholder={t('intentInputPlaceholder')}
                          data-testid="shopping-intent-edit-query-input"
                          className="min-h-11 sm:min-h-9"
                        />
                      </div>

                      {editChips.length > 0 && (
                        <div className="mb-[10px] flex max-w-full min-w-0 flex-wrap gap-[6px]">
                          {editChips.map((chip) => (
                            <Badge
                              key={chip.key}
                              variant="brand"
                              className="inline-flex items-center gap-[4px] py-[2px] pr-[4px] pl-[8px]"
                            >
                              <span>{chip.label}</span>
                              <button
                                type="button"
                                disabled={isSavingEdit}
                                onClick={() => {
                                  setEditCriteria((prev) =>
                                    prev
                                      ? removeChipFromShoppingIntentCriteria(
                                          prev,
                                          chip
                                        )
                                      : prev
                                  );
                                  setEditCriteriaTouched(true);
                                }}
                                aria-label={t('intentRemoveChipAria', {
                                  label: chip.label,
                                })}
                                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[4px] bg-[transparent] p-[0px] text-ink-primary transition-colors hover:bg-brand-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:h-6 sm:min-h-0 sm:w-6 sm:min-w-0"
                              >
                                <CatalogUiIcon
                                  name="x"
                                  size={12}
                                  aria-hidden="true"
                                />
                              </button>
                            </Badge>
                          ))}
                        </div>
                      )}

                      <div
                        className="mb-[10px] flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                        data-testid="shopping-intent-edit-toggles"
                      >
                        {editCriteria.maxPriceVnd !== null ? (
                          <>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={
                                isSavingEdit ||
                                editCriteria.maxPriceVnd <= MIN_STEP_BUDGET_VND
                              }
                              onClick={() => {
                                setEditCriteria((prev) =>
                                  prev
                                    ? adjustShoppingIntentBudget(
                                        prev,
                                        -BUDGET_STEP_VND
                                      )
                                    : prev
                                );
                                setEditCriteriaTouched(true);
                              }}
                              data-testid="shopping-intent-edit-budget-down"
                              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                            >
                              {t('intentToggleBudgetDown')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isSavingEdit}
                              onClick={() => {
                                setEditCriteria((prev) =>
                                  prev
                                    ? adjustShoppingIntentBudget(
                                        prev,
                                        BUDGET_STEP_VND
                                      )
                                    : prev
                                );
                                setEditCriteriaTouched(true);
                              }}
                              data-testid="shopping-intent-edit-budget-up"
                              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                            >
                              {t('intentToggleBudgetUp')}
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isSavingEdit}
                            onClick={() => {
                              setEditCriteria((prev) =>
                                prev
                                  ? adjustShoppingIntentBudget(prev, 0)
                                  : prev
                              );
                              setEditCriteriaTouched(true);
                            }}
                            data-testid="shopping-intent-edit-budget-preset"
                            className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                          >
                            {t('intentToggleBudgetSet20M')}
                          </Button>
                        )}

                        <Button
                          type="button"
                          variant={
                            editCriteria.minRamGb !== null
                              ? 'outline-primary'
                              : 'outline'
                          }
                          size="sm"
                          disabled={isSavingEdit}
                          aria-pressed={editCriteria.minRamGb !== null}
                          onClick={() => {
                            setEditCriteria((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    minRamGb: cycleRamRequirement(
                                      prev.minRamGb
                                    ),
                                  }
                                : prev
                            );
                            setEditCriteriaTouched(true);
                          }}
                          data-testid="shopping-intent-edit-ram"
                          className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                        >
                          {editCriteria.minRamGb !== null
                            ? t('intentToggleRamValue', {
                                gb: editCriteria.minRamGb,
                              })
                            : t('intentToggleRamAny')}
                        </Button>

                        <Button
                          type="button"
                          variant={
                            editCriteria.minStorageGb !== null
                              ? 'outline-primary'
                              : 'outline'
                          }
                          size="sm"
                          disabled={isSavingEdit}
                          aria-pressed={editCriteria.minStorageGb !== null}
                          onClick={() => {
                            setEditCriteria((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    minStorageGb: cycleStorageRequirement(
                                      prev.minStorageGb
                                    ),
                                  }
                                : prev
                            );
                            setEditCriteriaTouched(true);
                          }}
                          data-testid="shopping-intent-edit-storage"
                          className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                        >
                          {editCriteria.minStorageGb !== null
                            ? t('intentToggleStorageValue', {
                                label: formatStorageToggleValue(
                                  editCriteria.minStorageGb
                                ),
                              })
                            : t('intentToggleStorageAny')}
                        </Button>

                        <Button
                          type="button"
                          variant={
                            editCriteria.trustedMerchantsOnly
                              ? 'outline-success'
                              : 'outline'
                          }
                          size="sm"
                          disabled={isSavingEdit}
                          aria-pressed={editCriteria.trustedMerchantsOnly}
                          onClick={() => {
                            setEditCriteria((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    trustedMerchantsOnly:
                                      !prev.trustedMerchantsOnly,
                                  }
                                : prev
                            );
                            setEditCriteriaTouched(true);
                          }}
                          data-testid="shopping-intent-edit-trusted"
                          className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                        >
                          <CatalogUiIcon
                            name="shieldCheck"
                            aria-hidden="true"
                          />
                          {t('intentToggleTrusted')}
                        </Button>

                        <Button
                          type="button"
                          variant={
                            editCriteria.genuineDealsOnly
                              ? 'outline-success'
                              : 'outline'
                          }
                          size="sm"
                          disabled={isSavingEdit}
                          aria-pressed={editCriteria.genuineDealsOnly}
                          onClick={() => {
                            setEditCriteria((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    genuineDealsOnly: !prev.genuineDealsOnly,
                                  }
                                : prev
                            );
                            setEditCriteriaTouched(true);
                          }}
                          data-testid="shopping-intent-edit-genuine-deal"
                          className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                        >
                          <CatalogUiIcon
                            name="graphDownArrow"
                            aria-hidden="true"
                          />
                          {t('intentToggleGenuineDeal')}
                        </Button>
                      </div>

                      {editErrorKind !== 'none' && (
                        <div
                          role="alert"
                          className="mb-[10px] flex items-center gap-[6px] rounded-[6px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg px-[10px] py-[6px] text-[12px] font-medium text-status-bad-fg"
                          data-testid="shopping-intent-edit-error"
                        >
                          <CatalogUiIcon
                            name="exclamationTriangle"
                            aria-hidden="true"
                            className="shrink-0"
                          />
                          <span>
                            {editErrorKind === 'rate_limit'
                              ? t('intentErrorRateLimit')
                              : editErrorKind === 'invalid'
                                ? t('intentErrorInvalid')
                                : t('intentErrorGeneric')}
                          </span>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-[8px]">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          wrap
                          disabled={
                            isSavingEdit || editQuery.trim().length === 0
                          }
                          data-testid="shopping-intent-edit-save-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {isSavingEdit
                            ? t('intentEditSavingBtn')
                            : t('intentEditSaveBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          wrap
                          onClick={handleCancelInlineEdit}
                          data-testid="shopping-intent-edit-cancel-btn"
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('intentEditCancelBtn')}
                        </Button>
                      </div>
                    </form>
                  )}

                  {/* Inline Expandable Matched Deals Drawer */}
                  {isExpanded && (
                    <div
                      id={drawerId}
                      role="region"
                      aria-label={t('intentDrawerAria', {
                        query: saved.query,
                      })}
                      className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px]"
                      data-testid="shopping-intent-saved-deals-drawer"
                    >
                      {isDrawerLoading ? (
                        <div
                          className="text-[12px] text-fg-secondary"
                          data-testid="shopping-intent-drawer-loading"
                        >
                          {t('intentDrawerLoading')}
                        </div>
                      ) : drawerError !== 'none' ? (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center justify-between gap-[8px] text-[12px] text-status-bad-fg"
                          data-testid="shopping-intent-drawer-error"
                        >
                          <span>
                            {drawerError === 'rate_limit'
                              ? t('intentErrorRateLimit')
                              : drawerError === 'invalid'
                                ? t('intentErrorInvalid')
                                : t('intentErrorGeneric')}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            wrap
                            onClick={() => void fetchMatchesForSavedCard(saved)}
                            data-testid="shopping-intent-drawer-retry-btn"
                            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                          >
                            {t('intentDrawerRetryBtn')}
                          </Button>
                        </div>
                      ) : !sortedDrawerMatches ||
                        sortedDrawerMatches.length === 0 ? (
                        <div
                          className="text-[12px] text-fg-secondary"
                          data-testid="shopping-intent-drawer-empty"
                        >
                          {t('intentDrawerEmpty')}
                        </div>
                      ) : (
                        <>
                          <div
                            role="group"
                            aria-label={t('intentDrawerSortAria')}
                            className="mb-[10px] flex max-w-full min-w-0 flex-nowrap items-center gap-[6px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                            data-testid="shopping-intent-drawer-sort-bar"
                          >
                            <span className="shrink-0 text-[12px] font-medium text-fg-secondary">
                              {t('intentDrawerSortLabel')}
                            </span>
                            {SHOPPING_INTENT_DRAWER_SORT_MODES.map((mode) => {
                              const isActive = drawerSortMode === mode;
                              return (
                                <Button
                                  key={mode}
                                  type="button"
                                  variant={
                                    isActive ? 'outline-primary' : 'outline'
                                  }
                                  size="sm"
                                  aria-pressed={isActive}
                                  onClick={() =>
                                    handleSetDrawerSort(saved.id, mode)
                                  }
                                  data-testid={`shopping-intent-drawer-sort-${mode}`}
                                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                                >
                                  {t(DRAWER_SORT_LOCALE_KEY[mode])}
                                </Button>
                              );
                            })}
                          </div>
                          {drawerCompareFeedback?.intentId === saved.id && (
                            <div
                              role="status"
                              aria-live="polite"
                              className={
                                drawerCompareFeedback.kind === 'limit_reached'
                                  ? 'mb-[8px] flex items-center gap-[6px] rounded-[6px] border-[1px] border-solid border-status-warn-fg/25 bg-status-warn-bg px-[10px] py-[6px] text-[12px] font-medium text-status-warn-fg'
                                  : 'mb-[8px] flex items-center gap-[6px] rounded-[6px] border-[1px] border-solid border-border-subtle bg-surface px-[10px] py-[6px] text-[12px] font-medium text-ink-info'
                              }
                              data-testid="shopping-intent-drawer-compare-feedback"
                              data-feedback-kind={drawerCompareFeedback.kind}
                            >
                              <CatalogUiIcon
                                name={
                                  drawerCompareFeedback.kind === 'limit_reached'
                                    ? 'exclamationTriangle'
                                    : 'infoCircle'
                                }
                                aria-hidden="true"
                                className="shrink-0"
                              />
                              <span>
                                {drawerCompareFeedback.kind === 'limit_reached'
                                  ? t('intentDrawerCompareLimitNotice', {
                                      max: MAX_COMPARE_ITEMS,
                                    })
                                  : t(
                                      'intentDrawerCompareCategorySwitchedNotice'
                                    )}
                              </span>
                            </div>
                          )}
                          <ul className="m-[0px]! flex list-none flex-col gap-[8px] p-[0px]">
                            {sortedDrawerMatches.map((deal) => {
                              const isPinned = watchedSlugs.has(
                                deal.slug.toLowerCase()
                              );
                              const safeCompareSlug = sanitizeTraySlug(
                                deal.slug
                              );
                              const isComparing =
                                safeCompareSlug !== '' &&
                                compareSlugs.has(safeCompareSlug);
                              const safeDealHref = sanitizeInternalProductHref(
                                deal.productHref,
                                deal.categorySlug,
                                deal.slug
                              );
                              const formattedDealPrice = formatListingPrice(
                                deal.lowestVerifiedPriceVnd,
                                deal.currency,
                                resolvedLocale,
                                { categorySlug: deal.categorySlug }
                              );
                              const compactDiscountPct =
                                computeCompactDiscountPct(deal);
                              const dealDelta = getDealDeltaFromDiff(
                                diff,
                                deal
                              );
                              const dealTitle = deal.displayName || deal.name;

                              return (
                                <li
                                  key={deal.masterProductId}
                                  className="flex flex-col justify-between gap-[8px] rounded-[6px] border-[1px] border-solid border-border-subtle bg-surface p-[10px] sm:flex-row sm:items-center"
                                  data-testid="shopping-intent-drawer-deal-item"
                                  data-slug={deal.slug}
                                >
                                  <div className="flex min-w-0 flex-1 items-start gap-[10px]">
                                    <ThumbImage
                                      src={deal.imageUrl}
                                      alt={dealTitle}
                                      category={deal.categorySlug}
                                      className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated p-[2px]"
                                      size={40}
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate text-[13px] font-semibold text-fg-primary">
                                        <IntentLink
                                          href={safeDealHref}
                                          data-slot="link"
                                          className="text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                                        >
                                          <ContentText
                                            text={dealTitle}
                                            locale={resolvedLocale}
                                          />
                                        </IntentLink>
                                      </div>
                                      <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                                        <span className="rate-tabular text-[13px] font-bold text-ink-danger">
                                          {formattedDealPrice}
                                        </span>
                                        {dealDelta.isNew && (
                                          <Badge
                                            variant="brand"
                                            data-testid="shopping-intent-drawer-new-badge"
                                          >
                                            {t('intentDrawerNewBadge')}
                                          </Badge>
                                        )}
                                        {dealDelta.priceDropVnd > 0 && (
                                          <Badge
                                            variant="info"
                                            data-testid="shopping-intent-drawer-price-drop-badge"
                                          >
                                            {t('intentDrawerPriceDropBadge', {
                                              amount: formatListingPrice(
                                                dealDelta.priceDropVnd,
                                                deal.currency,
                                                resolvedLocale,
                                                {
                                                  categorySlug:
                                                    deal.categorySlug,
                                                }
                                              ),
                                            })}
                                          </Badge>
                                        )}
                                        {compactDiscountPct !== null && (
                                          <Badge
                                            variant="success"
                                            data-testid="shopping-intent-drawer-delta-badge"
                                          >
                                            {`-${compactDiscountPct}%`}
                                          </Badge>
                                        )}
                                        <span
                                          className="rate-user-stars"
                                          {...(normalizePositiveStars5(
                                            deal.buyerStars5
                                          ) == null
                                            ? { title: userEmptyAriaLabel }
                                            : {})}
                                        >
                                          <RatingRoleIcon
                                            kind="user"
                                            muted={
                                              normalizePositiveStars5(
                                                deal.buyerStars5
                                              ) == null
                                            }
                                          />
                                          <StarRating
                                            value={deal.buyerStars5}
                                            count={
                                              deal.reviewCount ?? undefined
                                            }
                                            size="sm"
                                            showEmptyStars
                                            emptyAriaLabel={userEmptyAriaLabel}
                                          />
                                        </span>
                                        <ExpertStarRating
                                          score10={
                                            deal.expertStars5 !== null
                                              ? deal.expertStars5 * 2
                                              : null
                                          }
                                          size="sm"
                                          showEmptyStars
                                          isAutomatedBenchmark={
                                            deal.expertScoreOrigin ===
                                            'automated_benchmark'
                                          }
                                        />
                                      </div>
                                    </div>
                                  </div>
                                  <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
                                    <Button
                                      type="button"
                                      variant={
                                        isComparing
                                          ? 'outline-primary'
                                          : 'outline'
                                      }
                                      size="sm"
                                      wrap
                                      disabled={!safeCompareSlug}
                                      aria-pressed={isComparing}
                                      aria-label={
                                        isComparing
                                          ? t('intentDrawerCompareRemoveAria', {
                                              name: dealTitle,
                                            })
                                          : t('intentDrawerCompareAddAria', {
                                              name: dealTitle,
                                            })
                                      }
                                      onClick={() =>
                                        handleToggleMatchCompare(saved.id, deal)
                                      }
                                      data-testid="shopping-intent-drawer-compare-btn"
                                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                                    >
                                      <CatalogUiIcon
                                        name={
                                          isComparing ? 'checkCircle' : 'plus'
                                        }
                                        aria-hidden="true"
                                      />
                                      {isComparing
                                        ? t('intentDrawerComparingBtn')
                                        : t('intentDrawerCompareBtn')}
                                    </Button>
                                    <Button
                                      type="button"
                                      variant={
                                        isPinned ? 'outline-success' : 'primary'
                                      }
                                      size="sm"
                                      wrap
                                      disabled={isPinned}
                                      onClick={() =>
                                        handlePinMatchToWatchlist(deal)
                                      }
                                      data-testid="shopping-intent-drawer-pin-btn"
                                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                                    >
                                      <CatalogUiIcon
                                        name={isPinned ? 'checkCircle' : 'plus'}
                                        aria-hidden="true"
                                      />
                                      {isPinned
                                        ? t('intentPinnedPriceAlertBtn')
                                        : t('intentDrawerAddWatchlistBtn')}
                                    </Button>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Error State */}
      {errorKind !== 'none' && (
        <div
          role="alert"
          className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg p-[12px] text-[13px] font-medium text-status-bad-fg"
          data-testid="shopping-intent-error"
        >
          <div className="flex min-w-0 items-center gap-[8px]">
            <CatalogUiIcon
              name="exclamationTriangle"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>
              {errorKind === 'rate_limit'
                ? t('intentErrorRateLimit')
                : errorKind === 'invalid'
                  ? t('intentErrorInvalid')
                  : t('intentErrorGeneric')}
            </span>
          </div>
          {canRetryFailedAction && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              aria-disabled={isMatching || isBatchChecking}
              onClick={handleRetryFailedAction}
              data-testid="shopping-intent-error-retry-btn"
              className="min-h-11 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 motion-reduce:transition-none sm:min-h-9"
            >
              {t('intentDrawerRetryBtn')}
            </Button>
          )}
        </div>
      )}

      {/* Results / Loading / Empty / Idle */}
      {isMatching && !matchResult ? (
        <div
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-[13px] text-fg-secondary"
          data-testid="shopping-intent-loading"
        >
          {t('intentLoadingMatches')}
        </div>
      ) : matchResult ? (
        matchResult.matches.length === 0 ? (
          <Card
            tone="elevated"
            className="p-[24px] text-center"
            data-testid="shopping-intent-empty-matches"
          >
            <h3 className="mt-[0px]! mb-[6px]! text-[16px]! leading-[1.4]! font-bold! text-fg-primary!">
              {t('intentEmptyMatchesTitle')}
            </h3>
            <p className="mx-auto! mb-[0px]! max-w-[540px] text-[13px]! leading-[1.5]! text-fg-secondary!">
              {t('intentEmptyMatchesDesc')}
            </p>
          </Card>
        ) : (
          <div
            data-testid="shopping-intent-results"
            className={
              isMatching
                ? 'opacity-60 transition-opacity motion-reduce:transition-none'
                : 'transition-opacity motion-reduce:transition-none'
            }
          >
            <div className="mb-[12px] text-[13px] font-semibold text-fg-secondary">
              {t('intentResultsHeader', {
                count: matchResult.count,
                scanned: formatNumber(
                  matchResult.totalCandidatesScanned,
                  resolvedLocale
                ),
              })}
            </div>

            <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
              {matchResult.matches.map((match) => {
                const isPinned = watchedSlugs.has(match.slug.toLowerCase());
                const activeDiff =
                  activeSavedIntentId &&
                  isSafeRecordKey(activeSavedIntentId) &&
                  Object.hasOwn(intentDiffsById, activeSavedIntentId)
                    ? intentDiffsById[activeSavedIntentId]
                    : undefined;
                const isNewMatchForActiveIntent = Boolean(
                  activeDiff?.newMatchProductIds.includes(match.masterProductId)
                );
                const priceDropVnd =
                  activeDiff &&
                  isSafeRecordKey(match.masterProductId) &&
                  Object.hasOwn(
                    activeDiff.priceDropsByProductId,
                    match.masterProductId
                  )
                    ? activeDiff.priceDropsByProductId[match.masterProductId]
                    : undefined;
                const safeProductHref = sanitizeInternalProductHref(
                  match.productHref,
                  match.categorySlug,
                  match.slug
                );
                const safeOfferHref = sanitizeExternalOfferUrl(
                  match.bestOffer?.url
                );
                const outboundOffer = safeOfferHref
                  ? buildAffiliateOutboundLink(safeOfferHref, {
                      placement: 'watchlist_deal',
                    })
                  : null;
                const formattedPrice = formatListingPrice(
                  match.lowestVerifiedPriceVnd,
                  match.currency,
                  resolvedLocale,
                  { categorySlug: match.categorySlug }
                );
                const bestPlatformClean =
                  match.bestOffer?.platform.trim().toLowerCase() ?? '';
                const bestPlatformDisplay = match.bestOffer
                  ? formatPlatformLabel(match.bestOffer.platform)
                  : '';

                return (
                  <Card
                    key={match.masterProductId}
                    tone="elevated"
                    className="flex h-full flex-col p-[16px]"
                    data-testid="shopping-intent-match-card"
                  >
                    <div className="mb-[12px] flex items-start gap-[12px]">
                      <ThumbImage
                        src={match.imageUrl}
                        alt={match.displayName || match.name}
                        category={match.categorySlug}
                        className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                        size={64}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="mb-[4px] flex flex-wrap items-center gap-[6px]">
                          <Badge variant="secondary">{match.brand}</Badge>
                          {match.ramGb !== null && (
                            <Badge variant="outline">
                              {`${match.ramGb}GB RAM`}
                            </Badge>
                          )}
                          {match.storageGb !== null && (
                            <Badge variant="outline">
                              {formatStorageToggleValue(match.storageGb)}
                            </Badge>
                          )}
                        </div>
                        <h3 className="mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                          <IntentLink
                            href={safeProductHref}
                            data-slot="link"
                            className="text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                          >
                            <ContentText
                              text={match.displayName || match.name}
                              locale={resolvedLocale}
                            />
                          </IntentLink>
                        </h3>
                        <div className="rate-tabular text-[16px] font-bold text-ink-danger">
                          {formattedPrice}
                        </div>
                      </div>
                    </div>

                    {/* Strictly 5-star Buyer-before-Expert Ratings */}
                    <div
                      className="mb-[12px] flex min-h-[24px] flex-wrap items-center gap-[8px]"
                      data-testid="shopping-intent-match-ratings"
                    >
                      <span
                        className="rate-user-stars"
                        {...(normalizePositiveStars5(match.buyerStars5) == null
                          ? { title: userEmptyAriaLabel }
                          : {})}
                      >
                        <RatingRoleIcon
                          kind="user"
                          muted={
                            normalizePositiveStars5(match.buyerStars5) == null
                          }
                        />
                        <StarRating
                          value={match.buyerStars5}
                          count={match.reviewCount ?? undefined}
                          size="sm"
                          showEmptyStars
                          emptyAriaLabel={userEmptyAriaLabel}
                        />
                      </span>
                      <ExpertStarRating
                        score10={
                          match.expertStars5 !== null
                            ? match.expertStars5 * 2
                            : null
                        }
                        size="sm"
                        showEmptyStars
                        isAutomatedBenchmark={
                          match.expertScoreOrigin === 'automated_benchmark'
                        }
                      />
                    </div>

                    {/* Deal & Merchant Trust Badges */}
                    <div className="mb-[12px] flex flex-wrap gap-[6px]">
                      {isNewMatchForActiveIntent && (
                        <Badge
                          variant="brand"
                          data-testid="shopping-intent-card-new-match-badge"
                        >
                          {t('intentCardNewMatchBadge')}
                        </Badge>
                      )}
                      {typeof priceDropVnd === 'number' && priceDropVnd > 0 && (
                        <Badge
                          variant="success"
                          data-testid="shopping-intent-card-price-drop-badge"
                        >
                          {t('intentCardPriceDropBadge', {
                            amount: formatListingPrice(
                              priceDropVnd,
                              match.currency,
                              resolvedLocale,
                              { categorySlug: match.categorySlug }
                            ),
                          })}
                        </Badge>
                      )}
                      {match.dealVerdict === 'all_time_low' && (
                        <Badge variant="success">
                          {t('intentBadgeAllTimeLow')}
                        </Badge>
                      )}
                      {match.dealVerdict === 'genuine_deal' && (
                        <Badge variant="success">
                          {t('intentBadgeGenuineDeal')}
                        </Badge>
                      )}
                      {match.savingsVsMedianPct !== null &&
                        match.savingsVsMedianPct > 0 && (
                          <Badge variant="info">
                            {t('intentSavingsBadge', {
                              pct: formatPercent(
                                match.savingsVsMedianPct,
                                resolvedLocale,
                                { digits: 1 }
                              ),
                            })}
                          </Badge>
                        )}
                      {match.bestOffer?.baitPriceWarning ? (
                        <Badge variant="danger">
                          <CatalogUiIcon
                            name="exclamationTriangle"
                            aria-hidden="true"
                          />
                          {t('intentBadgeBaitWarning')}
                        </Badge>
                      ) : (
                        <>
                          {match.bestOffer?.isOfficialMall && (
                            <Badge variant="brand">
                              {t('intentBadgeOfficialMall')}
                            </Badge>
                          )}
                          {match.bestOffer?.verifiedSafe ? (
                            <Badge variant="success">
                              <CatalogUiIcon
                                name="shieldCheck"
                                aria-hidden="true"
                              />
                              {t('intentBadgeVerifiedSafe')}
                            </Badge>
                          ) : (
                            match.bestOffer?.isTrustedMerchant && (
                              <Badge variant="secondary">
                                {t('intentBadgeTrustedSeller')}
                              </Badge>
                            )
                          )}
                        </>
                      )}
                    </div>

                    {/* Matched Criteria Tags */}
                    {match.matchedTags.length > 0 && (
                      <div className="mb-[12px] flex flex-wrap gap-[6px]">
                        {match.matchedTags.map((tag, idx) => (
                          <Badge key={idx} variant="default">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {/* Best Store Meta */}
                    <div className="mb-[12px] text-[12px] text-fg-secondary">
                      {match.bestOffer ? (
                        <>
                          {t('intentBestStoreMeta', {
                            merchant: match.bestOffer.merchantName,
                            platform: bestPlatformDisplay,
                            stores: match.merchantCount,
                          })}
                          {resolvedLocale !== 'vi' &&
                          VIETNAMESE_PLATFORM_TOKENS.has(bestPlatformClean) ? (
                            <span className="sr-only" lang="vi">
                              {bestPlatformDisplay}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        t('intentStoreCoverageOnly', {
                          stores: match.merchantCount,
                          platforms: match.platformCount,
                        })
                      )}
                    </div>

                    {/* Actions: 1-Click Pin to Price Alert + View Product / Offer */}
                    <div className="mt-auto flex flex-col gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                      <Button
                        type="button"
                        variant={isPinned ? 'outline-success' : 'primary'}
                        size="sm"
                        wrap
                        disabled={isPinned}
                        onClick={() => handlePinMatchToWatchlist(match)}
                        className="min-h-11 w-full motion-reduce:transition-none sm:min-h-9"
                        data-testid="shopping-intent-pin-alert-btn"
                      >
                        <CatalogUiIcon
                          name={isPinned ? 'checkCircle' : 'bell'}
                          aria-hidden="true"
                        />
                        {isPinned
                          ? t('intentPinnedPriceAlertBtn')
                          : t('intentPinPriceAlertBtn')}
                      </Button>

                      <div className="flex flex-wrap gap-[8px]">
                        <Button
                          variant="outline"
                          size="sm"
                          wrap
                          asChild
                          className="min-h-11 flex-1 motion-reduce:transition-none sm:min-h-9"
                        >
                          <IntentLink href={safeProductHref}>
                            {t('intentViewProductBtn')}
                          </IntentLink>
                        </Button>
                        {outboundOffer && (
                          <Button
                            variant="outline-primary"
                            size="sm"
                            wrap
                            asChild
                            className="min-h-11 flex-1 motion-reduce:transition-none sm:min-h-9"
                          >
                            <a
                              href={outboundOffer.href}
                              target="_blank"
                              rel={
                                outboundOffer.isAffiliate
                                  ? 'noopener noreferrer sponsored'
                                  : 'noopener noreferrer'
                              }
                            >
                              {t('intentOpenOfferBtn')}
                            </a>
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        )
      ) : (
        <div
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-[13px] text-fg-secondary"
          data-testid="shopping-intent-idle"
        >
          {t('intentIdlePrompt')}
        </div>
      )}
    </section>
  );
}
