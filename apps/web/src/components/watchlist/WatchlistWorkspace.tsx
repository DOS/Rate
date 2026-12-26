'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import { escapeCsvCell } from '@/lib/csv-safe';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import { expertScore10ToStars5, formatScoreFixed } from '@/lib/rating-display';
import {
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  formatWatchlistPrice,
  getWatchlist,
  removeWatchlistItem,
  resolveWatchlistItemCurrentPrices,
  sanitizeWatchlistBuyerRating,
  sanitizeWatchlistExpertScore10,
  sanitizeWatchlistPrice,
  sanitizeWatchlistReviewCount,
  sanitizeWatchlistTargetPrice,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from './watchlist-store';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import {
  getRadarSignal,
  isMultiPlatformFloor,
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  authorizedJsonHeaders,
  jsonWriteHeaders,
} from '@/lib/auth/access-token';
import { formatStorageLabel } from '@/lib/category-filters';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
  type LocalizedDisplayNames,
} from '@/lib/product-display-title';
import {
  isSizeRequiredAnswer,
  watchlistSizeChoices,
  type WatchlistSizeChoice,
} from '@/lib/watchlist-sizes';
import {
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainDecimal,
  formatPriceVnd,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  toFormatLocale,
  formatPlainPercent,
} from '@/lib/locale-format';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type {
  ComboCartApiPayload,
  ComboCartQueryState,
} from './WatchlistComboOptimizer';
import {
  WATCHLIST_INTENT_HANDOFF_QUERY_KEYS,
  parseWatchlistIntentHandoffParams,
  type AssistantIntentWatchHandoffParams,
} from '@/components/assistant/assistant-intent-handoff';
import ThumbImage from '@/components/elementary/ThumbImage';

const LazyWatchlistComboOptimizer = React.lazy(
  () => import('./WatchlistComboOptimizer')
);

const LazyShoppingIntentPanel = React.lazy(
  () => import('./ShoppingIntentPanel')
);

export const WATCHLIST_COMBO_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

const WATCHLIST_COMBO_QUERY_KEYS = [
  'items',
  'officialOnly',
  'minTrust',
  'maxStores',
  'shippingVnd',
] as const;

/**
 * Returns true when a URL search string carries any combo optimizer query
 * parameter so shared combo links mount immediately without waiting for scroll.
 */
export function hasWatchlistComboQueryParams(search: string): boolean {
  if (typeof search !== 'string' || !search) return false;
  try {
    const params = new URLSearchParams(search);
    return WATCHLIST_COMBO_QUERY_KEYS.some((key) => params.has(key));
  } catch {
    return false;
  }
}

function readSafeWindowSearch(): string {
  try {
    if (typeof window === 'undefined') return '';
    const search = window.location?.search;
    return typeof search === 'string' ? search : '';
  } catch {
    return '';
  }
}

/**
 * Reacts to Next.js soft navigations on `/watchlist` (for example from
 * `CompareTrayBar` to `/watchlist?items=...`) so `LazyWatchlistComboOptimizer`
 * mounts immediately without waiting for scroll. Rendered inside
 * `<Suspense fallback={null}>` only while unmounted so ISR caching stays intact.
 */
function WatchlistComboUrlMountWatcher({
  onComboQueryDetected,
}: {
  readonly onComboQueryDetected: () => void;
}) {
  const searchParams = useSearchParams();
  const hasCombo = hasWatchlistComboQueryParams(searchParams?.toString() ?? '');

  useEffect(() => {
    if (hasCombo) {
      onComboQueryDetected();
    }
  }, [hasCombo, onComboQueryDetected]);

  return null;
}

/**
 * Reacts to `/watchlist?intent=<encoded>` (both initial load and Next.js soft
 * navigations from the Rate AI sidebar) so `LazyShoppingIntentPanel` mounts
 * immediately and pre-populates the shopping intent query without waiting for
 * scroll (DOS/Rate#4246). Rendered inside `<Suspense fallback={null}>` so ISR
 * caching stays intact.
 */
function WatchlistIntentUrlWatcher({
  onIntentQueryDetected,
}: {
  readonly onIntentQueryDetected: (
    handoff: AssistantIntentWatchHandoffParams
  ) => void;
}) {
  const searchParams = useSearchParams();
  const rawSearch = searchParams?.toString() ?? '';
  const lastHandledSearchRef = useRef<string>('');

  useEffect(() => {
    const parsed = parseWatchlistIntentHandoffParams(rawSearch);
    if (!parsed) {
      lastHandledSearchRef.current = '';
      return;
    }
    if (lastHandledSearchRef.current === rawSearch) {
      return;
    }
    lastHandledSearchRef.current = rawSearch;
    onIntentQueryDetected(parsed);
  }, [rawSearch, onIntentQueryDetected]);

  return null;
}

/**
 * Defers mounting `WatchlistComboOptimizer` until `node` approaches the
 * viewport (within `options.rootMargin`), the URL already carries combo query
 * parameters, or `beforeprint` fires. Falls back to mounting immediately when
 * `IntersectionObserver` is unavailable, throws, or `node` is missing
 * (DOS/Rate#3949).
 */
export function observeWatchlistComboViewportMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = WATCHLIST_COMBO_OBSERVER_OPTIONS
): () => void {
  if (hasWatchlistComboQueryParams(readSafeWindowSearch())) {
    onEnter();
    return () => {};
  }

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
    try {
      activeObserver?.disconnect();
    } catch {
      // Ignore disconnect errors from hostile/stub observers.
    }
    if (hasBeforePrintListener) {
      hasBeforePrintListener = false;
      try {
        if (
          typeof window !== 'undefined' &&
          typeof window.removeEventListener === 'function'
        ) {
          window.removeEventListener('beforeprint', trigger);
        }
      } catch {
        // Ignore removeEventListener errors from hostile globals.
      }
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
    if (settled) {
      cleanupResources();
      return () => {};
    }
    observer.observe(node);
  } catch {
    cleanupResources();
    if (!settled) {
      settled = true;
      onEnter();
    }
    return () => {};
  }

  if (!settled) {
    try {
      if (
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
      ) {
        window.addEventListener('beforeprint', trigger);
        hasBeforePrintListener = true;
      }
    } catch {
      // Ignore addEventListener errors so the active observer still cleans up cleanly.
    }
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupResources();
  };
}

const COMBO_OPTIMIZER_FALLBACK = (
  <div
    className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[260px] p-[16px] md:p-[24px]"
    aria-busy="true"
    data-testid="watchlist-combo-optimizer"
    data-lazy-section="watchlist-combo-optimizer"
  />
);

const SHOPPING_INTENT_FALLBACK = (
  <div
    id="shopping-intent"
    className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[540px] p-[16px] sm:min-h-[450px] md:p-[24px] lg:min-h-[410px]"
    aria-busy="true"
    data-testid="watchlist-shopping-intent"
    data-lazy-section="watchlist-shopping-intent"
  />
);

export const MIN_WATCHLIST_QUERY_TARGET_VND = 1_000;
export const MAX_WATCHLIST_QUERY_TARGET_PCT = 100;

export type WatchlistUnsubscribeBannerStatus =
  'ready' | 'submitting' | 'confirmed' | 'invalid' | 'unconfigured' | 'error';

export interface WatchlistUnsubscribeBannerState {
  token: string;
  status: WatchlistUnsubscribeBannerStatus;
}

const STRICT_POSITIVE_INT_RE = /^[1-9]\d{0,11}$/;
const STRICT_POSITIVE_PCT_RE = /^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/;
const CLIENT_UNSUBSCRIBE_TOKEN_SYNTAX_RE =
  /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Validates `?target=` on `/watchlist?add=<slug>&target=<value>`.
 * For VND (default), accepts strict finite integers in
 * `[1_000, MAX_VALID_VND_PRICE]`. For PCT (`currency` or `categorySlug`
 * resolving to `'PCT'`), accepts strict finite positive decimals up to 2
 * decimal places in `[MIN_WATCHLIST_TARGET_PRICE_PCT, 100]` (#1875, #2109).
 */
export function parseWatchlistTargetQueryParam(
  raw: unknown,
  currencyOrOptions?:
    | string
    | {
        readonly currency?: string | null;
        readonly categorySlug?: string | null;
      }
    | null
): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const resolvedCurrency =
    typeof currencyOrOptions === 'string'
      ? normalizePriceCurrency(currencyOrOptions)
      : currencyOrOptions && typeof currencyOrOptions === 'object'
        ? resolveListingPriceCurrency({
            currency: currencyOrOptions.currency,
            categorySlug: currencyOrOptions.categorySlug,
          })
        : 'VND';

  if (resolvedCurrency === 'PCT') {
    if (!STRICT_POSITIVE_PCT_RE.test(trimmed)) return null;
    const parsed = Number(trimmed);
    const rounded = Math.round(parsed * 100) / 100;
    if (
      !Number.isFinite(rounded) ||
      rounded < MIN_WATCHLIST_TARGET_PRICE_PCT ||
      rounded > MAX_WATCHLIST_QUERY_TARGET_PCT
    ) {
      return null;
    }
    return rounded;
  }

  if (!STRICT_POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_WATCHLIST_QUERY_TARGET_VND ||
    parsed > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return parsed;
}

export function resolveBoundedWatchlistTargetInput(
  customTarget: unknown,
  fallbackBasePrice?: unknown,
  currency?: string | null
): number {
  const resolvedCurrency = normalizePriceCurrency(currency);
  const num = Number(customTarget);
  if (!Number.isFinite(num) || num <= 0) {
    return sanitizeWatchlistTargetPrice(
      customTarget,
      fallbackBasePrice,
      resolvedCurrency
    );
  }
  if (resolvedCurrency === 'PCT') {
    const rounded = Math.round(num * 100) / 100;
    return Math.max(
      MIN_WATCHLIST_TARGET_PRICE_PCT,
      Math.min(MAX_VALID_VND_PRICE, rounded)
    );
  }
  return Math.max(
    MIN_WATCHLIST_QUERY_TARGET_VND,
    Math.min(MAX_VALID_VND_PRICE, Math.round(num))
  );
}

export function parseWatchlistUnsubscribeQueryParam(
  raw: unknown
): WatchlistUnsubscribeBannerState | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    return { token: '', status: 'invalid' };
  }
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    !CLIENT_UNSUBSCRIBE_TOKEN_SYNTAX_RE.test(cleaned)
  ) {
    return { token: '', status: 'invalid' };
  }
  return { token: cleaned, status: 'ready' };
}

export function resolveWatchlistUnsubscribeResponseStatus(
  httpStatus: number,
  body: unknown
): WatchlistUnsubscribeBannerStatus {
  if (
    typeof httpStatus !== 'number' ||
    !Number.isFinite(httpStatus) ||
    isWatchlistNoContentStatus(httpStatus)
  ) {
    return 'error';
  }
  const rec = isPlainRecord(body) ? body : null;
  if (
    httpStatus >= 200 &&
    httpStatus < 300 &&
    readSafeOwnProp(rec, 'ok') === true &&
    readSafeOwnProp(rec, 'unsubscribed') === true
  ) {
    return 'confirmed';
  }
  const code = readSafeOwnProp(rec, 'code');
  if (
    httpStatus === 503 ||
    code === 'UNSUBSCRIBE_BACKEND_UNCONFIGURED' ||
    code === 'SECRET_UNCONFIGURED'
  ) {
    return 'unconfigured';
  }
  if (httpStatus === 400) {
    return 'invalid';
  }
  return 'error';
}

type WatchlistEntityKind = 'organization' | 'place';

function matchesWatchlistEntityKind(
  kind: WatchlistEntityKind,
  itemOrProduct:
    | (Partial<
        Pick<
          MasterProduct,
          'entity_type' | 'metadata' | 'specifications' | 'category_id' | 'slug'
        >
      > &
        Partial<Pick<WatchlistItem, 'categoryPath'>>)
    | null
    | undefined,
  categoryPathFallback?: string | null
): boolean {
  const isKindCategory =
    kind === 'organization' ? isOrganizationCategorySlug : isPlaceCategorySlug;
  if (!itemOrProduct) {
    const fallbackSlug = categoryPathFallback
      ?.replace(/^\/+/, '')
      .split('/')[0];
    return isKindCategory(fallbackSlug);
  }
  if (itemOrProduct.entity_type === kind) return true;
  const pathSlug = (itemOrProduct.categoryPath ?? categoryPathFallback)
    ?.replace(/^\/+/, '')
    .split('/')[0];
  if (isKindCategory(pathSlug)) return true;
  if (typeof itemOrProduct.slug === 'string' && itemOrProduct.slug) {
    return isKindCategory(
      getMasterProductCategorySlug(itemOrProduct as MasterProduct)
    );
  }
  return false;
}

export function isWatchlistOrganizationEntity(
  itemOrProduct:
    | (Partial<
        Pick<
          MasterProduct,
          'entity_type' | 'metadata' | 'specifications' | 'category_id' | 'slug'
        >
      > &
        Partial<Pick<WatchlistItem, 'categoryPath'>>)
    | null
    | undefined,
  categoryPathFallback?: string | null
): boolean {
  return matchesWatchlistEntityKind(
    'organization',
    itemOrProduct,
    categoryPathFallback
  );
}

/**
 * Combo cart optimization models shippable VND multi-store carts, so
 * organization, place, and PCT-denominated (e.g. bank-savings) entries are excluded.
 */
export function isComboEligibleWatchlistItem(
  item: Pick<WatchlistItem, 'slug' | 'currency' | 'categoryPath'>,
  liveProd?: MasterProduct | null
): boolean {
  if (isWatchlistOrganizationEntity(liveProd ?? null, item.categoryPath)) {
    return false;
  }
  if (
    matchesWatchlistEntityKind('place', liveProd ?? null, item.categoryPath)
  ) {
    return false;
  }
  return resolveWatchlistItemCurrency(item, liveProd) !== 'PCT';
}

export function isComboEligibleCatalogProduct(product: MasterProduct): boolean {
  if (isWatchlistOrganizationEntity(product)) return false;
  if (matchesWatchlistEntityKind('place', product)) return false;
  return (
    resolveListingPriceCurrency({
      categorySlug: getMasterProductCategorySlug(product),
      master: product,
      metadata: product.metadata,
    }) !== 'PCT'
  );
}

export function resolveWatchlistItemCurrency(
  item: Pick<WatchlistItem, 'slug' | 'currency' | 'categoryPath'>,
  liveProd?: MasterProduct | null
): 'VND' | 'PCT' {
  if (item.currency === 'PCT' || item.currency === 'VND') {
    return item.currency;
  }
  const itemCategorySlug =
    item.categoryPath?.replace(/^\/+/, '').split('/')[0] || undefined;
  return resolveListingPriceCurrency({
    categorySlug: itemCategorySlug,
    master: liveProd,
  });
}

export type WatchlistExportCurrencyMode = 'VND' | 'PCT' | 'MIXED';

export function resolveWatchlistCsvCurrencyMode(
  items: readonly WatchlistItem[],
  productBySlug?: ReadonlyMap<string, MasterProduct>
): WatchlistExportCurrencyMode {
  const retailItems = items.filter(
    (item) =>
      !isWatchlistOrganizationEntity(
        productBySlug?.get(item.slug),
        item.categoryPath
      )
  );
  if (retailItems.length === 0) return 'VND';
  let hasVnd = false;
  let hasPct = false;
  for (const item of retailItems) {
    const cur = resolveWatchlistItemCurrency(
      item,
      productBySlug?.get(item.slug)
    );
    if (cur === 'PCT') hasPct = true;
    else hasVnd = true;
    if (hasVnd && hasPct) return 'MIXED';
  }
  return hasPct ? 'PCT' : 'VND';
}

export function buildWatchlistCsvHeaders(
  currencyMode: WatchlistExportCurrencyMode = 'VND'
): string[] {
  const unitSuffix =
    currencyMode === 'PCT'
      ? ' (PCT)'
      : currencyMode === 'MIXED'
        ? ''
        : ' (VND)';
  return [
    'Slug',
    'Product Name',
    'Brand',
    'Category Path',
    `Current Lowest Price${unitSuffix}`,
    `Target Price${unitSuffix}`,
    `Price Spread 10-Platform${unitSuffix}`,
    'Price Spread 10-Platform (%)',
    'Status',
    'Best Merchant',
    'Platform',
    ...RADAR_CSV_HEADERS,
    'PriceCurrency',
  ];
}

export function buildWatchlistCsvRow(params: {
  item: WatchlistItem;
  liveProd?: MasterProduct | null;
  liveDeal?: LiveWatchlistDeal | null;
  radarSignal: RadarSignal;
}): string[] {
  const { item, liveProd, liveDeal, radarSignal } = params;
  const isOrg = isWatchlistOrganizationEntity(liveProd, item.categoryPath);
  const itemCurrency = resolveWatchlistItemCurrency(item, liveProd);
  if (isOrg) {
    return [
      escapeCsvCell(item.slug),
      escapeCsvCell(item.name),
      escapeCsvCell(item.brand),
      escapeCsvCell(item.categoryPath || '/smartphones'),
      escapeCsvCell(''),
      escapeCsvCell(''),
      escapeCsvCell(''),
      escapeCsvCell(''),
      escapeCsvCell('NON_RETAIL'),
      escapeCsvCell(''),
      escapeCsvCell(''),
      ...radarCsvCells(radarSignal).map(escapeCsvCell),
      escapeCsvCell(''),
    ];
  }
  const { currentMin: curMin, currentMax: curMax } =
    resolveWatchlistItemCurrentPrices(item, liveDeal, liveProd);
  const spreadDiffRaw = Math.max(0, curMax - curMin);
  const spreadVnd =
    radarSignal?.priceSpread?.spreadVnd ??
    (itemCurrency === 'PCT'
      ? Math.round(spreadDiffRaw * 100) / 100
      : spreadDiffRaw);
  const spreadPct =
    radarSignal?.priceSpread?.spreadPct ??
    (curMin > 0 ? Math.round(((curMax - curMin) / curMin) * 1000) / 10 : 0);
  const hit = curMin > 0 && curMin <= item.targetPrice;
  return [
    escapeCsvCell(item.slug),
    escapeCsvCell(item.name),
    escapeCsvCell(item.brand),
    escapeCsvCell(item.categoryPath || '/smartphones'),
    escapeCsvCell(curMin),
    escapeCsvCell(item.targetPrice),
    escapeCsvCell(spreadVnd),
    escapeCsvCell(spreadPct),
    escapeCsvCell(hit ? 'TARGET_REACHED' : 'WATCHING'),
    escapeCsvCell(liveDeal?.best_offer?.merchant_name || ''),
    escapeCsvCell(liveDeal?.best_offer?.platform || ''),
    ...radarCsvCells(radarSignal).map(escapeCsvCell),
    escapeCsvCell(itemCurrency),
  ];
}

export interface WatchlistPortfolioStats {
  totalMinVnd: number;
  totalTargetVnd: number;
  totalSpreadSavingsVnd: number;
  vndItemCount: number;
  pctItemCount: number;
  pctMinMin: number;
  pctMinMax: number;
  pctTargetMin: number;
  pctTargetMax: number;
  ratingSum: number;
  ratedCount: number;
}

const WATCHLIST_HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const WATCHLIST_HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const WATCHLIST_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const WATCHLIST_RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);
const MAX_WATCHLIST_RAW_NUMBER_LEN = 64;
const MAX_WATCHLIST_ADDED_AT_LEN = 64;
const MAX_WATCHLIST_FILTER_ITEMS = 1_000;

function safeIsWatchlistArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainWatchlistObject(
  value: unknown
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || safeIsWatchlistArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeWatchlistOwnProp(obj: unknown, key: string): unknown {
  if (!key || WATCHLIST_RESERVED_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  if (!isPlainWatchlistObject(obj)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeWatchlistMapGet<V>(map: unknown, key: string): V | undefined {
  if (!map || typeof map !== 'object' || !key) return undefined;
  try {
    const getFn = (map as ReadonlyMap<string, V>).get;
    if (typeof getFn !== 'function') return undefined;
    return getFn.call(map, key);
  } catch {
    return undefined;
  }
}

function safeWatchlistRecordLookup<V>(
  record: unknown,
  key: string
): V | undefined {
  return safeWatchlistOwnProp(record, key) as V | undefined;
}

function normalizeWatchlistZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function iterateOwnWatchlistEntries(
  items: unknown,
  maxVisited: number,
  visitor: (entry: unknown, index: number) => void
): void {
  if (!safeIsWatchlistArray(items)) return;
  let len = 0;
  try {
    const rawLen = items.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(items);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!WATCHLIST_ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > maxVisited) break;
    let entry: unknown;
    try {
      entry = items[idx];
    } catch {
      continue;
    }
    visitor(entry, idx);
  }
}

export function computeWatchlistPortfolioStats(
  items: readonly WatchlistItem[],
  productBySlug: ReadonlyMap<string, MasterProduct>,
  liveDeals: Readonly<Record<string, LiveWatchlistDeal>>
): WatchlistPortfolioStats {
  const acc: WatchlistPortfolioStats = {
    totalMinVnd: 0,
    totalTargetVnd: 0,
    totalSpreadSavingsVnd: 0,
    vndItemCount: 0,
    pctItemCount: 0,
    pctMinMin: 0,
    pctMinMax: 0,
    pctTargetMin: 0,
    pctTargetMax: 0,
    ratingSum: 0,
    ratedCount: 0,
  };

  iterateOwnWatchlistEntries(items, MAX_WATCHLIST_FILTER_ITEMS, (rawItem) => {
    if (!isPlainWatchlistObject(rawItem)) return;
    const rawSlug = safeWatchlistOwnProp(rawItem, 'slug');
    if (typeof rawSlug !== 'string' || !rawSlug) return;

    const item = rawItem as unknown as WatchlistItem;
    const rawLiveProd = safeWatchlistMapGet<MasterProduct>(
      productBySlug,
      rawSlug
    );
    const liveProd = isPlainWatchlistObject(rawLiveProd)
      ? rawLiveProd
      : undefined;
    const rawLiveDeal = safeWatchlistRecordLookup<LiveWatchlistDeal>(
      liveDeals,
      rawSlug
    );
    const liveDeal = isPlainWatchlistObject(rawLiveDeal)
      ? rawLiveDeal
      : undefined;
    const rawCategoryPath = safeWatchlistOwnProp(rawItem, 'categoryPath');
    const safeCategoryPath =
      typeof rawCategoryPath === 'string' ? rawCategoryPath : '';

    let isOrg = false;
    let itemCurrency: 'VND' | 'PCT' = 'VND';
    try {
      isOrg = isWatchlistOrganizationEntity(liveProd, safeCategoryPath);
      itemCurrency = resolveWatchlistItemCurrency(
        {
          slug: rawSlug,
          categoryPath: safeCategoryPath,
          currency:
            safeWatchlistOwnProp(rawItem, 'currency') === 'PCT'
              ? 'PCT'
              : safeWatchlistOwnProp(rawItem, 'currency') === 'VND'
                ? 'VND'
                : undefined,
        },
        liveProd
      );
    } catch {
      return;
    }

    let userR = 0;
    try {
      userR = liveProd
        ? resolveCompareEffectiveUserRating(liveProd)
        : (sanitizeWatchlistBuyerRating(
            safeWatchlistOwnProp(rawItem, 'buyerRating')
          ) ?? 0);
    } catch {
      userR = 0;
    }
    if (Number.isFinite(userR) && userR > 0) {
      acc.ratingSum =
        (Math.round(acc.ratingSum * 1000) + Math.round(userR * 1000)) / 1000;
      acc.ratedCount += 1;
    }
    if (!isOrg) {
      let curMin = 0;
      let curMax = 0;
      try {
        const prices = resolveWatchlistItemCurrentPrices(
          item,
          liveDeal,
          liveProd
        );
        curMin = prices.currentMin;
        curMax = prices.currentMax;
      } catch {
        return;
      }
      const rawTargetPrice = safeWatchlistOwnProp(rawItem, 'targetPrice');
      const safeTarget = sanitizeWatchlistPrice(rawTargetPrice, itemCurrency);
      if (itemCurrency === 'PCT') {
        acc.pctItemCount += 1;
        if (curMin > 0) {
          acc.pctMinMin =
            acc.pctMinMin > 0 ? Math.min(acc.pctMinMin, curMin) : curMin;
          acc.pctMinMax = Math.max(acc.pctMinMax, curMin);
        }
        if (safeTarget > 0) {
          acc.pctTargetMin =
            acc.pctTargetMin > 0
              ? Math.min(acc.pctTargetMin, safeTarget)
              : safeTarget;
          acc.pctTargetMax = Math.max(acc.pctTargetMax, safeTarget);
        }
      } else {
        acc.vndItemCount += 1;
        acc.totalMinVnd += curMin;
        acc.totalTargetVnd += safeTarget;
        acc.totalSpreadSavingsVnd += Math.max(0, curMax - curMin);
      }
    }
  });

  return acc;
}

export function formatWatchlistPctSummaryRange(
  minVal: number,
  maxVal: number,
  locale?: string | null
): string {
  const safeMin = sanitizeWatchlistPrice(minVal, 'PCT');
  const safeMax = sanitizeWatchlistPrice(maxVal, 'PCT');
  if (safeMin <= 0 && safeMax <= 0) return '-';
  if (safeMin <= 0) return formatListingPrice(safeMax, 'PCT', locale);
  if (safeMax <= safeMin) return formatListingPrice(safeMin, 'PCT', locale);
  return `${formatListingPrice(safeMin, 'PCT', locale, { includeUnitSuffix: false })} - ${formatListingPrice(safeMax, 'PCT', locale)}`;
}

export function addProductToLocalWatchlist(
  p: MasterProduct,
  customTargetVnd?: number | null
): WatchlistItem[] {
  if (isWatchlistOrganizationEntity(p)) {
    return getWatchlist();
  }
  const minP = Number(p.min_price || 0);
  const categorySlug = getMasterProductCategorySlug(p);
  const currency = resolveListingPriceCurrency({
    categorySlug,
    metadata: p.metadata,
  });
  const hasValidCustomTarget =
    typeof customTargetVnd === 'number' &&
    Number.isFinite(customTargetVnd) &&
    customTargetVnd <= MAX_VALID_VND_PRICE &&
    (currency === 'PCT'
      ? customTargetVnd >= MIN_WATCHLIST_TARGET_PRICE_PCT
      : Number.isSafeInteger(customTargetVnd) &&
        customTargetVnd >= MIN_WATCHLIST_QUERY_TARGET_VND);
  const targetP = hasValidCustomTarget
    ? currency === 'PCT'
      ? Math.round(customTargetVnd * 100) / 100
      : customTargetVnd
    : currency === 'PCT'
      ? computeWatchlistTargetPrice(minP, 5, currency)
      : computeWatchlistTargetPrice(minP, 5);
  const thumb = productImageUrl(p);
  const resolvedHref = getMasterProductHref(p);
  const resolvedCategoryPath =
    resolvedHref.replace(`/${p.slug}`, '') || '/smartphones';
  const productRatings = resolveWatchlistProductRatings(p);
  return upsertWatchlistItem({
    slug: p.slug,
    name: p.name,
    brand: p.brand,
    categoryPath: resolvedCategoryPath,
    currency,
    thumbnail: thumb,
    priceWhenAdded: minP,
    targetPrice: targetP,
    addedAt: new Date().toISOString(),
    ...(productRatings.buyerRating !== null
      ? { buyerRating: productRatings.buyerRating }
      : {}),
    ...(productRatings.reviewCount !== null && productRatings.reviewCount > 0
      ? { reviewCount: productRatings.reviewCount }
      : {}),
    ...(productRatings.expertScore10 !== null
      ? { expertScore10: productRatings.expertScore10 }
      : {}),
    ...(p.expert_score_origin
      ? { expertScoreOrigin: p.expert_score_origin }
      : {}),
  });
}

export type WatchlistFilterMode = 'all' | 'target_reached';
export type WatchlistSortMode = 'newest' | 'biggest_drop';

export interface WatchlistResolvedRatings {
  readonly buyerRating: number | null;
  readonly reviewCount: number | null;
  readonly expertScore10: number | null;
  readonly expertStars5: number | null;
  readonly isAutomatedBenchmark?: boolean;
}

export interface WatchlistControlsCopy {
  readonly controlsRegionLabel: string;
  readonly filterGroupLabel: string;
  readonly filterAll: string;
  readonly filterReached: string;
  readonly sortLabel: string;
  readonly sortNewest: string;
  readonly sortBiggestDrop: string;
  readonly emptyFilteredTitle: string;
  readonly emptyFilteredBody: string;
  readonly resetFilterBtn: string;
}

const WATCHLIST_CONTROLS_COPY: Readonly<
  Record<'vi' | 'en', WatchlistControlsCopy>
> = {
  vi: {
    controlsRegionLabel: 'Lọc và sắp xếp danh sách theo dõi',
    filterGroupLabel: 'Lọc danh sách theo dõi',
    filterAll: 'Tất cả',
    filterReached: 'Đạt giá mục tiêu',
    sortLabel: 'Sắp xếp',
    sortNewest: 'Mới thêm gần đây',
    sortBiggestDrop: 'Giảm giá nhiều nhất',
    emptyFilteredTitle: 'Chưa có sản phẩm nào chạm giá mục tiêu',
    emptyFilteredBody:
      'Hệ thống vẫn đang theo dõi giá. Bạn có thể xem lại toàn bộ danh sách hoặc điều chỉnh giá mục tiêu.',
    resetFilterBtn: 'Xem tất cả',
  },
  en: {
    controlsRegionLabel: 'Filter and sort watchlist',
    filterGroupLabel: 'Filter watchlist',
    filterAll: 'All',
    filterReached: 'Target reached',
    sortLabel: 'Sort by',
    sortNewest: 'Newest',
    sortBiggestDrop: 'Biggest price drop',
    emptyFilteredTitle: 'No items have reached your target price yet',
    emptyFilteredBody:
      'Prices are still being tracked. Show all watched items or adjust a target price.',
    resetFilterBtn: 'Show all',
  },
};

export function getWatchlistControlsCopy(
  locale?: string | null
): WatchlistControlsCopy {
  const normalized = toFormatLocale(locale);
  return WATCHLIST_CONTROLS_COPY[normalized] ?? WATCHLIST_CONTROLS_COPY.vi;
}

function readOwnFiniteWatchlistNumber(
  source: unknown,
  key: string
): number | null {
  const raw = safeWatchlistOwnProp(source, key);
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeWatchlistZero(raw) : null;
  }
  if (typeof raw === 'string') {
    if (
      raw.length > MAX_WATCHLIST_RAW_NUMBER_LEN ||
      WATCHLIST_HAS_CONTROL_CHAR_RE.test(raw) ||
      WATCHLIST_HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeWatchlistZero(parsed) : null;
  }
  return null;
}

export function resolveWatchlistProductReviewCount(
  source: unknown
): number | null {
  if (!isPlainWatchlistObject(source)) {
    return null;
  }
  // Respect #3518: explicit authentic_review_count === 0 (including -0 / "-0")
  // means all reviews were filtered out.
  const authentic = readOwnFiniteWatchlistNumber(
    source,
    'authentic_review_count'
  );
  if (authentic !== null && authentic >= 0) {
    return authentic > 0
      ? (sanitizeWatchlistReviewCount(authentic) ?? null)
      : null;
  }
  const total = readOwnFiniteWatchlistNumber(source, 'total_reviews');
  if (total !== null && total > 0) {
    return sanitizeWatchlistReviewCount(total) ?? null;
  }
  const legacyCount = readOwnFiniteWatchlistNumber(source, 'review_count');
  if (legacyCount !== null && legacyCount > 0) {
    return sanitizeWatchlistReviewCount(legacyCount) ?? null;
  }
  return null;
}

export function resolveWatchlistProductRatings(
  product?: MasterProduct | null
): WatchlistResolvedRatings {
  if (!isPlainWatchlistObject(product)) {
    return {
      buyerRating: null,
      reviewCount: null,
      expertScore10: null,
      expertStars5: null,
    };
  }
  let rawBuyer = 0;
  try {
    rawBuyer = resolveCompareEffectiveUserRating(product);
  } catch {
    rawBuyer = 0;
  }
  const buyerRating =
    Number.isFinite(rawBuyer) && rawBuyer > 0
      ? normalizeWatchlistZero(Math.min(5, rawBuyer))
      : null;
  const reviewCount =
    buyerRating !== null ? resolveWatchlistProductReviewCount(product) : null;
  let rawExpert: number | null = null;
  try {
    rawExpert = resolveCompareExpertRating10(product);
  } catch {
    rawExpert = null;
  }
  const expertStars5 =
    rawExpert !== null ? expertScore10ToStars5(rawExpert) : null;
  const normalizedExpert = expertStars5 !== null ? rawExpert : null;
  const isAutomated = isRecordAutomatedBenchmarkOnly(product);
  return {
    buyerRating,
    reviewCount,
    expertScore10: normalizedExpert,
    expertStars5,
    ...(isAutomated ? { isAutomatedBenchmark: true } : {}),
  };
}

export function resolveWatchlistItemRatings(
  item: Pick<
    WatchlistItem,
    | 'slug'
    | 'buyerRating'
    | 'reviewCount'
    | 'expertScore10'
    | 'expertScoreOrigin'
  >,
  liveDeal?: LiveWatchlistDeal | null,
  liveProduct?: MasterProduct | null
): WatchlistResolvedRatings {
  const hasLiveProduct = isPlainWatchlistObject(liveProduct);
  const prodRatings = resolveWatchlistProductRatings(
    hasLiveProduct ? liveProduct : null
  );

  let dealBuyer: number | null = null;
  let dealReviewCount: number | null = null;
  let dealAuthenticExplicitZero = false;
  let dealExpert: number | null = null;
  if (isPlainWatchlistObject(liveDeal)) {
    const dealAuthentic = readOwnFiniteWatchlistNumber(
      liveDeal,
      'authentic_review_count'
    );
    if (dealAuthentic !== null && dealAuthentic === 0) {
      dealAuthenticExplicitZero = true;
    }
    let rawDealBuyer = 0;
    try {
      rawDealBuyer = resolveCompareEffectiveUserRating(
        liveDeal as unknown as Parameters<
          typeof resolveCompareEffectiveUserRating
        >[0]
      );
    } catch {
      rawDealBuyer = 0;
    }
    if (Number.isFinite(rawDealBuyer) && rawDealBuyer > 0) {
      dealBuyer = normalizeWatchlistZero(Math.min(5, rawDealBuyer));
      dealReviewCount = resolveWatchlistProductReviewCount(liveDeal);
    }
    const rawDealExpertTen = readOwnFiniteWatchlistNumber(
      liveDeal,
      'expert_score_10'
    );
    if (
      rawDealExpertTen !== null &&
      rawDealExpertTen > 0 &&
      rawDealExpertTen <= 10
    ) {
      dealExpert = sanitizeWatchlistExpertScore10(rawDealExpertTen) ?? null;
    } else {
      try {
        dealExpert = resolveCompareExpertRating10(
          liveDeal as unknown as Parameters<
            typeof resolveCompareExpertRating10
          >[0]
        );
      } catch {
        dealExpert = null;
      }
    }
  }

  const cachedBuyer =
    sanitizeWatchlistBuyerRating(safeWatchlistOwnProp(item, 'buyerRating')) ??
    null;
  const cachedReviewCount =
    sanitizeWatchlistReviewCount(safeWatchlistOwnProp(item, 'reviewCount')) ??
    null;
  const cachedExpert =
    sanitizeWatchlistExpertScore10(
      safeWatchlistOwnProp(item, 'expertScore10')
    ) ?? null;

  const buyerRating =
    dealBuyer ??
    prodRatings.buyerRating ??
    (hasLiveProduct ? null : cachedBuyer);
  const reviewCount =
    buyerRating === null
      ? null
      : dealAuthenticExplicitZero
        ? null
        : dealBuyer !== null
          ? (dealReviewCount ?? prodRatings.reviewCount)
          : prodRatings.buyerRating !== null
            ? prodRatings.reviewCount
            : hasLiveProduct
              ? null
              : cachedReviewCount;

  const candidateExpert =
    dealExpert ??
    prodRatings.expertScore10 ??
    (hasLiveProduct ? null : cachedExpert);
  const expertStars5 =
    candidateExpert !== null ? expertScore10ToStars5(candidateExpert) : null;
  const normalizedExpert = expertStars5 !== null ? candidateExpert : null;

  const resolvedScoreOrigin =
    readExpertScoreOrigin(liveDeal) ??
    readExpertScoreOrigin(hasLiveProduct ? liveProduct : null) ??
    readExpertScoreOrigin(item);

  const isAutomated =
    resolvedScoreOrigin != null
      ? resolvedScoreOrigin === 'automated_benchmark'
      : isRecordAutomatedBenchmarkOnly(liveDeal) ||
        prodRatings.isAutomatedBenchmark === true ||
        isRecordAutomatedBenchmarkOnly(item);

  return {
    buyerRating,
    reviewCount,
    expertScore10: normalizedExpert,
    expertStars5,
    ...(isAutomated ? { isAutomatedBenchmark: true } : {}),
  };
}

export function isWatchlistItemTargetReached(
  item: Pick<
    WatchlistItem,
    'slug' | 'priceWhenAdded' | 'targetPrice' | 'currency' | 'categoryPath'
  >,
  liveDeal?: Pick<
    LiveWatchlistDeal,
    'current_min_price' | 'current_max_price'
  > | null,
  liveProd?: MasterProduct | null
): boolean {
  if (!isPlainWatchlistObject(item)) return false;
  const rawSlug = safeWatchlistOwnProp(item, 'slug');
  if (typeof rawSlug !== 'string' || !rawSlug) return false;
  const rawCategoryPath = safeWatchlistOwnProp(item, 'categoryPath');
  const safeCategoryPath =
    typeof rawCategoryPath === 'string' ? rawCategoryPath : '';
  const rawCurrency = safeWatchlistOwnProp(item, 'currency');
  const safeCurrency =
    rawCurrency === 'PCT' || rawCurrency === 'VND' ? rawCurrency : undefined;
  const safeLiveProd = isPlainWatchlistObject(liveProd) ? liveProd : null;
  const safeLiveDeal = isPlainWatchlistObject(liveDeal) ? liveDeal : null;

  try {
    if (isWatchlistOrganizationEntity(safeLiveProd, safeCategoryPath)) {
      return false;
    }
    const itemCurrency = resolveWatchlistItemCurrency(
      {
        slug: rawSlug,
        currency: safeCurrency,
        categoryPath: safeCategoryPath,
      },
      safeLiveProd
    );
    const safeTarget = sanitizeWatchlistPrice(
      safeWatchlistOwnProp(item, 'targetPrice'),
      itemCurrency
    );
    if (safeTarget <= 0) return false;
    const safePriceWhenAdded = sanitizeWatchlistPrice(
      safeWatchlistOwnProp(item, 'priceWhenAdded'),
      itemCurrency
    );
    const { currentMin } = resolveWatchlistItemCurrentPrices(
      {
        priceWhenAdded: safePriceWhenAdded,
        currency: safeCurrency,
        categoryPath: safeCategoryPath,
      },
      safeLiveDeal,
      safeLiveProd
    );
    return currentMin > 0 && currentMin <= safeTarget;
  } catch {
    return false;
  }
}

/**
 * Signed percentage drop from `priceWhenAdded` to current lowest price:
 * positive when price dropped, 0 when unchanged, negative when price rose,
 * and null for non-retail organizations or items lacking a valid price pair.
 */
export function computeWatchlistItemDropPct(
  item: Pick<
    WatchlistItem,
    'slug' | 'priceWhenAdded' | 'currency' | 'categoryPath'
  >,
  liveDeal?: Pick<
    LiveWatchlistDeal,
    'current_min_price' | 'current_max_price'
  > | null,
  liveProd?: MasterProduct | null
): number | null {
  if (!isPlainWatchlistObject(item)) return null;
  const rawSlug = safeWatchlistOwnProp(item, 'slug');
  if (typeof rawSlug !== 'string' || !rawSlug) return null;
  const rawCategoryPath = safeWatchlistOwnProp(item, 'categoryPath');
  const safeCategoryPath =
    typeof rawCategoryPath === 'string' ? rawCategoryPath : '';
  const rawCurrency = safeWatchlistOwnProp(item, 'currency');
  const safeCurrency =
    rawCurrency === 'PCT' || rawCurrency === 'VND' ? rawCurrency : undefined;
  const safeLiveProd = isPlainWatchlistObject(liveProd) ? liveProd : null;
  const safeLiveDeal = isPlainWatchlistObject(liveDeal) ? liveDeal : null;

  try {
    if (isWatchlistOrganizationEntity(safeLiveProd, safeCategoryPath)) {
      return null;
    }
    const itemCurrency = resolveWatchlistItemCurrency(
      {
        slug: rawSlug,
        currency: safeCurrency,
        categoryPath: safeCategoryPath,
      },
      safeLiveProd
    );
    const basePrice = sanitizeWatchlistPrice(
      safeWatchlistOwnProp(item, 'priceWhenAdded'),
      itemCurrency
    );
    const { currentMin } = resolveWatchlistItemCurrentPrices(
      {
        priceWhenAdded: basePrice,
        currency: safeCurrency,
        categoryPath: safeCategoryPath,
      },
      safeLiveDeal,
      safeLiveProd
    );
    if (basePrice <= 0 || currentMin <= 0) {
      return null;
    }
    const pct = ((basePrice - currentMin) / basePrice) * 100;
    if (!Number.isFinite(pct)) return null;
    const rounded = Math.round(pct * 100) / 100;
    return normalizeWatchlistZero(rounded);
  } catch {
    return null;
  }
}

function parseWatchlistAddedTimestamp(addedAt: unknown): number | null {
  if (
    typeof addedAt !== 'string' ||
    addedAt.length > MAX_WATCHLIST_ADDED_AT_LEN ||
    WATCHLIST_HAS_CONTROL_CHAR_RE.test(addedAt) ||
    WATCHLIST_HAS_LONE_SURROGATE_RE.test(addedAt)
  ) {
    return null;
  }
  const trimmed = addedAt.trim();
  if (!trimmed) return null;
  const ts = Date.parse(trimmed);
  return Number.isFinite(ts) ? ts : null;
}

export function filterAndSortWatchlistItems(params: {
  readonly items: readonly WatchlistItem[];
  readonly filterMode: WatchlistFilterMode;
  readonly sortMode: WatchlistSortMode;
  readonly productBySlug: ReadonlyMap<string, MasterProduct>;
  readonly liveDeals: Readonly<Record<string, LiveWatchlistDeal>>;
}): WatchlistItem[] {
  if (!isPlainWatchlistObject(params)) return [];
  const rawItems = safeWatchlistOwnProp(params, 'items');
  if (!safeIsWatchlistArray(rawItems)) return [];

  const rawFilterMode = safeWatchlistOwnProp(params, 'filterMode');
  const rawSortMode = safeWatchlistOwnProp(params, 'sortMode');
  const productBySlug = safeWatchlistOwnProp(params, 'productBySlug');
  const liveDeals = safeWatchlistOwnProp(params, 'liveDeals');

  const safeFilter: WatchlistFilterMode =
    rawFilterMode === 'target_reached' ? 'target_reached' : 'all';
  const safeSort: WatchlistSortMode =
    rawSortMode === 'biggest_drop' ? 'biggest_drop' : 'newest';

  const decorated: Array<{
    item: WatchlistItem;
    originalIndex: number;
    targetReached: boolean;
    dropPct: number | null;
    addedTs: number | null;
  }> = [];

  iterateOwnWatchlistEntries(
    rawItems,
    MAX_WATCHLIST_FILTER_ITEMS,
    (rawItem, originalIndex) => {
      if (!isPlainWatchlistObject(rawItem)) return;
      const slug = safeWatchlistOwnProp(rawItem, 'slug');
      if (typeof slug !== 'string' || !slug) return;
      const item = rawItem as unknown as WatchlistItem;
      const rawLiveProd = safeWatchlistMapGet<MasterProduct>(
        productBySlug,
        slug
      );
      const liveProd = isPlainWatchlistObject(rawLiveProd)
        ? rawLiveProd
        : undefined;
      const rawLiveDeal = safeWatchlistRecordLookup<LiveWatchlistDeal>(
        liveDeals,
        slug
      );
      const liveDeal = isPlainWatchlistObject(rawLiveDeal)
        ? rawLiveDeal
        : undefined;
      const targetReached = isWatchlistItemTargetReached(
        item,
        liveDeal,
        liveProd
      );
      if (safeFilter === 'target_reached' && !targetReached) {
        return;
      }
      decorated.push({
        item,
        originalIndex,
        targetReached,
        dropPct: computeWatchlistItemDropPct(item, liveDeal, liveProd),
        addedTs: parseWatchlistAddedTimestamp(
          safeWatchlistOwnProp(rawItem, 'addedAt')
        ),
      });
    }
  );

  if (decorated.length === 0) return [];

  decorated.sort((a, b) => {
    if (safeSort === 'biggest_drop') {
      if (a.dropPct !== null && b.dropPct === null) return -1;
      if (a.dropPct === null && b.dropPct !== null) return 1;
      if (a.dropPct !== null && b.dropPct !== null && a.dropPct !== b.dropPct) {
        return b.dropPct - a.dropPct;
      }
    }
    if (a.addedTs !== null && b.addedTs === null) return -1;
    if (a.addedTs === null && b.addedTs !== null) return 1;
    if (a.addedTs !== null && b.addedTs !== null && a.addedTs !== b.addedTs) {
      return b.addedTs - a.addedTs;
    }
    return a.originalIndex - b.originalIndex;
  });

  return decorated.map((entry) => entry.item);
}

export interface WatchlistCloudSyncStatus {
  readonly ok: boolean;
  readonly message: string;
  readonly needsLogin?: boolean;
}

interface WatchlistWorkspaceProps {
  catalogProducts: MasterProduct[];
  locale?: string;
  /** SSR/unit-test fixture override (#1693). */
  initialItems?: WatchlistItem[];
  /** SSR/unit-test fixture override (#1693). */
  initialEditingSlug?: string | null;
  /** SSR/unit-test fixture override (#1693). */
  initialLiveDeals?: Record<string, LiveWatchlistDeal>;
  /** SSR/unit-test fixture override (#1875). */
  initialUnsubscribeState?: WatchlistUnsubscribeBannerState | null;
  /** SSR/unit-test fixture override (#1883). */
  initialComboSlugs?: readonly string[];
  /** SSR/unit-test fixture override (#1883). */
  initialComboOptions?: Partial<Omit<ComboCartQueryState, 'items'>>;
  /** SSR/unit-test fixture override (#1883). */
  initialComboResult?: ComboCartApiPayload | null;
  /** SSR/unit-test fixture override (#3815). */
  initialFilterMode?: WatchlistFilterMode;
  /** SSR/unit-test fixture override (#3815). */
  initialSortMode?: WatchlistSortMode;
  /** SSR/unit-test fixture override (#4176). */
  initialCloudSyncStatus?: WatchlistCloudSyncStatus | null;
}

export interface LiveWatchlistDeal {
  /** The product page in its own category (#1380). */
  product_href?: string;
  slug: string;
  display_name?: string;
  display_names?: LocalizedDisplayNames;
  current_min_price: number;
  current_max_price: number;
  merchant_count: number;
  platform_count: number;
  offer_platforms: string[];
  /** Optional live rating fields if returned by the watchlist endpoint (#3815). */
  rating_score?: number | null;
  user_rating_weighted?: number | null;
  average_rating?: number | null;
  authentic_review_count?: number | null;
  total_reviews?: number | null;
  expert_rating?: number | null;
  expert_score_10?: number | null;
  expert_score_origin?: ExpertScoreOrigin | null;
  best_offer: {
    id: string;
    title: string;
    price: number;
    original_price: number;
    url: string;
    platform: string;
    merchant_name: string;
    is_official_mall: boolean;
  } | null;
  radar_signal?: RadarSignal;
  /** The entry names an Item with several sizes (DOS/Rate#1278). */
  size_required?: true;
}

const PLATFORM_DISPLAY_LABELS: Record<string, string> = {
  shopee: 'Shopee',
  lazada: 'Lazada',
  tiki: 'Tiki',
  tiktok: 'TikTok Shop',
  cellphones: 'CellphoneS',
  tgdd: 'Thế Giới Di Động',
  fptshop: 'FPT Shop',
  hoangha: 'Hoàng Hà Mobile',
  didongviet: 'Di Động Việt',
  phongvu: 'Phong Vũ',
  dienmayxanh: 'Điện Máy Xanh',
  topzone: 'TopZone',
  gearvn: 'GearVN',
  nguyenkim: 'Nguyễn Kim',
  shopdunk: 'ShopDunk',
  hacom: 'HACOM',
  clickbuy: 'Clickbuy',
  viettelstore: 'Viettel Store',
  pico: 'Pico',
  mediamart: 'MediaMart',
  memoryzone: 'MemoryZone',
  anphatpc: 'An Phát Computer',
  avakids: 'AVAKids',
  pharmacity: 'Pharmacity',
  kidsplaza: 'Kids Plaza',
  concung: 'Con Cưng',
};

const VIETNAMESE_NAMED_PLATFORMS = new Set([
  'tgdd',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'nguyenkim',
  'anphatpc',
  'concung',
]);

function resolveWatchlistPlatformDisplay(platform: string): {
  label: string;
  isVietnamese: boolean;
} {
  const normalized = platform.trim().toLowerCase();
  return {
    label: Object.hasOwn(PLATFORM_DISPLAY_LABELS, normalized)
      ? PLATFORM_DISPLAY_LABELS[normalized]!
      : platform.trim().toUpperCase(),
    isVietnamese: VIETNAMESE_NAMED_PLATFORMS.has(normalized),
  };
}

export function sanitizeWatchlistBestOfferUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const cleaned = rawUrl.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 2048 || !/^https?:\/\//i.test(cleaned)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeWatchlistMarkdownCell(
  value: unknown,
  locale?: string | null
): string {
  if (typeof value !== 'string') return '-';
  const cleaned = collapseWhitespace(
    value.replace(/\p{Cc}+/gu, ' ').replace(/\|/g, '-'),
    locale
  )
    .trim()
    .slice(0, 180);
  return cleaned || '-';
}

export function sanitizeWatchlistCount(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(100_000, Math.round(num));
}

export function formatWatchlistTargetControlAriaLabel(
  visibleLabel: string,
  itemName: unknown
): string {
  const label = visibleLabel
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const name =
    typeof itemName === 'string'
      ? itemName
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\p{Cc}+/gu, '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  if (!name) return label;
  if (!label) return name;
  return `${label}: ${name}`;
}

export function handleWatchlistInlineTargetKeyDown(
  event: {
    key: string;
    keyCode?: number;
    isComposing?: boolean;
    nativeEvent?: {
      isComposing?: boolean;
      keyCode?: number;
    };
    defaultPrevented?: boolean;
    preventDefault: () => void;
  },
  actions: {
    saveTarget: () => void;
    cancelEdit: () => void;
    focusEditTrigger: () => void;
  }
): 'saved' | 'cancelled' | null {
  if (event.defaultPrevented) return null;
  if (event.key === 'Escape') {
    event.preventDefault();
    actions.cancelEdit();
    actions.focusEditTrigger();
    return 'cancelled';
  }
  if (event.key === 'Enter') {
    if (
      event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229
    ) {
      return null;
    }
    event.preventDefault();
    actions.saveTarget();
    actions.focusEditTrigger();
    return 'saved';
  }
  return null;
}

const VALID_WATCHLIST_PRODUCT_HREF_RE =
  /^\/([a-z][a-z0-9-]+)\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,255})$/;
const UNSAFE_WATCHLIST_HREF_SLUG_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;

export function resolveWatchlistDetailHref(
  item: Pick<WatchlistItem, 'slug' | 'categoryPath'>,
  dealInfo?: Pick<LiveWatchlistDeal, 'product_href'> | null,
  live?: MasterProduct | null
): string {
  if (typeof dealInfo?.product_href === 'string') {
    const match = VALID_WATCHLIST_PRODUCT_HREF_RE.exec(dealInfo.product_href);
    const categorySlug = match?.[1];
    const itemSlug = match?.[2];
    if (
      categorySlug &&
      itemSlug &&
      isCanonicalCategorySlug(categorySlug) &&
      !itemSlug.endsWith('.') &&
      !itemSlug.includes('..') &&
      !UNSAFE_WATCHLIST_HREF_SLUG_RE.test(itemSlug)
    ) {
      return dealInfo.product_href;
    }
  }
  if (live) {
    return getMasterProductHref(live);
  }
  const rawCat =
    typeof item.categoryPath === 'string'
      ? item.categoryPath.replace(/^\/+/, '').trim().toLowerCase()
      : '';
  const catSlug = isCanonicalCategorySlug(rawCat) ? rawCat : 'smartphones';
  return getMasterProductHref({
    slug: item.slug,
    metadata: { category_slug: catSlug },
  });
}

export type WatchlistPortfolioMarkdownKey =
  | 'mdHeader'
  | 'mdTotalMin'
  | 'mdTotalTarget'
  | 'mdTotalSpread'
  | 'mdAvgRating'
  | 'mdNoRating'
  | 'mdTableHead'
  | 'mdSourcesCount'
  | 'mdStatusReached'
  | 'mdStatusWatching';

export type WatchlistPortfolioMarkdownTranslator = (
  key: WatchlistPortfolioMarkdownKey,
  values?: Record<string, string | number>
) => string;

function sanitizePortfolioTotalVnd(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

export function resolveWatchlistItemDisplayName(params: {
  item: Pick<WatchlistItem, 'name'>;
  liveDeal?: Pick<LiveWatchlistDeal, 'display_name' | 'display_names'> | null;
  liveProduct?: MasterProduct | null;
  locale: string;
}): string {
  const { item, liveDeal, liveProduct, locale } = params;
  return (
    liveDeal?.display_name?.trim() ||
    liveDeal?.display_names?.[toFormatLocale(locale)]?.trim() ||
    (liveProduct
      ? formatProductDisplayTitle(liveProduct, locale, {
          categorySlug: getMasterProductCategorySlug(liveProduct),
        })
      : item.name)
  );
}

export function buildWatchlistPortfolioMarkdown(params: {
  items: readonly WatchlistItem[];
  productBySlug: ReadonlyMap<string, MasterProduct>;
  liveDeals: Readonly<Record<string, LiveWatchlistDeal>>;
  radarIndex?: Parameters<typeof getRadarSignal>[0];
  portfolioStats: {
    totalMinVnd: number;
    totalTargetVnd: number;
    totalSpreadSavingsVnd: number;
  };
  avgPortfolioRating2d: string | null;
  t: WatchlistPortfolioMarkdownTranslator;
  locale?: string | null;
}): string {
  const {
    items,
    productBySlug,
    liveDeals,
    radarIndex,
    portfolioStats,
    avgPortfolioRating2d,
    t,
  } = params;
  const locale = toFormatLocale(params.locale);
  const hasVndItems = items.some((item) => {
    const liveProd = productBySlug.get(item.slug);
    return (
      !isWatchlistOrganizationEntity(liveProd, item.categoryPath) &&
      resolveWatchlistItemCurrency(item, liveProd) !== 'PCT'
    );
  });
  const lines = [
    t('mdHeader', { count: items.length }),
    ...(hasVndItems
      ? [
          t('mdTotalMin', {
            price: formatNumber(
              sanitizePortfolioTotalVnd(portfolioStats.totalMinVnd),
              locale
            ),
          }),
          t('mdTotalTarget', {
            price: formatNumber(
              sanitizePortfolioTotalVnd(portfolioStats.totalTargetVnd),
              locale
            ),
          }),
          t('mdTotalSpread', {
            price: formatNumber(
              sanitizePortfolioTotalVnd(portfolioStats.totalSpreadSavingsVnd),
              locale
            ),
          }),
        ]
      : []),
    t('mdAvgRating', {
      rating: avgPortfolioRating2d
        ? `${formatPlainDecimal(avgPortfolioRating2d, locale)}/${formatDecimal(5, locale, 1)}`
        : t('mdNoRating'),
    }),
    ``,
    t('mdTableHead'),
    `| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |`,
    ...items.map((item) => {
      const liveProd = productBySlug.get(item.slug);
      const liveDeal = liveDeals[item.slug];
      const isOrg = isWatchlistOrganizationEntity(liveProd, item.categoryPath);
      const itemCategorySlug =
        item.categoryPath?.replace(/^\/+/, '').split('/')[0] || undefined;
      const itemCurrency = resolveWatchlistItemCurrency(item, liveProd);
      const rSig =
        liveDeal?.radar_signal ?? getRadarSignal(radarIndex, item.slug);
      const resolvedItemName = resolveWatchlistItemDisplayName({
        item,
        liveDeal,
        liveProduct: liveProd,
        locale,
      });
      if (isOrg) {
        return `| ${sanitizeWatchlistMarkdownCell(resolvedItemName, locale)} | ${sanitizeWatchlistMarkdownCell(item.brand, locale)} | - | - | - | - | - | - |`;
      }
      const { currentMin: curMin, currentMax: curMax } =
        resolveWatchlistItemCurrentPrices(item, liveDeal, liveProd);
      const fallbackSpreadVnd =
        itemCurrency === 'PCT'
          ? Math.round(Math.max(0, curMax - curMin) * 100) / 100
          : Math.max(0, curMax - curMin);
      const rawSpreadPct = Number(rSig?.priceSpread?.spreadPct);
      const safeSpreadPct =
        Number.isFinite(rawSpreadPct) && rawSpreadPct > 0
          ? Math.min(10_000, rawSpreadPct)
          : 0;
      const spreadCurrency = rSig?.priceSpread?.currency ?? itemCurrency;
      const safeSpreadVnd = sanitizeWatchlistPrice(
        rSig?.priceSpread?.spreadVnd,
        spreadCurrency
      );
      const spreadStr = rSig?.priceSpread
        ? `+${formatPercent(safeSpreadPct, locale)} (${formatWatchlistPrice(safeSpreadVnd, spreadCurrency, locale)})`
        : fallbackSpreadVnd > 0
          ? formatWatchlistPrice(fallbackSpreadVnd, itemCurrency, locale)
          : formatWatchlistPrice(0, itemCurrency, locale);
      const safeTarget = sanitizeWatchlistPrice(item.targetPrice, itemCurrency);
      const hit = curMin > 0 && curMin <= safeTarget;
      const bestOfferStr = liveDeal?.best_offer
        ? `${sanitizeWatchlistMarkdownCell(liveDeal.best_offer.merchant_name, locale)} (${sanitizeWatchlistMarkdownCell(String(liveDeal.best_offer.platform ?? '').toUpperCase(), locale)})`
        : sanitizeWatchlistMarkdownCell(
            t('mdSourcesCount', {
              count: sanitizeWatchlistCount(
                liveDeal?.merchant_count || liveProd?.merchant_count
              ),
            }),
            locale
          );
      return `| ${sanitizeWatchlistMarkdownCell(resolvedItemName, locale)} | ${sanitizeWatchlistMarkdownCell(item.brand, locale)} | ${formatWatchlistPrice(curMin, itemCurrency, locale, itemCategorySlug)} | ${formatWatchlistPrice(safeTarget, itemCurrency, locale, itemCategorySlug)} | ${spreadStr} | ${radarMarkdownCell(rSig, locale)} | ${hit ? t('mdStatusReached') : t('mdStatusWatching')} | ${bestOfferStr} |`;
    }),
  ];
  return lines.join('\n');
}

export function formatWatchlistPortfolioAverageRating(
  ratingSum: number,
  ratedCount: number,
  digits: 1 | 2 = 2
): string | null {
  if (
    !Number.isFinite(ratingSum) ||
    !Number.isFinite(ratedCount) ||
    ratingSum <= 0 ||
    ratedCount < 1
  ) {
    return null;
  }
  const count = BigInt(Math.round(ratedCount));
  const sumThousandths = BigInt(
    formatScoreFixed(ratingSum, 3).replace('.', '')
  );
  const denom = (digits === 1 ? 100n : 10n) * count;
  const scaled = (sumThousandths + denom / 2n) / denom;
  const s = scaled.toString().padStart(digits + 1, '0');
  return `${s.slice(0, -digits)}.${s.slice(-digits)}`;
}

export { cancelUnreadResponseBody };

const MAX_WATCHLIST_CONTENT_TYPE_LENGTH = 512;
const WATCHLIST_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const ABORTED_WATCHLIST_JSON_READ = Symbol('aborted_watchlist_json_read');

function noopWatchlist(): void {}

export type WatchlistFetchResponseLike = {
  readonly ok?: boolean;
  readonly status?: number;
  readonly headers?: { readonly get?: (name: string) => string | null } | null;
  readonly body?: { readonly cancel?: () => unknown } | null;
  readonly json?: () => Promise<unknown>;
};

export function isWatchlistNoContentStatus(status: unknown): boolean {
  return status === 204 || status === 205;
}

export function isWatchlistJsonContentType(
  res: Pick<WatchlistFetchResponseLike, 'headers'> | null | undefined
): boolean {
  let raw: string | null | undefined;
  try {
    const headers = res?.headers;
    if (!headers || typeof headers.get !== 'function') return false;
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_WATCHLIST_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return WATCHLIST_JSON_MEDIA_TYPE_RE.test(mediaType);
}

export async function readWatchlistJsonRecord(
  res: WatchlistFetchResponseLike | null | undefined,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  if (!res) return null;
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  let status: unknown;
  try {
    status = res.status;
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (isWatchlistNoContentStatus(status)) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (!isWatchlistJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return null;
  }
  let jsonFn: unknown;
  try {
    jsonFn = res.json;
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(res);
    return null;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_WATCHLIST_JSON_READ> | null =
    signal
      ? new Promise<typeof ABORTED_WATCHLIST_JSON_READ>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_WATCHLIST_JSON_READ);
            return;
          }
          onAbort = () => {
            cancelUnreadResponseBody(res);
            resolve(ABORTED_WATCHLIST_JSON_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

  let parsed: unknown;
  try {
    const jsonPromise = Promise.resolve().then(() =>
      (jsonFn as (this: unknown) => Promise<unknown>).call(res)
    );
    if (abortPromise) {
      jsonPromise.then(noopWatchlist, noopWatchlist);
      parsed = await Promise.race([jsonPromise, abortPromise]);
    } else {
      parsed = await jsonPromise;
    }
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }

  if (parsed === ABORTED_WATCHLIST_JSON_READ || signal?.aborted) {
    return null;
  }
  return isPlainRecord(parsed) ? parsed : null;
}

export interface WatchlistCloudSyncItemResult {
  readonly slug: string;
  readonly sizeRequired: boolean;
  readonly unauthorized: boolean;
  readonly saved: boolean;
  readonly error: string | null;
}

export async function parseWatchlistCloudSyncResponse(
  slug: string,
  res: WatchlistFetchResponseLike,
  sizeRequiredMessage: string
): Promise<WatchlistCloudSyncItemResult> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return {
      slug,
      sizeRequired: false,
      unauthorized: true,
      saved: false,
      error: null,
    };
  }
  if (isWatchlistNoContentStatus(res.status)) {
    cancelUnreadResponseBody(res);
    return {
      slug,
      sizeRequired: false,
      unauthorized: false,
      saved: false,
      error: null,
    };
  }
  const payload = await readWatchlistJsonRecord(res);
  const sizeRequired =
    typeof res.status === 'number' && isSizeRequiredAnswer(res.status, payload);
  const rawError = readSafeOwnProp(payload, 'error');
  return {
    slug,
    sizeRequired,
    unauthorized: false,
    saved:
      res.ok === true &&
      !isWatchlistNoContentStatus(res.status) &&
      readSafeOwnProp(payload, 'ok') === true &&
      readSafeOwnProp(payload, 'persistedInCloud') === true,
    error: sizeRequired
      ? sizeRequiredMessage
      : typeof rawError === 'string'
        ? rawError
        : null,
  };
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError')
  );
}

export function startWatchlistLiveDealsRefresh({
  slugs,
  locale,
  onDeals,
}: {
  slugs: string;
  locale: string;
  onDeals: (deals: Record<string, LiveWatchlistDeal>) => void;
}): () => void {
  const controller = new AbortController();
  let cancelled = false;

  void fetch(
    `/api/v1/rate/watchlist?slugs=${encodeURIComponent(slugs)}&locale=${encodeURIComponent(toFormatLocale(locale))}`,
    {
      signal: controller.signal,
      redirect: 'error',
    }
  )
    .then((res) => {
      if (
        cancelled ||
        controller.signal.aborted ||
        !res.ok ||
        isWatchlistNoContentStatus(res.status)
      ) {
        cancelUnreadResponseBody(res);
        return null;
      }
      return readWatchlistJsonRecord(res, controller.signal);
    })
    .then((json) => {
      if (cancelled || controller.signal.aborted || !json) return;
      if (readSafeOwnProp(json, 'ok') !== true) return;
      const items = readSafeOwnProp(json, 'items');
      if (isPlainRecord(items)) {
        onDeals(items as Record<string, LiveWatchlistDeal>);
      }
    })
    .catch((err: unknown) => {
      if (cancelled || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      // Fallback to SSR catalogProducts snapshot
    });

  return () => {
    cancelled = true;
    controller.abort();
  };
}

export function startSizePickerLoad({
  slug,
  locale,
  abortRef,
  formatStorage,
  onChoices,
  onFail,
}: {
  slug: string;
  locale: string;
  abortRef: { current: AbortController | null };
  formatStorage: (gb: number) => string;
  onChoices: (choices: WatchlistSizeChoice[]) => void;
  onFail: () => void;
}): Promise<void> {
  abortRef.current?.abort();
  const controller = new AbortController();
  abortRef.current = controller;

  const isCurrent = () =>
    !controller.signal.aborted && abortRef.current === controller;

  return fetch(
    `/api/v1/rate/products/${encodeURIComponent(slug)}?locale=${encodeURIComponent(toFormatLocale(locale))}`,
    {
      signal: controller.signal,
      redirect: 'error',
    }
  )
    .then((res) => {
      if (!isCurrent() || !res.ok || isWatchlistNoContentStatus(res.status)) {
        cancelUnreadResponseBody(res);
        return null;
      }
      return readWatchlistJsonRecord(res, controller.signal);
    })
    .then((json) => {
      if (!isCurrent()) return;
      const data =
        json && readSafeOwnProp(json, 'ok') === true
          ? readSafeOwnProp(json, 'data')
          : null;
      const variants = isPlainRecord(data)
        ? readSafeOwnProp(data, 'variants')
        : null;
      const choices = watchlistSizeChoices(variants, formatStorage);
      if (choices.length > 0) onChoices(choices);
      else onFail();
    })
    .catch((err: unknown) => {
      if (!isCurrent() || isAbortError(err)) return;
      onFail();
    })
    .finally(() => {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    });
}

export async function runWatchlistUnsubscribeSubmit({
  banner,
  submittingRef,
  isMountedRef,
  setBanner,
  clearQueryParam,
}: {
  banner: WatchlistUnsubscribeBannerState | null;
  submittingRef: { current: boolean };
  isMountedRef: { current: boolean };
  setBanner: (next: WatchlistUnsubscribeBannerState) => void;
  clearQueryParam: () => void;
}): Promise<void> {
  if (!isMountedRef.current || submittingRef.current) return;
  if (!banner?.token || banner.status === 'submitting') return;
  const token = banner.token;
  submittingRef.current = true;
  setBanner({ token, status: 'submitting' });
  try {
    const res = await fetch('/api/v1/rate/watchlist/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      redirect: 'error',
    });
    const payload = await readWatchlistJsonRecord(res);
    const nextStatus = resolveWatchlistUnsubscribeResponseStatus(
      res.status,
      payload
    );
    if (!isMountedRef.current) return;
    if (nextStatus === 'confirmed') {
      clearQueryParam();
    }
    setBanner({ token, status: nextStatus });
  } catch {
    if (isMountedRef.current) {
      setBanner({ token, status: 'error' });
    }
  } finally {
    submittingRef.current = false;
  }
}

export async function runWatchlistChooseSizeCloudSync({
  slug,
  targetPrice,
  locale,
  getHeaders,
}: {
  slug: string;
  targetPrice: number;
  locale: string;
  getHeaders: () => Promise<Record<string, string> | null>;
}): Promise<void> {
  try {
    const headers = await getHeaders();
    if (!headers) return;
    const res = await fetch('/api/v1/rate/watchlist', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug,
        targetPrice,
        locale: locale || 'vi',
      }),
      redirect: 'error',
    });
    cancelUnreadResponseBody(res);
  } catch {
    // Local watchlist already updated
  }
}

export async function runWatchlistTargetUpdateCloudSync({
  slug,
  targetPrice,
  locale,
  isMountedRef,
  getHeaders,
  openSizePicker,
}: {
  slug: string;
  targetPrice: number;
  locale: string;
  isMountedRef: { current: boolean };
  getHeaders: () => Promise<Record<string, string> | null>;
  openSizePicker: (slug: string) => void;
}): Promise<void> {
  try {
    const headers = await getHeaders();
    if (!headers) return;
    const res = await fetch('/api/v1/rate/watchlist', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug,
        targetPrice,
        locale: locale || 'vi',
      }),
      redirect: 'error',
    });
    if (res.status === 422) {
      const payload = await readWatchlistJsonRecord(res);
      if (isMountedRef.current && isSizeRequiredAnswer(res.status, payload)) {
        openSizePicker(slug);
      }
    } else {
      cancelUnreadResponseBody(res);
    }
  } catch {
    // Local watchlist already updated
  }
}

export async function runWatchlistCloudAlertsSync({
  items,
  productBySlug,
  locale,
  syncingRef,
  isMountedRef,
  getHeaders,
  setCloudSyncStatus,
  setIsSyncingCloud,
  openSizePicker,
  messages,
}: {
  items: readonly WatchlistItem[];
  productBySlug: ReadonlyMap<string, MasterProduct>;
  locale: string;
  syncingRef: { current: boolean };
  isMountedRef: { current: boolean };
  getHeaders: () => Promise<Record<string, string>>;
  setCloudSyncStatus: (status: WatchlistCloudSyncStatus | null) => void;
  setIsSyncingCloud: (syncing: boolean) => void;
  openSizePicker: (slug: string) => void;
  messages: {
    readonly sizeRequiredTitle: string;
    readonly cloudLoginRequired: string;
    readonly cloudSavedAll: (saved: number) => string;
    readonly cloudSavedPartial: (
      saved: number,
      total: number,
      errorSuffix: string
    ) => string;
    readonly cloudSaveError: string;
  };
}): Promise<void> {
  if (!isMountedRef.current || syncingRef.current || items.length === 0) {
    return;
  }
  syncingRef.current = true;
  setCloudSyncStatus(null);
  setIsSyncingCloud(true);
  try {
    const headers = await getHeaders();
    if (!isMountedRef.current) return;
    const results = await Promise.all(
      items.map(async (item) => {
        const itemCurrency = resolveWatchlistItemCurrency(
          item,
          productBySlug.get(item.slug)
        );
        const res = await fetch('/api/v1/rate/watchlist', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            slug: item.slug,
            targetPrice: resolveBoundedWatchlistTargetInput(
              item.targetPrice,
              item.priceWhenAdded,
              itemCurrency
            ),
            locale: locale || 'vi',
          }),
          redirect: 'error',
        });
        return parseWatchlistCloudSyncResponse(
          item.slug,
          res,
          messages.sizeRequiredTitle
        );
      })
    );
    if (!isMountedRef.current) return;
    if (results.every((r) => r.unauthorized)) {
      setCloudSyncStatus({
        ok: false,
        message: messages.cloudLoginRequired,
        needsLogin: true,
      });
      return;
    }
    const firstSizeRequiredSlug = results.find((r) => r.sizeRequired)?.slug;
    if (firstSizeRequiredSlug) {
      openSizePicker(firstSizeRequiredSlug);
    }
    const saved = results.filter((r) => r.saved).length;
    const firstError = results.find((r) => !r.saved && r.error)?.error;
    setCloudSyncStatus(
      saved === items.length
        ? {
            ok: true,
            message: messages.cloudSavedAll(saved),
          }
        : {
            ok: false,
            message: messages.cloudSavedPartial(
              saved,
              items.length,
              firstError ? ` (${firstError})` : ''
            ),
          }
    );
  } catch {
    if (isMountedRef.current) {
      setCloudSyncStatus({
        ok: false,
        message: messages.cloudSaveError,
      });
    }
  } finally {
    syncingRef.current = false;
    if (isMountedRef.current) {
      setIsSyncingCloud(false);
    }
  }
}

const SAFE_WATCHLIST_CALLBACK_PATH_RE = /^\/(?:(?:vi|en|cs)\/)?watchlist\/?$/;

export function buildWatchlistSignInHref(
  locationLike?: { pathname?: unknown } | null
): string {
  let rawPathname: unknown = undefined;
  try {
    const src =
      locationLike !== undefined
        ? locationLike
        : typeof window !== 'undefined'
          ? window.location
          : null;
    if (src && typeof src === 'object') {
      rawPathname = (src as { pathname?: unknown }).pathname;
    }
  } catch {
    rawPathname = undefined;
  }
  const cleanPath =
    typeof rawPathname === 'string' &&
    SAFE_WATCHLIST_CALLBACK_PATH_RE.test(rawPathname.trim())
      ? rawPathname.trim()
      : '/watchlist';
  return `/login?callbackUrl=${encodeURIComponent(cleanPath)}`;
}

export default function WatchlistWorkspace({
  catalogProducts,
  locale: localeProp,
  initialItems,
  initialEditingSlug,
  initialLiveDeals,
  initialUnsubscribeState,
  initialComboSlugs,
  initialComboOptions,
  initialComboResult,
  initialFilterMode,
  initialSortMode,
  initialCloudSyncStatus,
}: WatchlistWorkspaceProps) {
  const t = useTranslations('watchlist');
  const tStarRating = useTranslations('starRating');
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  const userEmptyAriaLabel = `${locale.toLowerCase().startsWith('en') ? 'User' : 'Người dùng'}: ${tStarRating('empty')}`;
  const controlsCopy = getWatchlistControlsCopy(locale);
  const workspaceId = useId();
  const editBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [items, setItems] = useState<WatchlistItem[]>(initialItems ?? []);
  const [liveDeals, setLiveDeals] = useState<Record<string, LiveWatchlistDeal>>(
    initialLiveDeals ?? {}
  );
  const [filterMode, setFilterMode] = useState<WatchlistFilterMode>(
    initialFilterMode === 'target_reached' ? 'target_reached' : 'all'
  );
  const [sortMode, setSortMode] = useState<WatchlistSortMode>(
    initialSortMode === 'biggest_drop' ? 'biggest_drop' : 'newest'
  );
  const radarIndex = useDealRadarIndex();
  const initialEditItem = initialEditingSlug
    ? (initialItems ?? []).find((x) => x.slug === initialEditingSlug)
    : undefined;
  const initialEditIsOrg = initialEditItem
    ? isWatchlistOrganizationEntity(
        catalogProducts.find((p) => p.slug === initialEditItem.slug),
        initialEditItem.categoryPath
      )
    : false;
  const [editingSlug, setEditingSlug] = useState<string | null>(
    initialEditIsOrg ? null : (initialEditingSlug ?? null)
  );
  const [editTarget, setEditTarget] = useState<number>(
    initialEditItem
      ? resolveBoundedWatchlistTargetInput(
          initialEditItem.targetPrice,
          initialEditItem.priceWhenAdded,
          initialEditItem.currency ??
            resolveListingPriceCurrency({
              categorySlug: initialEditItem.categoryPath
                ?.replace(/^\/+/, '')
                .split('/')[0],
            })
        )
      : 0
  );
  const [cloudSyncStatus, setCloudSyncStatus] =
    useState<WatchlistCloudSyncStatus | null>(initialCloudSyncStatus ?? null);
  const [isSyncingCloud, setIsSyncingCloud] = useState<boolean>(false);
  const [copiedPortfolioMd, setCopiedPortfolioMd] = useState<boolean>(false);
  const [unsubBanner, setUnsubBanner] =
    useState<WatchlistUnsubscribeBannerState | null>(
      initialUnsubscribeState ?? null
    );
  const unsubConfirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const unsubDismissBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevUnsubStatusRef = useRef<WatchlistUnsubscribeBannerStatus | null>(
    initialUnsubscribeState?.status ?? null
  );
  const isMountedRef = useRef<boolean>(true);
  const unsubSubmittingRef = useRef<boolean>(false);
  const syncingCloudRef = useRef<boolean>(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);
  const prioritizeComboOptimizer = (initialComboSlugs?.length ?? 0) >= 2;
  const [comboOptimizerMounted, setComboOptimizerMounted] = useState<boolean>(
    prioritizeComboOptimizer
  );
  const comboSentinelRef = useRef<HTMLDivElement | null>(null);
  const shouldMountComboOptimizer =
    prioritizeComboOptimizer || comboOptimizerMounted;
  const handleMountComboOptimizer = useCallback(() => {
    setComboOptimizerMounted(true);
  }, []);

  useEffect(() => {
    if (shouldMountComboOptimizer) return;
    return observeWatchlistComboViewportMount(
      comboSentinelRef.current,
      handleMountComboOptimizer,
      WATCHLIST_COMBO_OBSERVER_OPTIONS
    );
  }, [shouldMountComboOptimizer, handleMountComboOptimizer]);

  const [shoppingIntentMounted, setShoppingIntentMounted] =
    useState<boolean>(false);
  const [pendingIntentHandoff, setPendingIntentHandoff] =
    useState<AssistantIntentWatchHandoffParams | null>(null);
  const shoppingIntentSentinelRef = useRef<HTMLDivElement | null>(null);
  const handleMountShoppingIntent = useCallback(() => {
    setShoppingIntentMounted(true);
  }, []);
  const handleIntentHandoffDetected = useCallback(
    (handoff: AssistantIntentWatchHandoffParams) => {
      setPendingIntentHandoff(handoff);
      setShoppingIntentMounted(true);
    },
    []
  );
  const handleIntentHandoffConsumed = useCallback(() => {
    setPendingIntentHandoff(null);
    if (typeof window === 'undefined') return;
    try {
      const now = new URL(window.location.href);
      let changed = false;
      for (const key of WATCHLIST_INTENT_HANDOFF_QUERY_KEYS) {
        if (now.searchParams.has(key)) {
          now.searchParams.delete(key);
          changed = true;
        }
      }
      if (changed) {
        window.history.replaceState(
          window.history.state,
          '',
          `${now.pathname}${now.search}${now.hash}`
        );
      }
    } catch {
      // Ignore URL/history errors in restricted environments.
    }
  }, []);

  useEffect(() => {
    if (shoppingIntentMounted) return;
    const urlIntentHandoff = parseWatchlistIntentHandoffParams(
      readSafeWindowSearch()
    );
    if (urlIntentHandoff) {
      setPendingIntentHandoff(urlIntentHandoff);
      setShoppingIntentMounted(true);
      return;
    }
    try {
      if (
        typeof window !== 'undefined' &&
        window.location?.hash === '#shopping-intent'
      ) {
        setShoppingIntentMounted(true);
        return;
      }
    } catch {
      // Ignore location hash errors in restricted environments.
    }
    try {
      const rawSavedIntents =
        typeof window !== 'undefined' && window.localStorage
          ? window.localStorage.getItem('rate_shopping_intents_v1')
          : null;
      if (rawSavedIntents && rawSavedIntents.trim() !== '[]') {
        setShoppingIntentMounted(true);
        return;
      }
    } catch {
      // Fall back to viewport observer when localStorage is restricted.
    }
    return observeWatchlistComboViewportMount(
      shoppingIntentSentinelRef.current,
      handleMountShoppingIntent,
      WATCHLIST_COMBO_OBSERVER_OPTIONS
    );
  }, [shoppingIntentMounted, handleMountShoppingIntent]);

  useEffect(() => {
    const sync = () => setItems(getWatchlist());
    sync();
    return subscribeWatchlist(sync);
  }, []);

  useEffect(() => {
    if (items.length === 0) return;
    const slugs = items.map((x) => x.slug).join(',');
    return startWatchlistLiveDealsRefresh({
      slugs,
      locale,
      onDeals: (deals) => {
        if (isMountedRef.current) {
          setLiveDeals(deals);
        }
      },
    });
  }, [items, locale]);

  const productBySlug = new Map<string, MasterProduct>(
    catalogProducts.map((p) => [p.slug, p])
  );

  const handleQuickAddCatalog = (p: MasterProduct) => {
    addProductToLocalWatchlist(p);
    setFilterMode('all');
  };

  // `/watchlist?add=<slug>&target=<vnd>` (MV3 Side Panel & extension links,
  // DOS/Rate#1158, #1875): add or prefill that product once, then drop both
  // parameters so a reload adds nothing.
  const initialLocaleRef = useRef(locale);
  const initialCatalogProductsRef = useRef(catalogProducts);
  useEffect(() => {
    const url = new URL(window.location.href);
    const hasAdd = url.searchParams.has('add');
    const hasTarget = url.searchParams.has('target');
    if (!hasAdd && !hasTarget) return;
    const raw = (url.searchParams.get('add') ?? '').trim();
    // The product route's own slug rule.
    const slug = /^[a-zA-Z0-9._-]{1,120}$/.test(raw) ? raw : '';
    const rawTarget = url.searchParams.get('target');
    const dropParams = () => {
      const now = new URL(window.location.href);
      now.searchParams.delete('add');
      now.searchParams.delete('target');
      window.history.replaceState(
        window.history.state,
        '',
        `${now.pathname}${now.search}${now.hash}`
      );
    };
    if (!slug) {
      dropParams();
      return;
    }
    const existing = getWatchlist().find(
      (x) => x.slug.toLowerCase() === slug.toLowerCase()
    );
    if (existing) {
      const existingProd = initialCatalogProductsRef.current.find(
        (p) => p.slug.toLowerCase() === existing.slug.toLowerCase()
      );
      if (!isWatchlistOrganizationEntity(existingProd, existing.categoryPath)) {
        const existingCurrency = resolveWatchlistItemCurrency(
          existing,
          existingProd
        );
        const customTarget = parseWatchlistTargetQueryParam(
          rawTarget,
          existingCurrency
        );
        if (customTarget !== null) {
          upsertWatchlistItem({
            ...existing,
            currency: existingCurrency,
            targetPrice: customTarget,
          });
          setEditingSlug(existing.slug);
          setEditTarget(customTarget);
        }
      }
      dropParams();
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    fetch(
      `/api/v1/rate/products/${encodeURIComponent(slug)}?locale=${encodeURIComponent(toFormatLocale(initialLocaleRef.current))}`,
      {
        signal: controller.signal,
        redirect: 'error',
      }
    )
      .then((res) => {
        if (
          cancelled ||
          controller.signal.aborted ||
          !isMountedRef.current ||
          !res.ok ||
          isWatchlistNoContentStatus(res.status)
        ) {
          cancelUnreadResponseBody(res);
          return null;
        }
        return readWatchlistJsonRecord(res, controller.signal);
      })
      .then((json) => {
        if (cancelled || controller.signal.aborted || !isMountedRef.current) {
          return;
        }
        const data =
          json && readSafeOwnProp(json, 'ok') === true
            ? readSafeOwnProp(json, 'data')
            : null;
        const rawProduct = isPlainRecord(data)
          ? readSafeOwnProp(data, 'product')
          : null;
        const product = isPlainRecord(rawProduct)
          ? (rawProduct as unknown as MasterProduct & { display_name?: string })
          : null;
        if (
          product &&
          typeof product.slug === 'string' &&
          product.slug.toLowerCase() === slug.toLowerCase() &&
          !isWatchlistOrganizationEntity(product) &&
          !getWatchlist().some(
            (x) => x.slug.toLowerCase() === product.slug.toLowerCase()
          )
        ) {
          const categorySlug = getMasterProductCategorySlug(product);
          const productCurrency = resolveListingPriceCurrency({
            categorySlug,
            metadata: product.metadata,
          });
          const customTarget = parseWatchlistTargetQueryParam(
            rawTarget,
            productCurrency
          );
          const formattedProduct =
            typeof product.display_name === 'string' &&
            product.display_name.trim()
              ? { ...product, name: product.display_name.trim() }
              : withFormattedDisplayName(product, initialLocaleRef.current, {
                  categorySlug,
                });
          addProductToLocalWatchlist(formattedProduct, customTarget);
          if (customTarget !== null && isMountedRef.current) {
            setEditingSlug(product.slug);
            setEditTarget(customTarget);
          }
        }
      })
      .catch(() => {
        // An unknown, unreachable, or aborted product read adds nothing.
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted && isMountedRef.current) {
          dropParams();
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
    // Runs once per page load.
  }, []);

  const clearUnsubscribeQueryParam = () => {
    if (typeof window === 'undefined') return;
    const now = new URL(window.location.href);
    if (!now.searchParams.has('unsubscribe')) return;
    now.searchParams.delete('unsubscribe');
    window.history.replaceState(
      window.history.state,
      '',
      `${now.pathname}${now.search}${now.hash}`
    );
  };

  // `/watchlist?unsubscribe=<token>` (RFC 8058 mail-scanner safe landing,
  // DOS/Rate#1875): capture the token into component memory and immediately
  // scrub `?unsubscribe=` from the address bar so client telemetry/history
  // never retains the bearer capability or encoded subscriber email.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('unsubscribe')) return;
    const parsed = parseWatchlistUnsubscribeQueryParam(
      url.searchParams.get('unsubscribe')
    );
    clearUnsubscribeQueryParam();
    if (parsed) {
      setUnsubBanner(parsed);
    }
  }, []);

  // Preserve keyboard focus when the Confirm button disables during
  // `'submitting'` and either unmounts (terminal states) or re-enables (`error`).
  useEffect(() => {
    const prev = prevUnsubStatusRef.current;
    const current = unsubBanner?.status ?? null;
    prevUnsubStatusRef.current = current;
    if (prev !== 'submitting' || !current || current === 'submitting') return;
    if (current === 'error') {
      unsubConfirmBtnRef.current?.focus();
    } else {
      unsubDismissBtnRef.current?.focus();
    }
  }, [unsubBanner?.status]);

  const handleDismissUnsubscribe = () => {
    clearUnsubscribeQueryParam();
    setUnsubBanner(null);
  };

  const handleConfirmUnsubscribe = async () => {
    await runWatchlistUnsubscribeSubmit({
      banner: unsubBanner,
      submittingRef: unsubSubmittingRef,
      isMountedRef,
      setBanner: setUnsubBanner,
      clearQueryParam: clearUnsubscribeQueryParam,
    });
  };

  // An entry naming a whole Item needs a size: alerts stay per size
  // (DOS/Rate#1278). The sizes come from the product API's `variants`.
  const [sizePicker, setSizePicker] = useState<{
    slug: string;
    choices: WatchlistSizeChoice[];
  } | null>(null);

  // The entry whose sizes could not be read: it links to its product page.
  const [sizePickerFailed, setSizePickerFailed] = useState<string | null>(null);
  const sizePickerAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      sizePickerAbortRef.current?.abort();
      sizePickerAbortRef.current = null;
    };
  }, []);

  const openSizePicker = (slug: string) => {
    if (!isMountedRef.current) return;
    setSizePickerFailed(null);
    const fail = () => {
      if (!isMountedRef.current) return;
      setSizePickerFailed(slug);
      setSizePicker((open) => (open?.slug === slug ? null : open));
    };
    void startSizePickerLoad({
      slug,
      locale,
      abortRef: sizePickerAbortRef,
      formatStorage: formatStorageLabel,
      onChoices: (choices) => {
        if (!isMountedRef.current) return;
        setSizePicker({ slug, choices });
      },
      onFail: fail,
    });
  };

  const chooseSize = async (
    item: WatchlistItem,
    choice: WatchlistSizeChoice
  ) => {
    if (!isMountedRef.current) return;
    setSizePicker(null);
    // A size already watched keeps its own entry and target.
    const already = getWatchlist().find((x) => x.slug === choice.slug);
    removeWatchlistItem(item.slug);
    if (already) return;
    const itemCurrency = resolveWatchlistItemCurrency(
      item,
      productBySlug.get(item.slug)
    );
    const targetPrice =
      choice.minPrice > 0
        ? computeWatchlistTargetPrice(choice.minPrice, 5, itemCurrency)
        : item.targetPrice;
    upsertWatchlistItem({
      ...item,
      slug: choice.slug,
      name: choice.name,
      currency: itemCurrency,
      priceWhenAdded: choice.minPrice || item.priceWhenAdded,
      targetPrice,
    });
    // The cloud alert moves to the chosen size too, when signed in.
    // Local storage is already updated, so keep dispatching after unmount.
    await runWatchlistChooseSizeCloudSync({
      slug: choice.slug,
      targetPrice,
      locale: locale || 'vi',
      getHeaders: authorizedJsonHeaders,
    });
  };

  const handleUpdateTarget = async (item: WatchlistItem) => {
    if (!isMountedRef.current) return;
    const itemCurrency = resolveWatchlistItemCurrency(
      item,
      productBySlug.get(item.slug)
    );
    const cleanTarget = resolveBoundedWatchlistTargetInput(
      editTarget,
      item.priceWhenAdded,
      itemCurrency
    );
    upsertWatchlistItem({
      ...item,
      currency: itemCurrency,
      targetPrice: cleanTarget,
    });
    setEditingSlug(null);
    editBtnRefs.current.get(item.slug)?.focus();
    // Cloud alerts need a signed-in account; signed-out users keep the local watchlist.
    // Local storage is already updated, so keep dispatching after unmount and only guard UI updates.
    await runWatchlistTargetUpdateCloudSync({
      slug: item.slug,
      targetPrice: cleanTarget,
      locale: locale || 'vi',
      isMountedRef,
      getHeaders: authorizedJsonHeaders,
      openSizePicker,
    });
  };

  const syncableItems = items.filter(
    (item) =>
      !isWatchlistOrganizationEntity(
        productBySlug.get(item.slug),
        item.categoryPath
      )
  );

  const handleSyncAllCloudAlerts = async (e: React.FormEvent) => {
    e.preventDefault();
    await runWatchlistCloudAlertsSync({
      items: syncableItems,
      productBySlug,
      locale,
      syncingRef: syncingCloudRef,
      isMountedRef,
      getHeaders: jsonWriteHeaders,
      setCloudSyncStatus,
      setIsSyncingCloud,
      openSizePicker,
      messages: {
        sizeRequiredTitle: t('sizeRequiredTitle'),
        cloudLoginRequired: t('cloudLoginRequired'),
        cloudSavedAll: (saved) => t('cloudSavedAll', { saved }),
        cloudSavedPartial: (saved, total, errorSuffix) =>
          t('cloudSavedPartial', { saved, total, errorSuffix }),
        cloudSaveError: t('cloudSaveError'),
      },
    });
  };

  const reachedCount = items.filter((item) => {
    const liveProd = productBySlug.get(item.slug);
    const liveDeal = safeWatchlistRecordLookup<LiveWatchlistDeal>(
      liveDeals,
      item.slug
    );
    return isWatchlistItemTargetReached(item, liveDeal, liveProd);
  }).length;

  const visibleItems = filterAndSortWatchlistItems({
    items,
    filterMode,
    sortMode,
    productBySlug,
    liveDeals,
  });

  const portfolioStats = computeWatchlistPortfolioStats(
    items,
    productBySlug,
    liveDeals
  );
  const avgPortfolioRating = Number(
    formatWatchlistPortfolioAverageRating(
      portfolioStats.ratingSum,
      portfolioStats.ratedCount,
      1
    ) ?? 0
  );
  const avgPortfolioRating2d = formatWatchlistPortfolioAverageRating(
    portfolioStats.ratingSum,
    portfolioStats.ratedCount,
    2
  );

  const handleCopyPortfolioMarkdown = async () => {
    if (
      typeof window === 'undefined' ||
      !isMountedRef.current ||
      items.length === 0
    ) {
      return;
    }
    try {
      const md = buildWatchlistPortfolioMarkdown({
        items,
        productBySlug,
        liveDeals,
        radarIndex,
        portfolioStats,
        avgPortfolioRating2d,
        t: (key, values) => t(key, values),
        locale,
      });
      await navigator.clipboard.writeText(md);
      if (!isMountedRef.current) return;
      setCopiedPortfolioMd(true);
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => {
        copyResetTimerRef.current = null;
        if (isMountedRef.current) {
          setCopiedPortfolioMd(false);
        }
      }, 2200);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleDownloadPortfolioCsv = () => {
    if (typeof window === 'undefined' || items.length === 0) return;
    const currencyMode = resolveWatchlistCsvCurrencyMode(items, productBySlug);
    const headers = buildWatchlistCsvHeaders(currencyMode);
    const rows = items.map((item) => {
      const liveProd = productBySlug.get(item.slug);
      const liveDeal = liveDeals[item.slug];
      const rSig =
        liveDeal?.radar_signal ?? getRadarSignal(radarIndex, item.slug);
      const resolvedCsvName = resolveWatchlistItemDisplayName({
        item,
        liveDeal,
        liveProduct: liveProd,
        locale,
      });
      return buildWatchlistCsvRow({
        item: { ...item, name: resolvedCsvName },
        liveProd,
        liveDeal,
        radarSignal: rSig,
      }).join(',');
    });
    const csvContent =
      '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rate-vn-watchlist-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPortfolioJson = () => {
    if (typeof window === 'undefined' || items.length === 0) return;
    const payload = {
      source: 'Rate Watchlist Portfolio',
      exportedAt: new Date().toISOString(),
      portfolioStats,
      items: items.map((item) => {
        const liveProd = productBySlug.get(item.slug);
        const liveDeal = liveDeals[item.slug];
        const isOrg = isWatchlistOrganizationEntity(
          liveProd,
          item.categoryPath
        );
        const itemCurrency = resolveWatchlistItemCurrency(item, liveProd);
        const rSig =
          liveDeal?.radar_signal ?? getRadarSignal(radarIndex, item.slug);
        const { currentMin: curMin, currentMax: curMax } = isOrg
          ? { currentMin: 0, currentMax: 0 }
          : resolveWatchlistItemCurrentPrices(item, liveDeal, liveProd);
        const fallbackSpread =
          itemCurrency === 'PCT'
            ? Math.round(Math.max(0, curMax - curMin) * 100) / 100
            : Math.max(0, curMax - curMin);
        return {
          ...item,
          currency: isOrg ? undefined : itemCurrency,
          currentMinPriceVnd: curMin,
          currentMaxPriceVnd: curMax,
          priceSpread10Platform: rSig?.priceSpread ?? {
            spreadVnd: fallbackSpread,
            spreadPct:
              curMin > 0
                ? Math.round(((curMax - curMin) / curMin) * 1000) / 10
                : 0,
          },
          dealRadar: radarExportFields(rSig),
          targetReached: !isOrg && curMin > 0 && curMin <= item.targetPrice,
          bestOffer: isOrg ? null : liveDeal?.best_offer || null,
        };
      }),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rate-vn-watchlist-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const shoppingIntentSection = (
    <>
      <Suspense fallback={null}>
        <WatchlistIntentUrlWatcher
          onIntentQueryDetected={handleIntentHandoffDetected}
        />
      </Suspense>
      {shoppingIntentMounted ? (
        <Suspense fallback={SHOPPING_INTENT_FALLBACK}>
          <LazyShoppingIntentPanel
            locale={locale || 'vi'}
            handoffIntent={pendingIntentHandoff}
            onHandoffConsumed={handleIntentHandoffConsumed}
          />
        </Suspense>
      ) : (
        <div
          id="shopping-intent"
          ref={shoppingIntentSentinelRef}
          className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[540px] p-[16px] sm:min-h-[450px] md:p-[24px] lg:min-h-[410px]"
          aria-busy="true"
          data-testid="watchlist-shopping-intent"
          data-lazy-section="watchlist-shopping-intent"
        />
      )}
    </>
  );

  const comboOptimizerSection = shouldMountComboOptimizer ? (
    <Suspense fallback={COMBO_OPTIMIZER_FALLBACK}>
      <LazyWatchlistComboOptimizer
        watchedItems={syncableItems.filter((item) =>
          isComboEligibleWatchlistItem(item, productBySlug.get(item.slug))
        )}
        catalogProducts={catalogProducts.filter(isComboEligibleCatalogProduct)}
        locale={locale || 'vi'}
        initialSelectedSlugs={initialComboSlugs}
        initialOptions={initialComboOptions}
        initialResult={initialComboResult}
      />
    </Suspense>
  ) : (
    <>
      <Suspense fallback={null}>
        <WatchlistComboUrlMountWatcher
          onComboQueryDetected={handleMountComboOptimizer}
        />
      </Suspense>
      <div
        ref={comboSentinelRef}
        className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[260px] p-[16px] md:p-[24px]"
        aria-busy="true"
        data-testid="watchlist-combo-optimizer"
        data-lazy-section="watchlist-combo-optimizer"
      />
    </>
  );

  return (
    <div className="mx-auto w-full max-w-[1320px] px-[12px] py-[48px] sm:px-[16px]">
      {/* Header Banner (DESIGN.md v3.0 Dark Obsidian Command Header) */}
      <div className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] md:p-[48px]">
        <div className="flex flex-col items-start justify-between gap-[16px] lg:flex-row lg:items-center">
          <div>
            <span className="rate-eyebrow mb-[8px]">{t('heroBadge')}</span>
            <h1 className="mt-[0px]! mb-[8px]! text-[28px]! leading-[1.25]! font-bold! text-fg-primary! md:text-[32px]!">
              {t('heroTitle', { count: items.length })}
            </h1>
            <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
              {t('heroSubtitle')}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-[8px] lg:justify-end">
            {items.length > 0 && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleCopyPortfolioMarkdown}
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {copiedPortfolioMd
                    ? t('copiedPortfolioMdBtn')
                    : t('copyPortfolioMdBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleDownloadPortfolioCsv}
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {t('exportCsvBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleDownloadPortfolioJson}
                  data-testid="download-watchlist-json-btn"
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {t('exportJsonBtn')}
                </Button>
              </>
            )}
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/email/preferences">
                {t('emailPreferencesBtn')}
              </IntentLink>
            </Button>
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/inspect">{t('inspectLinkBtn')}</IntentLink>
            </Button>
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/smartphones">
                {t('addFromCatalogBtn')}
              </IntentLink>
            </Button>
            {(() => {
              const firstCat = items[0]?.categoryPath || '/smartphones';
              const sameCatItems = items.filter(
                (x) => (x.categoryPath || '/smartphones') === firstCat
              );
              if (sameCatItems.length < 2) return null;
              const catSlug = firstCat.replace(/^\//, '') || 'smartphones';
              return (
                <Button
                  variant="primary"
                  size="sm"
                  wrap
                  asChild
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  <IntentLink
                    href={`/compare?cat=${catSlug}&slugs=${sameCatItems
                      .slice(0, 4)
                      .map((x) => x.slug)
                      .join(',')}`}
                  >
                    {t('compareSameCatBtn', {
                      count: Math.min(4, sameCatItems.length),
                    })}
                  </IntentLink>
                </Button>
              );
            })()}
          </div>
        </div>

        {/* Portfolio Value & Savings Summary Strip (#66, #2109) */}
        {items.length > 0 && (
          <div
            className="mt-[16px] grid grid-cols-2 gap-[16px] border-t-[1px] border-solid border-border-strong/50 pt-[16px] md:grid-cols-12"
            data-testid="watchlist-portfolio-strip"
          >
            {portfolioStats.vndItemCount > 0 && (
              <>
                <div className="col-span-1 md:col-span-3">
                  <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[16px]">
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {t('kpiTotalMinLabel')}
                    </div>
                    <div className="rate-tabular text-[20px] leading-tight font-bold text-fg-primary">
                      {formatPriceVnd(portfolioStats.totalMinVnd, locale)}
                    </div>
                  </div>
                </div>
                <div className="col-span-1 md:col-span-3">
                  <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[16px]">
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {t('kpiTotalTargetLabel')}
                    </div>
                    <div className="rate-tabular text-[20px] leading-tight font-bold text-ink-info">
                      {formatPriceVnd(portfolioStats.totalTargetVnd, locale)}
                    </div>
                  </div>
                </div>
                <div className="col-span-1 md:col-span-3">
                  <div className="h-full rounded-[10px] border-[1px] border-solid border-ink-success/30 bg-[var(--rate-score-user-bg)] p-[16px]">
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {t('kpiSpreadSavingsLabel')}
                    </div>
                    <div className="rate-tabular text-[20px] leading-tight font-bold text-ink-success">
                      +
                      {formatPriceVnd(
                        portfolioStats.totalSpreadSavingsVnd,
                        locale
                      )}
                    </div>
                  </div>
                </div>
              </>
            )}
            {portfolioStats.pctItemCount > 0 && (
              <>
                <div
                  className={
                    portfolioStats.vndItemCount > 0
                      ? 'col-span-1 md:col-span-3'
                      : 'col-span-1 md:col-span-4'
                  }
                >
                  <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[16px]">
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {t('colCurrentLowest')}
                    </div>
                    <div
                      className="rate-tabular text-[20px] leading-tight font-bold text-fg-primary"
                      data-testid="watchlist-pct-current-summary"
                    >
                      {formatWatchlistPctSummaryRange(
                        portfolioStats.pctMinMin,
                        portfolioStats.pctMinMax,
                        locale
                      )}
                    </div>
                  </div>
                </div>
                {portfolioStats.vndItemCount === 0 && (
                  <div className="col-span-1 md:col-span-4">
                    <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[16px]">
                      <div className="mb-[4px] text-[13px] text-fg-secondary">
                        {t('colTargetPrice')}
                      </div>
                      <div
                        className="rate-tabular text-[20px] leading-tight font-bold text-ink-info"
                        data-testid="watchlist-pct-target-summary"
                      >
                        {formatWatchlistPctSummaryRange(
                          portfolioStats.pctTargetMin,
                          portfolioStats.pctTargetMax,
                          locale
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
            <div
              className={
                portfolioStats.vndItemCount === 0 &&
                portfolioStats.pctItemCount > 0
                  ? 'col-span-2 md:col-span-4'
                  : 'col-span-1 md:col-span-3'
              }
            >
              <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[16px]">
                <div className="mb-[4px] text-[13px] text-fg-secondary">
                  {t('kpiAvgRatingLabel')}
                </div>
                <StarRating
                  value={avgPortfolioRating}
                  emptyLabel={t('kpiNoRating')}
                />
              </div>
            </div>
          </div>
        )}

        {syncableItems.length > 0 && (
          <form
            onSubmit={handleSyncAllCloudAlerts}
            className="mt-[16px] grid grid-cols-1 items-center gap-[8px] border-t-[1px] border-solid border-border-strong/50 pt-[16px] md:grid-cols-12"
          >
            <div className="text-[13px] text-fg-secondary md:col-span-8">
              {t('cloudExplain')}
            </div>
            <div className="md:col-span-4">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                wrap
                disabled={isSyncingCloud}
                className="min-h-11 w-full motion-reduce:transition-none sm:min-h-9"
              >
                {isSyncingCloud ? t('cloudSyncingBtn') : t('cloudSyncBtn')}
              </Button>
            </div>
            {cloudSyncStatus && (
              <div
                role="status"
                className={cn(
                  'mt-[4px] flex flex-wrap items-center gap-[6px] text-[13px] font-medium md:col-span-12',
                  cloudSyncStatus.ok ? 'text-ink-success' : 'text-ink-warning'
                )}
              >
                {cloudSyncStatus.ok ? (
                  <CatalogUiIcon
                    name="checkCircle"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                ) : (
                  <CatalogUiIcon
                    name="exclamationTriangle"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                )}
                <span>{cloudSyncStatus.message}</span>
                {cloudSyncStatus.needsLogin && (
                  <IntentLink
                    href={buildWatchlistSignInHref()}
                    data-testid="watchlist-cloud-signin-cta"
                    className="inline-flex min-h-11 items-center font-semibold text-ink-primary underline hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-0"
                  >
                    {t('cloudSignInCta')}
                  </IntentLink>
                )}
              </div>
            )}
          </form>
        )}

        {/* Summary KPI Strip */}
        <div className="mt-[16px] grid grid-cols-1 gap-[16px] border-t-[1px] border-solid border-border-strong/50 pt-[16px] sm:grid-cols-3">
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statWatchingLabel')}
              </div>
              <div className="text-[22px] leading-tight font-bold text-fg-primary">
                {t('statWatchingValue', { count: items.length })}
              </div>
            </div>
          </div>
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statReachedLabel')}
              </div>
              <div className="text-[22px] leading-tight font-bold text-ink-success">
                {t('statReachedValue', { count: reachedCount })}
              </div>
            </div>
          </div>
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statAntiFakeLabel')}
              </div>
              <div className="text-[18px] leading-[1.3] font-bold text-ink-info sm:text-[20px]">
                {t('statAntiFakeValue')}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* RFC 8058 One-Click Unsubscribe Confirmation Banner (#1875) */}
      {unsubBanner && (
        <section
          aria-labelledby={`${workspaceId}-unsub-title`}
          data-testid="watchlist-unsubscribe-banner"
          className="mb-[24px]"
        >
          <Card className="p-[24px] shadow-xs">
            <div className="flex flex-col items-start justify-between gap-[16px] md:flex-row md:items-center">
              <div>
                <h2
                  id={`${workspaceId}-unsub-title`}
                  className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!"
                >
                  {t('unsubTitle')}
                </h2>
                {unsubBanner.status === 'ready' ||
                unsubBanner.status === 'submitting' ? (
                  <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {t('unsubBody')}
                  </p>
                ) : (
                  <div
                    role={
                      unsubBanner.status === 'confirmed' ? 'status' : 'alert'
                    }
                    data-testid="watchlist-unsubscribe-status"
                    className={cn(
                      'flex items-center gap-[6px] text-[13px] font-medium',
                      unsubBanner.status === 'confirmed'
                        ? 'text-ink-success'
                        : 'text-ink-danger'
                    )}
                  >
                    {unsubBanner.status === 'confirmed' ? (
                      <CatalogUiIcon
                        name="checkCircle"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                    ) : (
                      <CatalogUiIcon
                        name="exclamationTriangle"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                    )}
                    {unsubBanner.status === 'confirmed'
                      ? t('unsubSuccess')
                      : unsubBanner.status === 'invalid'
                        ? t('unsubInvalid')
                        : unsubBanner.status === 'unconfigured'
                          ? t('unsubUnconfigured')
                          : t('unsubError')}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-[8px]">
                {(unsubBanner.status === 'ready' ||
                  unsubBanner.status === 'submitting' ||
                  unsubBanner.status === 'error') &&
                  Boolean(unsubBanner.token) && (
                    <Button
                      ref={unsubConfirmBtnRef}
                      type="button"
                      variant="primary"
                      size="sm"
                      wrap
                      disabled={unsubBanner.status === 'submitting'}
                      onClick={() => void handleConfirmUnsubscribe()}
                      data-testid="watchlist-unsubscribe-confirm-btn"
                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                    >
                      {unsubBanner.status === 'submitting'
                        ? t('unsubSubmittingBtn')
                        : t('unsubConfirmBtn')}
                    </Button>
                  )}
                <Button
                  ref={unsubDismissBtnRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleDismissUnsubscribe}
                  data-testid="watchlist-unsubscribe-dismiss-btn"
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {t('unsubDismissBtn')}
                </Button>
              </div>
            </div>
          </Card>
        </section>
      )}

      {/* Prioritize shared combo URLs; otherwise render primary watchlist first */}
      {prioritizeComboOptimizer && comboOptimizerSection}

      {/* Empty State with Quick Add Suggestions */}
      {items.length === 0 ? (
        <Card className="mb-[24px] p-[24px] text-center shadow-xs md:p-[48px]">
          <div className="mb-[16px] flex justify-center text-[40px] text-fg-secondary">
            <CatalogUiIcon name="bell" aria-hidden="true" />
          </div>
          <h2 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
            {t('emptyTitle')}
          </h2>
          <p className="mx-auto! mt-[0px]! mb-[24px]! max-w-[560px] text-[13px]! leading-[1.6]! text-fg-secondary!">
            {t('emptyDescPrefix')} <strong>“{t('emptyDescBtnName')}”</strong>{' '}
            {t('emptyDescSuffix')}
          </p>

          {(() => {
            const quickCatalogProducts = catalogProducts
              .filter((p) => !isWatchlistOrganizationEntity(p))
              .slice(0, 3);
            if (quickCatalogProducts.length === 0) return null;
            return (
              <div className="mt-[8px] grid grid-cols-1 gap-[16px] text-left md:grid-cols-2 lg:grid-cols-3">
                {quickCatalogProducts.map((p) => {
                  const minP = Number(p.min_price || 0);
                  const quickCategorySlug = getMasterProductCategorySlug(p);
                  const quickCurrency = resolveListingPriceCurrency({
                    categorySlug: quickCategorySlug,
                    metadata: p.metadata,
                  });
                  const quickHasUnit = hasListingUnitSuffix(
                    quickCurrency,
                    quickCategorySlug
                  );
                  const quickTarget = computeWatchlistTargetPrice(
                    minP,
                    5,
                    quickCurrency
                  );
                  const thumb = productImageUrl(p);
                  const cardDisplayName = formatProductDisplayTitle(p, locale, {
                    categorySlug: quickCategorySlug,
                  });
                  const quickRatings = resolveWatchlistProductRatings(p);
                  return (
                    <Card
                      key={p.id}
                      tone="elevated"
                      className="flex h-full flex-col p-[16px]"
                    >
                      <div className="mb-[12px] flex items-center gap-[16px]">
                        <ThumbImage
                          src={thumb}
                          alt={cardDisplayName}
                          category={quickCategorySlug}
                          className="rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={64}
                        />
                        <div className="min-w-0 flex-1">
                          <Badge variant="secondary" className="mb-[4px]">
                            {p.brand}
                          </Badge>
                          <h3 className="mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                            {cardDisplayName}
                          </h3>
                          <div className="text-[13px] font-bold text-ink-danger">
                            {formatWatchlistPrice(
                              minP,
                              quickCurrency,
                              locale,
                              quickCategorySlug
                            )}
                          </div>
                        </div>
                      </div>
                      <div
                        className="mb-[12px] flex min-h-[24px] flex-wrap items-center gap-[8px]"
                        data-testid="watchlist-quick-card-ratings"
                      >
                        <span
                          className="rate-user-stars"
                          {...(quickRatings.buyerRating == null
                            ? { title: userEmptyAriaLabel }
                            : {})}
                        >
                          <RatingRoleIcon
                            kind="user"
                            muted={quickRatings.buyerRating == null}
                          />
                          <StarRating
                            value={quickRatings.buyerRating}
                            count={quickRatings.reviewCount ?? undefined}
                            size="sm"
                            showEmptyStars
                            emptyAriaLabel={userEmptyAriaLabel}
                          />
                        </span>
                        <ExpertStarRating
                          score10={quickRatings.expertScore10}
                          size="sm"
                          showEmptyStars
                          isAutomatedBenchmark={
                            quickRatings.isAutomatedBenchmark
                          }
                        />
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        wrap
                        onClick={() => handleQuickAddCatalog(p)}
                        className="mt-auto w-full"
                      >
                        {t(
                          quickHasUnit
                            ? 'quickWatch5PctBtnCurrency'
                            : 'quickWatch5PctBtn',
                          {
                            price: quickHasUnit
                              ? formatListingPrice(
                                  quickTarget,
                                  quickCurrency,
                                  locale,
                                  { categorySlug: quickCategorySlug }
                                )
                              : formatNumber(quickTarget, locale),
                          }
                        )}
                      </Button>
                    </Card>
                  );
                })}
              </div>
            );
          })()}
        </Card>
      ) : (
        <>
          <div
            className="mb-[16px] flex min-h-[44px] flex-wrap items-center justify-between gap-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[16px] py-[8px]"
            role="region"
            aria-label={controlsCopy.controlsRegionLabel}
            data-testid="watchlist-controls-bar"
          >
            <div
              className="flex max-w-full min-w-0 flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
              role="group"
              aria-label={controlsCopy.filterGroupLabel}
            >
              <Button
                type="button"
                variant={filterMode === 'all' ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={filterMode === 'all'}
                onClick={() => setFilterMode('all')}
                data-testid="watchlist-filter-all"
                className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
              >
                {controlsCopy.filterAll} ({formatNumber(items.length, locale)})
              </Button>
              <Button
                type="button"
                variant={
                  filterMode === 'target_reached' ? 'primary' : 'outline'
                }
                size="sm"
                aria-pressed={filterMode === 'target_reached'}
                onClick={() => setFilterMode('target_reached')}
                data-testid="watchlist-filter-reached"
                className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
              >
                {controlsCopy.filterReached} (
                {formatNumber(reachedCount, locale)})
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-[8px]">
              <label
                htmlFor={`${workspaceId}-sort-select`}
                className="text-[13px] font-medium text-fg-secondary"
              >
                {controlsCopy.sortLabel}
              </label>
              <select
                id={`${workspaceId}-sort-select`}
                value={sortMode}
                onChange={(e) =>
                  setSortMode(
                    e.target.value === 'biggest_drop'
                      ? 'biggest_drop'
                      : 'newest'
                  )
                }
                data-testid="watchlist-sort-select"
                className="min-h-11 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[10px] text-[13px] font-medium text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:h-9 sm:min-h-9"
              >
                <option value="newest">{controlsCopy.sortNewest}</option>
                <option value="biggest_drop">
                  {controlsCopy.sortBiggestDrop}
                </option>
              </select>
            </div>
          </div>

          {visibleItems.length === 0 ? (
            <Card
              className="mb-[24px] p-[24px] text-center shadow-xs"
              data-testid="watchlist-filter-empty"
            >
              <h2 className="mt-[0px]! mb-[8px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                {controlsCopy.emptyFilteredTitle}
              </h2>
              <p className="mx-auto! mt-[0px]! mb-[16px]! max-w-[480px] text-[13px]! leading-[1.6]! text-fg-secondary!">
                {controlsCopy.emptyFilteredBody}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => setFilterMode('all')}
                data-testid="watchlist-filter-reset-btn"
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
              >
                {controlsCopy.resetFilterBtn}
              </Button>
            </Card>
          ) : (
            <div
              className="mb-[24px] grid grid-cols-1 gap-[24px] lg:grid-cols-2"
              data-testid="watchlist-items-grid"
            >
              {visibleItems.map((item, itemIndex) => {
                const live = productBySlug.get(item.slug);
                const dealInfo = safeWatchlistRecordLookup<LiveWatchlistDeal>(
                  liveDeals,
                  item.slug
                );
                const itemRatings = resolveWatchlistItemRatings(
                  item,
                  dealInfo,
                  live
                );
                const isItemOrganization = isWatchlistOrganizationEntity(
                  live,
                  item.categoryPath
                );
                const itemCategorySlug =
                  item.categoryPath?.replace(/^\/+/, '').split('/')[0] ?? '';
                const itemCurrency = resolveWatchlistItemCurrency(item, live);
                const itemHasUnit = hasListingUnitSuffix(
                  itemCurrency,
                  itemCategorySlug
                );
                const { currentMin, currentMax } = isItemOrganization
                  ? { currentMin: 0, currentMax: 0 }
                  : resolveWatchlistItemCurrentPrices(item, dealInfo, live);
                const rawDiffFromAdded =
                  currentMin > 0 && item.priceWhenAdded > 0
                    ? currentMin - item.priceWhenAdded
                    : 0;
                const diffFromAdded =
                  itemCurrency === 'PCT'
                    ? Math.round(rawDiffFromAdded * 100) / 100
                    : rawDiffFromAdded;
                const rawDiffFromTarget = currentMin - item.targetPrice;
                const diffFromTarget =
                  itemCurrency === 'PCT'
                    ? Math.round(rawDiffFromTarget * 100) / 100
                    : rawDiffFromTarget;
                const targetReached = isWatchlistItemTargetReached(
                  item,
                  dealInfo,
                  live
                );
                // Canonical Item product_href from /api/v1/rate/watchlist (#1836)
                // takes precedence when valid; catalog master href and stored
                // categoryPath remain the SSR/offline fallbacks (#1380).
                const detailHref = resolveWatchlistDetailHref(
                  item,
                  dealInfo,
                  live
                );
                const isEditing =
                  !isItemOrganization && editingSlug === item.slug;
                const inlineEditorId = `${workspaceId}-target-editor-${itemIndex}`;
                const bestOffer = isItemOrganization
                  ? null
                  : dealInfo?.best_offer || null;
                const bestOfferSafeUrl = bestOffer
                  ? sanitizeWatchlistBestOfferUrl(bestOffer.url)
                  : null;
                const platformCount = sanitizeWatchlistCount(
                  dealInfo?.platform_count || live?.merchant_count
                );
                const radarSignal =
                  dealInfo?.radar_signal ??
                  getRadarSignal(radarIndex, item.slug);
                const parsedAddedTime = Date.parse(item.addedAt);
                const safeAddedDate = Number.isFinite(parsedAddedTime)
                  ? formatDate(parsedAddedTime, locale)
                  : '-';

                const itemDisplayName = resolveWatchlistItemDisplayName({
                  item,
                  liveDeal: dealInfo,
                  liveProduct: live,
                  locale,
                });

                return (
                  <Card
                    key={item.slug}
                    className={cn(
                      'flex h-full flex-col p-[24px] shadow-xs',
                      targetReached &&
                        'border-[2px] border-solid border-ink-success'
                    )}
                  >
                    <div className="mb-[16px] flex items-start justify-between gap-[16px]">
                      <div className="flex items-center gap-[16px]">
                        <ThumbImage
                          src={item.thumbnail}
                          alt={itemDisplayName}
                          category={item.categoryPath}
                          className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px]"
                          size={76}
                        />
                        <div>
                          <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                            <Badge variant="secondary">{item.brand}</Badge>
                            {!isItemOrganization &&
                              (targetReached ? (
                                <Badge
                                  variant="success"
                                  className="max-w-full text-left whitespace-normal"
                                >
                                  {t('badgeTargetReached')}
                                </Badge>
                              ) : (
                                <Badge
                                  variant="warning"
                                  className="max-w-full text-left whitespace-normal"
                                >
                                  {t(
                                    itemCurrency === 'PCT'
                                      ? 'badgeWaitingDropCurrency'
                                      : 'badgeWaitingDrop',
                                    {
                                      diff:
                                        itemCurrency === 'PCT'
                                          ? formatListingPrice(
                                              Math.max(0, diffFromTarget),
                                              itemCurrency,
                                              locale,
                                              { includeUnitSuffix: false }
                                            )
                                          : formatNumber(
                                              Math.max(0, diffFromTarget),
                                              locale
                                            ),
                                    }
                                  )}
                                </Badge>
                              ))}
                          </div>
                          {!isItemOrganization &&
                            (radarSignal.genuineDeal ||
                              radarSignal.fakeSaleTrap ||
                              radarSignal.priceSpread) && (
                              <div
                                className="mb-[4px] flex flex-wrap items-center gap-[4px]"
                                data-testid="watchlist-radar-signal"
                              >
                                {radarSignal.genuineDeal && (
                                  <Badge
                                    variant="success"
                                    className="max-w-full text-left whitespace-normal"
                                  >
                                    {t(
                                      isMultiPlatformFloor(
                                        radarSignal.genuineDeal
                                      )
                                        ? 'radarGenuineBadge'
                                        : 'radarBelowMedianBadge',
                                      {
                                        pct: formatPlainPercent(
                                          radarSignal.genuineDeal
                                            .savingsVsMedianPct,
                                          locale
                                        ),
                                        platform:
                                          radarSignal.genuineDeal.platform.toUpperCase(),
                                      }
                                    )}
                                  </Badge>
                                )}
                                {radarSignal.fakeSaleTrap && (
                                  <Badge
                                    variant="danger"
                                    className="max-w-full text-left whitespace-normal"
                                  >
                                    {t('radarFakeBadge', {
                                      platform:
                                        radarSignal.fakeSaleTrap.platform.toUpperCase(),
                                      pct: formatPlainPercent(
                                        radarSignal.fakeSaleTrap.fakeMarkupPct,
                                        locale
                                      ),
                                    })}
                                  </Badge>
                                )}
                                {radarSignal.priceSpread &&
                                  radarSignal.priceSpread.spreadPct >= 3 &&
                                  (() => {
                                    const spreadCurrency =
                                      radarSignal.priceSpread.currency ??
                                      itemCurrency;
                                    return (
                                      <Badge
                                        variant="warning"
                                        className="max-w-full text-left whitespace-normal"
                                        data-testid="watchlist-price-spread-badge"
                                      >
                                        {t(
                                          spreadCurrency === 'PCT'
                                            ? 'radarSpreadBadgeCurrency'
                                            : 'radarSpreadBadge',
                                          {
                                            pct: formatPlainPercent(
                                              radarSignal.priceSpread.spreadPct,
                                              locale
                                            ),
                                            vnd:
                                              spreadCurrency === 'PCT'
                                                ? formatListingPrice(
                                                    radarSignal.priceSpread
                                                      .spreadVnd,
                                                    spreadCurrency,
                                                    locale,
                                                    { includeUnitSuffix: false }
                                                  )
                                                : formatNumber(
                                                    radarSignal.priceSpread
                                                      .spreadVnd,
                                                    locale
                                                  ),
                                            cheapest:
                                              radarSignal.priceSpread.cheapestPlatform.toUpperCase(),
                                            priciest:
                                              radarSignal.priceSpread.priciestPlatform.toUpperCase(),
                                          }
                                        )}
                                      </Badge>
                                    );
                                  })()}
                              </div>
                            )}
                          <h2 className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                            <IntentLink
                              href={detailHref}
                              data-slot="link"
                              className="text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                            >
                              {itemDisplayName}
                            </IntentLink>
                          </h2>
                          <div className="text-[13px] text-fg-secondary">
                            {t('savedDateLabel', {
                              date: safeAddedDate,
                            })}
                          </div>
                        </div>
                      </div>

                      <CompareQuickToggle
                        includeWatchlist={false}
                        item={{
                          slug: item.slug,
                          name: itemDisplayName,
                          brand: item.brand,
                          categoryPath: item.categoryPath,
                          thumbnail: item.thumbnail,
                          min_price: currentMin,
                        }}
                      />
                    </div>

                    <div
                      className="mb-[16px] flex min-h-[24px] flex-wrap items-center gap-[8px]"
                      data-testid="watchlist-item-ratings"
                    >
                      <span
                        className="rate-user-stars"
                        {...(itemRatings.buyerRating == null
                          ? { title: userEmptyAriaLabel }
                          : {})}
                      >
                        <RatingRoleIcon
                          kind="user"
                          muted={itemRatings.buyerRating == null}
                        />
                        <StarRating
                          value={itemRatings.buyerRating}
                          count={itemRatings.reviewCount ?? undefined}
                          size="sm"
                          showEmptyStars
                          emptyAriaLabel={userEmptyAriaLabel}
                        />
                      </span>
                      <ExpertStarRating
                        score10={itemRatings.expertScore10}
                        size="sm"
                        showEmptyStars
                        isAutomatedBenchmark={itemRatings.isAutomatedBenchmark}
                      />
                    </div>

                    {/* Price Comparison Grid */}
                    {!isItemOrganization && (
                      <div className="mb-[16px] grid grid-cols-1 gap-[8px] sm:grid-cols-3">
                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px] text-center">
                          <div className="text-[13px] text-fg-secondary">
                            {t('colCurrentLowest')}
                          </div>
                          <div className="font-bold text-ink-danger">
                            {formatWatchlistPrice(
                              currentMin,
                              itemCurrency,
                              locale,
                              itemCategorySlug
                            )}
                          </div>
                          <div className="text-[13px] text-fg-secondary">
                            {currentMin !== currentMax
                              ? t(
                                  itemHasUnit
                                    ? 'highestPriceSubCurrency'
                                    : 'highestPriceSub',
                                  {
                                    price: itemHasUnit
                                      ? formatListingPrice(
                                          currentMax,
                                          itemCurrency,
                                          locale,
                                          { categorySlug: itemCategorySlug }
                                        )
                                      : formatNumber(currentMax, locale),
                                  }
                                )
                              : t('sellersCountSub', {
                                  count:
                                    sanitizeWatchlistCount(
                                      dealInfo?.merchant_count ||
                                        live?.merchant_count
                                    ) || 1,
                                })}
                          </div>
                        </div>
                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px] text-center">
                          <div className="text-[13px] text-fg-secondary">
                            {t('colPriceWhenAdded')}
                          </div>
                          <div className="font-semibold text-fg-primary">
                            {formatWatchlistPrice(
                              item.priceWhenAdded,
                              itemCurrency,
                              locale,
                              itemCategorySlug
                            )}
                          </div>
                          <div
                            className={cn(
                              'text-[13px]',
                              diffFromAdded < 0
                                ? 'font-semibold text-ink-success'
                                : diffFromAdded > 0
                                  ? 'text-ink-danger'
                                  : 'text-fg-secondary'
                            )}
                          >
                            {diffFromAdded === 0
                              ? t('diffUnchanged')
                              : diffFromAdded < 0
                                ? t(
                                    itemCurrency === 'PCT'
                                      ? 'diffDroppedCurrency'
                                      : 'diffDropped',
                                    {
                                      diff:
                                        itemCurrency === 'PCT'
                                          ? formatListingPrice(
                                              Math.abs(diffFromAdded),
                                              itemCurrency,
                                              locale,
                                              { includeUnitSuffix: false }
                                            )
                                          : formatNumber(
                                              Math.abs(diffFromAdded),
                                              locale
                                            ),
                                    }
                                  )
                                : t(
                                    itemCurrency === 'PCT'
                                      ? 'diffIncreasedCurrency'
                                      : 'diffIncreased',
                                    {
                                      diff:
                                        itemCurrency === 'PCT'
                                          ? formatListingPrice(
                                              diffFromAdded,
                                              itemCurrency,
                                              locale,
                                              { includeUnitSuffix: false }
                                            )
                                          : formatNumber(diffFromAdded, locale),
                                    }
                                  )}
                          </div>
                        </div>
                        <div className="rounded-[10px] border-[1px] border-solid border-ink-primary/25 bg-brand-bg p-[8px] text-center">
                          <div className="text-[13px] text-ink-primary">
                            {t('colTargetPrice')}
                          </div>
                          <div className="font-bold text-ink-primary">
                            ≤{' '}
                            {formatWatchlistPrice(
                              item.targetPrice,
                              itemCurrency,
                              locale,
                              itemCategorySlug
                            )}
                          </div>
                          <Button
                            ref={(el) => {
                              if (el) {
                                editBtnRefs.current.set(item.slug, el);
                              } else {
                                editBtnRefs.current.delete(item.slug);
                              }
                            }}
                            type="button"
                            variant="ghost"
                            size="sm"
                            wrap
                            aria-expanded={isEditing}
                            aria-controls={inlineEditorId}
                            aria-label={formatWatchlistTargetControlAriaLabel(
                              t('editTargetBtn'),
                              itemDisplayName
                            )}
                            onClick={() => {
                              if (isEditing) {
                                setEditingSlug(null);
                                return;
                              }
                              setEditingSlug(item.slug);
                              setEditTarget(
                                resolveBoundedWatchlistTargetInput(
                                  item.targetPrice,
                                  currentMin || item.priceWhenAdded,
                                  itemCurrency
                                )
                              );
                            }}
                            className="mt-[4px] min-h-11 motion-reduce:transition-none sm:min-h-9"
                          >
                            {t('editTargetBtn')}
                          </Button>
                        </div>
                      </div>
                    )}

                    {!isItemOrganization &&
                      (dealInfo?.size_required ||
                        sizePicker?.slug === item.slug) && (
                        <div
                          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/25 bg-status-warn-bg px-[16px] py-[8px] text-status-warn-fg"
                          data-testid="watchlist-size-required"
                        >
                          <div
                            className="mb-[4px] text-[13px] font-semibold"
                            id={`size-required-${item.slug}`}
                          >
                            {t('sizeRequiredTitle')}
                          </div>
                          {sizePickerFailed === item.slug && (
                            <div className="mb-[4px] text-[13px]">
                              {t('sizeRequiredUnavailable')}{' '}
                              <IntentLink
                                href={detailHref}
                                data-slot="link"
                                className="font-semibold text-status-warn-fg underline transition-colors hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                                aria-label={t('labelWithItem', {
                                  label: t('sizeRequiredProductLink'),
                                  name: itemDisplayName,
                                })}
                              >
                                {t('sizeRequiredProductLink')}
                              </IntentLink>
                            </div>
                          )}
                          {sizePicker?.slug === item.slug ? (
                            <div
                              className="flex flex-wrap gap-[8px]"
                              role="group"
                              aria-labelledby={`size-required-${item.slug}`}
                            >
                              {sizePicker.choices.map((choice) => (
                                <Button
                                  key={choice.slug}
                                  type="button"
                                  variant="outline-primary"
                                  size="sm"
                                  wrap
                                  onClick={() => void chooseSize(item, choice)}
                                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                                >
                                  {choice.label}
                                  {choice.minPrice > 0 &&
                                    ` · ${formatWatchlistPrice(choice.minPrice, itemCurrency, locale)}`}
                                </Button>
                              ))}
                            </div>
                          ) : (
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              wrap
                              onClick={() => openSizePicker(item.slug)}
                              aria-label={t('labelWithItem', {
                                label: t('sizeRequiredCta'),
                                name: itemDisplayName,
                              })}
                              className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                            >
                              {t('sizeRequiredCta')}
                            </Button>
                          )}
                        </div>
                      )}

                    {bestOffer && (
                      <div
                        className={cn(
                          'mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid px-[16px] py-[8px]',
                          targetReached
                            ? 'border-status-good-fg/25 bg-status-good-bg text-status-good-fg'
                            : 'border-border-subtle bg-elevated text-fg-primary'
                        )}
                      >
                        <div className="flex flex-wrap items-center gap-[4px] text-[13px]">
                          <span className="font-semibold">
                            {t('bestOfferPrefix', { count: platformCount })}
                          </span>{' '}
                          <Badge variant="default">
                            {(() => {
                              const bestOfferPlatform =
                                resolveWatchlistPlatformDisplay(
                                  bestOffer.platform
                                );
                              return (
                                <ContentText
                                  text={bestOfferPlatform.label}
                                  locale={locale || 'vi'}
                                  lang={
                                    (locale || 'vi') !== 'vi' &&
                                    bestOfferPlatform.isVietnamese
                                      ? 'vi'
                                      : undefined
                                  }
                                />
                              );
                            })()}
                          </Badge>
                          <span className="font-medium">
                            <ContentText
                              text={bestOffer.merchant_name}
                              locale={locale || 'vi'}
                            />
                          </span>{' '}
                          {bestOffer.is_official_mall && (
                            <Badge variant="success">
                              {t('officialMallBadge')}
                            </Badge>
                          )}
                        </div>
                        {bestOfferSafeUrl &&
                          (() => {
                            const offerAmount =
                              sanitizeWatchlistPrice(
                                bestOffer.price,
                                itemCurrency
                              ) || currentMin;
                            const openDealText = t(
                              itemHasUnit
                                ? 'openDealLinkCurrency'
                                : 'openDealLink',
                              {
                                price: itemHasUnit
                                  ? formatListingPrice(
                                      offerAmount,
                                      itemCurrency,
                                      locale,
                                      { categorySlug: itemCategorySlug }
                                    )
                                  : formatNumber(offerAmount, locale),
                              }
                            );
                            const outbound = buildAffiliateOutboundLink(
                              bestOfferSafeUrl,
                              { placement: 'watchlist_deal' }
                            );
                            return (
                              <a
                                href={outbound.href}
                                target="_blank"
                                rel={
                                  outbound.isAffiliate
                                    ? 'noopener noreferrer sponsored'
                                    : 'noopener noreferrer'
                                }
                                data-slot="link"
                                className="inline-flex min-h-11 items-center text-[13px] font-semibold text-ink-primary no-underline transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-0"
                                aria-label={t('labelWithItem', {
                                  label: openDealText,
                                  name: itemDisplayName,
                                })}
                              >
                                {openDealText}
                              </a>
                            );
                          })()}
                      </div>
                    )}

                    {isEditing && (
                      <div
                        id={inlineEditorId}
                        className="mb-[16px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
                      >
                        <Input
                          type="number"
                          aria-label={formatWatchlistTargetControlAriaLabel(
                            t('targetInputLabel'),
                            itemDisplayName
                          )}
                          step={
                            itemCurrency === 'PCT'
                              ? 0.05
                              : editTarget > 0 && editTarget % 10_000 !== 0
                                ? 1000
                                : currentMin > 0 && currentMin < 2_000_000
                                  ? 10000
                                  : 100000
                          }
                          min={
                            itemCurrency === 'PCT'
                              ? MIN_WATCHLIST_TARGET_PRICE_PCT
                              : editTarget > 0 && editTarget < 10_000
                                ? MIN_WATCHLIST_QUERY_TARGET_VND
                                : 10000
                          }
                          value={editTarget}
                          onChange={(e) =>
                            setEditTarget(Number(e.target.value || 0))
                          }
                          onKeyDown={(e) => {
                            handleWatchlistInlineTargetKeyDown(e, {
                              saveTarget: () => {
                                void handleUpdateTarget(item);
                              },
                              cancelEdit: () => setEditingSlug(null),
                              focusEditTrigger: () =>
                                editBtnRefs.current.get(item.slug)?.focus(),
                            });
                          }}
                          className="min-h-11 flex-1 font-semibold sm:h-9 sm:min-h-9"
                        />
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          wrap
                          onClick={() => void handleUpdateTarget(item)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && !e.defaultPrevented) {
                              e.preventDefault();
                              setEditingSlug(null);
                              editBtnRefs.current.get(item.slug)?.focus();
                            }
                          }}
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('saveBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          wrap
                          onClick={() => {
                            setEditingSlug(null);
                            editBtnRefs.current.get(item.slug)?.focus();
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && !e.defaultPrevented) {
                              e.preventDefault();
                              setEditingSlug(null);
                              editBtnRefs.current.get(item.slug)?.focus();
                            }
                          }}
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          {t('cancelBtn')}
                        </Button>
                      </div>
                    )}

                    <div className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                      <Button
                        type="button"
                        variant="outline-primary"
                        size="sm"
                        wrap
                        onClick={() => removeWatchlistItem(item.slug)}
                        aria-label={t('removeFromWatchlistAria', {
                          name: itemDisplayName,
                        })}
                        className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                      >
                        {t('removeFromWatchlistBtn')}
                      </Button>
                      <div className="flex flex-wrap gap-[8px]">
                        {!isItemOrganization && (
                          <Button
                            variant="outline-primary"
                            size="sm"
                            wrap
                            asChild
                            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                          >
                            <IntentLink
                              href={`${detailHref}#price-history-section`}
                              aria-label={t('priceChartAria', {
                                name: itemDisplayName,
                              })}
                            >
                              {t('priceChartLink')}
                            </IntentLink>
                          </Button>
                        )}
                        <Button
                          variant="primary"
                          size="sm"
                          wrap
                          asChild
                          className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                        >
                          <IntentLink
                            href={detailHref}
                            aria-label={t('viewBestSellersAria', {
                              name: itemDisplayName,
                            })}
                          >
                            {t('viewBestSellersLink')}
                          </IntentLink>
                        </Button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </>
      )}

      {shoppingIntentSection}

      {!prioritizeComboOptimizer && comboOptimizerSection}
    </div>
  );
}
