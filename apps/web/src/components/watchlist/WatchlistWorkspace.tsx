'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import { BsBell, BsCheckCircle, BsExclamationTriangle } from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import { escapeCsvCell } from '@/lib/csv-safe';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import { formatScoreFixed } from '@/lib/rating-display';
import {
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  formatWatchlistPrice,
  getWatchlist,
  removeWatchlistItem,
  resolveWatchlistItemCurrentPrices,
  sanitizeWatchlistPrice,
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
} from '@/lib/deal-radar';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  authorizedJsonHeaders,
  jsonWriteHeaders,
} from '@/lib/auth/access-token';
import {
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  productImageUrl,
} from '@/lib/rate-domain-core';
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
  formatPlainNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  toFormatLocale,
} from '@/lib/locale-format';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import WatchlistComboOptimizer, {
  type ComboCartApiPayload,
  type ComboCartQueryState,
} from './WatchlistComboOptimizer';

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
  const rec =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (
    httpStatus >= 200 &&
    httpStatus < 300 &&
    rec?.ok === true &&
    rec?.unsubscribed === true
  ) {
    return 'confirmed';
  }
  if (
    httpStatus === 503 ||
    rec?.code === 'UNSUBSCRIBE_BACKEND_UNCONFIGURED' ||
    rec?.code === 'SECRET_UNCONFIGURED'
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

export function computeWatchlistPortfolioStats(
  items: readonly WatchlistItem[],
  productBySlug: ReadonlyMap<string, MasterProduct>,
  liveDeals: Readonly<Record<string, LiveWatchlistDeal>>
): WatchlistPortfolioStats {
  return items.reduce<WatchlistPortfolioStats>(
    (acc, item) => {
      const liveProd = productBySlug.get(item.slug);
      const liveDeal = liveDeals[item.slug];
      const isOrg = isWatchlistOrganizationEntity(liveProd, item.categoryPath);
      const itemCurrency = resolveWatchlistItemCurrency(item, liveProd);
      const userR = liveProd ? resolveCompareEffectiveUserRating(liveProd) : 0;
      if (userR > 0) {
        acc.ratingSum =
          (Math.round(acc.ratingSum * 1000) + Math.round(userR * 1000)) / 1000;
        acc.ratedCount += 1;
      }
      if (!isOrg) {
        const { currentMin: curMin, currentMax: curMax } =
          resolveWatchlistItemCurrentPrices(item, liveDeal, liveProd);
        if (itemCurrency === 'PCT') {
          acc.pctItemCount += 1;
          if (curMin > 0) {
            acc.pctMinMin =
              acc.pctMinMin > 0 ? Math.min(acc.pctMinMin, curMin) : curMin;
            acc.pctMinMax = Math.max(acc.pctMinMax, curMin);
          }
          const safeTarget = sanitizeWatchlistPrice(item.targetPrice, 'PCT');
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
          acc.totalTargetVnd += item.targetPrice;
          acc.totalSpreadSavingsVnd += Math.max(0, curMax - curMin);
        }
      }
      return acc;
    },
    {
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
    }
  );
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
  });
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
}

export interface LiveWatchlistDeal {
  /** The product page in its own category (#1380). */
  product_href?: string;
  slug: string;
  display_names?: LocalizedDisplayNames;
  current_min_price: number;
  current_max_price: number;
  merchant_count: number;
  platform_count: number;
  offer_platforms: string[];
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
        ? `${formatPlainNumber(avgPortfolioRating2d, locale)}/${formatDecimal(5, locale, 1)}`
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
      const resolvedItemName =
        liveDeal?.display_names?.[toFormatLocale(locale)] ??
        (liveProd ? formatProductDisplayTitle(liveProd, locale) : item.name);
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
}: WatchlistWorkspaceProps) {
  const t = useTranslations('watchlist');
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  const workspaceId = useId();
  const editBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [items, setItems] = useState<WatchlistItem[]>(initialItems ?? []);
  const [liveDeals, setLiveDeals] = useState<Record<string, LiveWatchlistDeal>>(
    initialLiveDeals ?? {}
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
  const [cloudSyncStatus, setCloudSyncStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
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

  useEffect(() => {
    const sync = () => setItems(getWatchlist());
    sync();
    return subscribeWatchlist(sync);
  }, []);

  useEffect(() => {
    if (items.length === 0) return;
    const slugs = items.map((x) => x.slug).join(',');
    let cancelled = false;
    fetch(`/api/v1/rate/watchlist?slugs=${encodeURIComponent(slugs)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.ok && json.items) {
          setLiveDeals(json.items as Record<string, LiveWatchlistDeal>);
        }
      })
      .catch(() => {
        // Fallback to SSR catalogProducts snapshot
      });
    return () => {
      cancelled = true;
    };
  }, [items]);

  const productBySlug = new Map<string, MasterProduct>(
    catalogProducts.map((p) => [p.slug, p])
  );

  const handleQuickAddCatalog = (p: MasterProduct) => {
    addProductToLocalWatchlist(p);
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
    fetch(`/api/v1/rate/products/${encodeURIComponent(slug)}`, {
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (cancelled) return;
        const product = json?.ok ? (json.data?.product as MasterProduct) : null;
        if (
          product?.slug &&
          product.slug.toLowerCase() === slug.toLowerCase() &&
          !isWatchlistOrganizationEntity(product) &&
          !getWatchlist().some(
            (x) => x.slug.toLowerCase() === product.slug.toLowerCase()
          )
        ) {
          const productCurrency = resolveListingPriceCurrency({
            categorySlug: getMasterProductCategorySlug(product),
            metadata: product.metadata,
          });
          const customTarget = parseWatchlistTargetQueryParam(
            rawTarget,
            productCurrency
          );
          addProductToLocalWatchlist(
            withFormattedDisplayName(product, initialLocaleRef.current),
            customTarget
          );
          if (customTarget !== null) {
            setEditingSlug(product.slug);
            setEditTarget(customTarget);
          }
        }
      })
      .catch(() => {
        // An unknown, unreachable, or aborted product read adds nothing.
      })
      .finally(() => {
        if (!cancelled) dropParams();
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
    if (!unsubBanner?.token || unsubBanner.status === 'submitting') return;
    const token = unsubBanner.token;
    setUnsubBanner({ token, status: 'submitting' });
    try {
      const res = await fetch('/api/v1/rate/watchlist/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const payload: unknown = await res.json().catch(() => null);
      const nextStatus = resolveWatchlistUnsubscribeResponseStatus(
        res.status,
        payload
      );
      if (nextStatus === 'confirmed') {
        clearUnsubscribeQueryParam();
      }
      setUnsubBanner({ token, status: nextStatus });
    } catch {
      setUnsubBanner({ token, status: 'error' });
    }
  };

  // An entry naming a whole Item needs a size: alerts stay per size
  // (DOS/Rate#1278). The sizes come from the product API's `variants`.
  const [sizePicker, setSizePicker] = useState<{
    slug: string;
    choices: WatchlistSizeChoice[];
  } | null>(null);

  // The entry whose sizes could not be read: it links to its product page.
  const [sizePickerFailed, setSizePickerFailed] = useState<string | null>(null);

  const openSizePicker = (slug: string) => {
    setSizePickerFailed(null);
    const fail = () => {
      setSizePickerFailed(slug);
      setSizePicker((open) => (open?.slug === slug ? null : open));
    };
    fetch(`/api/v1/rate/products/${encodeURIComponent(slug)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        const choices = watchlistSizeChoices(
          json?.ok ? json.data?.variants : null,
          formatStorageLabel
        );
        if (choices.length > 0) setSizePicker({ slug, choices });
        else fail();
      })
      .catch(fail);
  };

  const chooseSize = async (
    item: WatchlistItem,
    choice: WatchlistSizeChoice
  ) => {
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
    const headers = await authorizedJsonHeaders();
    if (!headers) return;
    try {
      await fetch('/api/v1/rate/watchlist', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: choice.slug,
          targetPrice,
          locale: locale || 'vi',
        }),
      });
    } catch {
      // Local watchlist already updated
    }
  };

  const handleUpdateTarget = async (item: WatchlistItem) => {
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
    const headers = await authorizedJsonHeaders();
    if (!headers) return;
    try {
      const res = await fetch('/api/v1/rate/watchlist', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: item.slug,
          targetPrice: cleanTarget,
          locale: locale || 'vi',
        }),
      });
      if (res.status === 422) {
        const payload = await res.json().catch(() => null);
        if (isSizeRequiredAnswer(res.status, payload)) {
          openSizePicker(item.slug);
        }
      }
    } catch {
      // Local watchlist already updated
    }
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
    if (syncableItems.length === 0) return;
    setCloudSyncStatus(null);
    const headers = await jsonWriteHeaders();
    setIsSyncingCloud(true);
    try {
      const results = await Promise.all(
        syncableItems.map(async (item) => {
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
          });
          const payload = (await res.json().catch(() => null)) as {
            ok?: boolean;
            persistedInCloud?: boolean;
            error?: string;
            code?: string;
          } | null;
          return {
            unauthorized: res.status === 401,
            saved:
              res.ok &&
              payload?.ok === true &&
              payload.persistedInCloud === true,
            error: isSizeRequiredAnswer(res.status, payload)
              ? t('sizeRequiredTitle')
              : typeof payload?.error === 'string'
                ? payload.error
                : null,
          };
        })
      );
      if (results.every((r) => r.unauthorized)) {
        setCloudSyncStatus({
          ok: false,
          message: t('cloudLoginRequired'),
        });
        return;
      }
      const saved = results.filter((r) => r.saved).length;
      const firstError = results.find((r) => !r.saved && r.error)?.error;
      setCloudSyncStatus(
        saved === syncableItems.length
          ? {
              ok: true,
              message: t('cloudSavedAll', { saved }),
            }
          : {
              ok: false,
              message: t('cloudSavedPartial', {
                saved,
                total: syncableItems.length,
                errorSuffix: firstError ? ` (${firstError})` : '',
              }),
            }
      );
    } catch {
      setCloudSyncStatus({
        ok: false,
        message: t('cloudSaveError'),
      });
    } finally {
      setIsSyncingCloud(false);
    }
  };

  const reachedCount = items.filter((item) => {
    const liveProd = productBySlug.get(item.slug);
    if (isWatchlistOrganizationEntity(liveProd, item.categoryPath)) {
      return false;
    }
    const liveDeal = liveDeals[item.slug];
    const { currentMin } = resolveWatchlistItemCurrentPrices(
      item,
      liveDeal,
      liveProd
    );
    return currentMin > 0 && currentMin <= item.targetPrice;
  }).length;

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
    if (typeof window === 'undefined' || items.length === 0) return;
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
      setCopiedPortfolioMd(true);
      setTimeout(() => setCopiedPortfolioMd(false), 2200);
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
      const resolvedCsvName =
        liveDeal?.display_names?.[toFormatLocale(locale)] ??
        (liveProd ? formatProductDisplayTitle(liveProd, locale) : item.name);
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
      source: 'Rate.vn Watchlist Portfolio',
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

  return (
    <div className="container py-5">
      {/* Header Banner (DESIGN.md v3.0 Dark Obsidian Command Header) */}
      <div className="rate-scoreboard-dark rate-surface-dark p-md-5 mb-4 p-4">
        <div className="d-flex flex-column flex-lg-row justify-content-between align-items-start align-items-lg-center gap-3">
          <div>
            <span className="rate-eyebrow mb-2">{t('heroBadge')}</span>
            <h1 className="h2 fw-bold mb-2 text-white">
              {t('heroTitle', { count: items.length })}
            </h1>
            <p className="text-white-50 mb-0">{t('heroSubtitle')}</p>
          </div>
          <div className="d-flex flex-wrap gap-2">
            {items.length > 0 && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleCopyPortfolioMarkdown}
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
                >
                  {t('exportJsonBtn')}
                </Button>
              </>
            )}
            <Button variant="outline" size="sm" wrap asChild>
              <Link href="/inspect">{t('inspectLinkBtn')}</Link>
            </Button>
            <Button variant="outline" size="sm" wrap asChild>
              <Link href="/smartphones">{t('addFromCatalogBtn')}</Link>
            </Button>
            {(() => {
              const firstCat = items[0]?.categoryPath || '/smartphones';
              const sameCatItems = items.filter(
                (x) => (x.categoryPath || '/smartphones') === firstCat
              );
              if (sameCatItems.length < 2) return null;
              const catSlug = firstCat.replace(/^\//, '') || 'smartphones';
              return (
                <Button variant="primary" size="sm" wrap asChild>
                  <Link
                    href={`/compare?cat=${catSlug}&slugs=${sameCatItems
                      .slice(0, 4)
                      .map((x) => x.slug)
                      .join(',')}`}
                  >
                    {t('compareSameCatBtn', {
                      count: Math.min(4, sameCatItems.length),
                    })}
                  </Link>
                </Button>
              );
            })()}
          </div>
        </div>

        {/* Portfolio Value & Savings Summary Strip (#66, #2109) */}
        {items.length > 0 && (
          <div
            className="row g-3 border-top border-secondary border-opacity-25 mt-3 pt-3"
            data-testid="watchlist-portfolio-strip"
          >
            {portfolioStats.vndItemCount > 0 && (
              <>
                <div className="col-md-3 col-6">
                  <div
                    className="rounded-3 h-100 p-3"
                    style={{
                      background: 'rgba(255,255,255,0.04)',
                      border: '1px solid rgba(255,255,255,0.08)',
                    }}
                  >
                    <div className="small text-white-50 mb-1">
                      {t('kpiTotalMinLabel')}
                    </div>
                    <div className="h5 fw-bold rate-tabular mb-0 text-white">
                      {formatPriceVnd(portfolioStats.totalMinVnd, locale)}
                    </div>
                  </div>
                </div>
                <div className="col-md-3 col-6">
                  <div
                    className="rounded-3 h-100 p-3"
                    style={{
                      background: 'rgba(255,255,255,0.04)',
                      border: '1px solid rgba(255,255,255,0.08)',
                    }}
                  >
                    <div className="small text-white-50 mb-1">
                      {t('kpiTotalTargetLabel')}
                    </div>
                    <div className="h5 fw-bold rate-tabular text-info mb-0">
                      {formatPriceVnd(portfolioStats.totalTargetVnd, locale)}
                    </div>
                  </div>
                </div>
                <div className="col-md-3 col-6">
                  <div
                    className="rounded-3 h-100 p-3"
                    style={{
                      background: 'rgba(45, 186, 105, 0.1)',
                      border: '1px solid rgba(45, 186, 105, 0.28)',
                    }}
                  >
                    <div className="small text-white-50 mb-1">
                      {t('kpiSpreadSavingsLabel')}
                    </div>
                    <div className="h5 fw-bold rate-tabular text-success mb-0">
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
                      ? 'col-md-3 col-6'
                      : 'col-md-4 col-6'
                  }
                >
                  <div
                    className="rounded-3 h-100 p-3"
                    style={{
                      background: 'rgba(255,255,255,0.04)',
                      border: '1px solid rgba(255,255,255,0.08)',
                    }}
                  >
                    <div className="small text-white-50 mb-1">
                      {t('colCurrentLowest')}
                    </div>
                    <div
                      className="h5 fw-bold rate-tabular mb-0 text-white"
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
                  <div className="col-md-4 col-6">
                    <div
                      className="rounded-3 h-100 p-3"
                      style={{
                        background: 'rgba(255,255,255,0.04)',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}
                    >
                      <div className="small text-white-50 mb-1">
                        {t('colTargetPrice')}
                      </div>
                      <div
                        className="h5 fw-bold rate-tabular text-info mb-0"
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
                  ? 'col-md-4 col-12'
                  : 'col-md-3 col-6'
              }
            >
              <div
                className="rounded-3 h-100 p-3"
                style={{
                  background: 'rgba(255,255,255,0.04)',
                  border: '1px solid rgba(255,255,255,0.08)',
                }}
              >
                <div className="small text-white-50 mb-1">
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
            className="row g-2 align-items-center border-top border-secondary border-opacity-25 mt-3 pt-3"
          >
            <div className="col-md-8 small text-secondary">
              {t('cloudExplain')}
            </div>
            <div className="col-md-4 d-grid">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                wrap
                disabled={isSyncingCloud}
                className="w-100"
              >
                {isSyncingCloud ? t('cloudSyncingBtn') : t('cloudSyncBtn')}
              </Button>
            </div>
            {cloudSyncStatus && (
              <div
                role="status"
                className={`small fw-medium col-12 mt-1 ${
                  cloudSyncStatus.ok ? 'text-success' : 'text-warning'
                }`}
              >
                {cloudSyncStatus.ok ? (
                  <BsCheckCircle aria-hidden="true" className="me-1" />
                ) : (
                  <BsExclamationTriangle aria-hidden="true" className="me-1" />
                )}
                {cloudSyncStatus.message}
              </div>
            )}
          </form>
        )}

        {/* Summary KPI Strip */}
        <div className="row g-3 border-top border-secondary border-opacity-25 mt-3 pt-3">
          <div className="col-sm-4 col-12">
            <div className="rounded-3 bg-opacity-10 bg-white p-3">
              <div className="small text-white-50">
                {t('statWatchingLabel')}
              </div>
              <div className="h4 fw-bold mb-0 text-white">
                {t('statWatchingValue', { count: items.length })}
              </div>
            </div>
          </div>
          <div className="col-sm-4 col-12">
            <div className="rounded-3 bg-opacity-10 bg-white p-3">
              <div className="small text-white-50">{t('statReachedLabel')}</div>
              <div className="h4 fw-bold text-success mb-0">
                {t('statReachedValue', { count: reachedCount })}
              </div>
            </div>
          </div>
          <div className="col-sm-4 col-12">
            <div className="rounded-3 bg-opacity-10 bg-white p-3">
              <div className="small text-white-50">
                {t('statAntiFakeLabel')}
              </div>
              <div className="h4 fw-bold text-info mb-0">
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
          className="mb-4"
        >
          <Card className="p-4 shadow-sm">
            <div className="d-flex flex-column flex-md-row justify-content-between align-items-start align-items-md-center gap-3">
              <div>
                <h2
                  id={`${workspaceId}-unsub-title`}
                  className="h5 fw-bold mb-1"
                >
                  {t('unsubTitle')}
                </h2>
                {unsubBanner.status === 'ready' ||
                unsubBanner.status === 'submitting' ? (
                  <p className="text-muted small mb-0">{t('unsubBody')}</p>
                ) : (
                  <div
                    role={
                      unsubBanner.status === 'confirmed' ? 'status' : 'alert'
                    }
                    data-testid="watchlist-unsubscribe-status"
                    className={`small fw-medium mb-0 ${
                      unsubBanner.status === 'confirmed'
                        ? 'text-success'
                        : 'text-danger'
                    }`}
                  >
                    {unsubBanner.status === 'confirmed' ? (
                      <BsCheckCircle aria-hidden="true" className="me-1" />
                    ) : (
                      <BsExclamationTriangle
                        aria-hidden="true"
                        className="me-1"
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
              <div className="d-flex flex-wrap gap-2">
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
                >
                  {t('unsubDismissBtn')}
                </Button>
              </div>
            </div>
          </Card>
        </section>
      )}

      {/* Multi-Store Combo Cart Optimizer (#1883) */}
      <WatchlistComboOptimizer
        watchedItems={syncableItems.filter((item) =>
          isComboEligibleWatchlistItem(item, productBySlug.get(item.slug))
        )}
        catalogProducts={catalogProducts.filter(isComboEligibleCatalogProduct)}
        locale={locale || 'vi'}
        initialSelectedSlugs={initialComboSlugs}
        initialOptions={initialComboOptions}
        initialResult={initialComboResult}
      />

      {/* Empty State with Quick Add Suggestions */}
      {items.length === 0 ? (
        <Card className="p-md-5 mb-4 p-4 text-center shadow-sm">
          <div className="display-5 text-secondary mb-3">
            <BsBell aria-hidden="true" />
          </div>
          <h2 className="h5 fw-bold mb-2">{t('emptyTitle')}</h2>
          <p
            className="text-muted small mx-auto mb-4"
            style={{ maxWidth: '560px' }}
          >
            {t('emptyDescPrefix')} <strong>“{t('emptyDescBtnName')}”</strong>{' '}
            {t('emptyDescSuffix')}
          </p>

          {(() => {
            const quickCatalogProducts = catalogProducts
              .filter((p) => !isWatchlistOrganizationEntity(p))
              .slice(0, 3);
            if (quickCatalogProducts.length === 0) return null;
            return (
              <div className="row g-3 justify-content-center mt-2 text-start">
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
                  const thumb = productImageUrl(p) || '/img/placeholder.png';
                  const cardDisplayName = formatProductDisplayTitle(p, locale, {
                    categorySlug: quickCategorySlug,
                  });
                  return (
                    <div key={p.id} className="col-lg-4 col-md-6 col-12">
                      <Card
                        tone="elevated"
                        className="d-flex flex-column h-100 p-3"
                      >
                        <div className="d-flex align-items-center mb-3 gap-3">
                          <img
                            loading="lazy"
                            decoding="async"
                            src={thumb}
                            alt={cardDisplayName}
                            className="rounded border bg-white p-1"
                            style={{
                              width: '64px',
                              height: '64px',
                              objectFit: 'contain',
                            }}
                          />
                          <div>
                            <Badge variant="secondary" className="mb-1">
                              {p.brand}
                            </Badge>
                            <h3 className="h6 fw-bold mb-1">
                              {cardDisplayName}
                            </h3>
                            <div className="text-danger fw-bold small">
                              {formatWatchlistPrice(
                                minP,
                                quickCurrency,
                                locale,
                                quickCategorySlug
                              )}
                            </div>
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          wrap
                          onClick={() => handleQuickAddCatalog(p)}
                          className="w-100 mt-auto"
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
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </Card>
      ) : (
        <div className="row g-4">
          {items.map((item, itemIndex) => {
            const live = productBySlug.get(item.slug);
            const dealInfo = liveDeals[item.slug];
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
            const targetReached =
              !isItemOrganization &&
              currentMin > 0 &&
              currentMin <= item.targetPrice;
            // Canonical Item product_href from /api/v1/rate/watchlist (#1836)
            // takes precedence when valid; catalog master href and stored
            // categoryPath remain the SSR/offline fallbacks (#1380).
            const detailHref = resolveWatchlistDetailHref(item, dealInfo, live);
            const isEditing = !isItemOrganization && editingSlug === item.slug;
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
              dealInfo?.radar_signal ?? getRadarSignal(radarIndex, item.slug);
            const parsedAddedTime = Date.parse(item.addedAt);
            const safeAddedDate = Number.isFinite(parsedAddedTime)
              ? formatDate(parsedAddedTime, locale)
              : '-';

            const itemDisplayName =
              dealInfo?.display_names?.[toFormatLocale(locale)] ??
              (live
                ? formatProductDisplayTitle(live, locale, {
                    categorySlug: itemCategorySlug,
                  })
                : item.name);

            return (
              <div key={item.slug} className="col-lg-6 col-12">
                <Card
                  className={`d-flex flex-column h-100 p-4 shadow-sm ${
                    targetReached ? 'border-success border-2' : ''
                  }`}
                >
                  <div className="d-flex justify-content-between align-items-start mb-3 gap-3">
                    <div className="d-flex align-items-center gap-3">
                      {item.thumbnail ? (
                        <img
                          loading="lazy"
                          decoding="async"
                          src={item.thumbnail}
                          alt={itemDisplayName}
                          className="rounded-3 bg-light border p-2"
                          style={{
                            width: '76px',
                            height: '76px',
                            objectFit: 'contain',
                          }}
                        />
                      ) : (
                        <div
                          className="rounded-3 bg-light d-flex align-items-center justify-content-center text-muted small border"
                          style={{ width: '76px', height: '76px' }}
                        >
                          {t('noImg')}
                        </div>
                      )}
                      <div>
                        <div className="d-flex align-items-center mb-1 flex-wrap gap-2">
                          <Badge variant="secondary">{item.brand}</Badge>
                          {!isItemOrganization &&
                            (targetReached ? (
                              <Badge
                                variant="success"
                                className="text-wrap mw-100 text-start"
                              >
                                {t('badgeTargetReached')}
                              </Badge>
                            ) : (
                              <Badge
                                variant="warning"
                                className="text-wrap mw-100 text-start"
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
                              className="d-flex align-items-center mb-1 flex-wrap gap-1"
                              data-testid="watchlist-radar-signal"
                            >
                              {radarSignal.genuineDeal && (
                                <Badge
                                  variant="success"
                                  className="text-wrap mw-100 text-start"
                                >
                                  {t(
                                    isMultiPlatformFloor(
                                      radarSignal.genuineDeal
                                    )
                                      ? 'radarGenuineBadge'
                                      : 'radarBelowMedianBadge',
                                    {
                                      pct: formatPlainNumber(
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
                                  className="text-wrap mw-100 text-start"
                                >
                                  {t('radarFakeBadge', {
                                    platform:
                                      radarSignal.fakeSaleTrap.platform.toUpperCase(),
                                    pct: formatPlainNumber(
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
                                      className="text-wrap mw-100 text-start"
                                      data-testid="watchlist-price-spread-badge"
                                    >
                                      {t(
                                        spreadCurrency === 'PCT'
                                          ? 'radarSpreadBadgeCurrency'
                                          : 'radarSpreadBadge',
                                        {
                                          pct: formatPlainNumber(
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
                        <h2 className="h5 fw-bold mb-1">
                          <Link
                            href={detailHref}
                            className="text-dark text-decoration-none"
                          >
                            {itemDisplayName}
                          </Link>
                        </h2>
                        <div className="text-muted small">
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

                  {/* Price Comparison Grid */}
                  {!isItemOrganization && (
                    <div className="row g-2 mb-3">
                      <div className="col-sm-4 col-12">
                        <div className="rounded-3 bg-light border p-2 text-center">
                          <div className="small text-muted">
                            {t('colCurrentLowest')}
                          </div>
                          <div className="fw-bold text-danger">
                            {formatWatchlistPrice(
                              currentMin,
                              itemCurrency,
                              locale,
                              itemCategorySlug
                            )}
                          </div>
                          <div
                            className="text-muted"
                            style={{ fontSize: '0.8125rem' }}
                          >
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
                      </div>
                      <div className="col-sm-4 col-12">
                        <div className="rounded-3 bg-light border p-2 text-center">
                          <div className="small text-muted">
                            {t('colPriceWhenAdded')}
                          </div>
                          <div className="fw-semibold text-dark">
                            {formatWatchlistPrice(
                              item.priceWhenAdded,
                              itemCurrency,
                              locale,
                              itemCategorySlug
                            )}
                          </div>
                          <div
                            className={
                              diffFromAdded < 0
                                ? 'text-success fw-semibold'
                                : diffFromAdded > 0
                                  ? 'text-danger'
                                  : 'text-muted'
                            }
                            style={{ fontSize: '0.8125rem' }}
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
                      </div>
                      <div className="col-sm-4 col-12">
                        <div className="rounded-3 bg-primary-subtle border-primary-subtle border p-2 text-center">
                          <div className="small text-primary-emphasis">
                            {t('colTargetPrice')}
                          </div>
                          <div className="fw-bold text-primary">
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
                            className="mt-1"
                          >
                            {t('editTargetBtn')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {!isItemOrganization &&
                    (dealInfo?.size_required ||
                      sizePicker?.slug === item.slug) && (
                      <div
                        className="rounded-3 bg-warning-subtle border-warning-subtle mb-3 border px-3 py-2"
                        data-testid="watchlist-size-required"
                      >
                        <div
                          className="small fw-semibold mb-1"
                          id={`size-required-${item.slug}`}
                        >
                          {t('sizeRequiredTitle')}
                        </div>
                        {sizePickerFailed === item.slug && (
                          <div className="small mb-1">
                            {t('sizeRequiredUnavailable')}{' '}
                            <Link href={detailHref}>
                              {t('sizeRequiredProductLink')}
                            </Link>
                          </div>
                        )}
                        {sizePicker?.slug === item.slug ? (
                          <div
                            className="d-flex flex-wrap gap-2"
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
                          >
                            {t('sizeRequiredCta')}
                          </Button>
                        )}
                      </div>
                    )}

                  {bestOffer && (
                    <div
                      className={`rounded-3 d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2 border px-3 py-2 ${
                        targetReached
                          ? 'bg-success-subtle border-success-subtle text-success-emphasis'
                          : 'bg-light text-dark'
                      }`}
                    >
                      <div className="small">
                        <span className="fw-semibold">
                          {t('bestOfferPrefix', { count: platformCount })}
                        </span>{' '}
                        <Badge variant="default" className="me-1">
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
                        <span className="fw-medium">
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
                      {bestOfferSafeUrl && (
                        <a
                          href={bestOfferSafeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="small fw-semibold text-primary text-decoration-none"
                        >
                          {t(
                            itemHasUnit
                              ? 'openDealLinkCurrency'
                              : 'openDealLink',
                            {
                              price: (() => {
                                const offerAmount =
                                  sanitizeWatchlistPrice(
                                    bestOffer.price,
                                    itemCurrency
                                  ) || currentMin;
                                return itemHasUnit
                                  ? formatListingPrice(
                                      offerAmount,
                                      itemCurrency,
                                      locale,
                                      { categorySlug: itemCategorySlug }
                                    )
                                  : formatNumber(offerAmount, locale);
                              })(),
                            }
                          )}
                        </a>
                      )}
                    </div>
                  )}

                  {isEditing && (
                    <div
                      id={inlineEditorId}
                      className="rounded-3 bg-light d-flex align-items-center mb-3 flex-wrap gap-2 border p-3"
                    >
                      <input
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
                        className="form-control form-control-sm fw-semibold"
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
                      >
                        {t('cancelBtn')}
                      </Button>
                    </div>
                  )}

                  <div className="d-flex justify-content-between align-items-center border-top mt-auto flex-wrap gap-2 pt-2">
                    <Button
                      type="button"
                      variant="outline-primary"
                      size="sm"
                      wrap
                      onClick={() => removeWatchlistItem(item.slug)}
                    >
                      {t('removeFromWatchlistBtn')}
                    </Button>
                    <div className="d-flex flex-wrap gap-2">
                      {!isItemOrganization && (
                        <Button
                          variant="outline-primary"
                          size="sm"
                          wrap
                          asChild
                        >
                          <Link href={`${detailHref}#price-history-section`}>
                            {t('priceChartLink')}
                          </Link>
                        </Button>
                      )}
                      <Button variant="primary" size="sm" wrap asChild>
                        <Link href={detailHref}>
                          {t('viewBestSellersLink')}
                        </Link>
                      </Button>
                    </div>
                  </div>
                </Card>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
