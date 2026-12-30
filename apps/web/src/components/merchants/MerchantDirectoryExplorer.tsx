'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import {
  isRateAssistantEnabled,
  openAssistantWithPrompt,
} from '@/components/assistant/LazyAssistantHost';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { IntentLink } from '@/components/elementary/IntentLink';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { readBoundedJsonResponse } from '@/lib/fetch-response';
import { escapeCsvCell } from '@/lib/csv-safe';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import type { MerchantSummary } from '@/lib/rate-domain';
import {
  MERCHANT_PAGE_SIZE,
  MULTI_SELLER_MARKETPLACE_PLATFORMS,
  getPopulatedMarketplacePlatforms,
  merchantDirectoryFilterParams,
  type MerchantDirectoryFilters,
  type MerchantDirectoryReviewRiskBreakdown,
  type MerchantDirectorySummary,
  type MerchantRiskTier,
  type MerchantSeedingTier,
  type MerchantSortOption,
  type MultiSellerMarketplacePlatform,
} from '@/lib/merchant-directory';
import {
  DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
  hasMerchantDirectoryUrlParams,
  isDefaultMerchantDirectoryUrlState,
  parseMerchantDirectoryUrlState,
  syncMerchantDirectoryHistory,
  type MerchantDirectoryUrlState,
} from '@/lib/merchant-directory-url';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
  type MerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  evaluateMerchantTrustBadge,
  type MerchantTrustBadgeResult,
} from '@/lib/merchant-trust-badge';
import {
  selectMerchantDirectoryRadar,
  type CrossPlatformDealRadarResponse,
} from '@/components/merchants/merchant-directory-radar';
import { useDealRadarPayload } from '@/components/radar/use-deal-radar';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import MerchantAvatar from '@/components/merchants/MerchantAvatar';
import { MerchantDirectoryIcon } from '@/components/merchants/MerchantDirectoryIcon';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './MerchantDirectoryExplorer.module.css';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';

import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { sanitizeMerchantCount } from '@/components/merchants/merchant-audit-export';
import {
  collapseWhitespace,
  formatListingPrice,
  formatNumber,
  formatPlainPercent,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';

// Rows per request when an export collects every matching store.
const EXPORT_PAGE_SIZE = 500;
export const MAX_MERCHANT_EXPORT_PAGES = 20;
export const CURATED_HIGHLIGHTS_LIMIT = 8;
const ABOVE_THE_FOLD_EAGER_AVATAR_COUNT = 2;
const DEFERRED_MERCHANT_CARD_START_INDEX = 6;
const MAX_DIRECTORY_ITEMS = 2_000;
const MAX_DIRECTORY_COUNT = 10_000_000;
const MAX_DIRECTORY_PLATFORMS = 100;
const DIRECTORY_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const UNSAFE_ID_CHAR_RE = /[/?#\\\s]/;
const MARKETPLACE_DISPLAY_LABELS: Readonly<
  Record<MultiSellerMarketplacePlatform, string>
> = {
  shopee: 'Shopee',
  lazada: 'Lazada',
  tiki: 'Tiki',
  tiktok: 'TikTok',
};
// Direct 1P retail chain slugs kept only for backward-compatible URL deep-link
// parsing (?platform=tgdd, etc.). They are never rendered as marketplace filter
// pills on /merchants (DOS/Rate#3783).
const DIRECT_RETAIL_CHAIN_PLATFORMS = [
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
] as const;
const ALLOWED_RISK_TIERS: ReadonlySet<string> = new Set([
  'all',
  'safe',
  'moderate',
  'warning',
]);
const ALLOWED_SORT_OPTIONS: ReadonlySet<string> = new Set([
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
]);

const MERCHANT_DASH_RE = /[\u2013\u2014]+/g;
const MERCHANT_OUT_OF_10_RE = /\/\s?10(?![\d])/g;

function sanitizeMerchantPromptFragment(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return sanitizeInlineText(
    raw.replace(MERCHANT_DASH_RE, '-').replace(MERCHANT_OUT_OF_10_RE, ''),
    maxLen,
    true
  );
}

export function getMerchantAssistantCopy(locale: unknown): {
  readonly label: string;
  readonly ariaLabel: string;
} {
  const isEn =
    typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en');
  if (isEn) {
    return {
      label: 'Ask DOS Claw to compare trusted stores',
      ariaLabel: 'Ask DOS Claw to compare trusted stores on Rate',
    };
  }
  return {
    label: 'Nhờ DOS Claw so sánh gian hàng uy tín',
    ariaLabel: 'Nhờ DOS Claw so sánh các gian hàng uy tín trên Rate',
  };
}

export function buildMerchantAssistantPrompt(input: {
  readonly locale?: unknown;
  readonly query?: unknown;
  readonly platform?: unknown;
  readonly officialOnly?: boolean;
  readonly verifiedSafeOnly?: boolean;
  readonly riskTier?: MerchantRiskTier;
  readonly seedingTier?: MerchantSeedingTier;
  readonly sortBy?: MerchantSortOption;
  readonly visibleStoreNames?: readonly string[];
}): string {
  const isEn =
    typeof input.locale === 'string' &&
    input.locale.trim().toLowerCase().startsWith('en');
  const cleanQuery = sanitizeMerchantPromptFragment(input.query, 80);
  const platformKey =
    typeof input.platform === 'string'
      ? input.platform.trim().toLowerCase()
      : 'all';
  const platformLabel =
    platformKey && platformKey !== 'all'
      ? Object.hasOwn(MARKETPLACE_DISPLAY_LABELS, platformKey)
        ? MARKETPLACE_DISPLAY_LABELS[
            platformKey as MultiSellerMarketplacePlatform
          ]
        : sanitizeMerchantPromptFragment(platformKey, 32)
      : '';

  const filters: string[] = [];
  if (platformLabel) {
    filters.push(isEn ? `platform ${platformLabel}` : `sàn ${platformLabel}`);
  }
  if (cleanQuery) {
    filters.push(isEn ? `matching "${cleanQuery}"` : `từ khóa "${cleanQuery}"`);
  }
  if (input.officialOnly) {
    filters.push(isEn ? 'official mall only' : 'chỉ gian hàng chính hãng');
  }
  if (input.verifiedSafeOnly) {
    filters.push(
      isEn ? 'verified safe stores only' : 'chỉ gian hàng đã xác minh an toàn'
    );
  }
  if (input.riskTier && input.riskTier !== 'all') {
    const riskLabel = isEn
      ? input.riskTier
      : input.riskTier === 'safe'
        ? 'an toàn'
        : input.riskTier === 'moderate'
          ? 'trung bình'
          : 'cảnh báo';
    filters.push(isEn ? `risk tier: ${riskLabel}` : `mức rủi ro: ${riskLabel}`);
  }
  if (input.seedingTier && input.seedingTier !== 'all') {
    const seedingLabel = isEn
      ? input.seedingTier
      : input.seedingTier === 'low'
        ? 'thấp'
        : 'cao';
    filters.push(
      isEn
        ? `seeding risk: ${seedingLabel}`
        : `nguy cơ seeding: ${seedingLabel}`
    );
  }
  if (input.sortBy && input.sortBy !== 'trust_desc') {
    const sortText =
      input.sortBy === 'products_desc'
        ? isEn
          ? 'most products'
          : 'nhiều sản phẩm nhất'
        : input.sortBy === 'seeding_asc'
          ? isEn
            ? 'lowest seeding risk'
            : 'ít seeding nhất'
          : isEn
            ? 'most followers'
            : 'nhiều người theo dõi nhất';
    filters.push(isEn ? `sorted by ${sortText}` : `sắp xếp theo ${sortText}`);
  }

  const storeNames = (input.visibleStoreNames ?? [])
    .map((name) => sanitizeMerchantPromptFragment(name, 50))
    .filter(Boolean)
    .slice(0, 3);

  const filterClause = filters.length > 0 ? ` (${filters.join(', ')})` : '';
  const storesClause =
    storeNames.length > 0
      ? isEn
        ? ` Visible stores: ${storeNames.join(', ')}.`
        : ` Các gian hàng đang hiển thị: ${storeNames.join(', ')}.`
      : '';

  if (isEn) {
    return `Compare trusted stores on Rate${filterClause}.${storesClause} Summarize trust signals, authentic 5-star review quality, seeding risk, and which store is safest to buy from.`;
  }
  return `Hãy so sánh các gian hàng uy tín trên Rate${filterClause}.${storesClause} Tóm tắt độ tin cậy, chất lượng đánh giá xác thực thang 5 sao, rủi ro seeding và gợi ý gian hàng an toàn nhất để mua.`;
}

export function sanitizeMerchantDirectoryId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    trimmed === '.' ||
    trimmed === '..' ||
    UNSAFE_ID_CHAR_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeMerchantDirectorySlug(value: unknown): string | null {
  return sanitizeMerchantDirectoryId(value);
}

export function sanitizeMerchantDirectoryExternalUrl(
  value: unknown
): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeMerchantDirectoryPlatform(
  value: unknown,
  fallback = 'shopee'
): string {
  const safeFallback =
    typeof fallback === 'string'
      ? sanitizeInlineText(fallback, 32, true).toLowerCase()
      : '';
  const cleaned = sanitizeInlineText(value, 32, true).toLowerCase();
  if (
    !cleaned ||
    UNSAFE_ID_CHAR_RE.test(cleaned) ||
    UNSAFE_OBJECT_KEYS.has(cleaned)
  ) {
    return safeFallback;
  }
  return cleaned;
}

export function sanitizeMerchantDirectorySearchQuery(
  value: unknown,
  maxLen = 200
): string {
  return sanitizeInlineText(value, maxLen, true);
}

/**
 * Detects an http(s) URL pasted into the Shop Lookup search input so the UI
 * can offer a direct 1-click link to /inspect?url=... (DOS/Rate#3783).
 */
export function extractInspectableShopUrl(query: unknown): string | null {
  return sanitizeMerchantDirectoryExternalUrl(query);
}

/**
 * Selects the compact curated preview slice for the default unfiltered
 * /merchants view instead of dumping the entire directory up front (#3783).
 */
export function selectCuratedMerchantHighlights(
  items: readonly MerchantDirectoryExplorerItem[],
  maxItems = CURATED_HIGHLIGHTS_LIMIT
): MerchantDirectoryExplorerItem[] {
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 1
      ? Math.min(Math.floor(maxItems), MAX_DIRECTORY_ITEMS)
      : CURATED_HIGHLIGHTS_LIMIT;
  const highlights: MerchantDirectoryExplorerItem[] = [];
  forEachOwnArrayEntry(items, MAX_DIRECTORY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;
    highlights.push(entry as MerchantDirectoryExplorerItem);
    if (highlights.length >= safeMax) return false;
  });
  return highlights;
}

const LIVE_SEARCH_URL_PREFIX_RE = /^\s*https?:\/\//i;
const MAX_LIVE_URL_INPUT_LEN = 2_048;

function sanitizeLiveSearchInput(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const effectiveMax = LIVE_SEARCH_URL_PREFIX_RE.test(value)
    ? Math.max(maxLen, MAX_LIVE_URL_INPUT_LEN)
    : maxLen;
  const bounded = sliceUtf16Safe(value, effectiveMax * 4);
  const cleaned = stripLoneSurrogates(bounded).replace(
    DIRECTORY_CONTROL_CHARS_RE,
    ''
  );
  return sliceUtf16Safe(cleaned, effectiveMax);
}

export function sanitizeMerchantDirectoryCount(
  value: unknown,
  max = MAX_DIRECTORY_COUNT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? Math.floor(max)
      : MAX_DIRECTORY_COUNT;
  return normalizeZero(Math.min(safeMax, Math.round(parsed)));
}

export function sanitizeMerchantDirectoryScore100(
  value: unknown
): number | null {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null) return null;
  return normalizeZero(Math.min(100, Math.max(0, Math.round(parsed))));
}

export function sanitizeMerchantDirectoryRatingStar(
  value: unknown
): number | null {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return null;
  return normalizeZero(Math.min(5, Math.max(0, parsed)));
}

export function sanitizeMerchantDirectoryBreakdown(
  raw: unknown
): MerchantSummary['review_risk_breakdown'] {
  if (!isPlainRecord(raw)) {
    return {
      total_reviews: 0,
      authentic_count: 0,
      coin_spam_count: 0,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 0,
    };
  }
  return {
    total_reviews: sanitizeMerchantDirectoryCount(
      readSafeOwnProp(raw, 'total_reviews')
    ),
    authentic_count: sanitizeMerchantDirectoryCount(
      readSafeOwnProp(raw, 'authentic_count')
    ),
    coin_spam_count: sanitizeMerchantDirectoryCount(
      readSafeOwnProp(raw, 'coin_spam_count')
    ),
    seeding_fake_count: sanitizeMerchantDirectoryCount(
      readSafeOwnProp(raw, 'seeding_fake_count')
    ),
    sabotage_or_bombing_count: sanitizeMerchantDirectoryCount(
      readSafeOwnProp(raw, 'sabotage_or_bombing_count')
    ),
    suspicious_ratio_pct:
      sanitizeMerchantDirectoryScore100(
        readSafeOwnProp(raw, 'suspicious_ratio_pct')
      ) ?? 0,
  };
}

export function sanitizeMerchantDirectoryItem(
  raw: unknown
): MerchantDirectoryExplorerItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = sanitizeMerchantDirectoryId(readSafeOwnProp(raw, 'id'));
  if (!id) return null;

  const platform = sanitizeMerchantDirectoryPlatform(
    readSafeOwnProp(raw, 'platform'),
    'shopee'
  );
  const platformShopId = sanitizeInlineText(
    readSafeOwnProp(raw, 'platform_shop_id'),
    80,
    true
  );
  const name =
    sanitizeInlineText(readSafeOwnProp(raw, 'name'), 160, true) || 'Unknown';
  const slug = sanitizeMerchantDirectorySlug(readSafeOwnProp(raw, 'slug'));
  const url = sanitizeMerchantDirectoryExternalUrl(readSafeOwnProp(raw, 'url'));
  const logoUrl = sanitizeMerchantLogoUrl(readSafeOwnProp(raw, 'logo_url'));
  const isOfficial = readSafeOwnProp(raw, 'is_official') === true;
  const ratingStar = sanitizeMerchantDirectoryRatingStar(
    readSafeOwnProp(raw, 'rating_star')
  );
  const followerCount = sanitizeMerchantDirectoryCount(
    readSafeOwnProp(raw, 'follower_count')
  );
  const locationText = sanitizeInlineText(
    readSafeOwnProp(raw, 'location'),
    120,
    true
  );
  const rawDosafeKnown = readSafeOwnProp(raw, 'dosafe_risk_known');
  const dosafeRiskKnown =
    typeof rawDosafeKnown === 'boolean' ? rawDosafeKnown : undefined;
  const dosafeRiskScore = sanitizeMerchantDirectoryScore100(
    readSafeOwnProp(raw, 'dosafe_risk_score')
  );
  const pricingRisk = resolveMerchantPricingRisk(raw);
  const reviewRiskScore = sanitizeMerchantDirectoryScore100(
    readSafeOwnProp(raw, 'review_risk_score')
  );
  const riskScore = sanitizeMerchantDirectoryScore100(
    readSafeOwnProp(raw, 'risk_score')
  );
  const trustScore = sanitizeMerchantDirectoryScore100(
    readSafeOwnProp(raw, 'trust_score')
  );
  const productCount = sanitizeMerchantDirectoryCount(
    readSafeOwnProp(raw, 'product_count')
  );
  const rawMinPrice = parseSafeDecimalNumber(readSafeOwnProp(raw, 'min_price'));
  const rawMaxPrice = parseSafeDecimalNumber(readSafeOwnProp(raw, 'max_price'));
  const hasBogusTinyVndPrice =
    (rawMinPrice != null &&
      rawMinPrice > 0 &&
      rawMinPrice < MIN_VALID_RETAIL_PRICE_VND) ||
    (rawMaxPrice != null &&
      rawMaxPrice > 0 &&
      rawMaxPrice < MIN_VALID_RETAIL_PRICE_VND);
  const minPrice = hasBogusTinyVndPrice
    ? null
    : sanitizeMerchantDirectoryPriceVnd(readSafeOwnProp(raw, 'min_price'));
  const maxPrice = hasBogusTinyVndPrice
    ? null
    : sanitizeMerchantDirectoryPriceVnd(readSafeOwnProp(raw, 'max_price'));
  const breakdown = sanitizeMerchantDirectoryBreakdown(
    readSafeOwnProp(raw, 'review_risk_breakdown')
  );
  const updatedAtText = sanitizeInlineText(
    readSafeOwnProp(raw, 'updated_at'),
    64,
    true
  );

  const item: MerchantDirectoryExplorerItem = {
    id,
    platform,
    platform_shop_id: platformShopId,
    name,
    slug,
    url,
    logo_url: logoUrl,
    is_official: isOfficial,
    rating_star: ratingStar,
    follower_count: followerCount,
    location: locationText || null,
    dosafe_risk_score: dosafeRiskScore,
    ...(pricingRisk != null
      ? { pricing_risk_score: pricingRisk.score, pricing_risk: pricingRisk }
      : {}),
    review_risk_score: reviewRiskScore,
    risk_score: riskScore,
    trust_score: trustScore,
    product_count: productCount,
    min_price: minPrice,
    max_price: maxPrice,
    review_risk_breakdown: breakdown,
    updated_at: updatedAtText || null,
  };
  if (dosafeRiskKnown !== undefined) {
    item.dosafe_risk_known = dosafeRiskKnown;
  }
  if (readSafeOwnProp(raw, 'bait_price_warning') === true) {
    item.bait_price_warning = true;
  }
  const rawOfferCount = readSafeOwnProp(raw, 'offerCount');
  if (rawOfferCount !== undefined) {
    item.offerCount = toNonNegativeCountOrNull(rawOfferCount);
  }
  const rawActiveFake = readSafeOwnProp(raw, 'activeFakeDiscountCount');
  if (rawActiveFake !== undefined) {
    item.activeFakeDiscountCount = toNonNegativeCountOrNull(rawActiveFake);
  }
  const rawFakeCount = readSafeOwnProp(raw, 'fakeDiscountCount');
  if (rawFakeCount !== undefined) {
    item.fakeDiscountCount = toNonNegativeCountOrNull(rawFakeCount);
  }
  return item;
}

export function sanitizeMerchantDirectoryItems(
  raw: unknown,
  maxItems = MAX_DIRECTORY_ITEMS
): MerchantDirectoryExplorerItem[] {
  const result: MerchantDirectoryExplorerItem[] = [];
  const seenIds = new Set<string>();
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(Math.floor(maxItems), 10_000)
      : MAX_DIRECTORY_ITEMS;
  forEachOwnArrayEntry(raw, limit, (entry) => {
    const item = sanitizeMerchantDirectoryItem(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    result.push(item);
  });
  return result;
}

export function sanitizeMerchantDirectoryPage(
  raw: unknown
): MerchantDirectoryExplorerPage {
  if (!isPlainRecord(raw)) {
    return { items: [], matched: 0, offset: 0 };
  }
  const items = sanitizeMerchantDirectoryItems(readSafeOwnProp(raw, 'items'));
  const matched = Math.max(
    items.length,
    sanitizeMerchantDirectoryCount(readSafeOwnProp(raw, 'matched'))
  );
  const offset = sanitizeMerchantDirectoryCount(readSafeOwnProp(raw, 'offset'));
  return { items, matched, offset };
}

export function sanitizeMerchantDirectorySummary(
  raw: unknown
): MerchantDirectorySummary {
  const platformCounts: Record<string, number> = Object.create(null) as Record<
    string,
    number
  >;
  if (!isPlainRecord(raw)) {
    return {
      total: 0,
      official: 0,
      safe: 0,
      avgTrust: null,
      platformCounts,
    };
  }
  const rawCounts = readSafeOwnProp(raw, 'platformCounts');
  if (isPlainRecord(rawCounts)) {
    let keys: string[] = [];
    try {
      keys = Object.keys(rawCounts);
    } catch {
      keys = [];
    }
    let added = 0;
    for (
      let i = 0;
      i < keys.length && added < MAX_DIRECTORY_PLATFORMS;
      i += 1
    ) {
      const key = keys[i]!;
      const safeKey = sanitizeMerchantDirectoryPlatform(key, '');
      if (!safeKey || UNSAFE_OBJECT_KEYS.has(safeKey)) continue;
      const count = sanitizeMerchantDirectoryCount(
        readSafeOwnProp(rawCounts, key)
      );
      platformCounts[safeKey] = count;
      added += 1;
    }
  }
  return {
    total: sanitizeMerchantDirectoryCount(readSafeOwnProp(raw, 'total')),
    official: sanitizeMerchantDirectoryCount(readSafeOwnProp(raw, 'official')),
    safe: sanitizeMerchantDirectoryCount(readSafeOwnProp(raw, 'safe')),
    avgTrust: sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(raw, 'avgTrust')
    ),
    platformCounts,
  };
}

export function updateOpenSafeDetailsIds(
  prev: Set<string>,
  merchantId: string,
  isOpen: boolean
): Set<string> {
  const safeId = sanitizeMerchantDirectoryId(merchantId);
  const base = prev instanceof Set ? prev : new Set<string>();
  if (!safeId) return base;
  const wantOpen = isOpen === true;
  if (base.has(safeId) === wantOpen) {
    return base;
  }
  const next = new Set(base);
  if (wantOpen) {
    next.add(safeId);
  } else {
    next.delete(safeId);
  }
  return next;
}

class EmptyMerchantExportError extends Error {
  constructor() {
    super('No merchants match export filters');
    this.name = 'EmptyMerchantExportError';
  }
}

export interface MerchantClipboardTarget<TItem = ClipboardItem> {
  readonly write?: (items: TItem[]) => Promise<void>;
  readonly writeText?: (text: string) => Promise<void>;
}

export async function copyMerchantsMarkdownWithClipboard<
  TItem = ClipboardItem,
>(params: {
  readonly matchedCount: number;
  readonly fetchAllMatching: () => Promise<
    readonly MerchantDirectoryExplorerItem[]
  >;
  readonly buildMarkdown: (
    rows: readonly MerchantDirectoryExplorerItem[]
  ) => string;
  readonly clipboard?: MerchantClipboardTarget<TItem>;
  readonly createClipboardItem?: (blobPromise: Promise<Blob>) => TItem;
}): Promise<boolean> {
  if (!isPlainRecord(params)) return false;
  const {
    matchedCount,
    fetchAllMatching,
    buildMarkdown,
    clipboard,
    createClipboardItem,
  } = params;
  const safeMatched = sanitizeMerchantDirectoryCount(matchedCount);
  if (
    !clipboard ||
    safeMatched === 0 ||
    typeof fetchAllMatching !== 'function' ||
    typeof buildMarkdown !== 'function'
  ) {
    return false;
  }
  // The rows are fetched first, but Safari only lets the clipboard be written
  // during the click: hand it a promise via ClipboardItem so the write starts
  // inside the gesture. Browsers without ClipboardItem fall back to
  // writeText after the fetch.
  let fetchPromise: Promise<readonly MerchantDirectoryExplorerItem[]>;
  try {
    fetchPromise = fetchAllMatching();
  } catch {
    return false;
  }
  const markdown = fetchPromise.then((rowsToExport) => {
    if (!safeIsArray(rowsToExport) || rowsToExport.length === 0) {
      throw new EmptyMerchantExportError();
    }
    return buildMarkdown(rowsToExport);
  });
  // Handled below through the clipboard call; this only keeps an early
  // clipboard refusal from leaving the promise unobserved.
  markdown.catch(() => {});
  try {
    if (
      typeof createClipboardItem === 'function' &&
      typeof clipboard.write === 'function'
    ) {
      const blobPromise = markdown.then(
        (md) => new Blob([md], { type: 'text/plain' })
      );
      blobPromise.catch(() => {});
      await clipboard.write([createClipboardItem(blobPromise)]);
      return true;
    }
    if (typeof clipboard.writeText === 'function') {
      await clipboard.writeText(await markdown);
      return true;
    }
    return false;
  } catch {
    // Clipboard refused, fetch failed, or filtered rows were empty: nothing copied.
    return false;
  }
}

export function triggerMerchantDirectoryDownload(
  content: string,
  mimeType: string,
  filename: string
): boolean {
  if (
    typeof document === 'undefined' ||
    !document.body ||
    typeof content !== 'string' ||
    typeof mimeType !== 'string'
  ) {
    return false;
  }
  const safeFilename = sanitizeInlineText(filename, 160, false).replace(
    /[/?#\\]/g,
    '-'
  );
  if (!safeFilename) return false;
  let objectUrl: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  let appended = false;
  try {
    const blob = new Blob([content], { type: mimeType });
    objectUrl = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = safeFilename;
    document.body.appendChild(anchor);
    appended = true;
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (appended && anchor && anchor.parentNode) {
      try {
        anchor.parentNode.removeChild(anchor);
      } catch {
        // Ignore DOM cleanup failures.
      }
    }
    if (objectUrl !== null) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore ObjectURL cleanup failures.
      }
    }
  }
}

export function merchantDirectoryDosafeDisplay(
  merchant:
    | {
        dosafe_risk_score?: unknown;
        dosafe_risk_known?: boolean;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  badgeClass: string;
  statusKey: 'scamStatusClean' | 'scamStatusCaution' | 'scamStatusAlert';
} | null {
  if (!isPlainRecord(merchant)) return null;
  const rawKnown = readSafeOwnProp(merchant, 'dosafe_risk_known');
  if (rawKnown === false) return null;
  const parsedScore = parseSafeDecimalNumber(
    readSafeOwnProp(merchant, 'dosafe_risk_score')
  );
  if (parsedScore == null) return null;
  const rawDosafeScore = knownDosafeRiskScore({
    dosafe_risk_score: parsedScore,
    dosafe_risk_known: typeof rawKnown === 'boolean' ? rawKnown : undefined,
  });
  if (rawDosafeScore == null) return null;
  const dosafeScore = normalizeZero(
    Math.min(100, Math.max(0, Math.round(rawDosafeScore)))
  );
  const tone = merchantRiskTone(dosafeScore);
  return {
    score: dosafeScore,
    tone,
    badgeClass:
      tone === 'good'
        ? 'bg-status-good-bg text-status-good-fg'
        : tone === 'warn'
          ? 'bg-status-warn-bg text-status-warn-fg'
          : 'bg-status-bad-bg text-status-bad-fg',
    statusKey:
      tone === 'good'
        ? 'scamStatusClean'
        : tone === 'warn'
          ? 'scamStatusCaution'
          : 'scamStatusAlert',
  };
}

export function merchantDirectoryReviewRiskDisplay(
  merchant:
    | {
        review_risk_score?: unknown;
        review_risk_breakdown?: { total_reviews?: unknown } | null;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  badgeClass: string;
} | null {
  if (!isPlainRecord(merchant)) return null;
  const brk = readSafeOwnProp(merchant, 'review_risk_breakdown');
  if (brk != null && !isPlainRecord(brk)) return null;
  if (
    !hasReviewRiskEvidence(
      brk as { total_reviews?: unknown } | null | undefined
    )
  ) {
    return null;
  }
  if (isPlainRecord(brk)) {
    const rawTotal = readSafeOwnProp(brk, 'total_reviews');
    if (rawTotal !== undefined) {
      const count = parseSafeDecimalNumber(rawTotal);
      if (count == null || count <= 0) return null;
    }
  }
  const rawScore = parseSafeDecimalNumber(
    readSafeOwnProp(merchant, 'review_risk_score')
  );
  if (rawScore == null) return null;
  const reviewScore = normalizeZero(
    Math.min(100, Math.max(0, Math.round(rawScore)))
  );
  const tone = merchantRiskTone(reviewScore);
  return {
    score: reviewScore,
    tone,
    badgeClass:
      tone === 'good'
        ? 'bg-status-good-bg text-status-good-fg'
        : tone === 'warn'
          ? 'bg-status-warn-bg text-status-warn-fg'
          : 'bg-status-bad-bg text-status-bad-fg',
  };
}

export function merchantDirectoryTrustDisplay(trustScore: unknown): {
  score: number;
  tier: 'high' | 'moderate' | 'risk';
  badgeClass: string;
} | null {
  const rawTrust = parseSafeDecimalNumber(trustScore);
  if (rawTrust == null) return null;
  const score = normalizeZero(Math.min(100, Math.max(0, Math.round(rawTrust))));
  if (score >= 80) {
    return {
      score,
      tier: 'high',
      badgeClass: 'bg-status-good-bg text-status-good-fg',
    };
  }
  if (score > 50) {
    return {
      score,
      tier: 'moderate',
      badgeClass: 'bg-status-warn-bg text-status-warn-fg',
    };
  }
  return {
    score,
    tier: 'risk',
    badgeClass: 'bg-status-bad-bg text-status-bad-fg',
  };
}

export const MIN_VALID_RETAIL_PRICE_VND = 1_000;

function isNonVndCurrencyCode(currency?: string | null): boolean {
  if (typeof currency !== 'string') return false;
  const normalized = currency.trim().toUpperCase();
  return Boolean(normalized && normalized !== 'VND');
}

function isNonRetailMerchantEntity(
  merchant: Record<string, unknown>
): boolean {
  const entityType = readSafeOwnProp(merchant, 'entity_type');
  if (entityType === 'organization' || entityType === 'place') return true;
  if (readSafeOwnProp(merchant, 'is_non_retail') === true) return true;
  const platform = readSafeOwnProp(merchant, 'platform');
  if (typeof platform === 'string') {
    const p = platform.trim().toLowerCase();
    if (
      p === 'bank' ||
      p === 'banks' ||
      p === 'bank-savings' ||
      p === 'credit-cards' ||
      p === 'utility' ||
      p === 'telecom'
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeMerchantDirectoryPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseSafeDecimalNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const safeCurrency = typeof currency === 'string' ? currency : null;
  const sanitized = sanitizeCurrencyPriceValue(raw, safeCurrency);
  if (sanitized <= 0 || sanitized > MAX_VALID_VND_PRICE) return null;
  if (
    !isNonVndCurrencyCode(safeCurrency) &&
    sanitized < MIN_VALID_RETAIL_PRICE_VND
  ) {
    return null;
  }
  return normalizeZero(sanitized);
}

export function formatMerchantDirectoryPriceRange(
  merchant:
    | {
        min_price?: unknown;
        max_price?: unknown;
        currency?: string | null;
        entity_type?: unknown;
        platform?: unknown;
      }
    | null
    | undefined,
  locale?: string | null
): string | null {
  if (!isPlainRecord(merchant)) return null;
  if (isNonRetailMerchantEntity(merchant)) return null;
  const rawCurrency = readSafeOwnProp(merchant, 'currency');
  const currency = typeof rawCurrency === 'string' ? rawCurrency : null;
  const isVnd = !isNonVndCurrencyCode(currency);
  const rawMin = parseSafeDecimalNumber(readSafeOwnProp(merchant, 'min_price'));
  const rawMax = parseSafeDecimalNumber(readSafeOwnProp(merchant, 'max_price'));
  if (
    isVnd &&
    ((rawMin != null && rawMin > 0 && rawMin < MIN_VALID_RETAIL_PRICE_VND) ||
      (rawMax != null && rawMax > 0 && rawMax < MIN_VALID_RETAIL_PRICE_VND))
  ) {
    return null;
  }
  const safeMin = sanitizeMerchantDirectoryPriceVnd(
    readSafeOwnProp(merchant, 'min_price'),
    currency
  );
  const safeMax = sanitizeMerchantDirectoryPriceVnd(
    readSafeOwnProp(merchant, 'max_price'),
    currency
  );
  if (safeMin == null && safeMax == null) return null;
  const safeLocale = typeof locale === 'string' ? locale : null;
  if (safeMin != null && safeMax != null) {
    const low = Math.min(safeMin, safeMax);
    const high = Math.max(safeMin, safeMax);
    return high > low
      ? `${formatListingPrice(low, currency, safeLocale)} - ${formatListingPrice(high, currency, safeLocale)}`
      : formatListingPrice(low, currency, safeLocale);
  }
  return formatListingPrice((safeMin ?? safeMax)!, currency, safeLocale);
}

export type MerchantDirectoryExplorerItem = Omit<
  MerchantSummary,
  | 'dosafe_risk_score'
  | 'review_risk_score'
  | 'dosafe_risk_known'
  | 'slug'
  | 'url'
  | 'location'
  | 'min_price'
  | 'max_price'
  | 'review_risk_breakdown'
  | 'updated_at'
> & {
  slug?: string | null;
  url?: string | null;
  location?: string | null;
  min_price?: number | null;
  max_price?: number | null;
  review_risk_breakdown?: MerchantDirectoryReviewRiskBreakdown | null;
  updated_at?: string | null;
  dosafe_risk_score: number | null;
  pricing_risk_score?: number | null;
  pricing_risk?: MerchantPricingRisk | null;
  review_risk_score: number | null;
  dosafe_risk_known?: boolean;
  offerCount?: number | null;
  activeFakeDiscountCount?: number | null;
  fakeDiscountCount?: number | null;
};

function toNonNegativeCountOrNull(raw: unknown): number | null {
  const parsed = parseSafeDecimalNumber(raw);
  if (
    parsed == null ||
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_DIRECTORY_COUNT
  ) {
    return null;
  }
  return normalizeZero(parsed);
}

function safeSelectMerchantRadarStats(
  radarPayload: CrossPlatformDealRadarResponse | null | undefined,
  merchant: { readonly id?: unknown; readonly name?: unknown }
): {
  genuineDealCount: number;
  fakeTrapCount: number;
  bestSavingsPct: number;
} {
  if (!radarPayload || !isPlainRecord(merchant)) {
    return { genuineDealCount: 0, fakeTrapCount: 0, bestSavingsPct: 0 };
  }
  const safeId = sanitizeMerchantDirectoryId(readSafeOwnProp(merchant, 'id'));
  const safeName = sanitizeInlineText(
    readSafeOwnProp(merchant, 'name'),
    160,
    true
  );
  if (!safeId && !safeName) {
    return { genuineDealCount: 0, fakeTrapCount: 0, bestSavingsPct: 0 };
  }
  try {
    const r = selectMerchantDirectoryRadar(radarPayload, {
      id: safeId ?? '',
      name: safeName,
    });
    return {
      genuineDealCount: sanitizeMerchantDirectoryCount(
        readSafeOwnProp(r, 'genuineDealCount')
      ),
      fakeTrapCount: sanitizeMerchantDirectoryCount(
        readSafeOwnProp(r, 'fakeTrapCount')
      ),
      bestSavingsPct:
        sanitizeMerchantDirectoryScore100(
          readSafeOwnProp(r, 'bestSavingsPct')
        ) ?? 0,
    };
  } catch {
    return { genuineDealCount: 0, fakeTrapCount: 0, bestSavingsPct: 0 };
  }
}

export function resolveDirectoryMerchantFakeDiscountCount(
  merchant: Pick<
    MerchantDirectoryExplorerItem,
    'id' | 'name' | 'activeFakeDiscountCount' | 'fakeDiscountCount'
  >,
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): number | null {
  if (!isPlainRecord(merchant)) return null;
  const rawActive = readSafeOwnProp(merchant, 'activeFakeDiscountCount');
  const rawFake = readSafeOwnProp(merchant, 'fakeDiscountCount');
  if (rawActive !== undefined || rawFake !== undefined) {
    return toNonNegativeCountOrNull(rawActive ?? rawFake);
  }
  if (!radarPayload) return null;
  const stats = safeSelectMerchantRadarStats(radarPayload, merchant);
  if (stats.fakeTrapCount > 0) return stats.fakeTrapCount;
  // Deal radar only inspects a subset of master products and keeps one trap per
  // cluster, so an absence from fakeSaleTraps never proves 0 active fake
  // discounts across all merchant offers. Fail closed unless an explicit
  // merchant-wide fake-discount count is supplied above.
  return null;
}

export function filterVerifiedSafeDirectoryMerchants(
  items: readonly MerchantDirectoryExplorerItem[],
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): MerchantDirectoryExplorerItem[] {
  const verified: MerchantDirectoryExplorerItem[] = [];
  forEachOwnArrayEntry(items, 5_000, (entry) => {
    if (!isPlainRecord(entry)) return;
    const merchant = entry as MerchantDirectoryExplorerItem;
    if (
      evaluateMerchantDirectoryTrustBadge(merchant, radarPayload).verifiedSafe
    ) {
      verified.push(merchant);
    }
  });
  return verified;
}

export function evaluateMerchantDirectoryTrustBadge(
  merchant: MerchantDirectoryExplorerItem,
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): MerchantTrustBadgeResult {
  if (!isPlainRecord(merchant)) {
    return evaluateMerchantTrustBadge({});
  }
  const rawProductCount = readSafeOwnProp(merchant, 'product_count');
  const rawOfferCount = readSafeOwnProp(merchant, 'offerCount');
  const rawDosafeKnown = readSafeOwnProp(merchant, 'dosafe_risk_known');
  const rawBreakdown = readSafeOwnProp(merchant, 'review_risk_breakdown');
  const rawPricingRisk = readSafeOwnProp(merchant, 'pricing_risk');
  const pricingRiskScore =
    sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(merchant, 'pricing_risk_score')
    ) ??
    (isPlainRecord(rawPricingRisk)
      ? sanitizeMerchantDirectoryScore100(
          readSafeOwnProp(rawPricingRisk, 'score')
        )
      : null);
  return evaluateMerchantTrustBadge({
    dosafe_risk_score: sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(merchant, 'dosafe_risk_score')
    ),
    dosafe_risk_known:
      typeof rawDosafeKnown === 'boolean' ? rawDosafeKnown : undefined,
    review_risk_score: sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(merchant, 'review_risk_score')
    ),
    review_risk_breakdown: isPlainRecord(rawBreakdown)
      ? sanitizeMerchantDirectoryBreakdown(rawBreakdown)
      : undefined,
    pricing_risk_score: pricingRiskScore,
    bait_price_signal:
      readSafeOwnProp(merchant, 'bait_price_warning') === true
        ? { hasAnyBaitWarning: true }
        : undefined,
    risk_score: sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(merchant, 'risk_score')
    ),
    trust_score: sanitizeMerchantDirectoryScore100(
      readSafeOwnProp(merchant, 'trust_score')
    ),
    is_official: readSafeOwnProp(merchant, 'is_official') === true,
    offerCount: toNonNegativeCountOrNull(rawOfferCount ?? rawProductCount),
    product_count: toNonNegativeCountOrNull(rawProductCount),
    activeFakeDiscountCount: resolveDirectoryMerchantFakeDiscountCount(
      merchant,
      radarPayload
    ),
  });
}

export interface MerchantDirectoryExplorerPage {
  items: MerchantDirectoryExplorerItem[];
  /** Stores matching the filters, across all pages. */
  matched: number;
  offset: number;
}

type MerchantDirectoryMarkdownKey =
  | 'dirMdHeading'
  | 'dirMdColMerchant'
  | 'dirMdColPlatform'
  | 'dirMdColOfficialMall'
  | 'dirMdColTrustScore'
  | 'dirMdColReviewRisk'
  | 'dirMdColGenuineDeals'
  | 'dirMdColFakeTraps'
  | 'dirMdColAuthenticReviews'
  | 'dirMdColTrackedProducts'
  | 'dirMdYes'
  | 'dirMdNo'
  | 'dirMdUnknownMerchant'
  | 'trustNoData'
  | 'reviewRiskNoDataShort';

export type MerchantDirectoryMarkdownTranslator = (
  key: MerchantDirectoryMarkdownKey,
  values?: Record<string, string | number>
) => string;

export function sanitizeMerchantDirectoryMarkdownCell(
  value: unknown,
  fallback = '-',
  locale?: string | null,
  maxLen = 160
): string {
  const safeFallback =
    typeof fallback === 'string'
      ? sanitizeInlineText(fallback, 160, true) || '-'
      : '-';
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : 160;
  if (typeof value !== 'string') return safeFallback;
  const bounded = sliceUtf16Safe(value, Math.max(safeMax * 4, 4_096));
  const noSurrogates = stripLoneSurrogates(bounded);
  const replaced = noSurrogates
    .replace(DIRECTORY_CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-');
  const safeLocale = typeof locale === 'string' ? locale : null;
  const collapsed = collapseWhitespace(replaced, safeLocale);
  const cleaned = sliceUtf16Safe(
    stripLoneSurrogates(collapsed),
    safeMax
  ).trim();
  return cleaned || safeFallback;
}

export function buildMerchantsDirectoryMarkdown(params: {
  merchants: readonly MerchantDirectoryExplorerItem[];
  radarPayload?: Parameters<typeof selectMerchantDirectoryRadar>[0];
  t: MerchantDirectoryMarkdownTranslator;
  locale: string;
}): string {
  if (!isPlainRecord(params)) return '';
  const { merchants, radarPayload, t, locale } = params;
  if (typeof t !== 'function') return '';
  const safeLocale = typeof locale === 'string' ? locale : 'en';
  const headers = [
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColMerchant'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColPlatform'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColOfficialMall'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColTrustScore'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColReviewRisk'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColGenuineDeals'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColFakeTraps'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColAuthenticReviews'),
      '-',
      safeLocale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColTrackedProducts'),
      '-',
      safeLocale
    ),
  ];
  const sep = headers.map(() => '---');
  const yesCell = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdYes'),
    '-',
    safeLocale
  );
  const noCell = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdNo'),
    '-',
    safeLocale
  );
  const unknownMerchant = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdUnknownMerchant'),
    '-',
    safeLocale
  );
  const trustNoData = sanitizeMerchantDirectoryMarkdownCell(
    t('trustNoData'),
    '-',
    safeLocale
  );
  const reviewNoData = sanitizeMerchantDirectoryMarkdownCell(
    t('reviewRiskNoDataShort'),
    '-',
    safeLocale
  );
  const rows: string[][] = [];
  forEachOwnArrayEntry(merchants, MAX_DIRECTORY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rStats = safeSelectMerchantRadarStats(radarPayload, entry);
    const trust = merchantDirectoryTrustDisplay(
      readSafeOwnProp(entry, 'trust_score')
    );
    const review = merchantDirectoryReviewRiskDisplay(entry);
    const rawBrk = readSafeOwnProp(entry, 'review_risk_breakdown');
    const authenticCount = isPlainRecord(rawBrk)
      ? readSafeOwnProp(rawBrk, 'authentic_count')
      : 0;
    rows.push([
      sanitizeMerchantDirectoryMarkdownCell(
        readSafeOwnProp(entry, 'name'),
        unknownMerchant,
        safeLocale
      ),
      sanitizeMerchantDirectoryMarkdownCell(
        readSafeOwnProp(entry, 'platform'),
        'shopee',
        safeLocale,
        32
      ).toUpperCase(),
      readSafeOwnProp(entry, 'is_official') === true ? yesCell : noCell,
      // No trust score: no number (DOS/Rate#1484).
      trust == null
        ? trustNoData
        : `${formatNumber(trust.score, safeLocale)}/100`,
      review == null
        ? reviewNoData
        : `${formatNumber(review.score, safeLocale)}/100`,
      formatNumber(sanitizeMerchantCount(rStats.genuineDealCount), safeLocale),
      formatNumber(sanitizeMerchantCount(rStats.fakeTrapCount), safeLocale),
      formatNumber(sanitizeMerchantCount(authenticCount), safeLocale),
      formatNumber(
        sanitizeMerchantCount(readSafeOwnProp(entry, 'product_count')),
        safeLocale
      ),
    ]);
  });
  const heading = sanitizeInlineText(
    t('dirMdHeading', { count: rows.length }),
    200,
    true
  );
  return [
    heading,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

export function buildMerchantsDirectoryCsv(params: {
  merchants: readonly MerchantDirectoryExplorerItem[];
  radarPayload?: CrossPlatformDealRadarResponse | null;
}): string {
  if (!isPlainRecord(params)) return '';
  const { merchants, radarPayload } = params;
  const headers = [
    'MerchantID',
    'Name',
    'Platform',
    'ShopID',
    'IsOfficial',
    'TrustScore',
    'ReviewRiskScore',
    'GenuineDeals60D',
    'FakeSaleTraps60D',
    'AuthenticReviewCount',
    'IgnoredReviewCount',
    'TrackedProducts',
    'FollowerCount',
  ];
  const rows: string[][] = [];
  forEachOwnArrayEntry(merchants, MAX_DIRECTORY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rStats = safeSelectMerchantRadarStats(radarPayload, entry);
    const trust = merchantDirectoryTrustDisplay(
      readSafeOwnProp(entry, 'trust_score')
    );
    const review = merchantDirectoryReviewRiskDisplay(entry);
    const rawBrk = readSafeOwnProp(entry, 'review_risk_breakdown');
    const coinSpam = isPlainRecord(rawBrk)
      ? sanitizeMerchantDirectoryCount(
          readSafeOwnProp(rawBrk, 'coin_spam_count')
        )
      : 0;
    const seedingFake = isPlainRecord(rawBrk)
      ? sanitizeMerchantDirectoryCount(
          readSafeOwnProp(rawBrk, 'seeding_fake_count')
        )
      : 0;
    const authenticCount = isPlainRecord(rawBrk)
      ? sanitizeMerchantDirectoryCount(
          readSafeOwnProp(rawBrk, 'authentic_count')
        )
      : 0;
    const safeId =
      sanitizeMerchantDirectoryId(readSafeOwnProp(entry, 'id')) ?? '';
    const safeName =
      sanitizeInlineText(readSafeOwnProp(entry, 'name'), 160, true) ||
      'Unknown';
    const safePlatform = sanitizeMerchantDirectoryPlatform(
      readSafeOwnProp(entry, 'platform'),
      'shopee'
    );
    const safeShopId = sanitizeInlineText(
      readSafeOwnProp(entry, 'platform_shop_id'),
      80,
      true
    );
    rows.push([
      safeId,
      safeName,
      safePlatform,
      safeShopId,
      readSafeOwnProp(entry, 'is_official') === true ? 'true' : 'false',
      trust == null ? '' : String(trust.score),
      // Empty without analysed reviews (DOS/Rate#1258).
      review == null ? '' : String(review.score),
      String(sanitizeMerchantDirectoryCount(rStats.genuineDealCount)),
      String(sanitizeMerchantDirectoryCount(rStats.fakeTrapCount)),
      String(authenticCount),
      String(coinSpam + seedingFake),
      String(
        sanitizeMerchantDirectoryCount(readSafeOwnProp(entry, 'product_count'))
      ),
      String(
        sanitizeMerchantDirectoryCount(readSafeOwnProp(entry, 'follower_count'))
      ),
    ]);
  });
  return (
    '\uFEFF' +
    [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ].join('\r\n')
  );
}

export function buildMerchantsDirectoryJsonPayload(params: {
  merchants: readonly MerchantDirectoryExplorerItem[];
  radarPayload?: CrossPlatformDealRadarResponse | null;
  exportedAt?: string;
}): {
  source: string;
  exportedAt: string;
  merchantCount: number;
  merchants: Array<Record<string, unknown>>;
} {
  const safeExportedAt =
    isPlainRecord(params) && typeof params.exportedAt === 'string'
      ? sanitizeInlineText(params.exportedAt, 64, true) ||
        new Date().toISOString()
      : new Date().toISOString();
  const safeMerchants: Array<Record<string, unknown>> = [];
  if (isPlainRecord(params)) {
    const radarPayload = params.radarPayload;
    forEachOwnArrayEntry(params.merchants, MAX_DIRECTORY_ITEMS, (entry) => {
      const sanitized = sanitizeMerchantDirectoryItem(entry);
      if (!sanitized) return;
      const { dosafe_risk_known: _dosafeKnown, ...rest } = sanitized;
      void _dosafeKnown;
      safeMerchants.push({
        ...rest,
        min_price: sanitized.min_price,
        max_price: sanitized.max_price,
        dosafe_risk_score:
          merchantDirectoryDosafeDisplay(sanitized)?.score ?? null,
        pricing_risk_score:
          resolveMerchantPricingRisk(sanitized)?.score ?? null,
        pricing_risk: resolveMerchantPricingRisk(sanitized),
        // Null without analysed reviews (DOS/Rate#1258, #1821).
        review_risk_score:
          merchantDirectoryReviewRiskDisplay(sanitized)?.score ?? null,
        dealRadarStats: safeSelectMerchantRadarStats(radarPayload, sanitized),
      });
    });
  }
  return {
    source: 'Rate Merchant Trust Directory',
    exportedAt: safeExportedAt,
    merchantCount: safeMerchants.length,
    merchants: safeMerchants,
  };
}

interface MerchantDirectoryExplorerProps {
  /** First page for the initial filters, rendered on the server. */
  readonly initialPage: MerchantDirectoryExplorerPage;
  /** Whole-directory stats; they do not depend on the filters. */
  readonly summary: MerchantDirectorySummary;
  readonly locale?: string;
  /** SSR/unit-test fixture override (#1883). */
  readonly initialRadarPayload?: CrossPlatformDealRadarResponse | null;
  /** SSR/unit-test fixture override (#1883). */
  readonly initialVerifiedSafeOnly?: boolean;
  /** SSR/unit-test fixture override (#3783). */
  readonly initialQuery?: string;
  /** SSR/unit-test fixture override (#3783). */
  readonly initialBrowseAll?: boolean;
}

export interface MerchantDirectoryStatusCounts {
  renderedCount: number;
  totalCount: number;
}

export function getMerchantDirectoryStatusCounts(options: {
  isCuratedPreview: boolean;
  renderedCount: number;
  matchedCount: number;
  directoryTotal: number;
}): MerchantDirectoryStatusCounts {
  const safeRendered = sanitizeMerchantDirectoryCount(options.renderedCount);
  const safeMatched = sanitizeMerchantDirectoryCount(options.matchedCount);
  const safeDirectoryTotal = sanitizeMerchantDirectoryCount(
    options.directoryTotal
  );
  if (options.isCuratedPreview) {
    return {
      renderedCount: safeRendered,
      totalCount: safeDirectoryTotal,
    };
  }
  return {
    renderedCount: safeRendered,
    totalCount: Math.max(safeMatched, safeRendered),
  };
}

export { cancelUnreadResponseBody };

export const MAX_DIRECTORY_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_DIRECTORY_CONTENT_TYPE_LENGTH = 512;
const DIRECTORY_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_DIRECTORY_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_DIRECTORY_RACE = Symbol('aborted_directory_race');

function noopDirectory(): void {}

function createDirectoryAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isDirectorySignalAborted(
  signal: AbortSignal | null | undefined
): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

export function isDirectoryAbortError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasUnsafeOwnDirectoryKey(obj: Record<string, unknown>): boolean {
  try {
    return (
      Object.hasOwn(obj, '__proto__') ||
      Object.hasOwn(obj, 'constructor') ||
      Object.hasOwn(obj, 'prototype')
    );
  } catch {
    return true;
  }
}

async function raceDirectoryPromiseWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopDirectory, noopDirectory);
  if (isDirectorySignalAborted(signal)) {
    // Keep `promise` first so an already-settled response can still be
    // cancelled synchronously before rejecting with AbortError.
    const raced = await Promise.race([
      promise,
      Promise.resolve(ABORTED_DIRECTORY_RACE),
    ]);
    if (raced === ABORTED_DIRECTORY_RACE) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_DIRECTORY_RACE>((resolve) => {
    onAbort = () => resolve(ABORTED_DIRECTORY_RACE);
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      resolve(ABORTED_DIRECTORY_RACE);
    }
  });
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_DIRECTORY_RACE) {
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

function readDirectoryHeaderSafe(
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

function hasExplicitNonJsonContentType(res: unknown): boolean {
  const header = readDirectoryHeaderSafe(res, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_DIRECTORY_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !DIRECTORY_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isDirectoryBoundedContentLength(
  res: unknown,
  maxBytes: number
): boolean {
  const header = readDirectoryHeaderSafe(res, 'content-length');
  if (!header.ok) return false;
  if (header.value === null) return true;
  if (
    HAS_CONTROL_CHAR_RE.test(header.value) ||
    HAS_LONE_SURROGATE_RE.test(header.value)
  ) {
    return false;
  }
  const trimmed = header.value.trim();
  if (trimmed === '') return true;
  if (!STRICT_DIRECTORY_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

export function parseMerchantDirectoryPageEnvelope(
  body: unknown
): MerchantDirectoryExplorerPage | null {
  if (!isPlainRecord(body) || hasUnsafeOwnDirectoryKey(body)) {
    return null;
  }
  if (readSafeOwnProp(body, 'ok') !== true) {
    return null;
  }
  const data = readSafeOwnProp(body, 'data');
  if (!isPlainRecord(data) || hasUnsafeOwnDirectoryKey(data)) {
    return null;
  }
  if (!safeIsArray(readSafeOwnProp(data, 'items'))) {
    return null;
  }
  return sanitizeMerchantDirectoryPage(data);
}

export async function fetchDirectoryPage(
  filters: MerchantDirectoryFilters,
  offset: number,
  limit: number,
  signal?: AbortSignal
): Promise<MerchantDirectoryExplorerPage> {
  if (isDirectorySignalAborted(signal)) {
    throw createDirectoryAbortError();
  }
  const params = merchantDirectoryFilterParams(filters);
  const safeOffset = sanitizeMerchantDirectoryCount(offset);
  const safeLimit = Math.max(
    1,
    sanitizeMerchantDirectoryCount(limit, EXPORT_PAGE_SIZE)
  );
  params.set('offset', String(safeOffset));
  params.set('limit', String(safeLimit));
  const fetchPromise = Promise.resolve(
    fetch(`/api/v1/rate/merchants/directory?${params}`, {
      signal,
      redirect: 'error',
    })
  );
  let racedFetch:
    | { readonly aborted: true }
    | { readonly aborted: false; readonly value: Response };
  try {
    racedFetch = await raceDirectoryPromiseWithSignal(fetchPromise, signal);
  } catch (err) {
    if (isDirectorySignalAborted(signal) || isDirectoryAbortError(err)) {
      throw createDirectoryAbortError();
    }
    throw err;
  }
  if (racedFetch.aborted) {
    fetchPromise.then((lateResp) => {
      cancelUnreadResponseBody(lateResp);
    }, noopDirectory);
    throw createDirectoryAbortError();
  }

  const resp = racedFetch.value as Response | null | undefined;
  if (resp === null || resp === undefined || typeof resp !== 'object') {
    throw new Error('merchant directory invalid response');
  }
  if (isDirectorySignalAborted(signal)) {
    cancelUnreadResponseBody(resp);
    throw createDirectoryAbortError();
  }

  let resType: unknown;
  let resRedirected: unknown;
  let resOk: unknown;
  let resStatus: unknown;
  try {
    resType = (resp as { type?: unknown }).type;
    resRedirected = (resp as { redirected?: unknown }).redirected;
    resOk = (resp as { ok?: unknown }).ok;
    resStatus = (resp as { status?: unknown }).status;
  } catch {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory invalid response');
  }

  if (resType !== undefined) {
    if (typeof resType !== 'string') {
      cancelUnreadResponseBody(resp);
      throw new Error('merchant directory invalid response type');
    }
    const normalizedType = resType.trim().toLowerCase();
    if (
      normalizedType !== 'basic' &&
      normalizedType !== 'cors' &&
      normalizedType !== 'default'
    ) {
      cancelUnreadResponseBody(resp);
      throw new Error(
        `merchant directory unsupported response type ${normalizedType}`
      );
    }
  }

  if (resRedirected === true) {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory redirected response');
  }
  if (resRedirected !== undefined && typeof resRedirected !== 'boolean') {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory invalid redirected flag');
  }

  if (
    typeof resOk !== 'boolean' ||
    typeof resStatus !== 'number' ||
    !Number.isInteger(resStatus) ||
    resStatus < 100 ||
    resStatus > 599
  ) {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory invalid response status');
  }

  if (!resOk || resStatus < 200 || resStatus >= 300) {
    cancelUnreadResponseBody(resp);
    throw new Error(`merchant directory HTTP ${resStatus}`);
  }

  if (resStatus === 204 || resStatus === 205) {
    cancelUnreadResponseBody(resp);
    throw new Error(`merchant directory HTTP ${resStatus} empty body`);
  }

  if (hasExplicitNonJsonContentType(resp)) {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory non-JSON response');
  }

  if (!isDirectoryBoundedContentLength(resp, MAX_DIRECTORY_RESPONSE_BYTES)) {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory response too large');
  }

  if (isDirectorySignalAborted(signal)) {
    cancelUnreadResponseBody(resp);
    throw createDirectoryAbortError();
  }

  let hasReadableBody = false;
  try {
    const streamBody = (resp as { body?: { getReader?: unknown } | null }).body;
    hasReadableBody = typeof streamBody?.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(resp);
    throw new Error('merchant directory unreadable response');
  }

  let body: unknown;
  if (hasReadableBody) {
    const bounded = await readBoundedJsonResponse(
      resp,
      MAX_DIRECTORY_RESPONSE_BYTES,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(resp);
      if (bounded.aborted || isDirectorySignalAborted(signal)) {
        throw createDirectoryAbortError();
      }
      if (bounded.reason === 'too_large') {
        throw new Error('merchant directory response too large');
      }
      if (bounded.reason === 'invalid_json') {
        throw new Error('merchant directory invalid JSON');
      }
      throw new Error('merchant directory stream error');
    }
    body = bounded.value;
  } else {
    let textFn: (() => Promise<string>) | null = null;
    let jsonFn: (() => Promise<unknown>) | null = null;
    try {
      const candidateText = (resp as { text?: unknown }).text;
      const candidateJson = (resp as { json?: unknown }).json;
      textFn =
        typeof candidateText === 'function'
          ? (candidateText as () => Promise<string>)
          : null;
      jsonFn =
        typeof candidateJson === 'function'
          ? (candidateJson as () => Promise<unknown>)
          : null;
    } catch {
      cancelUnreadResponseBody(resp);
      throw new Error('merchant directory unreadable response');
    }

    if (textFn) {
      try {
        const textPromise = Promise.resolve().then(() => textFn.call(resp));
        const racedText = await raceDirectoryPromiseWithSignal(
          textPromise,
          signal
        );
        if (racedText.aborted || isDirectorySignalAborted(signal)) {
          throw createDirectoryAbortError();
        }
        const rawText = racedText.value;
        if (
          typeof rawText !== 'string' ||
          rawText.length > MAX_DIRECTORY_RESPONSE_BYTES ||
          utf8ByteLength(rawText) > MAX_DIRECTORY_RESPONSE_BYTES
        ) {
          throw new Error('merchant directory response too large');
        }
        if (rawText.trim().length === 0) {
          throw new Error('merchant directory invalid JSON');
        }
        body = JSON.parse(rawText) as unknown;
      } catch (err) {
        cancelUnreadResponseBody(resp);
        if (isDirectorySignalAborted(signal) || isDirectoryAbortError(err)) {
          throw createDirectoryAbortError();
        }
        throw err instanceof Error
          ? err
          : new Error('merchant directory invalid JSON');
      }
    } else if (jsonFn) {
      try {
        const jsonPromise = Promise.resolve().then(() => jsonFn.call(resp));
        const racedJson = await raceDirectoryPromiseWithSignal(
          jsonPromise,
          signal
        );
        if (racedJson.aborted || isDirectorySignalAborted(signal)) {
          throw createDirectoryAbortError();
        }
        body = racedJson.value;
      } catch (err) {
        cancelUnreadResponseBody(resp);
        if (isDirectorySignalAborted(signal) || isDirectoryAbortError(err)) {
          throw createDirectoryAbortError();
        }
        throw err instanceof Error
          ? err
          : new Error('merchant directory invalid JSON');
      }
    } else {
      cancelUnreadResponseBody(resp);
      throw new Error('merchant directory unreadable response');
    }
  }

  if (isDirectorySignalAborted(signal)) {
    throw createDirectoryAbortError();
  }

  const parsedPage = parseMerchantDirectoryPageEnvelope(body);
  if (!parsedPage) {
    throw new Error('merchant directory invalid envelope');
  }
  return parsedPage;
}

export type MerchantDirectoryLoadErrorKind = 'filter' | 'show_more';

export interface MerchantDirectoryLoadError {
  readonly kind: MerchantDirectoryLoadErrorKind;
  readonly message: string;
}

export interface MerchantDirectoryPageState {
  readonly key: string;
  readonly items: MerchantDirectoryExplorerItem[];
  readonly matched: number;
}

export interface MerchantDirectoryLifecycleRefs {
  readonly mountedRef: { current: boolean };
  readonly loadingMoreRef: { current: boolean };
  readonly filterAbortRef: { current: AbortController | null };
  readonly showMoreAbortRef: { current: AbortController | null };
  readonly filterGenerationRef: { current: number };
  readonly showMoreGenerationRef: { current: number };
}

export function createMerchantDirectoryLifecycleRefs(): MerchantDirectoryLifecycleRefs {
  return {
    mountedRef: { current: true },
    loadingMoreRef: { current: false },
    filterAbortRef: { current: null },
    showMoreAbortRef: { current: null },
    filterGenerationRef: { current: 0 },
    showMoreGenerationRef: { current: 0 },
  };
}

export function abortMerchantDirectoryShowMore(
  refs: MerchantDirectoryLifecycleRefs,
  setLoadingMore?: (loading: boolean) => void
): void {
  refs.showMoreGenerationRef.current += 1;
  const active = refs.showMoreAbortRef.current;
  refs.showMoreAbortRef.current = null;
  refs.loadingMoreRef.current = false;
  if (active) {
    try {
      active.abort();
    } catch {
      // Ignore abort errors on already-finalized controllers.
    }
  }
  if (refs.mountedRef.current && setLoadingMore) {
    setLoadingMore(false);
  }
}

export function teardownMerchantDirectoryLifecycle(
  refs: MerchantDirectoryLifecycleRefs
): void {
  refs.mountedRef.current = false;
  refs.filterGenerationRef.current += 1;
  refs.showMoreGenerationRef.current += 1;
  refs.loadingMoreRef.current = false;
  const filterController = refs.filterAbortRef.current;
  refs.filterAbortRef.current = null;
  if (filterController) {
    try {
      filterController.abort();
    } catch {
      // Ignore abort errors during unmount cleanup.
    }
  }
  const showMoreController = refs.showMoreAbortRef.current;
  refs.showMoreAbortRef.current = null;
  if (showMoreController) {
    try {
      showMoreController.abort();
    } catch {
      // Ignore abort errors during unmount cleanup.
    }
  }
}

export interface PreparedMerchantDirectoryFilterFetch {
  readonly generation: number;
  readonly controller: AbortController;
  readonly cancel: () => void;
}

export function prepareMerchantDirectoryFilterFetch(
  refs: MerchantDirectoryLifecycleRefs,
  options: {
    readonly setLoadingMore?: (loading: boolean) => void;
    readonly setLoadError?: (error: MerchantDirectoryLoadError | null) => void;
  } = {}
): PreparedMerchantDirectoryFilterFetch {
  abortMerchantDirectoryShowMore(refs, options.setLoadingMore);

  const prevFilterController = refs.filterAbortRef.current;
  refs.filterAbortRef.current = null;
  if (prevFilterController) {
    try {
      prevFilterController.abort();
    } catch {
      // Ignore abort errors on already-finalized filter controllers.
    }
  }

  const generation = refs.filterGenerationRef.current + 1;
  refs.filterGenerationRef.current = generation;
  const controller = new AbortController();
  refs.filterAbortRef.current = controller;

  if (refs.mountedRef.current && options.setLoadError) {
    options.setLoadError(null);
  }

  return {
    generation,
    controller,
    cancel: () => {
      if (refs.filterGenerationRef.current === generation) {
        refs.filterGenerationRef.current += 1;
      }
      if (refs.filterAbortRef.current === controller) {
        refs.filterAbortRef.current = null;
      }
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on already-finalized filter controllers.
      }
    },
  };
}

export interface RunMerchantDirectoryFilterFetchParams {
  readonly refs: MerchantDirectoryLifecycleRefs;
  readonly generation: number;
  readonly controller: AbortController;
  readonly filters: MerchantDirectoryFilters;
  readonly filterKey: string;
  readonly pageSize?: number;
  readonly setPageState: (next: MerchantDirectoryPageState) => void;
  readonly setLoadingMore?: (loading: boolean) => void;
  readonly setLoadError: (error: MerchantDirectoryLoadError | null) => void;
  readonly fetchPage?: typeof fetchDirectoryPage;
}

export async function runMerchantDirectoryFilterFetch({
  refs,
  generation,
  controller,
  filters,
  filterKey,
  pageSize = MERCHANT_PAGE_SIZE,
  setPageState,
  setLoadingMore,
  setLoadError,
  fetchPage = fetchDirectoryPage,
}: RunMerchantDirectoryFilterFetchParams): Promise<boolean> {
  const isStale = (): boolean =>
    !refs.mountedRef.current ||
    refs.filterGenerationRef.current !== generation ||
    isDirectorySignalAborted(controller.signal);

  if (isStale()) {
    return false;
  }

  try {
    const page = await fetchPage(filters, 0, pageSize, controller.signal);
    if (isStale()) return false;
    abortMerchantDirectoryShowMore(refs, setLoadingMore);
    setPageState({
      key: filterKey,
      items: page.items,
      matched: page.matched,
    });
    setLoadError(null);
    return true;
  } catch (err) {
    if (isStale() || isDirectoryAbortError(err)) {
      return false;
    }
    setLoadError({
      kind: 'filter',
      message:
        err instanceof Error && err.message
          ? err.message
          : 'merchant directory fetch failed',
    });
    return false;
  } finally {
    if (refs.filterAbortRef.current === controller) {
      refs.filterAbortRef.current = null;
    }
  }
}

export interface RunMerchantDirectoryShowMoreParams {
  readonly refs: MerchantDirectoryLifecycleRefs;
  readonly filters: MerchantDirectoryFilters;
  readonly filterKey: string;
  readonly offset: number;
  readonly pageSize?: number;
  readonly setPageState: (
    updater: (prev: MerchantDirectoryPageState) => MerchantDirectoryPageState
  ) => void;
  readonly setLoadingMore: (loading: boolean) => void;
  readonly setLoadError: (error: MerchantDirectoryLoadError | null) => void;
  readonly fetchPage?: typeof fetchDirectoryPage;
}

export async function runMerchantDirectoryShowMore({
  refs,
  filters,
  filterKey,
  offset,
  pageSize = MERCHANT_PAGE_SIZE,
  setPageState,
  setLoadingMore,
  setLoadError,
  fetchPage = fetchDirectoryPage,
}: RunMerchantDirectoryShowMoreParams): Promise<boolean> {
  if (!refs.mountedRef.current || refs.loadingMoreRef.current) {
    return false;
  }
  refs.loadingMoreRef.current = true;
  const filterGeneration = refs.filterGenerationRef.current;
  const showMoreGeneration = refs.showMoreGenerationRef.current + 1;
  refs.showMoreGenerationRef.current = showMoreGeneration;
  const controller = new AbortController();
  refs.showMoreAbortRef.current = controller;

  setLoadingMore(true);
  setLoadError(null);

  const isStale = (): boolean =>
    !refs.mountedRef.current ||
    refs.showMoreGenerationRef.current !== showMoreGeneration ||
    refs.filterGenerationRef.current !== filterGeneration ||
    isDirectorySignalAborted(controller.signal);

  try {
    const page = await fetchPage(filters, offset, pageSize, controller.signal);
    if (isStale()) return false;
    setPageState((prev) => {
      if (isStale()) return prev;
      // Only append to the list this page continues (same filters, same
      // length); skip ids already shown if the order shifted meanwhile.
      if (prev.key !== filterKey || prev.items.length !== offset) return prev;
      const shown = new Set(prev.items.map((m) => m.id));
      return {
        key: prev.key,
        items: [...prev.items, ...page.items.filter((m) => !shown.has(m.id))],
        matched: page.matched,
      };
    });
    if (!isStale()) {
      setLoadError(null);
    }
    return true;
  } catch (err) {
    if (isStale() || isDirectoryAbortError(err)) {
      return false;
    }
    setLoadError({
      kind: 'show_more',
      message:
        err instanceof Error && err.message
          ? err.message
          : 'merchant directory pagination failed',
    });
    return false;
  } finally {
    if (
      refs.showMoreGenerationRef.current === showMoreGeneration &&
      refs.showMoreAbortRef.current === controller
    ) {
      refs.showMoreAbortRef.current = null;
      refs.loadingMoreRef.current = false;
      if (refs.mountedRef.current) {
        setLoadingMore(false);
      }
    }
  }
}

export function shouldRetryFilterFetchOnReset(params: {
  readonly loadError: MerchantDirectoryLoadError | null;
  readonly pageStateKey: string;
  readonly filterKey: string;
}): boolean {
  return (
    params.loadError?.kind === 'filter' ||
    params.pageStateKey !== params.filterKey
  );
}

/**
 * Reports the URL's query string from useSearchParams inside its Suspense
 * boundary so the first page stays in the cached server HTML.
 */
function FiltersFromUrl({
  onSearchChange,
}: {
  readonly onSearchChange: (searchStr: string) => void;
}) {
  const searchParams = useSearchParams();
  let searchStr = '';
  try {
    searchStr = searchParams ? searchParams.toString() : '';
  } catch {
    searchStr = '';
  }

  useEffect(() => {
    onSearchChange(searchStr);
  }, [searchStr, onSearchChange]);

  return null;
}

export default function MerchantDirectoryExplorer({
  initialPage,
  summary,
  initialRadarPayload,
  initialVerifiedSafeOnly = false,
  initialQuery = DEFAULT_MERCHANT_DIRECTORY_URL_STATE.query,
  initialBrowseAll = false,
}: MerchantDirectoryExplorerProps) {
  const t = useTranslations('merchants');
  const tErrors = useTranslations('errors.global');
  const locale = useLocale();
  const [query, setQuery] = useState(() =>
    sanitizeLiveSearchInput(initialQuery)
  );
  const [browseAll, setBrowseAll] = useState(initialBrowseAll);
  const [platform, setPlatform] = useState(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.platform
  );
  const [officialOnly, setOfficialOnly] = useState(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.officialOnly
  );
  const [verifiedSafeOnly, setVerifiedSafeOnly] = useState(
    initialVerifiedSafeOnly
  );
  const [riskTier, setRiskTier] = useState<MerchantRiskTier>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.riskTier
  );
  const [seedingTier, setSeedingTier] = useState<MerchantSeedingTier>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.seedingTier
  );
  const [sortBy, setSortBy] = useState<MerchantSortOption>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.sortBy
  );
  // The page is cached unfiltered; FiltersFromUrl applies a link's filters
  // (and later navigations) here, and the effect below fetches that page.
  const applyUrlFilters = useCallback((next: MerchantDirectoryUrlState) => {
    setQuery(next.query);
    setPlatform(next.platform);
    setOfficialOnly(next.officialOnly);
    setVerifiedSafeOnly(next.verifiedSafeOnly);
    setRiskTier(next.riskTier);
    setSeedingTier(next.seedingTier);
    setSortBy(next.sortBy);
  }, []);
  const safeInitialPage = useMemo(
    () => sanitizeMerchantDirectoryPage(initialPage),
    [initialPage]
  );
  const safeSummary = useMemo(
    () => sanitizeMerchantDirectorySummary(summary),
    [summary]
  );
  const mountedRef = useRef(true);
  const loadingMoreRef = useRef(false);
  const filterAbortRef = useRef<AbortController | null>(null);
  const showMoreAbortRef = useRef<AbortController | null>(null);
  const filterGenerationRef = useRef(0);
  const showMoreGenerationRef = useRef(0);
  const lifecycleRefs = useMemo<MerchantDirectoryLifecycleRefs>(
    () => ({
      mountedRef,
      loadingMoreRef,
      filterAbortRef,
      showMoreAbortRef,
      filterGenerationRef,
      showMoreGenerationRef,
    }),
    []
  );
  useEffect(() => {
    lifecycleRefs.mountedRef.current = true;
    return () => {
      teardownMerchantDirectoryLifecycle(lifecycleRefs);
    };
  }, [lifecycleRefs]);
  const [openSafeDetailsIds, setOpenSafeDetailsIds] = useState<Set<string>>(
    () => new Set<string>()
  );
  // The server filters and pages the directory (DOS/Rate#452): only the
  // stores on screen are in the browser. Exports fetch every matching store.
  const filters = useMemo<MerchantDirectoryFilters>(
    () => ({ query, platform, officialOnly, riskTier, seedingTier, sortBy }),
    [query, platform, officialOnly, riskTier, seedingTier, sortBy]
  );
  // JSON, not a joined string: a query containing the separator cannot collide.
  const filterKey = JSON.stringify(filters);
  const [pageState, setPageState] = useState<MerchantDirectoryPageState>(
    () => ({
      key: filterKey,
      items: safeInitialPage.items,
      matched: safeInitialPage.matched,
    })
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<MerchantDirectoryLoadError | null>(
    null
  );
  const [filterRetryNonce, setFilterRetryNonce] = useState(0);
  const firstRender = useRef(true);
  const lastQuery = useRef(query);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    // Typing waits for a pause; other filter changes apply at once.
    const delay = filters.query !== lastQuery.current ? 250 : 0;
    lastQuery.current = filters.query;
    const prepared = prepareMerchantDirectoryFilterFetch(lifecycleRefs, {
      setLoadingMore,
      setLoadError,
    });
    const timer = setTimeout(() => {
      void runMerchantDirectoryFilterFetch({
        refs: lifecycleRefs,
        generation: prepared.generation,
        controller: prepared.controller,
        filters,
        filterKey,
        pageSize: MERCHANT_PAGE_SIZE,
        setPageState,
        setLoadingMore,
        setLoadError,
      });
    }, delay);
    return () => {
      clearTimeout(timer);
      prepared.cancel();
    };
  }, [filterKey, filters, filterRetryNonce, lifecycleRefs]);
  const visibleMerchants = pageState.items;
  const matchedCount = pageState.matched;
  const handleShowMore = useCallback(() => {
    if (pageState.key !== filterKey) return Promise.resolve(false);
    return runMerchantDirectoryShowMore({
      refs: lifecycleRefs,
      filters,
      filterKey,
      offset: pageState.items.length,
      pageSize: MERCHANT_PAGE_SIZE,
      setPageState,
      setLoadingMore,
      setLoadError,
    });
  }, [
    lifecycleRefs,
    filters,
    filterKey,
    pageState.key,
    pageState.items.length,
  ]);
  const handleRetryLoad = useCallback(() => {
    if (!loadError) return;
    if (loadError.kind === 'show_more') {
      void handleShowMore();
      return;
    }
    setFilterRetryNonce((n) => n + 1);
  }, [loadError, handleShowMore]);
  const radarPayload = useDealRadarPayload(initialRadarPayload);

  const badgeByMerchantId = useMemo(() => {
    const map = new Map<string, MerchantTrustBadgeResult>();
    for (const m of visibleMerchants) {
      map.set(m.id, evaluateMerchantDirectoryTrustBadge(m, radarPayload));
    }
    return map;
  }, [visibleMerchants, radarPayload]);

  const displayedMerchants = useMemo(
    () =>
      verifiedSafeOnly
        ? visibleMerchants.filter(
            (m) => badgeByMerchantId.get(m.id)?.verifiedSafe === true
          )
        : visibleMerchants,
    [verifiedSafeOnly, visibleMerchants, badgeByMerchantId]
  );

  const displayedMatchedCount = verifiedSafeOnly
    ? displayedMerchants.length
    : matchedCount;

  const labels = useMemo(
    () => ({
      searchPlaceholder: t('searchPlaceholder'),
      allPlatforms: t('allPlatforms'),
      platformFilterAria: t('platformFilterAria'),
      seedingFilterAria: t('seedingFilterAria'),
      officialMallOnly: t('officialMallOnly'),
      verifiedSafeFilterBtn: t('verifiedSafeFilterBtn'),
      verifiedSafeBadge: t('verifiedSafeBadge'),
      verifiedSafeTooltip: t('verifiedSafeTooltip'),
      verifiedSafeSignalDosafe: t('verifiedSafeSignalDosafe'),
      verifiedSafeSignalReview: t('verifiedSafeSignalReview'),
      verifiedSafeSignalTrust: t('verifiedSafeSignalTrust'),
      verifiedSafeSignalFakeZero: t('verifiedSafeSignalFakeZero'),
      riskFilterLabel: t('riskFilterLabel'),
      riskAll: t('riskAll'),
      riskSafe: t('riskSafe'),
      riskModerate: t('riskModerate'),
      riskWarning: t('riskWarning'),
      seedingAll: t('seedingAll'),
      seedingLow: t('seedingLow'),
      seedingElevated: t('seedingElevated'),
      sortLabel: t('sortLabel'),
      sortTrust: t('sortTrust'),
      sortProducts: t('sortProducts'),
      sortSeeding: t('sortSeeding'),
      sortFollowers: t('sortFollowers'),
      resetFilters: t('resetFilters'),
      showingCount: t('showingCount'),
      ofCount: t('ofCount'),
      merchantsUnit: t('merchantsUnit'),
      officialBadge: t('officialBadge'),
      platformRating: t('platformRating'),
      noRating: t('noRating'),
      followers: t('followers'),
      productsUnit: t('productsUnit'),
      scamStatusClean: t('scamStatusClean'),
      scamStatusCaution: t('scamStatusCaution'),
      scamStatusAlert: t('scamStatusAlert'),
      authenticLabel: t('authenticLabel'),
      noReviewsToAnalyse: t('layer2NoReviews'),
      reviewRiskNoData: t('reviewRiskNoDataShort'),
      trustNoData: t('trustNoData'),
      riskScamLabel: t('riskScamLabel'),
      riskPricingLabel: t('riskPricingLabel'),
      riskReviewLabel: t('riskReviewLabel'),
      priceRangeLabel: t('priceRangeLabel'),
      viewTrustProfileCta: t('viewTrustProfileCta'),
      openStorefrontCta: t('openStorefrontCta'),
      emptyTitle: t('emptyTitle'),
      emptySubtitle: t('emptySubtitle'),
      inspectUrlCta: t('inspectUrlCta'),
      highlightsTitle: t('lookupHighlightsTitle'),
      resultsTitle: t('lookupResultsTitle'),
      riskWatchlistBtn: t('lookupRiskWatchlistBtn'),
      collapsePreviewBtn: t('lookupCollapsePreviewBtn'),
      urlDetectedHint: t('lookupUrlDetectedHint'),
      inspectPastedUrlCta: t('lookupInspectPastedUrlCta'),
      filtersToggle: t('lookupFiltersToggle'),
      cardRiskDetailsToggle: t('cardRiskDetailsToggle'),
    }),
    [t]
  );

  const platformCounts = useMemo(
    () => new Map(Object.entries(safeSummary.platformCounts)),
    [safeSummary.platformCounts]
  );

  // Real multi-seller marketplaces with count > 0 only for rendered pills
  // (hides 0-count marketplaces like tiktok=0 and excludes 1P retail chains).
  const marketplacePlatforms = useMemo(
    () => getPopulatedMarketplacePlatforms(platformCounts),
    [platformCounts]
  );

  // Full known platform list kept for backward-compatible URL deep links
  // (?platform=cellphones, etc.) without rendering 1P chains as filter pills.
  const validUrlPlatforms = useMemo(() => {
    const base: string[] = [
      ...MULTI_SELLER_MARKETPLACE_PLATFORMS,
      ...DIRECT_RETAIL_CHAIN_PLATFORMS,
    ];
    for (const p of platformCounts.keys()) {
      if (!base.includes(p)) base.push(p);
    }
    return base;
  }, [platformCounts]);

  const summaryStats = safeSummary;

  const urlState = useMemo<MerchantDirectoryUrlState>(
    () => ({
      query,
      platform,
      officialOnly,
      verifiedSafeOnly,
      riskTier,
      seedingTier,
      sortBy,
    }),
    [
      query,
      platform,
      officialOnly,
      verifiedSafeOnly,
      riskTier,
      seedingTier,
      sortBy,
    ]
  );
  const urlStateKey = JSON.stringify(urlState);
  const latestUrlStateKeyRef = useRef(urlStateKey);
  const hasAppliedInitialUrlRef = useRef(false);
  const lastWrittenSearchRef = useRef<string | null>(null);
  const pendingUrlApplyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    latestUrlStateKeyRef.current = urlStateKey;
  }, [urlStateKey]);

  const handleUrlSearchChange = useCallback(
    (searchStr: string) => {
      try {
        if (typeof window !== 'undefined') {
          const windowSearch = window.location.search;
          const windowSearchNormalized = new URLSearchParams(
            windowSearch
          ).toString();
          if (searchStr !== windowSearchNormalized) {
            return;
          }
          if (
            lastWrittenSearchRef.current !== null &&
            windowSearch === lastWrittenSearchRef.current
          ) {
            return;
          }
          lastWrittenSearchRef.current = null;
        }

        const isInitial = !hasAppliedInitialUrlRef.current;
        hasAppliedInitialUrlRef.current = true;

        if (isInitial && !hasMerchantDirectoryUrlParams(searchStr)) {
          return;
        }

        const parsed = parseMerchantDirectoryUrlState(searchStr, {
          validPlatforms: validUrlPlatforms,
        });
        const parsedKey = JSON.stringify(parsed);
        if (parsedKey !== latestUrlStateKeyRef.current) {
          pendingUrlApplyKeyRef.current = parsedKey;
          applyUrlFilters(parsed);
        }
      } catch {
        // Ignore malformed URL search or restricted location environments.
      }
    },
    [validUrlPlatforms, applyUrlFilters]
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !hasAppliedInitialUrlRef.current) {
      return;
    }
    if (pendingUrlApplyKeyRef.current !== null) {
      if (urlStateKey !== pendingUrlApplyKeyRef.current) {
        return;
      }
      pendingUrlApplyKeyRef.current = null;
    }
    try {
      if (
        syncMerchantDirectoryHistory(window.location, window.history, urlState)
      ) {
        lastWrittenSearchRef.current = window.location.search;
      }
    } catch {
      // Ignore restricted history/location environments.
    }
  }, [urlStateKey, urlState]);

  const hasActiveFilters = !isDefaultMerchantDirectoryUrlState(urlState);
  const activeSecondaryFilterCount =
    (officialOnly ? 1 : 0) +
    (verifiedSafeOnly ? 1 : 0) +
    (riskTier !== 'all' ? 1 : 0) +
    (seedingTier !== 'all' ? 1 : 0);
  const [secondaryFiltersOpen, setSecondaryFiltersOpen] = useState(
    () => activeSecondaryFilterCount > 0
  );
  const [prevSecondaryCount, setPrevSecondaryCount] = useState(
    activeSecondaryFilterCount
  );
  if (activeSecondaryFilterCount !== prevSecondaryCount) {
    setPrevSecondaryCount(activeSecondaryFilterCount);
    if (prevSecondaryCount === 0 && activeSecondaryFilterCount > 0) {
      setSecondaryFiltersOpen(true);
    }
  }
  const pastedShopUrl = useMemo(
    () => extractInspectableShopUrl(query),
    [query]
  );
  const isCuratedPreview = !hasActiveFilters && !browseAll;
  const cardsToRender = useMemo(
    () =>
      isCuratedPreview
        ? selectCuratedMerchantHighlights(
            displayedMerchants,
            CURATED_HIGHLIGHTS_LIMIT
          )
        : displayedMerchants,
    [isCuratedPreview, displayedMerchants]
  );
  const statusCounts = useMemo(
    () =>
      getMerchantDirectoryStatusCounts({
        isCuratedPreview,
        renderedCount: cardsToRender.length,
        matchedCount,
        directoryTotal: summaryStats.total,
      }),
    [isCuratedPreview, cardsToRender.length, matchedCount, summaryStats.total]
  );

  const handleReset = () => {
    applyUrlFilters(DEFAULT_MERCHANT_DIRECTORY_URL_STATE);
    setBrowseAll(false);
    if (
      shouldRetryFilterFetchOnReset({
        loadError,
        pageStateKey: pageState.key,
        filterKey,
      })
    ) {
      setFilterRetryNonce((n) => n + 1);
    } else {
      setLoadError(null);
    }
  };

  const handleBrowseAll = () => {
    setBrowseAll(true);
    if (
      visibleMerchants.length < Math.min(MERCHANT_PAGE_SIZE, matchedCount) &&
      !loadingMore &&
      !loadingMoreRef.current
    ) {
      void handleShowMore();
    }
  };

  const getMerchantRadarStats = (m: MerchantDirectoryExplorerItem) =>
    safeSelectMerchantRadarStats(radarPayload, m);

  const assistantEnabled = isRateAssistantEnabled();
  const assistantCopy = useMemo(
    () => getMerchantAssistantCopy(locale),
    [locale]
  );
  const handleAskAssistant = () => {
    openAssistantWithPrompt(
      buildMerchantAssistantPrompt({
        locale,
        query,
        platform,
        officialOnly,
        verifiedSafeOnly,
        riskTier,
        seedingTier,
        sortBy,
        visibleStoreNames: cardsToRender.slice(0, 3).map((m) => m.name),
      })
    );
  };

  return (
    <div>
      <Suspense fallback={null}>
        <FiltersFromUrl onSearchChange={handleUrlSearchChange} />
      </Suspense>

      {/* Search-First Lookup & Compact Marketplace Controls */}
      <Card className="mb-[20px] p-[16px] shadow-xs sm:p-[20px]">
        <div className="grid grid-cols-1 items-center gap-[12px] md:grid-cols-2 lg:grid-cols-12">
          {/* Search Input */}
          <div className="md:col-span-2 lg:col-span-6">
            <div className="relative flex items-center">
              <MerchantDirectoryIcon
                name="search"
                className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
              />
              <Input
                type="search"
                className="min-h-[44px] pl-[36px] sm:min-h-10"
                placeholder={labels.searchPlaceholder}
                value={query}
                onChange={(e) =>
                  setQuery(sanitizeLiveSearchInput(e.target.value))
                }
                aria-label={labels.searchPlaceholder}
              />
            </div>
          </div>

          {/* Sort Select */}
          <div className="lg:col-span-3">
            <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
              <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                <MerchantDirectoryIcon name="sortDown" />
                <span>{labels.sortLabel}</span>
              </span>
              <Select
                size="sm"
                className="min-h-[44px] rounded-none border-0 py-[6px] focus:outline-none focus-visible:outline-none sm:min-h-9"
                value={sortBy}
                onChange={(e) => {
                  const val = e.target.value;
                  if (ALLOWED_SORT_OPTIONS.has(val)) {
                    setSortBy(val as MerchantSortOption);
                  }
                }}
                aria-label={labels.sortLabel}
              >
                <option value="trust_desc">{labels.sortTrust}</option>
                <option value="products_desc">{labels.sortProducts}</option>
                <option value="seeding_asc">{labels.sortSeeding}</option>
                <option value="followers_desc">{labels.sortFollowers}</option>
              </Select>
            </div>
          </div>

          {/* Live Status Count & Reset */}
          <div className="flex flex-wrap items-center gap-[8px] lg:col-span-3 lg:justify-end">
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="text-[13px] text-fg-secondary"
            >
              {labels.showingCount}{' '}
              <strong className="text-fg-primary">
                {statusCounts.renderedCount}
              </strong>{' '}
              {labels.ofCount} {statusCounts.totalCount} {labels.merchantsUnit}
            </span>
            {hasActiveFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleReset}
                data-testid="merchant-directory-reset-filters"
              >
                <MerchantDirectoryIcon name="arrowCounterclockwise" />
                {labels.resetFilters}
              </Button>
            )}
          </div>
        </div>

        {/* Direct Inspect CTA when a URL is pasted into Lookup */}
        {pastedShopUrl && (
          <div
            className="mt-[12px] flex flex-wrap items-center justify-between gap-[10px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]"
            data-testid="merchant-lookup-url-banner"
          >
            <p className="m-[0px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
              {labels.urlDetectedHint}
            </p>
            <Button
              variant="primary"
              size="sm"
              wrap
              className="min-h-[44px] shrink-0 sm:min-h-9"
              asChild
            >
              <IntentLink
                href={`/inspect?url=${encodeURIComponent(pastedShopUrl)}`}
              >
                <MerchantDirectoryIcon name="search" />
                {labels.inspectPastedUrlCta}
              </IntentLink>
            </Button>
          </div>
        )}

        {/* Real Marketplaces Only + Collapsible Secondary Risk/Mall Filters */}
        <div className="mt-[10px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
          <div className="flex flex-wrap items-center justify-between gap-[8px]">
            {/* Each filter exposes its pressed choice, not only its colour
                (DOS/Rate#1069). */}
            <div
              className={cn(
                scrollStyles.scrollFadeX,
                scrollStyles.scrollFadeRail,
                'flex w-full min-w-0 flex-1 flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] [scrollbar-width:thin]'
              )}
              role="group"
              aria-label={labels.platformFilterAria}
            >
              <Button
                type="button"
                variant={platform === 'all' ? 'primary' : 'outline'}
                size="sm"
                className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
                aria-pressed={platform === 'all'}
                onClick={() => setPlatform('all')}
              >
                {labels.allPlatforms} ({summaryStats.total})
              </Button>
              {marketplacePlatforms.map((p) => {
                const count = platformCounts.get(p) ?? 0;
                return (
                  <Button
                    key={p}
                    type="button"
                    variant={platform === p ? 'primary' : 'outline'}
                    size="sm"
                    className="min-h-[44px] shrink-0 gap-[6px] whitespace-nowrap sm:min-h-9"
                    aria-pressed={platform === p}
                    onClick={() => setPlatform(p)}
                  >
                    <StoreLogoIcon platform={p} size="2xs" />
                    <span>
                      {MARKETPLACE_DISPLAY_LABELS[p]} ({count})
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>

          <details
            open={secondaryFiltersOpen}
            onToggle={(e) => setSecondaryFiltersOpen(e.currentTarget.open)}
            className="mt-[8px]"
            data-testid="merchant-secondary-filters"
          >
            <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-elevated px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary select-none hover:border-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-9">
              <MerchantDirectoryIcon name="funnel" />
              <span>{labels.filtersToggle}</span>
              {activeSecondaryFilterCount > 0 && (
                <Badge variant="brand" className="rate-tabular">
                  {activeSecondaryFilterCount}
                </Badge>
              )}
            </summary>

            <div className="mt-[10px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px]">
              {/* Risk Tier Filter */}
              <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
                <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                  <MerchantDirectoryIcon name="funnel" />
                  <span>{labels.riskFilterLabel}</span>
                </span>
                <Select
                  size="sm"
                  className="min-h-[44px] rounded-none border-0 py-[6px] focus:outline-none focus-visible:outline-none sm:min-h-9"
                  value={riskTier}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (ALLOWED_RISK_TIERS.has(val)) {
                      setRiskTier(val as MerchantRiskTier);
                    }
                  }}
                  aria-label={labels.riskFilterLabel}
                >
                  <option value="all">{labels.riskAll}</option>
                  <option value="safe">{labels.riskSafe}</option>
                  <option value="moderate">{labels.riskModerate}</option>
                  <option value="warning">{labels.riskWarning}</option>
                </Select>
              </div>

              <Button
                type="button"
                variant={officialOnly ? 'success' : 'outline-success'}
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                aria-pressed={officialOnly}
                onClick={() => setOfficialOnly(!officialOnly)}
              >
                <MerchantDirectoryIcon name="checkCircleFill" />
                {labels.officialMallOnly}
              </Button>

              <Button
                type="button"
                variant={verifiedSafeOnly ? 'success' : 'outline-success'}
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                aria-pressed={verifiedSafeOnly}
                data-testid="merchant-verified-safe-filter"
                onClick={() => setVerifiedSafeOnly(!verifiedSafeOnly)}
              >
                <MerchantDirectoryIcon name="shieldCheck" />
                {labels.verifiedSafeFilterBtn}
              </Button>

              <div
                className="flex flex-wrap gap-[4px]"
                role="group"
                aria-label={labels.seedingFilterAria}
              >
                {(
                  [
                    { id: 'all', label: labels.seedingAll },
                    { id: 'low', label: labels.seedingLow },
                    { id: 'elevated', label: labels.seedingElevated },
                  ] as const
                ).map((tier) => (
                  <Button
                    key={tier.id}
                    type="button"
                    variant={
                      seedingTier === tier.id ? 'primary' : 'outline-primary'
                    }
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    aria-pressed={seedingTier === tier.id}
                    onClick={() => setSeedingTier(tier.id)}
                  >
                    {tier.label}
                  </Button>
                ))}
              </div>
            </div>
          </details>
        </div>
      </Card>

      {/* Section Header (preserves h1 -> h2 -> h3 order across all states) */}
      <div className="mb-[14px] flex flex-wrap items-center justify-between gap-[10px]">
        <div>
          <h2 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
            {isCuratedPreview ? labels.highlightsTitle : labels.resultsTitle}
          </h2>
          {isCuratedPreview && matchedCount > cardsToRender.length && (
            <p className="mt-[2px]! mb-[0px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
              {t('lookupHighlightsSubtitle', {
                shown: cardsToRender.length,
                total: summaryStats.total || matchedCount,
              })}
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-[8px]">
          {assistantEnabled && (
            <button
              type="button"
              data-testid="merchants-ask-assistant-btn"
              aria-label={assistantCopy.ariaLabel}
              onClick={handleAskAssistant}
              className="inline-flex min-h-[44px] min-w-0 max-w-full cursor-pointer items-center justify-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[8px] text-[13px] leading-[1.2] font-semibold whitespace-normal text-fg-primary transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-brand-bg)] hover:text-crimson focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
            >
              <SpriteIcon
                name="star"
                aria-hidden="true"
                className="shrink-0 text-crimson"
              />
              <span>{assistantCopy.label}</span>
            </button>
          )}
          <Button
            type="button"
            variant={riskTier === 'warning' ? 'primary' : 'outline'}
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            aria-pressed={riskTier === 'warning'}
            onClick={() =>
              setRiskTier(riskTier === 'warning' ? 'all' : 'warning')
            }
            data-testid="merchant-risk-watchlist-btn"
          >
            <MerchantDirectoryIcon name="shieldExclamation" />
            {labels.riskWatchlistBtn}
          </Button>
          {!isCuratedPreview && browseAll && !hasActiveFilters && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              onClick={() => setBrowseAll(false)}
              data-testid="merchant-collapse-preview-btn"
            >
              {labels.collapsePreviewBtn}
            </Button>
          )}
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          data-testid="merchant-directory-load-error"
          className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-status-bad-bg px-[14px] py-[10px] text-[13px] text-status-bad-fg"
        >
          <span className="flex items-center gap-[8px]">
            <MerchantDirectoryIcon
              name="shieldExclamation"
              className="shrink-0"
            />
            <span>{tErrors('somethingWentWrong')}</span>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            className="min-h-[44px] shrink-0 sm:min-h-9"
            onClick={handleRetryLoad}
            disabled={loadingMore}
            data-testid="merchant-directory-retry-btn"
          >
            <MerchantDirectoryIcon name="arrowCounterclockwise" />
            {tErrors('tryAgain')}
          </Button>
        </div>
      )}

      {/* Results Grid */}
      {displayedMatchedCount === 0 ? (
        <Card className="p-[32px] text-center shadow-xs sm:p-[48px]">
          <div className="mb-[12px] flex justify-center">
            <MerchantDirectoryIcon
              name="shieldExclamation"
              className="text-[36px] text-ink-warning"
            />
          </div>
          <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
            {labels.emptyTitle}
          </h3>
          <p className="mx-auto! mb-[24px]! max-w-[520px] text-[13px]! leading-[1.5]! text-fg-secondary!">
            {verifiedSafeOnly && matchedCount > visibleMerchants.length
              ? t('verifiedSafeMorePagesHint', {
                  shown: visibleMerchants.length,
                  total: matchedCount,
                })
              : labels.emptySubtitle}
          </p>
          <div className="flex flex-wrap justify-center gap-[8px]">
            {verifiedSafeOnly && matchedCount > visibleMerchants.length && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleShowMore}
                disabled={loadingMore}
              >
                {t('showMoreMerchants', {
                  count: matchedCount - visibleMerchants.length,
                })}
              </Button>
            )}
            {hasActiveFilters && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleReset}
              >
                {labels.resetFilters}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink
                href={(() => {
                  if (pastedShopUrl) {
                    return `/inspect?url=${encodeURIComponent(pastedShopUrl)}`;
                  }
                  const safeQuery = sanitizeMerchantDirectorySearchQuery(query);
                  return safeQuery
                    ? `/inspect?q=${encodeURIComponent(safeQuery)}`
                    : '/inspect';
                })()}
              >
                <MerchantDirectoryIcon name="search" />
                {labels.inspectUrlCta}
              </IntentLink>
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-[20px] lg:grid-cols-2 lg:gap-[24px]">
            {cardsToRender.map((merchant, cardIndex) => {
              const dosafeDisplay = merchantDirectoryDosafeDisplay(merchant);
              const reviewDisplay =
                merchantDirectoryReviewRiskDisplay(merchant);
              const trustDisplay = merchantDirectoryTrustDisplay(
                merchant.trust_score
              );
              const priceRangeText = formatMerchantDirectoryPriceRange(
                merchant,
                locale
              );
              const brk = merchant.review_risk_breakdown;
              const totalReviews = sanitizeMerchantCount(brk?.total_reviews);
              const safeStoreUrl = sanitizeMerchantDirectoryExternalUrl(
                merchant.url
              );
              const safeMerchantHref = `/merchants/${encodeURIComponent(merchant.id)}`;
              const safeFollowerCount = sanitizeMerchantDirectoryCount(
                merchant.follower_count
              );
              const safeProductCount = sanitizeMerchantDirectoryCount(
                merchant.product_count
              );
              const isDeferredCard =
                cardIndex >= DEFERRED_MERCHANT_CARD_START_INDEX;

              return (
                <Card
                  key={merchant.id}
                  className={
                    isDeferredCard
                      ? [
                          'rate-card flex h-full flex-col p-[16px] shadow-xs md:p-[24px]',
                          styles.merchantCardDeferred,
                        ]
                          .filter(Boolean)
                          .join(' ')
                      : 'rate-card flex h-full flex-col p-[16px] shadow-xs md:p-[24px]'
                  }
                  data-merchant-id={merchant.id}
                >
                  <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
                    <div className="flex min-w-0 flex-1 items-center gap-[12px]">
                      <MerchantAvatar
                        name={merchant.name}
                        platform={merchant.platform}
                        logoUrl={merchant.logo_url}
                        size="lg"
                        loading={
                          cardIndex < ABOVE_THE_FOLD_EAGER_AVATAR_COUNT
                            ? 'eager'
                            : 'lazy'
                        }
                        {...(cardIndex === 0
                          ? { fetchPriority: 'high' as const }
                          : {})}
                      />
                      <div className="min-w-0">
                        <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                          <StoreBadge
                            platform={merchant.platform}
                            locale={locale}
                            size="xs"
                            showSeller={false}
                          />
                          {merchant.is_official && (
                            <Badge variant="success">
                              <MerchantDirectoryIcon name="checkCircleFill" />
                              {labels.officialBadge}
                            </Badge>
                          )}
                          <span className="hidden text-[13px] text-fg-secondary md:inline">
                            ID: <code>{merchant.platform_shop_id}</code>
                          </span>
                        </div>
                        <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                          <IntentLink
                            href={safeMerchantHref}
                            data-slot="link"
                            className="inline-flex min-h-[44px] items-center text-fg-primary no-underline hover:text-ink-primary hover:underline sm:min-h-0"
                          >
                            <ContentText text={merchant.name} locale={locale} />
                          </IntentLink>
                        </h3>
                      </div>
                    </div>

                    <div className="max-w-full shrink-0 text-right">
                      <Badge
                        variant={
                          trustDisplay == null
                            ? 'secondary'
                            : trustDisplay.tier === 'high'
                              ? 'success'
                              : trustDisplay.tier === 'moderate'
                                ? 'warning'
                                : 'danger'
                        }
                        className="rate-tabular max-w-full text-left whitespace-normal"
                        data-testid="merchant-directory-trust-badge"
                      >
                        {trustDisplay == null
                          ? t('trustBadgeNoData')
                          : t('trustBadge', { score: trustDisplay.score })}
                      </Badge>
                    </div>
                  </div>

                  {/* Shop quick metrics: one wrapping line, not three boxes,
                      so the card stays short on phones (DOS/Rate#635). */}
                  <ul className="rate-tabular m-[0px]! mb-[12px]! flex list-none flex-wrap gap-x-[16px] gap-y-[4px] p-[0px]! text-[13px]">
                    <li className="flex items-center gap-[4px]">
                      <span className="text-fg-secondary">
                        {labels.platformRating}:
                      </span>
                      <StarRating
                        value={merchant.rating_star}
                        size="sm"
                        emptyLabel={labels.noRating}
                      />
                    </li>
                    {safeFollowerCount > 0 && (
                      <li className="flex items-center gap-[4px]">
                        <MerchantDirectoryIcon
                          name="peopleFill"
                          className="shrink-0 text-ink-primary"
                        />
                        <span className="text-fg-secondary">
                          {labels.followers}:
                        </span>
                        <strong className="text-fg-primary">
                          {formatNumber(safeFollowerCount, locale)}
                        </strong>
                      </li>
                    )}
                    <li className="flex items-center gap-[4px]">
                      <MerchantDirectoryIcon
                        name="boxSeam"
                        className="shrink-0 text-ink-success"
                      />
                      <strong className="text-fg-primary">
                        {safeProductCount} {labels.productsUnit}
                      </strong>
                    </li>
                  </ul>

                  <div className="mt-auto flex flex-col">
                    {/* Secondary risk signals tucked behind compact disclosure so
                        Trust Score remains the single prominent card index (#6939). */}
                    <details
                      className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px]"
                      data-testid="merchant-secondary-risk-details"
                    >
                      <summary className="inline-flex min-h-[44px] w-full cursor-pointer list-none items-center justify-between gap-[8px] text-[12px] font-medium text-fg-secondary select-none hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[28px]">
                        <span>{labels.cardRiskDetailsToggle}</span>
                        <span className="rate-tabular text-fg-muted">
                          {totalReviews > 0
                            ? `${sanitizeMerchantCount(brk?.authentic_count)}/${totalReviews}`
                            : ''}
                        </span>
                      </summary>
                      <div className="mt-[8px] flex flex-col gap-[6px] border-t border-border-subtle pt-[8px] text-[12px] text-fg-secondary">
                        <div className="flex flex-wrap items-center justify-between gap-[6px]">
                          <span className="flex items-center gap-[4px] font-medium">
                            <MerchantDirectoryIcon
                              name="shield"
                              className="shrink-0"
                            />
                            <span>{labels.riskScamLabel}</span>
                          </span>
                          <span
                            className="rate-tabular font-semibold text-fg-primary"
                            data-testid="merchant-directory-scam-badge"
                            data-tone={dosafeDisplay?.tone ?? 'unknown'}
                          >
                            {dosafeDisplay == null
                              ? labels.reviewRiskNoData
                              : `${dosafeDisplay.score}/100`}
                          </span>
                        </div>
                        {dosafeDisplay != null && (
                          <div className="text-[12px] text-fg-secondary">
                            {labels[dosafeDisplay.statusKey]}
                          </div>
                        )}
                        {(() => {
                          const pricingRisk =
                            resolveMerchantPricingRisk(merchant);
                          if (pricingRisk == null) return null;
                          const pricingTone = merchantRiskTone(
                            pricingRisk.score
                          );
                          const pricingReason =
                            formatMerchantPricingRiskSummaryText(
                              pricingRisk,
                              locale
                            );
                          return (
                            <div
                              className="flex flex-col gap-[2px] border-t border-border-subtle pt-[6px]"
                              data-testid="merchant-directory-pricing-block"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-[6px]">
                                <span className="font-medium">
                                  {labels.riskPricingLabel}
                                </span>
                                <span
                                  className="rate-tabular font-semibold text-fg-primary"
                                  data-testid="merchant-directory-pricing-badge"
                                  data-tone={pricingTone}
                                >
                                  {pricingRisk.score}/100
                                </span>
                              </div>
                              {pricingReason && (
                                <div
                                  className="text-[12px] text-fg-secondary"
                                  data-testid="merchant-directory-pricing-reason"
                                >
                                  {pricingReason}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        <div className="flex flex-wrap items-center justify-between gap-[6px] border-t border-border-subtle pt-[6px]">
                          <span className="flex items-center gap-[4px] font-medium">
                            <MerchantDirectoryIcon
                              name="robot"
                              className="shrink-0"
                            />
                            <span>{labels.riskReviewLabel}</span>
                          </span>
                          <span
                            className="rate-tabular font-semibold text-fg-primary"
                            data-testid="merchant-directory-review-badge"
                            data-tone={reviewDisplay?.tone ?? 'unknown'}
                          >
                            {reviewDisplay == null
                              ? labels.reviewRiskNoData
                              : `${reviewDisplay.score}/100`}
                          </span>
                        </div>
                        <div className="text-[12px] text-fg-secondary">
                          {totalReviews > 0 ? (
                            <>
                              {labels.authenticLabel}{' '}
                              <strong className="text-fg-primary">
                                {sanitizeMerchantCount(brk?.authentic_count)}
                              </strong>
                              /{totalReviews} (
                              {t('filteredSpamCount', {
                                count:
                                  sanitizeMerchantCount(brk?.coin_spam_count) +
                                  sanitizeMerchantCount(
                                    brk?.seeding_fake_count
                                  ),
                              })}
                              )
                            </>
                          ) : (
                            labels.noReviewsToAnalyse
                          )}
                        </div>
                      </div>
                    </details>

                    {priceRangeText && (
                      <div className="mb-[8px] text-[13px] text-fg-secondary">
                        {labels.priceRangeLabel}{' '}
                        <strong className="rate-tabular text-fg-primary">
                          {priceRangeText}
                        </strong>
                      </div>
                    )}

                    {(() => {
                      const rStats = getMerchantRadarStats(merchant);
                      const trustBadge = badgeByMerchantId.get(merchant.id);
                      const dosafeVal =
                        trustBadge?.signals.dosafeRiskScore != null
                          ? `${formatNumber(Math.round(trustBadge.signals.dosafeRiskScore), locale)}/100`
                          : labels.reviewRiskNoData;
                      const reviewVal =
                        trustBadge?.signals.reviewRiskScore != null
                          ? `${formatNumber(Math.round(trustBadge.signals.reviewRiskScore), locale)}/100`
                          : labels.reviewRiskNoData;
                      const authorityVal = trustBadge?.signals.isOfficial
                        ? trustBadge.signals.combinedTrustScore != null
                          ? `${labels.officialBadge} (${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), locale)}/100)`
                          : labels.officialBadge
                        : trustBadge?.signals.combinedTrustScore != null
                          ? `${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), locale)}/100`
                          : labels.trustNoData;
                      const signalTooltip = trustBadge?.verifiedSafe
                        ? `${labels.verifiedSafeTooltip}: ${labels.verifiedSafeSignalDosafe} ${dosafeVal} | ${labels.verifiedSafeSignalReview} ${reviewVal} | ${labels.verifiedSafeSignalTrust} ${authorityVal} | ${labels.verifiedSafeSignalFakeZero}`
                        : '';
                      return (
                        <div
                          className="mb-[12px] flex flex-wrap items-center gap-[4px]"
                          data-testid="merchant-deal-radar-badge"
                        >
                          {trustBadge?.verifiedSafe && (
                            <details
                              open={openSafeDetailsIds.has(merchant.id)}
                              className={
                                openSafeDetailsIds.has(merchant.id)
                                  ? 'w-full'
                                  : 'inline-block'
                              }
                              data-testid="merchant-verified-safe-details"
                              onToggle={(e) => {
                                const isOpen = e.currentTarget.open;
                                setOpenSafeDetailsIds((prev) =>
                                  updateOpenSafeDetailsIds(
                                    prev,
                                    merchant.id,
                                    isOpen
                                  )
                                );
                              }}
                            >
                              <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center sm:min-h-[24px]">
                                <Badge
                                  variant="success"
                                  data-testid="merchant-verified-safe-badge"
                                  title={signalTooltip}
                                >
                                  <MerchantDirectoryIcon name="shieldCheck" />
                                  {labels.verifiedSafeBadge}
                                </Badge>
                              </summary>
                              <div
                                className="mt-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary"
                                data-testid="merchant-verified-safe-breakdown"
                              >
                                <div className="mb-[4px] font-semibold text-ink-success">
                                  {labels.verifiedSafeTooltip}
                                </div>
                                <ul className="m-[0px]! flex list-none flex-col gap-[4px] p-[0px]!">
                                  <li>
                                    {labels.verifiedSafeSignalDosafe}{' '}
                                    <strong>{dosafeVal}</strong>
                                  </li>
                                  <li>
                                    {labels.verifiedSafeSignalReview}{' '}
                                    <strong>{reviewVal}</strong>
                                  </li>
                                  <li>
                                    {labels.verifiedSafeSignalTrust}{' '}
                                    <strong>{authorityVal}</strong>
                                  </li>
                                  <li>{labels.verifiedSafeSignalFakeZero}</li>
                                </ul>
                              </div>
                            </details>
                          )}
                          {rStats.genuineDealCount > 0 && (
                            <Badge
                              variant="success"
                              className="max-w-full text-left whitespace-normal"
                            >
                              {t('radarGenuineBadge', {
                                count: rStats.genuineDealCount,
                                pct: formatPlainPercent(
                                  rStats.bestSavingsPct,
                                  locale
                                ),
                              })}
                            </Badge>
                          )}
                          {rStats.fakeTrapCount > 0 ? (
                            <Badge
                              variant="danger"
                              className="max-w-full text-left whitespace-normal"
                            >
                              {t('radarFakeBadge', {
                                count: rStats.fakeTrapCount,
                              })}
                            </Badge>
                          ) : (
                            <Badge
                              variant="secondary"
                              className="max-w-full text-left whitespace-normal"
                            >
                              {t('radarZeroFakeBadge')}
                            </Badge>
                          )}
                        </div>
                      );
                    })()}

                    <div className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                      <Button
                        variant="primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={safeMerchantHref}
                          aria-label={t('viewTrustProfileAria', {
                            name: merchant.name,
                          })}
                        >
                          {labels.viewTrustProfileCta}
                        </IntentLink>
                      </Button>
                      {safeStoreUrl &&
                        (() => {
                          const outbound = buildAffiliateOutboundLink(
                            safeStoreUrl,
                            { placement: 'merchant_directory' }
                          );
                          return (
                            <Button
                              variant="outline"
                              size="sm"
                              wrap
                              className="min-h-[44px] sm:min-h-9"
                              asChild
                            >
                              <a
                                href={outbound.href}
                                target="_blank"
                                rel={
                                  outbound.isAffiliate
                                    ? 'noopener noreferrer sponsored'
                                    : 'noopener noreferrer'
                                }
                                aria-label={t('openStorefrontAria', {
                                  name: merchant.name,
                                })}
                              >
                                {labels.openStorefrontCta}
                              </a>
                            </Button>
                          );
                        })()}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
          {isCuratedPreview && matchedCount > cardsToRender.length ? (
            <div className="mt-[24px] text-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleBrowseAll}
                disabled={loadingMore}
                data-testid="merchant-browse-all-btn"
              >
                {t('lookupBrowseAllBtn', {
                  total: summaryStats.total || matchedCount,
                })}
              </Button>
            </div>
          ) : (
            !isCuratedPreview &&
            matchedCount > visibleMerchants.length && (
              <div className="mt-[24px] text-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  onClick={handleShowMore}
                  disabled={loadingMore}
                >
                  {t('showMoreMerchants', {
                    count: matchedCount - visibleMerchants.length,
                  })}
                </Button>
              </div>
            )
          )}
        </>
      )}
    </div>
  );
}
