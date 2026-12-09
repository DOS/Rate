'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { contentLang } from '@/lib/content-lang';
import {
  filterRadarItemsByStore,
  filterRadarSpreadsByStore,
  resolveActiveRadarStore,
  summarizeRadarStores,
} from '@/lib/deal-radar-store-filter';
import {
  BsArrowLeftRight,
  BsExclamationTriangle,
  BsGraphDownArrow,
} from 'react-icons/bs';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  DEALS_PAGE_SIZE,
  DEFAULT_DEALS_URL_STATE,
  type DealsPersonaKey,
  type DealsSortOption,
  type DealsUrlState,
  hasDealsUrlParams,
  normalizeDealsUrlState,
  parseDealsUrlParams,
  syncDealsHistory,
} from '@/lib/deals-url';
import type { MasterProduct } from '@repo/shared-data';
import {
  type CanonicalCategorySlug,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import {
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  displayedScore5,
  scoreMasterProductForLeaderboard,
  type ScoredLeaderboardItem,
} from '@/lib/leaderboard-engine';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import {
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  RADAR_CSV_HEADERS,
  resolveRadarProductHref,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
  type RadarIndex,
  type RadarSignal,
} from '@/lib/deal-radar';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import { localizedDealProductName } from '@/lib/product-display-title';
import {
  countSeasonalSaleCampaignDeals,
  matchesSeasonalSaleFilter,
  type SeasonalSaleFilterMode,
} from '@/lib/omnibus-price-audit';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
  formatPlainPercent,
} from '@/lib/locale-format';
import {
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
} from '@/lib/rating-display';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';

interface DealFinderWorkspaceProps {
  readonly products: MasterProduct[];
  readonly initialCategory?: CanonicalCategorySlug | 'all';
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly initialUrlState?: Partial<DealsUrlState>;
}

export type PersonaKey = DealsPersonaKey;

const MAX_DEAL_PRODUCTS_SCAN = 5_000;
const MAX_RADAR_ITEMS_SCAN = 1_000;
const MAX_DEAL_SLUG_LEN = 160;
const MAX_DEAL_PATH_LEN = 512;
const MAX_DEAL_URL_LEN = 2_048;
const MAX_DEAL_SEARCH_LEN = 120;
const MAX_DEAL_MARKDOWN_CELL_LEN = 180;
const MAX_DEAL_EXPORT_COUNT = 1_000_000_000;
const MAX_DEAL_PERCENT = 1_000;
const SAFE_DEAL_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const VALID_RADAR_VERDICTS: ReadonlySet<string> = new Set([
  'genuine_all_time_low',
  'best_market_deal',
  'inflated_fake_sale',
]);

export function sanitizeDealFinderCurrency(
  value: unknown
): 'VND' | 'PCT' | undefined {
  return value === 'VND' || value === 'PCT' ? value : undefined;
}

export function sanitizeDealFinderSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_DEAL_SLUG_LEN ||
    trimmed === '.' ||
    trimmed === '..' ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase()) ||
    !SAFE_DEAL_SLUG_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeDealFinderCategorySlug(
  value: unknown
): CanonicalCategorySlug | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  if (!isCanonicalCategorySlug(value) || isNonRetailDealEntity(value)) {
    return null;
  }
  return value;
}

export function sanitizeDealFinderPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_DEAL_PATH_LEN ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  const pathname = trimmed.split(/[?#]/, 1)[0] ?? '';
  const segments = pathname.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  return trimmed;
}

export function sanitizeDealFinderExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEAL_URL_LEN) {
    return null;
  }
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

export function sanitizeDealFinderExportFilename(
  value: unknown,
  fallback = 'all'
): string {
  const raw = sanitizeInlineText(value, 64, false)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 45) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 45) end -= 1;
  const cleaned = raw.slice(start, end);
  return cleaned || fallback;
}

export function sanitizeDealFinderCount(
  value: unknown,
  max = MAX_DEAL_EXPORT_COUNT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? Math.floor(max)
      : MAX_DEAL_EXPORT_COUNT;
  return Math.min(safeMax, normalizeZero(Math.round(parsed)));
}

export function sanitizeDealFinderPercent(
  value: unknown,
  max = MAX_DEAL_PERCENT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? max
      : MAX_DEAL_PERCENT;
  return Math.min(safeMax, normalizeZero(parsed));
}

export function sanitizeDealFinderScore5(value: unknown): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  return Math.min(5, normalizeZero(parsed));
}

export function sanitizeDealFinderExpertScore(value: unknown): number | null {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0 || parsed > 10) return null;
  return normalizeZero(parsed);
}

export function sanitizeDealRadarPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseSafeDecimalNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const sanitized = sanitizeCurrencyPriceValue(raw, currency);
  return Number.isFinite(sanitized) &&
    sanitized > 0 &&
    sanitized <= MAX_VALID_VND_PRICE
    ? normalizeZero(sanitized)
    : null;
}

export function resolveClaimedOriginalPriceVnd(
  priceOriginal: unknown,
  priceCurrent: unknown,
  currency?: string | null
): number | null {
  const safeCurrent = sanitizeDealRadarPriceVnd(priceCurrent, currency);
  const safeOriginal = sanitizeDealRadarPriceVnd(priceOriginal, currency);
  if (safeCurrent == null || safeOriginal == null) return null;
  return safeOriginal > safeCurrent ? safeOriginal : null;
}

export function formatDealRadarPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizeDealRadarPriceVnd(value, currency);
  if (safe == null) return '-';
  return hasListingUnitSuffix(currency, categorySlug)
    ? formatListingPrice(safe, currency ?? 'VND', locale, { categorySlug })
    : formatPriceVnd(safe, locale);
}

export function sanitizeDealFinderBudgetVnd(value: unknown): number {
  const num = parseSafeDecimalNumber(value);
  if (num == null || num <= 0) return MAX_VALID_VND_PRICE;
  const rounded = normalizeZero(Math.round(num));
  if (rounded <= 0) return MAX_VALID_VND_PRICE;
  return Math.min(MAX_VALID_VND_PRICE, rounded);
}

export function sanitizeDealFinderSearchQuery(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sanitizeInlineText(value, MAX_DEAL_SEARCH_LEN, true).toLowerCase();
}

export function sanitizeDealFinderMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const cleaned = sanitizeInlineText(value, MAX_DEAL_MARKDOWN_CELL_LEN, true)
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = sliceUtf16Safe(cleaned, MAX_DEAL_MARKDOWN_CELL_LEN).trim();
  return safe || '-';
}

export function sanitizeDealFinderCsvText(
  value: unknown,
  maxLen = 200
): string {
  return sanitizeInlineText(value, maxLen, true);
}

export interface DealFinderClipboardLike {
  writeText: (value: string) => Promise<void>;
}

export async function copyDealFinderTextWithClipboard(
  text: unknown,
  clipboard?: DealFinderClipboardLike | null
): Promise<boolean> {
  if (typeof text !== 'string') return false;
  const target =
    clipboard !== undefined
      ? clipboard
      : typeof navigator !== 'undefined'
        ? (navigator.clipboard as DealFinderClipboardLike | undefined)
        : null;
  if (!target || typeof target.writeText !== 'function') {
    return false;
  }
  try {
    await target.writeText(stripLoneSurrogates(text));
    return true;
  } catch {
    return false;
  }
}

export interface DealFinderDownloadAnchorLike {
  href: string;
  download: string;
  rel?: string;
  style?: { display?: string };
  parentNode?: {
    removeChild: (node: DealFinderDownloadAnchorLike) => void;
  } | null;
  click: () => void;
}

export interface DealFinderDownloadEnv {
  createBlob?: (parts: BlobPart[], options?: BlobPropertyBag) => Blob;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  createAnchor?: () => DealFinderDownloadAnchorLike;
  appendAnchor?: (anchor: DealFinderDownloadAnchorLike) => void;
}

export function triggerDealFinderDownload(
  content: unknown,
  mimeType: string,
  filename: string,
  env?: DealFinderDownloadEnv
): boolean {
  if (typeof content !== 'string') return false;
  const safeMime =
    sanitizeInlineText(mimeType, 120, false) || 'text/plain;charset=utf-8;';
  const safeFilename =
    sanitizeInlineText(filename, 128, false).replace(/[/\\]+/g, '-') ||
    'rate-deals-export.txt';
  let objectUrl: string | null = null;
  let anchor: DealFinderDownloadAnchorLike | null = null;
  const revoke =
    env?.revokeObjectURL ??
    (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
      ? (u: string) => URL.revokeObjectURL(u)
      : null);

  try {
    const createBlob =
      env?.createBlob ??
      (typeof Blob !== 'undefined'
        ? (parts: BlobPart[], options?: BlobPropertyBag) =>
            new Blob(parts, options)
        : null);
    const createObjectURL =
      env?.createObjectURL ??
      (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? (b: Blob) => URL.createObjectURL(b)
        : null);
    const createAnchor =
      env?.createAnchor ??
      (typeof document !== 'undefined' &&
      typeof document.createElement === 'function'
        ? () =>
            document.createElement(
              'a'
            ) as unknown as DealFinderDownloadAnchorLike
        : null);
    if (!createBlob || !createObjectURL || !createAnchor) {
      return false;
    }

    const blob = createBlob([stripLoneSurrogates(content)], {
      type: safeMime,
    });
    objectUrl = createObjectURL(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) {
      return false;
    }
    anchor = createAnchor();
    anchor.href = objectUrl;
    anchor.download = safeFilename;
    if (anchor.style) {
      anchor.style.display = 'none';
    }
    const appendAnchor =
      env?.appendAnchor ??
      (typeof document !== 'undefined' &&
      document.body &&
      typeof document.body.appendChild === 'function'
        ? (node: DealFinderDownloadAnchorLike) => {
            document.body.appendChild(node as unknown as Node);
          }
        : null);
    if (appendAnchor) {
      appendAnchor(anchor);
    }
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor) {
      try {
        anchor.parentNode?.removeChild(anchor);
      } catch {
        // Ignore DOM cleanup errors
      }
    }
    if (objectUrl && revoke) {
      try {
        revoke(objectUrl);
      } catch {
        // Ignore URL cleanup errors
      }
    }
  }
}

function safeCategorySlugForProduct(
  product: Record<string, unknown>
): CanonicalCategorySlug | null {
  try {
    const cat = getMasterProductCategorySlug(
      product as unknown as MasterProduct
    );
    return isCanonicalCategorySlug(cat) ? cat : null;
  } catch {
    return null;
  }
}

function safeScoreProductForLeaderboard(
  product: Record<string, unknown>
): Omit<ScoredLeaderboardItem, 'rank'> | null {
  try {
    return scoreMasterProductForLeaderboard(
      product as unknown as MasterProduct
    );
  } catch {
    return null;
  }
}

function safeResolveCurrency(
  categorySlug: CanonicalCategorySlug,
  metadata?: unknown
): 'VND' | 'PCT' {
  try {
    return resolveListingPriceCurrency({
      categorySlug,
      metadata: isPlainRecord(metadata) ? metadata : undefined,
    });
  } catch {
    return 'VND';
  }
}

function sanitizeDisplayNamesRecord(
  raw: unknown
): CrossPlatformDealRadarItem['displayNames'] | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const vi = sanitizeInlineText(readSafeOwnProp(raw, 'vi'), 180, true);
  const en = sanitizeInlineText(readSafeOwnProp(raw, 'en'), 180, true);
  const cs = sanitizeInlineText(readSafeOwnProp(raw, 'cs'), 180, true);
  if (!vi && !en && !cs) return undefined;
  return {
    vi: vi || en || cs,
    en: en || vi || cs,
    cs: cs || en || vi,
  };
}

/** The criterion each persona leans on (see rankProductsForDealFinder). */
const PERSONA_LEAN: Record<
  Exclude<PersonaKey, 'default'>,
  'value' | 'camera' | 'performance' | 'battery'
> = {
  value_hunter: 'value',
  photography: 'camera',
  gaming: 'performance',
  endurance: 'battery',
};

/**
 * Place and organization entities/categories do not belong in retail Deal Finder.
 */
function isNonRetailDealEntity(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  return (
    entityType === 'place' ||
    entityType === 'organization' ||
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug)
  );
}

/**
 * The personas worth offering (DOS/Rate#1556): the default one, and one whose
 * criterion some product in the category has a real score for. Without one,
 * the persona ranks exactly like the default.
 */
export function availableDealPersonas(
  products: readonly MasterProduct[],
  categoryFilter: CanonicalCategorySlug | 'all'
): PersonaKey[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return ['default'];
  }
  const isServiceCategory =
    categoryFilter !== 'all' && isServiceCategorySlug(categoryFilter);
  const scored = new Set<string>();
  forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const cat = safeCategorySlugForProduct(entry);
    if (!cat) return;
    const entityType = readSafeOwnProp(entry, 'entity_type');
    if (isNonRetailDealEntity(cat, entityType)) return;
    if (categoryFilter !== 'all' && cat !== categoryFilter) {
      return;
    }
    // A persona ranks, so it needs a score past the ranking threshold.
    const scoredItem = safeScoreProductForLeaderboard(entry);
    if (!scoredItem) return;
    const { rankCriteria } = scoredItem;
    for (const c of Object.values(PERSONA_LEAN)) {
      if ((rankCriteria[c] ?? 0) > 0) scored.add(c);
    }
  });
  return [
    'default',
    ...(Object.keys(PERSONA_LEAN) as Exclude<PersonaKey, 'default'>[]).filter(
      (k) =>
        (!isServiceCategory || k === 'value_hunter') &&
        scored.has(PERSONA_LEAN[k])
    ),
  ];
}

export function rankProductsForDealFinder(
  products: readonly MasterProduct[],
  options: {
    readonly categoryFilter: CanonicalCategorySlug | 'all';
    readonly persona: PersonaKey;
    readonly maxBudgetVnd: number;
    readonly searchQuery: string;
  }
) {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawCategoryFilter = readSafeOwnProp(options, 'categoryFilter');
  const categoryFilter: CanonicalCategorySlug | 'all' =
    rawCategoryFilter === 'all'
      ? 'all'
      : isCanonicalCategorySlug(rawCategoryFilter)
        ? rawCategoryFilter
        : 'all';
  if (rawCategoryFilter !== 'all' && isNonRetailDealEntity(rawCategoryFilter)) {
    return [];
  }
  const rawPersona = readSafeOwnProp(options, 'persona');
  const persona: PersonaKey =
    rawPersona === 'default' ||
    rawPersona === 'value_hunter' ||
    rawPersona === 'photography' ||
    rawPersona === 'gaming' ||
    rawPersona === 'endurance'
      ? rawPersona
      : 'default';
  const safeBudget = sanitizeDealFinderBudgetVnd(
    readSafeOwnProp(options, 'maxBudgetVnd')
  );
  const q = sanitizeDealFinderSearchQuery(
    readSafeOwnProp(options, 'searchQuery')
  );
  const scored: Array<
    Omit<ScoredLeaderboardItem, 'rank'> & {
      currency: 'VND' | 'PCT';
      personaScore5: number;
      spreadSavingsVnd: number;
      costPerStarVnd: number;
    }
  > = [];

  forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const cat = safeCategorySlugForProduct(entry);
    if (!cat) return;
    const entityType = readSafeOwnProp(entry, 'entity_type');
    if (isNonRetailDealEntity(cat, entityType)) return;
    if (categoryFilter !== 'all' && cat !== categoryFilter) return;
    const itemCurrency = safeResolveCurrency(
      cat,
      readSafeOwnProp(entry, 'metadata')
    );
    const rawMinP = parseSafeDecimalNumber(readSafeOwnProp(entry, 'min_price'));
    if (
      rawMinP == null ||
      rawMinP <= 0 ||
      rawMinP > MAX_VALID_VND_PRICE ||
      rawMinP > safeBudget
    ) {
      return;
    }
    const minP = sanitizeCurrencyPriceValue(rawMinP, itemCurrency);
    if (!Number.isFinite(minP) || minP <= 0 || minP > MAX_VALID_VND_PRICE) {
      return;
    }
    const safeMinP = normalizeZero(minP);
    const rawName = readSafeOwnProp(entry, 'name');
    const rawBrand = readSafeOwnProp(entry, 'brand');
    const nameLower = sanitizeDealFinderSearchQuery(rawName);
    const brandLower = sanitizeDealFinderSearchQuery(rawBrand);
    if (q && !nameLower.includes(q) && !brandLower.includes(q)) {
      return;
    }

    const item = safeScoreProductForLeaderboard(entry);
    if (!item) return;
    const c = item.rankCriteria;
    // The default view shows the one rating (D3). A persona leans on one
    // criterion only where the product has a score past the ranking
    // threshold; otherwise the rating stands (DOS/Rate#1143, D9).
    const lean = (score: number | null, share: number) =>
      score != null && score > 0 && item.userScore5 > 0
        ? item.userScore5 * (1 - share) + score * share
        : item.userScore5;
    let personaScore5 = item.userScore5;
    if (persona === 'value_hunter') {
      personaScore5 = lean(c.value, 0.55);
    } else if (persona === 'photography') {
      personaScore5 = lean(c.camera, 0.6);
    } else if (persona === 'gaming') {
      personaScore5 = lean(c.performance, 0.6);
    } else if (persona === 'endurance') {
      personaScore5 = lean(c.battery, 0.6);
    }
    personaScore5 = sanitizeDealFinderScore5(personaScore5);

    const rawMaxP = parseSafeDecimalNumber(readSafeOwnProp(entry, 'max_price'));
    const sanitizedMaxP =
      rawMaxP != null && rawMaxP > 0 && rawMaxP <= MAX_VALID_VND_PRICE
        ? sanitizeCurrencyPriceValue(rawMaxP, itemCurrency)
        : 0;
    const maxP =
      Number.isFinite(sanitizedMaxP) && sanitizedMaxP >= safeMinP
        ? normalizeZero(sanitizedMaxP)
        : safeMinP;
    const spreadSavingsVnd = normalizeZero(
      itemCurrency === 'PCT'
        ? Math.round((maxP - safeMinP) * 100) / 100
        : Math.max(0, maxP - safeMinP)
    );
    // Per star of the rating the card shows (D3).
    const ratingStars5 = displayedScore5(item.userScore5);
    const costPerStarVnd = normalizeZero(
      itemCurrency !== 'PCT' && ratingStars5 > 0
        ? Math.round(safeMinP / ratingStars5)
        : 0
    );

    scored.push({
      ...item,
      currency: itemCurrency,
      minPrice: safeMinP,
      personaScore5,
      spreadSavingsVnd,
      costPerStarVnd,
    });
  });

  // The default view ranks by the rating as shown, the composite breaking
  // a tie (D3); a persona ranks by its own score.
  const shown = (score: number) =>
    persona === 'default' ? displayedScore5(score) : score;
  scored.sort((a, b) => {
    if (shown(b.personaScore5) !== shown(a.personaScore5)) {
      return shown(b.personaScore5) - shown(a.personaScore5);
    }
    if (b.combinedScore5 !== a.combinedScore5) {
      return b.combinedScore5 - a.combinedScore5;
    }
    return a.minPrice - b.minPrice;
  });

  return scored.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}

export function formatDealPersonaScore(
  personaScore5: number,
  persona: PersonaKey
): string | null {
  const safe = sanitizeDealFinderScore5(personaScore5);
  if (!(safe > 0)) return null;
  return formatScoreFixed(safe, persona === 'default' ? 1 : 2);
}

export function buildDealJsonItem(
  d: ReturnType<typeof rankProductsForDealFinder>[number],
  signal: RadarSignal | null | undefined
) {
  const safeUserScore5 = sanitizeDealFinderScore5(
    readSafeOwnProp(d, 'userScore5')
  );
  const safePersonaScore5 = sanitizeDealFinderScore5(
    readSafeOwnProp(d, 'personaScore5')
  );
  const rawCategory = readSafeOwnProp(d, 'categorySlug');
  const categorySlug = isCanonicalCategorySlug(rawCategory)
    ? rawCategory
    : 'smartphones';
  const currency =
    sanitizeDealFinderCurrency(readSafeOwnProp(d, 'currency')) ??
    safeResolveCurrency(categorySlug);
  const safeMinPrice =
    sanitizeDealRadarPriceVnd(readSafeOwnProp(d, 'minPrice'), currency) ?? 0;
  const rawSpread = parseSafeDecimalNumber(
    readSafeOwnProp(d, 'spreadSavingsVnd')
  );
  const safeSpread =
    rawSpread != null && rawSpread > 0 && rawSpread <= MAX_VALID_VND_PRICE
      ? normalizeZero(rawSpread)
      : 0;
  const safeCostPerStar = sanitizeDealFinderCount(
    readSafeOwnProp(d, 'costPerStarVnd'),
    MAX_VALID_VND_PRICE
  );
  const rawExpert = readSafeOwnProp(d, 'expertScore10');
  const safeExpert =
    rawExpert === null || rawExpert === undefined
      ? null
      : sanitizeDealFinderExpertScore(rawExpert);
  const safeHref =
    sanitizeDealFinderPath(readSafeOwnProp(d, 'productHref')) ?? '';
  const safeSlug =
    sanitizeDealFinderSlug(readSafeOwnProp(d, 'slug')) ??
    sanitizeInlineText(readSafeOwnProp(d, 'slug'), MAX_DEAL_SLUG_LEN, false);

  return {
    rank: sanitizeDealFinderCount(readSafeOwnProp(d, 'rank')),
    slug: safeSlug,
    name: sanitizeInlineText(readSafeOwnProp(d, 'name'), 200, true),
    brand: sanitizeInlineText(readSafeOwnProp(d, 'brand'), 120, true),
    category: categorySlug,
    currency,
    dealRadar: radarExportFields(signal),
    personaScore5: safePersonaScore5,
    userScore5: safeUserScore5,
    ratingScore5: safeUserScore5 > 0 ? displayedScore5(safeUserScore5) : null,
    expertScore10: safeExpert,
    minPrice: safeMinPrice,
    minPriceVnd: safeMinPrice,
    spreadSavingsVnd: safeSpread,
    costPerStarVnd: isServiceCategorySlug(categorySlug)
      ? null
      : safeCostPerStar,
    href: safeHref,
  };
}

export function buildDealCsvRow(
  d: ReturnType<typeof rankProductsForDealFinder>[number],
  persona: PersonaKey,
  origin: string,
  signal: RadarSignal | null | undefined
): Array<string | number> {
  const safeUserScore5 = sanitizeDealFinderScore5(
    readSafeOwnProp(d, 'userScore5')
  );
  const safePersonaScore5 = sanitizeDealFinderScore5(
    readSafeOwnProp(d, 'personaScore5')
  );
  const safeExpertScore = sanitizeDealFinderExpertScore(
    readSafeOwnProp(d, 'expertScore10')
  );
  const expertStars5 = expertScore10ToStars5(safeExpertScore);
  const rawCategory = readSafeOwnProp(d, 'categorySlug');
  const categorySlug = isCanonicalCategorySlug(rawCategory)
    ? rawCategory
    : 'smartphones';
  const currency =
    sanitizeDealFinderCurrency(readSafeOwnProp(d, 'currency')) ??
    safeResolveCurrency(categorySlug);
  const safeMinPrice =
    sanitizeDealRadarPriceVnd(readSafeOwnProp(d, 'minPrice'), currency) ?? 0;
  const rawSpread = parseSafeDecimalNumber(
    readSafeOwnProp(d, 'spreadSavingsVnd')
  );
  const safeSpread =
    rawSpread != null && rawSpread > 0 && rawSpread <= MAX_VALID_VND_PRICE
      ? normalizeZero(rawSpread)
      : 0;
  const safeCostPerStar = sanitizeDealFinderCount(
    readSafeOwnProp(d, 'costPerStarVnd'),
    MAX_VALID_VND_PRICE
  );
  const safeOrigin =
    sanitizeDealFinderExternalUrl(origin)?.replace(/\/+$/, '') ?? '';
  const safeHref =
    sanitizeDealFinderPath(readSafeOwnProp(d, 'productHref')) ?? '';
  const fullUrl =
    safeOrigin && safeHref ? `${safeOrigin}${safeHref}` : safeHref;

  return [
    sanitizeDealFinderCount(readSafeOwnProp(d, 'rank')),
    sanitizeDealFinderCsvText(readSafeOwnProp(d, 'name'), 200),
    sanitizeDealFinderCsvText(readSafeOwnProp(d, 'brand'), 120),
    categorySlug,
    formatDealPersonaScore(safePersonaScore5, persona) ?? '',
    safeUserScore5 > 0
      ? formatScoreFixed(displayedScore5(safeUserScore5), 1)
      : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    safeMinPrice,
    safeSpread,
    safeCostPerStar > 0 && !isServiceCategorySlug(categorySlug)
      ? safeCostPerStar
      : '',
    fullUrl,
    ...radarCsvCells(signal),
  ];
}

export function sanitizeRadarDealItem(
  entry: unknown,
  categoryFilter: CanonicalCategorySlug | 'all' = 'all'
): CrossPlatformDealRadarItem | null {
  if (!isPlainRecord(entry)) return null;
  const safeCategory = sanitizeDealFinderCategorySlug(
    readSafeOwnProp(entry, 'categorySlug')
  );
  if (!safeCategory) return null;
  if (categoryFilter !== 'all' && safeCategory !== categoryFilter) {
    return null;
  }
  const itemCurrency =
    sanitizeDealFinderCurrency(readSafeOwnProp(entry, 'currency')) ??
    safeResolveCurrency(safeCategory);
  const safeCurrent = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'priceCurrent'),
    itemCurrency
  );
  if (safeCurrent == null) return null;
  const safeOriginal = resolveClaimedOriginalPriceVnd(
    readSafeOwnProp(entry, 'priceOriginal'),
    safeCurrent,
    itemCurrency
  );
  const rawVerdict = readSafeOwnProp(entry, 'verdict');
  const verdict = (
    typeof rawVerdict === 'string' && VALID_RADAR_VERDICTS.has(rawVerdict)
      ? rawVerdict
      : 'best_market_deal'
  ) as CrossPlatformDealRadarItem['verdict'];
  const productSlug =
    sanitizeDealFinderSlug(readSafeOwnProp(entry, 'productSlug')) ??
    sanitizeInlineText(
      readSafeOwnProp(entry, 'productSlug'),
      MAX_DEAL_SLUG_LEN,
      false
    );
  const rawId = readSafeOwnProp(entry, 'id');
  const id =
    sanitizeDealFinderSlug(rawId) ??
    sanitizeInlineText(rawId, MAX_DEAL_SLUG_LEN, false) ??
    productSlug;
  const rawItemSlug = readSafeOwnProp(entry, 'itemSlug');
  const itemSlug = sanitizeDealFinderSlug(rawItemSlug) ?? undefined;
  const rawVariantKey = readSafeOwnProp(entry, 'variantKey');
  const variantKey =
    typeof rawVariantKey === 'string'
      ? sanitizeInlineText(rawVariantKey, 120, false) || null
      : rawVariantKey === null
        ? null
        : undefined;
  const displayNames = sanitizeDisplayNamesRecord(
    readSafeOwnProp(entry, 'displayNames')
  );
  const rawRisk = parseSafeDecimalNumber(
    readSafeOwnProp(entry, 'merchantRiskScore')
  );
  const merchantRiskScore =
    rawRisk != null && rawRisk >= 0 && rawRisk <= 100
      ? normalizeZero(rawRisk)
      : null;

  const sanitized: CrossPlatformDealRadarItem = {
    id: id || productSlug || 'deal',
    verdict,
    verdictBadgeVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'verdictBadgeVi'),
      120,
      true
    ),
    productSlug,
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName: sanitizeInlineText(
      readSafeOwnProp(entry, 'productName'),
      200,
      true
    ),
    ...(displayNames !== undefined ? { displayNames } : {}),
    brand: sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 120, true),
    categorySlug: safeCategory,
    productHref:
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'productHref')) ?? '',
    imageUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'imageUrl')) ??
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'imageUrl')) ??
      null,
    platform: sanitizeInlineText(readSafeOwnProp(entry, 'platform'), 64, true),
    merchantId:
      sanitizeDealFinderSlug(readSafeOwnProp(entry, 'merchantId')) ??
      sanitizeInlineText(readSafeOwnProp(entry, 'merchantId'), 120, false),
    merchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'merchantName'),
      160,
      true
    ),
    isOfficialMall: readSafeOwnProp(entry, 'isOfficialMall') === true,
    merchantRiskScore,
    offerUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'offerUrl')) ?? '',
    currency: itemCurrency,
    priceCurrent: safeCurrent,
    priceOriginal: safeOriginal,
    marketMedianPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMedianPrice'),
        itemCurrency
      ) ?? 0,
    marketMinPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMinPrice'),
        itemCurrency
      ) ?? 0,
    marketMaxPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMaxPrice'),
        itemCurrency
      ) ?? 0,
    savingsVsMedianVnd:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'savingsVsMedianVnd'),
        itemCurrency
      ) ?? 0,
    savingsVsMedianPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'savingsVsMedianPct')
    ),
    marketOfferCount: sanitizeDealFinderCount(
      readSafeOwnProp(entry, 'marketOfferCount')
    ),
    claimedDiscountPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'claimedDiscountPct')
    ),
    fakeMarkupPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'fakeMarkupPct')
    ),
    jreviewsScore10: sanitizeDealFinderExpertScore(
      readSafeOwnProp(entry, 'jreviewsScore10')
    ),
    explanationVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'explanationVi'),
      320,
      true
    ),
  };
  return sanitized;
}

export function sanitizeRadarSpreadItem(
  entry: unknown,
  categoryFilter: CanonicalCategorySlug | 'all' = 'all'
): CrossPlatformPriceSpreadItem | null {
  if (!isPlainRecord(entry)) return null;
  const safeCategory = sanitizeDealFinderCategorySlug(
    readSafeOwnProp(entry, 'categorySlug')
  );
  if (!safeCategory) return null;
  if (categoryFilter !== 'all' && safeCategory !== categoryFilter) {
    return null;
  }
  const itemCurrency =
    sanitizeDealFinderCurrency(readSafeOwnProp(entry, 'currency')) ??
    safeResolveCurrency(safeCategory);
  const safeMin = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'minPrice'),
    itemCurrency
  );
  const safeMax = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'maxPrice'),
    itemCurrency
  );
  const safeSpread = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'spreadVnd'),
    itemCurrency
  );
  if (
    safeMin == null ||
    safeMax == null ||
    safeMax < safeMin ||
    safeSpread == null
  ) {
    return null;
  }
  const productSlug =
    sanitizeDealFinderSlug(readSafeOwnProp(entry, 'productSlug')) ??
    sanitizeInlineText(
      readSafeOwnProp(entry, 'productSlug'),
      MAX_DEAL_SLUG_LEN,
      false
    );
  const rawId = readSafeOwnProp(entry, 'id');
  const id =
    sanitizeDealFinderSlug(rawId) ??
    sanitizeInlineText(rawId, MAX_DEAL_SLUG_LEN, false) ??
    productSlug;
  const rawItemSlug = readSafeOwnProp(entry, 'itemSlug');
  const itemSlug = sanitizeDealFinderSlug(rawItemSlug) ?? undefined;
  const rawVariantKey = readSafeOwnProp(entry, 'variantKey');
  const variantKey =
    typeof rawVariantKey === 'string'
      ? sanitizeInlineText(rawVariantKey, 120, false) || null
      : rawVariantKey === null
        ? null
        : undefined;
  const displayNames = sanitizeDisplayNamesRecord(
    readSafeOwnProp(entry, 'displayNames')
  );

  return {
    id: id || productSlug || 'spread',
    productSlug,
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName: sanitizeInlineText(
      readSafeOwnProp(entry, 'productName'),
      200,
      true
    ),
    ...(displayNames !== undefined ? { displayNames } : {}),
    brand: sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 120, true),
    categorySlug: safeCategory,
    productHref:
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'productHref')) ?? '',
    imageUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'imageUrl')) ??
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'imageUrl')) ??
      null,
    currency: itemCurrency,
    platformCount: sanitizeDealFinderCount(
      readSafeOwnProp(entry, 'platformCount'),
      100
    ),
    offerCount: sanitizeDealFinderCount(readSafeOwnProp(entry, 'offerCount')),
    minPrice: safeMin,
    maxPrice: safeMax,
    medianPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'medianPrice'),
        itemCurrency
      ) ?? 0,
    spreadVnd: safeSpread,
    spreadPct: sanitizeDealFinderPercent(readSafeOwnProp(entry, 'spreadPct')),
    cheapestPlatform: sanitizeInlineText(
      readSafeOwnProp(entry, 'cheapestPlatform'),
      64,
      true
    ),
    cheapestMerchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'cheapestMerchantName'),
      160,
      true
    ),
    cheapestOfferUrl:
      sanitizeDealFinderExternalUrl(
        readSafeOwnProp(entry, 'cheapestOfferUrl')
      ) ?? '',
    priciestPlatform: sanitizeInlineText(
      readSafeOwnProp(entry, 'priciestPlatform'),
      64,
      true
    ),
    priciestMerchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'priciestMerchantName'),
      160,
      true
    ),
    explanationVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'explanationVi'),
      320,
      true
    ),
  };
}

export function filterValidRadarDeals(
  items: readonly CrossPlatformDealRadarItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformDealRadarItem[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return [];
  }
  const out: CrossPlatformDealRadarItem[] = [];
  forEachOwnArrayEntry(items, MAX_RADAR_ITEMS_SCAN, (entry) => {
    const sanitized = sanitizeRadarDealItem(entry, categoryFilter);
    if (sanitized) out.push(sanitized);
  });
  return out;
}

export function filterValidRadarSpreads(
  items: readonly CrossPlatformPriceSpreadItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformPriceSpreadItem[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return [];
  }
  const out: CrossPlatformPriceSpreadItem[] = [];
  forEachOwnArrayEntry(items, MAX_RADAR_ITEMS_SCAN, (entry) => {
    const sanitized = sanitizeRadarSpreadItem(entry, categoryFilter);
    if (sanitized) out.push(sanitized);
  });
  return out;
}

export interface SafeDealRadarPayload {
  readonly totalClustersAnalyzed: number;
  readonly totalOffersAnalyzed: number;
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly fakeSaleTraps: readonly CrossPlatformDealRadarItem[];
  readonly priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[];
}

export function sanitizeDealRadarPayload(
  dealRadar: unknown
): SafeDealRadarPayload | null {
  if (!isPlainRecord(dealRadar)) return null;
  return {
    totalClustersAnalyzed: sanitizeDealFinderCount(
      readSafeOwnProp(dealRadar, 'totalClustersAnalyzed')
    ),
    totalOffersAnalyzed: sanitizeDealFinderCount(
      readSafeOwnProp(dealRadar, 'totalOffersAnalyzed')
    ),
    genuineDeals: filterValidRadarDeals(
      readSafeOwnProp(dealRadar, 'genuineDeals') as
        readonly CrossPlatformDealRadarItem[] | undefined,
      'all'
    ),
    fakeSaleTraps: filterValidRadarDeals(
      readSafeOwnProp(dealRadar, 'fakeSaleTraps') as
        readonly CrossPlatformDealRadarItem[] | undefined,
      'all'
    ),
    priceSpreadLeaders: filterValidRadarSpreads(
      readSafeOwnProp(dealRadar, 'priceSpreadLeaders') as
        readonly CrossPlatformPriceSpreadItem[] | undefined,
      'all'
    ),
  };
}

type RadarMarkdownTranslateKey =
  | 'radarMdHeader'
  | 'radarMdMeta'
  | 'radarMdGenuineTitle'
  | 'radarMdGenuineTableHead'
  | 'radarMdFakeTitle'
  | 'radarMdFakeTableHead'
  | 'radarMdSpreadTitle'
  | 'radarMdSpreadTableHead'
  | 'noScore';

export function buildDealRadarMarkdown(params: {
  readonly t: (
    key: RadarMarkdownTranslateKey,
    values?: Record<string, string | number>
  ) => string;
  readonly locale: string;
  readonly categoryLabel: string;
  readonly totalClustersAnalyzed: number;
  readonly totalOffersAnalyzed: number;
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly fakeSaleTraps: readonly CrossPlatformDealRadarItem[];
  readonly priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[];
}): string {
  const {
    t,
    locale,
    categoryLabel,
    totalClustersAnalyzed,
    totalOffersAnalyzed,
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
  } = params;
  const safeClusters = sanitizeDealFinderCount(totalClustersAnalyzed);
  const safeOffers = sanitizeDealFinderCount(totalOffersAnalyzed);
  const safeGenuine = filterValidRadarDeals(genuineDeals, 'all');
  const safeTraps = filterValidRadarDeals(fakeSaleTraps, 'all');
  const safeSpreads = filterValidRadarSpreads(priceSpreadLeaders, 'all');

  const lines = [
    t('radarMdHeader'),
    t('radarMdMeta', {
      category: sanitizeDealFinderMarkdownCell(categoryLabel),
      clusters: formatNumber(safeClusters, locale),
      offers: safeOffers,
    }),
    '',
    t('radarMdGenuineTitle'),
    t('radarMdGenuineTableHead'),
    '| --- | --- | --- | --- | --- | --- |',
    ...safeGenuine.map((g) => {
      const gCur = g.currency ?? safeResolveCurrency(g.categorySlug);
      const fmtG = (val: number | null, includeUnit = true) =>
        val == null
          ? '-'
          : hasListingUnitSuffix(gCur, g.categorySlug)
            ? formatListingPrice(val, gCur, locale, {
                categorySlug: g.categorySlug,
                includeUnitSuffix: includeUnit,
              })
            : `${formatNumber(val, locale)} ₫`;
      const safeCurrent = sanitizeDealRadarPriceVnd(g.priceCurrent, gCur);
      const safeMedian = sanitizeDealRadarPriceVnd(g.marketMedianPrice, gCur);
      const safeSavings = sanitizeDealRadarPriceVnd(g.savingsVsMedianVnd, gCur);
      const safeSavingsPct = formatPlainPercent(g.savingsVsMedianPct, locale);
      return `| ${sanitizeDealFinderMarkdownCell(localizedDealProductName(g, locale))} | ${sanitizeDealFinderMarkdownCell(g.platform.toUpperCase())} (${sanitizeDealFinderMarkdownCell(g.merchantName)}) | ${safeCurrent != null ? `**${fmtG(safeCurrent)}**` : '-'} | ${fmtG(safeMedian)} | ${safeSavings != null ? `-${fmtG(safeSavings, false)} (-${safeSavingsPct}%)` : '-'} | ${formatExpertStarsText(g.jreviewsScore10, locale) ?? t('noScore')} |`;
    }),
    '',
    t('radarMdFakeTitle'),
    t('radarMdFakeTableHead'),
    '| --- | --- | --- | --- | --- | --- |',
    ...safeTraps.map((trap) => {
      const tCur = trap.currency ?? safeResolveCurrency(trap.categorySlug);
      const fmtT = (val: number | null) =>
        val == null
          ? '-'
          : hasListingUnitSuffix(tCur, trap.categorySlug)
            ? formatListingPrice(val, tCur, locale, {
                categorySlug: trap.categorySlug,
              })
            : `${formatNumber(val, locale)} ₫`;
      const safeCurrent = sanitizeDealRadarPriceVnd(trap.priceCurrent, tCur);
      const claimedOrig = resolveClaimedOriginalPriceVnd(
        trap.priceOriginal,
        trap.priceCurrent,
        tCur
      );
      const safeMedian = sanitizeDealRadarPriceVnd(
        trap.marketMedianPrice,
        tCur
      );
      const safeMarkupPct = formatPlainPercent(trap.fakeMarkupPct, locale);
      return `| ${sanitizeDealFinderMarkdownCell(localizedDealProductName(trap, locale))} | ${sanitizeDealFinderMarkdownCell(trap.platform.toUpperCase())} (${sanitizeDealFinderMarkdownCell(trap.merchantName)}) | ${fmtT(safeCurrent)} | ${fmtT(claimedOrig)} | ${fmtT(safeMedian)} | **+${safeMarkupPct}%** |`;
    }),
    '',
    t('radarMdSpreadTitle'),
    t('radarMdSpreadTableHead'),
    '| --- | --- | --- | --- | --- | --- |',
    ...safeSpreads.map((s) => {
      const sCur = s.currency ?? safeResolveCurrency(s.categorySlug);
      const fmtS = (val: number | null, includeUnit = true) =>
        val == null
          ? '-'
          : hasListingUnitSuffix(sCur, s.categorySlug)
            ? formatListingPrice(val, sCur, locale, {
                categorySlug: s.categorySlug,
                includeUnitSuffix: includeUnit,
              })
            : `${formatNumber(val, locale)} ₫`;
      const safeMin = sanitizeDealRadarPriceVnd(s.minPrice, sCur);
      const safeMax = sanitizeDealRadarPriceVnd(s.maxPrice, sCur);
      const safeSpread = sanitizeDealRadarPriceVnd(s.spreadVnd, sCur);
      const safeSpreadPct = formatPlainPercent(s.spreadPct, locale);
      return `| ${sanitizeDealFinderMarkdownCell(localizedDealProductName(s, locale))} | ${sanitizeDealFinderMarkdownCell(s.cheapestPlatform.toUpperCase())} (${sanitizeDealFinderMarkdownCell(s.cheapestMerchantName)}) | ${sanitizeDealFinderMarkdownCell(s.priciestPlatform.toUpperCase())} (${sanitizeDealFinderMarkdownCell(s.priciestMerchantName)}) | ${safeMin != null ? `**${fmtS(safeMin)}**` : '-'} | ${fmtS(safeMax)} | ${safeSpread != null ? `**-${fmtS(safeSpread, false)} (${safeSpreadPct}%)**` : '-'} |`;
    }),
  ];
  return lines.join('\n');
}

export function buildDealRadarCsvRows(
  genuineDeals: readonly CrossPlatformDealRadarItem[],
  fakeSaleTraps: readonly CrossPlatformDealRadarItem[],
  priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[],
  locale?: string
): Array<Array<string | number>> {
  const safeGenuine = filterValidRadarDeals(genuineDeals, 'all');
  const safeTraps = filterValidRadarDeals(fakeSaleTraps, 'all');
  const safeSpreads = filterValidRadarSpreads(priceSpreadLeaders, 'all');
  const allItems = [...safeGenuine, ...safeTraps];
  return [
    ...allItems.map((it) => {
      const itCur = it.currency ?? safeResolveCurrency(it.categorySlug);
      const safeCurrent = sanitizeDealRadarPriceVnd(it.priceCurrent, itCur);
      const safeOriginal = resolveClaimedOriginalPriceVnd(
        it.priceOriginal,
        it.priceCurrent,
        itCur
      );
      const safeMedian = sanitizeDealRadarPriceVnd(it.marketMedianPrice, itCur);
      const expertStars5 = expertScore10ToStars5(it.jreviewsScore10);
      return [
        it.verdict,
        sanitizeDealFinderCsvText(localizedDealProductName(it, locale), 200),
        sanitizeDealFinderCsvText(it.brand, 120),
        it.categorySlug,
        sanitizeDealFinderCsvText(it.platform, 64),
        sanitizeDealFinderCsvText(it.merchantName, 160),
        it.isOfficialMall ? 'Mall' : 'Standard',
        safeCurrent ?? '',
        safeOriginal ?? '',
        safeMedian ?? '',
        it.savingsVsMedianPct,
        it.fakeMarkupPct,
        expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
      ];
    }),
    ...safeSpreads.map((sp) => {
      const spCur = sp.currency ?? safeResolveCurrency(sp.categorySlug);
      const safeMin = sanitizeDealRadarPriceVnd(sp.minPrice, spCur);
      const safeMax = sanitizeDealRadarPriceVnd(sp.maxPrice, spCur);
      const safeMedian = sanitizeDealRadarPriceVnd(sp.medianPrice, spCur);
      return [
        'price_spread_leader',
        sanitizeDealFinderCsvText(localizedDealProductName(sp, locale), 200),
        sanitizeDealFinderCsvText(sp.brand, 120),
        sp.categorySlug,
        sanitizeDealFinderCsvText(
          `${sp.cheapestPlatform} vs ${sp.priciestPlatform}`,
          140
        ),
        sanitizeDealFinderCsvText(sp.cheapestMerchantName, 160),
        'Verified',
        safeMin ?? '',
        safeMax ?? '',
        safeMedian ?? '',
        sp.spreadPct,
        0,
        '-',
      ];
    }),
  ];
}

type DealsMarkdownTranslateKey =
  | 'dealsMdHeader'
  | 'dealsMdBudgetLine'
  | 'dealsMdUrlLine'
  | 'dealsMdTableHead'
  | 'noScore'
  | 'labNoScore'
  | 'samePrice';

export function buildDealsMarkdown(params: {
  readonly t: (
    key: DealsMarkdownTranslateKey,
    values?: Record<string, string | number>
  ) => string;
  readonly locale: string;
  readonly persona: PersonaKey;
  readonly personaLabel: string;
  readonly maxBudgetVnd: number;
  readonly url: string;
  readonly rankedDeals: ReturnType<typeof rankProductsForDealFinder>;
  readonly radarIndex: RadarIndex;
}): string {
  const {
    t,
    locale,
    persona,
    personaLabel,
    maxBudgetVnd,
    url,
    rankedDeals,
    radarIndex,
  } = params;
  const safeBudget = sanitizeDealFinderBudgetVnd(maxBudgetVnd);
  const fmtLocale = toFormatLocale(locale);
  const expertPrefix =
    fmtLocale === 'vi'
      ? 'Chuyên gia'
      : fmtLocale === 'cs'
        ? 'Experti'
        : 'Expert';
  const safeUrl =
    sanitizeDealFinderExternalUrl(url) ?? sanitizeDealFinderPath(url) ?? '';
  const safeRanked: Array<
    ReturnType<typeof rankProductsForDealFinder>[number]
  > = [];
  forEachOwnArrayEntry(rankedDeals, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (isPlainRecord(entry)) {
      safeRanked.push(
        entry as unknown as ReturnType<typeof rankProductsForDealFinder>[number]
      );
    }
  });
  const lines = [
    t('dealsMdHeader', { count: safeRanked.length }),
    t('dealsMdBudgetLine', {
      budget: formatNumber(safeBudget, locale),
      persona: sanitizeDealFinderMarkdownCell(personaLabel),
    }),
    t('dealsMdUrlLine', { url: safeUrl }),
    '',
    t('dealsMdTableHead'),
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...safeRanked.slice(0, 20).map((d) => {
      const dPersonaScore5 = sanitizeDealFinderScore5(
        readSafeOwnProp(d, 'personaScore5')
      );
      const dUserScore5 = sanitizeDealFinderScore5(
        readSafeOwnProp(d, 'userScore5')
      );
      const dExpertScore = sanitizeDealFinderExpertScore(
        readSafeOwnProp(d, 'expertScore10')
      );
      const rawCat = readSafeOwnProp(d, 'categorySlug');
      const dCat: CanonicalCategorySlug = isCanonicalCategorySlug(rawCat)
        ? rawCat
        : 'smartphones';
      const dCurrency =
        sanitizeDealFinderCurrency(readSafeOwnProp(d, 'currency')) ??
        safeResolveCurrency(dCat);
      const dMinPrice =
        sanitizeDealRadarPriceVnd(readSafeOwnProp(d, 'minPrice'), dCurrency) ??
        0;
      const rawSpread = parseSafeDecimalNumber(
        readSafeOwnProp(d, 'spreadSavingsVnd')
      );
      const dSpread =
        rawSpread != null && rawSpread > 0 && rawSpread <= MAX_VALID_VND_PRICE
          ? normalizeZero(rawSpread)
          : 0;
      const dRank = sanitizeDealFinderCount(readSafeOwnProp(d, 'rank'));
      const dSlug =
        sanitizeDealFinderSlug(readSafeOwnProp(d, 'slug')) ??
        sanitizeInlineText(
          readSafeOwnProp(d, 'slug'),
          MAX_DEAL_SLUG_LEN,
          false
        );
      const personaStr = formatDealPersonaScore(dPersonaScore5, persona);
      const dPriceStr = hasListingUnitSuffix(dCurrency, dCat)
        ? formatListingPrice(dMinPrice, dCurrency, locale, {
            categorySlug: dCat,
          })
        : `${formatNumber(dMinPrice, locale)} ₫`;
      const dSpreadStr =
        dSpread > 0
          ? dCurrency === 'PCT'
            ? `-${formatListingPrice(dSpread, dCurrency, locale, {
                includeUnitSuffix: false,
              })}`
            : `-${formatNumber(dSpread, locale)} ₫`
          : t('samePrice');
      const expertText = formatExpertStarsText(dExpertScore, locale);
      return `| #${dRank} | ${sanitizeDealFinderMarkdownCell(readSafeOwnProp(d, 'name'))} | ${sanitizeDealFinderMarkdownCell(readSafeOwnProp(d, 'brand'))} | **${personaStr ? `${personaStr}/5.0` : t('noScore')}** | ★ ${dUserScore5 > 0 ? formatScoreFixed(displayedScore5(dUserScore5), 1) : t('noScore')} (${expertText != null ? `${expertPrefix} ${expertText}` : t('labNoScore')}) | **${dPriceStr}** | ${dSpreadStr} | ${radarMarkdownCell(getRadarSignal(radarIndex, dSlug), locale)} |`;
    }),
  ];
  return lines.join('\n');
}

/**
 * Reports the URL's query string from useSearchParams inside its Suspense
 * boundary so DealFinderWorkspace remains SSR-safe in unit tests and pages.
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

export default function DealFinderWorkspace({
  products,
  initialCategory = 'all',
  dealRadar = null,
  initialUrlState,
}: DealFinderWorkspaceProps) {
  const t = useTranslations('deals');
  const locale = useLocale();
  const categoryLabelId = useId();
  const personaLabelId = useId();
  const campaignLabelId = useId();
  const resolvedInitialState = normalizeDealsUrlState({
    cat:
      (readSafeOwnProp(initialUrlState, 'cat') as
        CanonicalCategorySlug | 'all' | undefined) ?? initialCategory,
    persona:
      (readSafeOwnProp(initialUrlState, 'persona') as PersonaKey | undefined) ??
      DEFAULT_DEALS_URL_STATE.persona,
    saleMode:
      (readSafeOwnProp(initialUrlState, 'saleMode') as
        SeasonalSaleFilterMode | undefined) ?? DEFAULT_DEALS_URL_STATE.saleMode,
    sort:
      (readSafeOwnProp(initialUrlState, 'sort') as
        DealsSortOption | undefined) ?? DEFAULT_DEALS_URL_STATE.sort,
    q:
      (readSafeOwnProp(initialUrlState, 'q') as string | undefined) ??
      DEFAULT_DEALS_URL_STATE.q,
    page:
      (readSafeOwnProp(initialUrlState, 'page') as number | undefined) ??
      DEFAULT_DEALS_URL_STATE.page,
  });
  const [categoryFilter, setCategoryFilter] = useState<
    CanonicalCategorySlug | 'all'
  >(resolvedInitialState.cat);
  const [chosenPersona, setPersona] = useState<PersonaKey>(
    resolvedInitialState.persona
  );
  const [campaignFilter, setCampaignFilter] = useState<SeasonalSaleFilterMode>(
    resolvedInitialState.saleMode
  );
  const [sortBy, setSortBy] = useState<DealsSortOption>(
    resolvedInitialState.sort
  );
  const [maxBudgetVnd, setMaxBudgetVnd] = useState<number>(65_000_000);
  const [searchQuery, setSearchQuery] = useState<string>(
    resolvedInitialState.q
  );
  const [page, setPage] = useState<number>(resolvedInitialState.page);
  const [categoriesExpanded, setCategoriesExpanded] = useState<boolean>(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState<boolean>(false);
  const [copiedRadarMd, setCopiedRadarMd] = useState<boolean>(false);
  const [selectedRadarStore, setSelectedRadarStore] = useState<string>('all');
  const mountedRef = useRef<boolean>(true);
  const copiedMarkdownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedRadarMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedMarkdownTimerRef.current !== null) {
        clearTimeout(copiedMarkdownTimerRef.current);
        copiedMarkdownTimerRef.current = null;
      }
      if (copiedRadarMdTimerRef.current !== null) {
        clearTimeout(copiedRadarMdTimerRef.current);
        copiedRadarMdTimerRef.current = null;
      }
    };
  }, []);

  const safeDealRadar = useMemo(
    () => sanitizeDealRadarPayload(dealRadar),
    [dealRadar]
  );
  const radarIndex = useDealRadarIndex(dealRadar);
  // A persona whose criterion no product here has a score for is not
  // offered, and the ranking falls back to the default (DOS/Rate#1556).
  const availablePersonas = useMemo(
    () => availableDealPersonas(products, categoryFilter),
    [products, categoryFilter]
  );
  const persona: PersonaKey = availablePersonas.includes(chosenPersona)
    ? chosenPersona
    : 'default';

  const urlState = useMemo<DealsUrlState>(
    () => ({
      cat: categoryFilter,
      persona: chosenPersona,
      saleMode: campaignFilter,
      sort: sortBy,
      q: searchQuery,
      page,
    }),
    [categoryFilter, chosenPersona, campaignFilter, sortBy, searchQuery, page]
  );
  const urlStateKey = JSON.stringify(normalizeDealsUrlState(urlState));
  const latestUrlStateKeyRef = useRef(urlStateKey);
  const hasAppliedInitialUrlRef = useRef(false);
  const lastWrittenSearchRef = useRef<string | null>(null);
  const pendingUrlApplyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    latestUrlStateKeyRef.current = urlStateKey;
  }, [urlStateKey]);

  const applyUrlState = useCallback((next: DealsUrlState) => {
    setCategoryFilter(next.cat);
    setPersona(next.persona);
    setCampaignFilter(next.saleMode);
    setSortBy(next.sort);
    setSearchQuery(next.q);
    setPage(next.page);
  }, []);

  const handleUrlSearchChange = useCallback(
    (searchStr: string) => {
      if (typeof window !== 'undefined') {
        try {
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
        } catch {
          return;
        }
      }

      const isInitial = !hasAppliedInitialUrlRef.current;
      hasAppliedInitialUrlRef.current = true;

      if (isInitial && !hasDealsUrlParams(searchStr)) {
        return;
      }

      const parsed = parseDealsUrlParams(searchStr);
      const parsedKey = JSON.stringify(parsed);
      if (parsedKey !== latestUrlStateKeyRef.current) {
        pendingUrlApplyKeyRef.current = parsedKey;
        applyUrlState(parsed);
      }
    },
    [applyUrlState]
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
      if (syncDealsHistory(window.location, window.history, urlState)) {
        lastWrittenSearchRef.current = window.location.search;
      }
    } catch {
      // Ignore history/location errors in restricted environments
    }
  }, [urlStateKey, urlState]);

  const filterKey = `${categoryFilter}|${persona}|${campaignFilter}|${sortBy}|${maxBudgetVnd}|${searchQuery}`;
  const visibleCount = page * DEALS_PAGE_SIZE;

  const handleCategoryChange = (slug: CanonicalCategorySlug | 'all') => {
    setCategoryFilter(slug);
    setPage(1);
  };

  const handlePersonaChange = (nextPersona: PersonaKey) => {
    setPersona(nextPersona);
    setPage(1);
  };

  const handleCampaignChange = (mode: SeasonalSaleFilterMode) => {
    setCampaignFilter(mode);
    setPage(1);
  };

  const handleBudgetChange = (nextBudget: number) => {
    setMaxBudgetVnd(sanitizeDealFinderBudgetVnd(nextBudget));
    setPage(1);
  };

  const handleSearchChange = (nextQuery: string) => {
    setSearchQuery(nextQuery);
    setPage(1);
  };

  const handleSortChange = (nextSort: DealsSortOption) => {
    setSortBy(nextSort);
    setPage(1);
  };

  // After "show more", focus the first new card's link so keyboard and
  // screen-reader users land on the new results (the button may be gone).
  const focusCardIndex = useRef<number | null>(null);
  useEffect(() => {
    const index = focusCardIndex.current;
    if (index === null) return;
    focusCardIndex.current = null;
    try {
      document
        .querySelectorAll<HTMLElement>('#rate-ranked-deals > div')
        [index]?.querySelector<HTMLElement>('a[href]')
        ?.focus();
    } catch {
      // Ignore DOM focus errors
    }
  }, [visibleCount, filterKey]);

  const categoryOptions = useMemo<
    Array<{
      slug: CanonicalCategorySlug | 'all';
      label: string;
    }>
  >(
    () => [
      { slug: 'all', label: t('catAll') },
      { slug: 'smartphones', label: t('catSmartphones') },
      { slug: 'tablets', label: t('catTablets') },
      { slug: 'laptops', label: t('catLaptops') },
      { slug: 'smartwatches', label: t('catSmartwatches') },
      { slug: 'earbuds', label: t('catEarbuds') },
      { slug: 'tvs', label: t('catTvs') },
      { slug: 'air-conditioners', label: t('catAirConditioners') },
      { slug: 'refrigerators', label: t('catRefrigerators') },
      { slug: 'washing-machines', label: t('catWashingMachines') },
      { slug: 'air-purifiers', label: t('catAirPurifiers') },
      { slug: 'bank-savings', label: t('catBankSavings') },
      { slug: 'internet-telecom', label: t('catInternetTelecom') },
      { slug: 'credit-cards', label: t('catCreditCards') },
      { slug: 'supplements', label: t('catSupplements') },
      { slug: 'cosmetics', label: t('catCosmetics') },
      { slug: 'mother-baby', label: t('catMotherBaby') },
      { slug: 'monitors', label: t('catMonitors') },
      { slug: 'cameras', label: t('catCameras') },
      { slug: 'vps-hosting', label: t('catVpsHosting') },
    ],
    [t]
  );

  const categoryProductCounts = useMemo(() => {
    const counts = new Map<string, number>();
    forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
      if (!isPlainRecord(entry)) return;
      const slug = safeCategorySlugForProduct(entry);
      if (!slug) return;
      if (isNonRetailDealEntity(slug, readSafeOwnProp(entry, 'entity_type'))) {
        return;
      }
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    });
    return counts;
  }, [products]);

  const visibleCategoryOptions = useMemo(
    () =>
      categoryOptions.filter(
        (opt) =>
          opt.slug === 'all' ||
          isCategoryVisibleInDirectory(
            opt.slug,
            categoryProductCounts.get(opt.slug) ?? 0,
            categoryFilter
          )
      ),
    [categoryOptions, categoryProductCounts, categoryFilter]
  );

  const INITIAL_VISIBLE_CATEGORIES = 8;
  const displayedCategoryOptions = useMemo(() => {
    if (
      categoriesExpanded ||
      visibleCategoryOptions.length <= INITIAL_VISIBLE_CATEGORIES
    ) {
      return visibleCategoryOptions;
    }
    const base = visibleCategoryOptions.slice(0, INITIAL_VISIBLE_CATEGORIES);
    if (
      categoryFilter !== 'all' &&
      !base.some((opt) => opt.slug === categoryFilter)
    ) {
      const activeOpt = visibleCategoryOptions.find(
        (opt) => opt.slug === categoryFilter
      );
      if (activeOpt) {
        return [...base, activeOpt];
      }
    }
    return base;
  }, [categoriesExpanded, visibleCategoryOptions, categoryFilter]);
  const hiddenCategoryCount = Math.max(
    0,
    visibleCategoryOptions.length - displayedCategoryOptions.length
  );

  const personaOptions: Array<{
    key: PersonaKey;
    label: string;
  }> = [
    { key: 'value_hunter', label: t('personaValueHunter') },
    { key: 'default', label: t('personaDefault') },
    { key: 'photography', label: t('personaPhotography') },
    { key: 'gaming', label: t('personaGaming') },
    { key: 'endurance', label: t('personaEndurance') },
  ];

  const selectedCategoryLabel =
    categoryOptions.find((opt) => opt.slug === categoryFilter)?.label ??
    categoryFilter;
  const selectedPersonaLabel =
    personaOptions.find((opt) => opt.key === persona)?.label ?? persona;

  const categoryGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(safeDealRadar?.genuineDeals, categoryFilter),
    [safeDealRadar, categoryFilter]
  );

  const categoryFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(safeDealRadar?.fakeSaleTraps, categoryFilter),
    [safeDealRadar, categoryFilter]
  );

  const categoryPriceSpreadLeaders = useMemo<CrossPlatformPriceSpreadItem[]>(
    () =>
      filterValidRadarSpreads(
        safeDealRadar?.priceSpreadLeaders,
        categoryFilter
      ),
    [safeDealRadar, categoryFilter]
  );

  const visibleCategoryGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () =>
      campaignFilter === 'inflated_presale_warnings'
        ? []
        : categoryGenuineDeals,
    [campaignFilter, categoryGenuineDeals]
  );

  const visibleCategoryFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () =>
      campaignFilter === 'genuine_sale_drops' ? [] : categoryFakeSaleTraps,
    [campaignFilter, categoryFakeSaleTraps]
  );

  const radarStoreOptions = useMemo(
    () =>
      summarizeRadarStores(
        visibleCategoryGenuineDeals,
        visibleCategoryFakeSaleTraps,
        categoryPriceSpreadLeaders
      ),
    [
      visibleCategoryGenuineDeals,
      visibleCategoryFakeSaleTraps,
      categoryPriceSpreadLeaders,
    ]
  );

  const activeRadarStore = useMemo(
    () => resolveActiveRadarStore(selectedRadarStore, radarStoreOptions),
    [selectedRadarStore, radarStoreOptions]
  );

  const filteredGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterRadarItemsByStore(categoryGenuineDeals, activeRadarStore),
    [categoryGenuineDeals, activeRadarStore]
  );

  const filteredFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterRadarItemsByStore(categoryFakeSaleTraps, activeRadarStore),
    [categoryFakeSaleTraps, activeRadarStore]
  );

  const filteredPriceSpreadLeaders = useMemo<CrossPlatformPriceSpreadItem[]>(
    () =>
      filterRadarSpreadsByStore(categoryPriceSpreadLeaders, activeRadarStore),
    [categoryPriceSpreadLeaders, activeRadarStore]
  );

  const handleCopyRadarMarkdown = async () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    const md = buildDealRadarMarkdown({
      t,
      locale,
      categoryLabel: selectedCategoryLabel,
      totalClustersAnalyzed: safeDealRadar.totalClustersAnalyzed,
      totalOffersAnalyzed: safeDealRadar.totalOffersAnalyzed,
      genuineDeals: filteredGenuineDeals,
      fakeSaleTraps: filteredFakeSaleTraps,
      priceSpreadLeaders: filteredPriceSpreadLeaders,
    });
    const ok = await copyDealFinderTextWithClipboard(md);
    if (!ok || !mountedRef.current) return;
    if (copiedRadarMdTimerRef.current !== null) {
      clearTimeout(copiedRadarMdTimerRef.current);
      copiedRadarMdTimerRef.current = null;
    }
    setCopiedRadarMd(true);
    copiedRadarMdTimerRef.current = setTimeout(() => {
      copiedRadarMdTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedRadarMd(false);
      }
    }, 2200);
  };

  const handleDownloadRadarCsv = () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    const escapeCsv = escapeCsvCell;
    const headers = [
      'Verdict',
      'Device',
      'Brand',
      'Category',
      'Platform',
      'Merchant',
      'Official Mall',
      'Current Price (VND)',
      'Claimed Original Price (VND)',
      '10-Platform Median (VND)',
      'Savings vs Median (%)',
      'Fake Markup (%)',
      'JReviews Score (/5.0)',
    ];
    const rows = buildDealRadarCsvRows(
      filteredGenuineDeals,
      filteredFakeSaleTraps,
      filteredPriceSpreadLeaders,
      locale
    );
    const csvContent = `\uFEFF${[
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\n')}`;
    const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
    const safeStore =
      activeRadarStore !== 'all'
        ? `-${sanitizeDealFinderExportFilename(activeRadarStore, 'all')}`
        : '';
    triggerDealFinderDownload(
      csvContent,
      'text/csv;charset=utf-8;',
      `rate-deal-radar-${safeCat}${safeStore}.csv`
    );
  };

  const handleDownloadRadarJson = () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    const payload = {
      source:
        'Rate.vn cross-store price lows and fake-sale warnings (22 stores)',
      categoryFilter,
      storeFilter: activeRadarStore,
      exportedAt: new Date().toISOString(),
      totalClustersAnalyzed: safeDealRadar.totalClustersAnalyzed,
      totalOffersAnalyzed: safeDealRadar.totalOffersAnalyzed,
      genuineDeals: filteredGenuineDeals,
      fakeSaleTraps: filteredFakeSaleTraps,
      priceSpreadLeaders: filteredPriceSpreadLeaders,
    };
    const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
    const safeStore =
      activeRadarStore !== 'all'
        ? `-${sanitizeDealFinderExportFilename(activeRadarStore, 'all')}`
        : '';
    triggerDealFinderDownload(
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8;',
      `rate-deal-radar-${safeCat}${safeStore}.json`
    );
  };

  const baseRankedDeals = useMemo(
    () =>
      rankProductsForDealFinder(products, {
        categoryFilter,
        persona,
        maxBudgetVnd,
        searchQuery,
      }),
    [products, categoryFilter, persona, maxBudgetVnd, searchQuery]
  );

  const seasonalCampaignCounts = useMemo(
    () =>
      countSeasonalSaleCampaignDeals(baseRankedDeals, (slug) =>
        getRadarSignal(radarIndex, slug)
      ),
    [baseRankedDeals, radarIndex]
  );

  const rankedDeals = useMemo(() => {
    const filtered =
      campaignFilter === 'all'
        ? baseRankedDeals
        : baseRankedDeals.filter((d) =>
            matchesSeasonalSaleFilter(
              getRadarSignal(radarIndex, d.slug),
              campaignFilter
            )
          );
    const ordered =
      sortBy === 'best_value'
        ? filtered
        : [...filtered].sort((a, b) => {
            if (sortBy === 'price_asc') {
              return a.minPrice !== b.minPrice
                ? a.minPrice - b.minPrice
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'price_desc') {
              return b.minPrice !== a.minPrice
                ? b.minPrice - a.minPrice
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'spread_desc') {
              return b.spreadSavingsVnd !== a.spreadSavingsVnd
                ? b.spreadSavingsVnd - a.spreadSavingsVnd
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'rating_desc') {
              const rA = displayedScore5(a.userScore5);
              const rB = displayedScore5(b.userScore5);
              if (rB !== rA) return rB - rA;
              if (b.combinedScore5 !== a.combinedScore5) {
                return b.combinedScore5 - a.combinedScore5;
              }
              return a.minPrice - b.minPrice;
            }
            return 0;
          });
    if (campaignFilter === 'all' && sortBy === 'best_value') {
      return ordered;
    }
    return ordered.map((d, idx) => ({
      ...d,
      rank: idx + 1,
    }));
  }, [baseRankedDeals, campaignFilter, radarIndex, sortBy]);

  const handleCopyDealsMarkdown = async () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    let currentHref = '';
    try {
      currentHref = window.location.href;
    } catch {
      currentHref = '';
    }
    const md = buildDealsMarkdown({
      t,
      locale,
      persona,
      personaLabel: selectedPersonaLabel,
      maxBudgetVnd,
      url: currentHref,
      rankedDeals,
      radarIndex,
    });
    const ok = await copyDealFinderTextWithClipboard(md);
    if (!ok || !mountedRef.current) return;
    if (copiedMarkdownTimerRef.current !== null) {
      clearTimeout(copiedMarkdownTimerRef.current);
      copiedMarkdownTimerRef.current = null;
    }
    setCopiedMarkdown(true);
    copiedMarkdownTimerRef.current = setTimeout(() => {
      copiedMarkdownTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedMarkdown(false);
      }
    }, 2200);
  };

  const handleDownloadDealsCsv = () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    const escapeCsv = escapeCsvCell;
    const headers = [
      'Rank',
      'Device',
      'Brand',
      'Category',
      'Persona Score (/5.0)',
      'User Score (/5.0)',
      'Expert Score (/5.0)',
      'Lowest Price (VND)',
      'Spread Savings (VND)',
      'Cost / JReviews star (VND)',
      'URL',
      ...RADAR_CSV_HEADERS,
    ];
    let currentOrigin = '';
    try {
      currentOrigin = window.location.origin;
    } catch {
      currentOrigin = '';
    }
    const rows = rankedDeals.map((d) =>
      buildDealCsvRow(
        d,
        persona,
        currentOrigin,
        getRadarSignal(radarIndex, d.slug)
      )
    );
    const csvContent = `\uFEFF${[
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\n')}`;
    const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
    const safePersona = sanitizeDealFinderExportFilename(persona, 'default');
    triggerDealFinderDownload(
      csvContent,
      'text/csv;charset=utf-8;',
      `rate-deals-${safeCat}-${safePersona}.csv`
    );
  };

  const handleDownloadDealsJson = () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    const payload = {
      source: 'Rate.vn Verified Deal Finder',
      categoryFilter,
      persona,
      maxBudgetVnd,
      exportedAt: new Date().toISOString(),
      dealCount: rankedDeals.length,
      deals: rankedDeals.map((d) =>
        buildDealJsonItem(d, getRadarSignal(radarIndex, d.slug))
      ),
    };
    const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
    const safePersona = sanitizeDealFinderExportFilename(persona, 'default');
    triggerDealFinderDownload(
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8;',
      `rate-deals-${safeCat}-${safePersona}.json`
    );
  };

  return (
    <div>
      <Suspense fallback={null}>
        <FiltersFromUrl onSearchChange={handleUrlSearchChange} />
      </Suspense>
      {/* Filter & Export Control Card */}
      <Card className="rate-card mb-[20px] p-[16px] md:p-[20px]">
        {/* Row 1: Search + Sort + Result Count + Collapsed Export Menu */}
        <div className="mb-[16px] flex flex-wrap items-center gap-[10px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
          <div className="min-w-[220px] flex-1">
            <Input
              type="search"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder={t('searchPlaceholder')}
              // Named even after the placeholder is gone (DOS/Rate#1077).
              aria-label={t('searchPlaceholder')}
              className="min-h-[44px] border-[var(--rate-input-border)] bg-surface text-[14px] text-fg-primary placeholder:text-fg-muted! sm:min-h-10"
            />
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            <select
              value={sortBy}
              onChange={(e) =>
                handleSortChange(e.target.value as DealsSortOption)
              }
              aria-label={t('sortLabel')}
              className="min-h-[44px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[10px] text-[13px] font-medium text-fg-primary sm:min-h-9"
            >
              <option value="best_value">{t('sortBestValue')}</option>
              <option value="price_asc">{t('sortPriceAsc')}</option>
              <option value="spread_desc">{t('sortSpreadDesc')}</option>
              <option value="rating_desc">{t('sortRatingDesc')}</option>
            </select>
            <strong className="text-[13px] font-semibold text-fg-secondary">
              {t('showingCount', {
                visible: Math.min(visibleCount, rankedDeals.length),
                count: rankedDeals.length,
              })}
            </strong>
            <details className="relative" data-testid="deals-export-menu">
              <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary sm:min-h-9">
                {t('exportMenuLabel')}
              </summary>
              <div className="absolute left-[0px] z-20 mt-[6px] flex min-w-[210px] max-w-[calc(100vw-48px)] flex-col gap-[6px] rounded-[var(--rate-radius-card)] border-[1px] border-solid border-border-subtle bg-elevated p-[8px] shadow-lg sm:right-[0px] sm:left-auto">
                <Button
                  type="button"
                  variant="outline-primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] w-full justify-start sm:min-h-9"
                  disabled={rankedDeals.length === 0}
                  onClick={handleCopyDealsMarkdown}
                  data-testid="deals-copy-md-btn"
                >
                  {copiedMarkdown ? t('copiedMdBtn') : t('copyMdBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] w-full justify-start sm:min-h-9"
                  disabled={rankedDeals.length === 0}
                  onClick={handleDownloadDealsCsv}
                  data-testid="deals-export-csv-btn"
                >
                  {t('exportCsvBtn', { count: rankedDeals.length })}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] w-full justify-start sm:min-h-9"
                  disabled={rankedDeals.length === 0}
                  onClick={handleDownloadDealsJson}
                  data-testid="deals-export-json-btn"
                >
                  {t('exportJsonBtn', { count: rankedDeals.length })}
                </Button>
              </div>
            </details>
          </div>
        </div>

        {/* Category Pills: clean wrapped collapsible bar without scrollbar (DOS/Rate#1069, DOS/Rate#3433) */}
        <div className="mb-[16px]">
          <span
            id={categoryLabelId}
            className="mb-[8px] block text-[13px] font-semibold text-fg-secondary"
          >
            {t('categoryLabel')}
          </span>
          <div
            className="flex flex-wrap items-center gap-[8px]"
            role="group"
            aria-labelledby={categoryLabelId}
            data-testid="deals-category-group"
          >
            {displayedCategoryOptions.map((opt) => (
              <Button
                key={opt.slug}
                type="button"
                variant={categoryFilter === opt.slug ? 'primary' : 'outline'}
                size="sm"
                className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                aria-pressed={categoryFilter === opt.slug}
                onClick={() => handleCategoryChange(opt.slug)}
              >
                {opt.label}
              </Button>
            ))}
            {(hiddenCategoryCount > 0 || categoriesExpanded) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-[44px] whitespace-nowrap text-fg-secondary sm:min-h-9"
                data-testid="deals-categories-toggle"
                onClick={() => setCategoriesExpanded((prev) => !prev)}
              >
                {categoriesExpanded
                  ? t('categoriesShowLess')
                  : t('categoriesShowMore', { count: hiddenCategoryCount })}
              </Button>
            )}
          </div>
        </div>

        {/* Persona Pills: only with a choice to make */}
        {availablePersonas.length > 1 && (
          <div
            id="rate-deal-personas"
            className="mb-[16px] flex flex-wrap items-center gap-[8px]"
            role="group"
            aria-labelledby={personaLabelId}
          >
            <span
              id={personaLabelId}
              className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
            >
              {t('personaLabel')}
            </span>
            {personaOptions
              .filter((p) => availablePersonas.includes(p.key))
              .map((p) => (
                <Button
                  key={p.key}
                  type="button"
                  variant={persona === p.key ? 'primary' : 'outline'}
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  aria-pressed={persona === p.key}
                  onClick={() => handlePersonaChange(p.key)}
                >
                  {p.label}
                </Button>
              ))}
          </div>
        )}

        {/* Row 3: Seasonal Sale Signal Chips + Compact Budget Slider */}
        <div className="grid grid-cols-1 items-center gap-[16px] lg:grid-cols-12">
          <div
            data-testid="deals-seasonal-campaign-filter"
            className="flex flex-wrap items-center gap-[8px] lg:col-span-7"
            role="group"
            aria-labelledby={campaignLabelId}
          >
            <span
              id={campaignLabelId}
              className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
            >
              {t('campaignFilterLabel')}
            </span>
            {(
              [
                {
                  key: 'all',
                  label: t('campaignAll'),
                },
                {
                  key: 'genuine_sale_drops',
                  label: t('campaignGenuineDrops', {
                    count: seasonalCampaignCounts.genuineSaleCount,
                  }),
                },
                {
                  key: 'inflated_presale_warnings',
                  label: t('campaignInflatedTraps', {
                    count: seasonalCampaignCounts.inflatedWarningCount,
                  }),
                },
              ] as const
            ).map((chip) => (
              <Button
                key={chip.key}
                type="button"
                variant={campaignFilter === chip.key ? 'primary' : 'outline'}
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                data-testid={`deals-campaign-chip-${chip.key}`}
                aria-pressed={campaignFilter === chip.key}
                onClick={() => handleCampaignChange(chip.key)}
              >
                {chip.label}
              </Button>
            ))}
          </div>
          <div className="lg:col-span-5">
            <div className="mb-[4px] flex items-center justify-between gap-[8px] text-[13px]">
              <span className="font-semibold text-fg-secondary">
                {t('maxBudgetLabel')}
              </span>
              <strong className="rate-tabular font-bold text-ink-danger">
                ≤ {formatPriceVnd(maxBudgetVnd, locale)}
              </strong>
            </div>
            <input
              type="range"
              min={5_000_000}
              max={65_000_000}
              step={2_500_000}
              value={maxBudgetVnd}
              onChange={(e) => handleBudgetChange(Number(e.target.value))}
              className="h-9 w-full cursor-pointer accent-brand"
              aria-label={t('maxBudgetAria')}
            />
          </div>
        </div>
      </Card>

      {/* Live Cross-Platform Deal & Fake-Sale Trap Radar */}
      {safeDealRadar &&
        (categoryGenuineDeals.length > 0 ||
          categoryFakeSaleTraps.length > 0 ||
          categoryPriceSpreadLeaders.length > 0) && (
          <Card
            className="rate-card mb-[24px] p-[16px] md:p-[24px]"
            data-testid="cross-platform-deal-radar"
          >
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
              <h2 className="mt-[0px]! mb-[0px]! flex flex-wrap items-center gap-[8px] text-[16px]! leading-[1.5]! font-bold! text-fg-primary!">
                <Badge
                  variant="warning"
                  className="max-w-full whitespace-normal"
                >
                  {t('radarTitle')}
                </Badge>
                <span className="text-[14px] font-medium text-fg-secondary">
                  {t('radarSubtitle', {
                    offers: safeDealRadar.totalOffersAnalyzed,
                    clusters: safeDealRadar.totalClustersAnalyzed,
                  })}
                </span>
              </h2>
              <details className="relative" data-testid="radar-export-menu">
                <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary sm:min-h-9">
                  {t('exportMenuLabel')}
                </summary>
                <div className="absolute left-[0px] z-20 mt-[6px] flex min-w-[230px] max-w-[calc(100vw-48px)] flex-col gap-[6px] rounded-[var(--rate-radius-card)] border-[1px] border-solid border-border-subtle bg-elevated p-[8px] shadow-lg sm:right-[0px] sm:left-auto">
                  <Button
                    type="button"
                    variant="outline-primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] w-full justify-start sm:min-h-9"
                    onClick={handleCopyRadarMarkdown}
                    data-testid="radar-copy-md-btn"
                  >
                    {copiedRadarMd
                      ? t('copiedRadarMdBtn')
                      : t('copyRadarMdBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px] w-full justify-start sm:min-h-9"
                    onClick={handleDownloadRadarCsv}
                    data-testid="radar-export-csv-btn"
                  >
                    {t('exportRadarCsvBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px] w-full justify-start sm:min-h-9"
                    onClick={handleDownloadRadarJson}
                    data-testid="radar-export-json-btn"
                  >
                    {t('exportRadarJsonBtn')}
                  </Button>
                </div>
              </details>
            </div>

            {radarStoreOptions.length > 1 && (
              <div
                className="mb-[16px] flex flex-wrap items-center gap-[8px]"
                role="group"
                aria-label={t('radarStoreFilterAria')}
                data-testid="radar-store-filter"
              >
                <span className="text-[12px] font-medium text-fg-muted">
                  {t('radarStoreFilterLabel')}
                </span>
                <Button
                  type="button"
                  size="sm"
                  wrap
                  variant={activeRadarStore === 'all' ? 'primary' : 'outline'}
                  className="min-h-[44px] sm:min-h-9"
                  aria-pressed={activeRadarStore === 'all'}
                  onClick={() => setSelectedRadarStore('all')}
                  data-testid="radar-store-chip-all"
                >
                  {t('radarAllStores')}
                </Button>
                {radarStoreOptions.map((store) => {
                  const isSelected = activeRadarStore === store.key;
                  return (
                    <Button
                      key={store.key}
                      type="button"
                      size="sm"
                      wrap
                      variant={isSelected ? 'primary' : 'outline'}
                      className="min-h-[44px] gap-[6px] sm:min-h-9"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedRadarStore(store.key)}
                      data-testid={`radar-store-chip-${store.key}`}
                    >
                      <StoreLogoIcon
                        platform={store.key}
                        brand={store.brand}
                        size="2xs"
                      />
                      <span
                        className="min-w-0 rate-wrap-phone"
                        lang={contentLang(store.brand.label, locale)}
                      >
                        {store.brand.label}
                      </span>
                      <span className="tabular-nums">({store.count})</span>
                    </Button>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-2">
              {campaignFilter !== 'inflated_presale_warnings' && (
                <div
                  className={
                    campaignFilter === 'genuine_sale_drops'
                      ? 'lg:col-span-2'
                      : ''
                  }
                >
                  <h3 className="rate-radar-list-title is-good mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                    <BsGraphDownArrow aria-hidden="true" />
                    {t('radarGoodTitle')}
                  </h3>
                  <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                    {t('radarGoodSubtitle')}
                  </p>
                  {filteredGenuineDeals.length > 0 ? (
                    <ul className="rate-radar-list m-[0px]! list-none! p-[0px]!">
                      {filteredGenuineDeals.slice(0, 6).map((g) => {
                        const gCurrency =
                          g.currency ??
                          resolveListingPriceCurrency({
                            categorySlug: g.categorySlug,
                          });
                        const safeMedian = sanitizeDealRadarPriceVnd(
                          g.marketMedianPrice,
                          gCurrency
                        );
                        const safeSavings = sanitizeDealRadarPriceVnd(
                          g.savingsVsMedianVnd,
                          gCurrency
                        );
                        const productTitle = localizedDealProductName(
                          g,
                          locale
                        );
                        return (
                          <li key={g.id} className="items-center gap-[12px]">
                            <ThumbImage
                              src={g.imageUrl}
                              alt={productTitle}
                              category={g.categorySlug}
                              className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                              size={48}
                            />
                            <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                              <IntentLink
                                href={resolveRadarProductHref(g)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {productTitle}
                              </IntentLink>
                              <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[8px] gap-y-[2px]">
                                <StoreBadge
                                  platform={g.platform}
                                  merchantName={g.merchantName}
                                  locale={locale}
                                  size="xs"
                                />
                                {safeMedian != null && (
                                  <span className="truncate text-[12px] text-fg-muted">
                                    {hasListingUnitSuffix(
                                      gCurrency,
                                      g.categorySlug
                                    )
                                      ? t('marketPriceLabelCurrency', {
                                          price: formatListingPrice(
                                            safeMedian,
                                            gCurrency,
                                            locale,
                                            { categorySlug: g.categorySlug }
                                          ),
                                        })
                                      : t('marketPriceLabel', {
                                          price: formatNumber(
                                            safeMedian,
                                            locale
                                          ),
                                        })}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rate-radar-item-side shrink-0">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  g.priceCurrent,
                                  locale,
                                  gCurrency,
                                  g.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-good">
                                {safeSavings != null
                                  ? t('saveVsMarketBadge', {
                                      amount: formatDealRadarPriceVnd(
                                        safeSavings,
                                        locale,
                                        gCurrency,
                                        g.categorySlug
                                      ),
                                      pct: formatPlainPercent(
                                        g.savingsVsMedianPct,
                                        locale
                                      ),
                                    })
                                  : t('savingsVsMedianBadge', {
                                      pct: formatPlainPercent(
                                        g.savingsVsMedianPct,
                                        locale
                                      ),
                                    })}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div>
                      <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                        {activeRadarStore !== 'all'
                          ? t('radarNoGenuineForStore')
                          : t('radarNoGenuine')}
                      </p>
                      {activeRadarStore !== 'all' && (
                        <Button
                          type="button"
                          size="sm"
                          wrap
                          variant="outline"
                          className="mt-[8px] min-h-[44px] sm:min-h-9"
                          onClick={() => setSelectedRadarStore('all')}
                        >
                          {t('radarShowAllStores')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {campaignFilter !== 'genuine_sale_drops' && (
                <div
                  className={
                    campaignFilter === 'inflated_presale_warnings'
                      ? 'lg:col-span-2'
                      : ''
                  }
                >
                  <h3 className="rate-radar-list-title is-bad mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                    <BsExclamationTriangle aria-hidden="true" />
                    {t('radarBadTitle')}
                  </h3>
                  <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                    {t('radarBadSubtitle')}
                  </p>
                  {filteredFakeSaleTraps.length > 0 ? (
                    <ul className="rate-radar-list m-[0px]! list-none! p-[0px]!">
                      {filteredFakeSaleTraps.slice(0, 6).map((trap) => {
                        const tCurrency =
                          trap.currency ??
                          resolveListingPriceCurrency({
                            categorySlug: trap.categorySlug,
                          });
                        const claimedOrig = resolveClaimedOriginalPriceVnd(
                          trap.priceOriginal,
                          trap.priceCurrent,
                          tCurrency
                        );
                        const trapTitle = localizedDealProductName(
                          trap,
                          locale
                        );
                        return (
                          <li key={trap.id} className="items-center gap-[12px]">
                            <ThumbImage
                              src={trap.imageUrl}
                              alt={trapTitle}
                              category={trap.categorySlug}
                              className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                              size={48}
                            />
                            <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                              <IntentLink
                                href={resolveRadarProductHref(trap)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {trapTitle}
                              </IntentLink>
                              <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[8px] gap-y-[2px]">
                                <StoreBadge
                                  platform={trap.platform}
                                  merchantName={trap.merchantName}
                                  locale={locale}
                                  size="xs"
                                />
                                {claimedOrig != null && (
                                  <span className="truncate text-[12px] text-fg-muted">
                                    {t('claimedOrigShort')}{' '}
                                    <s>
                                      {hasListingUnitSuffix(
                                        tCurrency,
                                        trap.categorySlug
                                      )
                                        ? formatListingPrice(
                                            claimedOrig,
                                            tCurrency,
                                            locale,
                                            { categorySlug: trap.categorySlug }
                                          )
                                        : formatPriceVnd(claimedOrig, locale)}
                                    </s>
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rate-radar-item-side shrink-0">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  trap.priceCurrent,
                                  locale,
                                  tCurrency,
                                  trap.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-bad">
                                {t('fakeOrigPriceBadge', {
                                  pct: formatPlainPercent(
                                    trap.fakeMarkupPct,
                                    locale
                                  ),
                                })}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div>
                      <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                        {activeRadarStore !== 'all'
                          ? t('radarNoTrapsForStore')
                          : t('radarNoTraps')}
                      </p>
                      {activeRadarStore !== 'all' && (
                        <Button
                          type="button"
                          size="sm"
                          wrap
                          variant="outline"
                          className="mt-[8px] min-h-[44px] sm:min-h-9"
                          onClick={() => setSelectedRadarStore('all')}
                        >
                          {t('radarShowAllStores')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {filteredPriceSpreadLeaders.length > 0 && (
              <div
                data-testid="deals-price-spread-leaders"
                className="rate-radar-spread"
              >
                <h3 className="rate-radar-list-title mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                  <BsArrowLeftRight aria-hidden="true" />
                  {t('radarSpreadTitle')}
                </h3>
                <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                  {t('radarSpreadSubtitle')}
                </p>
                <div className="grid grid-cols-1 gap-[10px] md:grid-cols-2 lg:grid-cols-3">
                  {filteredPriceSpreadLeaders.slice(0, 6).map((s) => {
                    const sCurrency =
                      s.currency ??
                      resolveListingPriceCurrency({
                        categorySlug: s.categorySlug,
                      });
                    const spreadTitle = localizedDealProductName(s, locale);
                    return (
                      <div key={s.id}>
                        <div className="rate-radar-spread-item items-center gap-[10px]">
                          <ThumbImage
                            src={s.imageUrl}
                            alt={spreadTitle}
                            category={s.categorySlug}
                            className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                            size={48}
                          />
                          <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                            <IntentLink
                              href={resolveRadarProductHref(s)}
                              data-slot="link"
                              className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                            >
                              {spreadTitle}
                            </IntentLink>
                            <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[6px] gap-y-[2px]">
                              <StoreBadge
                                platform={s.cheapestPlatform}
                                locale={locale}
                                size="xs"
                                showSeller={false}
                              />
                              <span className="text-[12px] text-fg-muted">
                                vs
                              </span>
                              <StoreBadge
                                platform={s.priciestPlatform}
                                locale={locale}
                                size="xs"
                                showSeller={false}
                              />
                            </div>
                            <span className="mt-[2px] block text-[12px] text-fg-muted">
                              {formatDealRadarPriceVnd(
                                s.minPrice,
                                locale,
                                sCurrency,
                                s.categorySlug
                              )}
                            </span>
                          </div>
                          <div className="rate-radar-item-side shrink-0">
                            <span className="rate-radar-price">
                              -
                              {formatDealRadarPriceVnd(
                                s.spreadVnd,
                                locale,
                                sCurrency,
                                s.categorySlug
                              )}
                            </span>
                            <span className="rate-radar-tag is-warn">
                              {t('spreadPctBadge', {
                                pct: formatPlainPercent(s.spreadPct, locale),
                              })}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Card>
        )}

      {/* Ranked Deals Grid */}
      {rankedDeals.length === 0 ? (
        <Card className="rate-card p-[32px] text-center sm:p-[48px]">
          <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
            {campaignFilter === 'genuine_sale_drops' &&
            baseRankedDeals.length > 0
              ? t('campaignEmptyGenuine')
              : campaignFilter === 'inflated_presale_warnings' &&
                  baseRankedDeals.length > 0
                ? t('campaignEmptyTraps')
                : t('emptyBudgetText', {
                    budget: formatNumber(maxBudgetVnd, locale),
                  })}
          </p>
          <Button
            type="button"
            variant="outline-primary"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            onClick={() => {
              focusCardIndex.current = 0;
              if (campaignFilter !== 'all' && baseRankedDeals.length > 0) {
                setCampaignFilter('all');
                setPage(1);
                return;
              }
              setMaxBudgetVnd(65_000_000);
              setCategoryFilter('all');
              setCampaignFilter('all');
              setSortBy('best_value');
              setSearchQuery('');
              setPage(1);
            }}
          >
            {campaignFilter !== 'all' && baseRankedDeals.length > 0
              ? t('campaignResetBtn')
              : t('resetBudgetBtn')}
          </Button>
        </Card>
      ) : (
        <>
          <div
            className="grid grid-cols-1 gap-[16px] lg:grid-cols-2"
            id="rate-ranked-deals"
          >
            {rankedDeals.slice(0, visibleCount).map((deal) => {
              const dealSignal = getRadarSignal(radarIndex, deal.slug);
              const dealCurrency = deal.currency;
              const trapOrig = dealSignal.fakeSaleTrap
                ? resolveClaimedOriginalPriceVnd(
                    dealSignal.fakeSaleTrap.priceOriginal,
                    dealSignal.fakeSaleTrap.priceCurrent,
                    dealSignal.fakeSaleTrap.currency ?? dealCurrency
                  )
                : null;
              const genuineSavingsVnd = dealSignal.genuineDeal
                ? sanitizeDealRadarPriceVnd(
                    dealSignal.genuineDeal.savingsVsMedianVnd,
                    dealSignal.genuineDeal.currency ?? dealCurrency
                  )
                : null;
              return (
                <div key={deal.slug}>
                  <Card className="rate-card flex h-full flex-col justify-between p-[16px]">
                    <div>
                      <div className="mb-[8px] flex flex-wrap items-center gap-[8px]">
                        <Badge variant="default" className="rate-tabular">
                          {t('rankDealBadge', { rank: deal.rank })}
                        </Badge>
                        <span className="rate-spec-pill">{deal.brand}</span>
                        <StarRating
                          value={deal.personaScore5}
                          digits={persona === 'default' ? 1 : 2}
                          size="sm"
                          emptyLabel={t('noScore')}
                        />
                        <ExpertStarRating
                          score10={deal.expertScore10}
                          size="sm"
                        />
                        <RadarBadge
                          signal={dealSignal}
                          minSpreadPct={Infinity}
                        />
                      </div>

                      <div className="my-[12px] flex items-start gap-[16px]">
                        <ThumbImage
                          src={deal.thumbnail}
                          alt={deal.name}
                          category={deal.categorySlug}
                          className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={80}
                        />
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <IntentLink
                            href={deal.productHref}
                            data-slot="link"
                            className="line-clamp-2 min-h-[24px] max-w-full text-[15px] leading-[1.35] font-semibold text-fg-primary no-underline hover:text-crimson"
                          >
                            {deal.name}
                          </IntentLink>
                          <div className="rate-tabular mt-[4px] flex flex-wrap items-center gap-[8px] font-bold text-ink-danger">
                            <span className="text-[18px] sm:text-[20px]">
                              {formatListingPrice(
                                deal.minPrice,
                                dealCurrency,
                                locale,
                                { categorySlug: deal.categorySlug }
                              )}
                            </span>
                            {deal.spreadSavingsVnd > 0 && (
                              <Badge
                                variant="success"
                                className="rate-tabular max-w-full whitespace-normal"
                              >
                                {dealCurrency === 'PCT'
                                  ? t('spreadSavingsBadgeCurrency', {
                                      amount: formatListingPrice(
                                        deal.spreadSavingsVnd,
                                        dealCurrency,
                                        locale,
                                        { includeUnitSuffix: false }
                                      ),
                                    })
                                  : t('spreadSavingsBadge', {
                                      amount: formatNumber(
                                        deal.spreadSavingsVnd,
                                        locale
                                      ),
                                    })}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </div>

                      {campaignFilter === 'inflated_presale_warnings' &&
                        dealSignal.fakeSaleTrap &&
                        trapOrig != null && (
                          <div
                            className="mt-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg p-[8px] text-[13px] text-status-bad-fg"
                            data-testid="deals-card-trap-callout"
                          >
                            {t('campaignCardTrapNote', {
                              platform:
                                dealSignal.fakeSaleTrap.platform.toUpperCase(),
                              claimed: hasListingUnitSuffix(
                                dealSignal.fakeSaleTrap.currency ??
                                  dealCurrency,
                                deal.categorySlug
                              )
                                ? formatListingPrice(
                                    trapOrig,
                                    dealSignal.fakeSaleTrap.currency ??
                                      dealCurrency,
                                    locale,
                                    { categorySlug: deal.categorySlug }
                                  )
                                : formatPriceVnd(trapOrig, locale),
                              pct: formatPlainPercent(
                                dealSignal.fakeSaleTrap.fakeMarkupPct,
                                locale
                              ),
                            })}
                          </div>
                        )}

                      {campaignFilter === 'genuine_sale_drops' &&
                        dealSignal.genuineDeal &&
                        genuineSavingsVnd != null && (
                          <div
                            className="mt-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg p-[8px] text-[13px] text-status-good-fg"
                            data-testid="deals-card-genuine-callout"
                          >
                            {t('campaignCardGenuineNote', {
                              platform:
                                dealSignal.genuineDeal.platform.toUpperCase(),
                              savings:
                                (dealSignal.genuineDeal.currency ??
                                  dealCurrency) === 'PCT'
                                  ? formatListingPrice(
                                      genuineSavingsVnd,
                                      dealSignal.genuineDeal.currency ??
                                        dealCurrency,
                                      locale,
                                      { includeUnitSuffix: false }
                                    )
                                  : formatPriceVnd(genuineSavingsVnd, locale),
                              pct: formatPlainPercent(
                                dealSignal.genuineDeal.savingsVsMedianPct,
                                locale
                              ),
                            })}
                          </div>
                        )}
                    </div>

                    <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                      <CompareQuickToggle
                        item={{
                          slug: deal.slug,
                          name: deal.name,
                          brand: deal.brand,
                          thumbnail: deal.thumbnail,
                          min_price: deal.minPrice,
                          currency: dealCurrency,
                          categoryPath: deal.categoryPath,
                        }}
                      />
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={deal.productHref}
                          aria-label={t('audit10PlatformsAria', {
                            name: deal.name,
                          })}
                        >
                          {t('audit10PlatformsLink')}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                </div>
              );
            })}
          </div>
          {rankedDeals.length > visibleCount && (
            <div className="mt-[24px] text-center">
              <Button
                type="button"
                variant="outline"
                wrap
                className="min-h-[44px] sm:min-h-9"
                aria-controls="rate-ranked-deals"
                onClick={() => {
                  focusCardIndex.current = visibleCount;
                  setPage((prev) => prev + 1);
                }}
              >
                {t('showMoreDeals', {
                  count: rankedDeals.length - visibleCount,
                })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
