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
import ContentText from '@/components/elementary/ContentText';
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
  isCategoryVisibleInDirectory,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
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

function parseStrictDecimalVnd(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function sanitizeDealRadarPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseStrictDecimalVnd(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const sanitized = sanitizeCurrencyPriceValue(raw, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : null;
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
  const num = parseStrictDecimalVnd(value);
  if (num == null || num <= 0) return MAX_VALID_VND_PRICE;
  const rounded = Math.round(num);
  if (rounded <= 0) return MAX_VALID_VND_PRICE;
  return Math.min(MAX_VALID_VND_PRICE, rounded);
}

export function sanitizeDealFinderSearchQuery(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

export function sanitizeDealFinderMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || '-';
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
  if (Array.isArray(products)) {
    for (const p of products) {
      if (!p || typeof p !== 'object') continue;
      const cat = getMasterProductCategorySlug(p);
      if (isNonRetailDealEntity(cat, p.entity_type)) continue;
      if (categoryFilter !== 'all' && cat !== categoryFilter) {
        continue;
      }
      // A persona ranks, so it needs a score past the ranking threshold.
      const { rankCriteria } = scoreMasterProductForLeaderboard(p);
      for (const c of Object.values(PERSONA_LEAN)) {
        if ((rankCriteria[c] ?? 0) > 0) scored.add(c);
      }
    }
  }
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
  const { categoryFilter, persona, maxBudgetVnd, searchQuery } = options;
  const safeBudget = sanitizeDealFinderBudgetVnd(maxBudgetVnd);
  const q = sanitizeDealFinderSearchQuery(searchQuery);
  const scored: Array<
    Omit<ScoredLeaderboardItem, 'rank'> & {
      currency: 'VND' | 'PCT';
      personaScore5: number;
      spreadSavingsVnd: number;
      costPerStarVnd: number;
    }
  > = [];

  if (
    !Array.isArray(products) ||
    (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter))
  ) {
    return [];
  }

  for (const p of products) {
    if (!p || typeof p !== 'object') continue;
    const cat = getMasterProductCategorySlug(p);
    if (isNonRetailDealEntity(cat, p.entity_type)) continue;
    if (categoryFilter !== 'all' && cat !== categoryFilter) continue;
    const itemCurrency = resolveListingPriceCurrency({
      categorySlug: cat,
      metadata: p.metadata,
    });
    const rawMinP = parseStrictDecimalVnd(p.min_price);
    if (
      rawMinP == null ||
      rawMinP <= 0 ||
      rawMinP > MAX_VALID_VND_PRICE ||
      rawMinP > safeBudget
    ) {
      continue;
    }
    const minP = sanitizeCurrencyPriceValue(rawMinP, itemCurrency);
    if (minP <= 0 || minP > MAX_VALID_VND_PRICE) continue;
    const nameLower = typeof p.name === 'string' ? p.name.toLowerCase() : '';
    const brandLower = typeof p.brand === 'string' ? p.brand.toLowerCase() : '';
    if (q && !nameLower.includes(q) && !brandLower.includes(q)) {
      continue;
    }

    const item = scoreMasterProductForLeaderboard(p);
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

    const rawMaxP = parseStrictDecimalVnd(p.max_price);
    const sanitizedMaxP =
      rawMaxP != null && rawMaxP <= MAX_VALID_VND_PRICE
        ? sanitizeCurrencyPriceValue(rawMaxP, itemCurrency)
        : 0;
    const maxP = sanitizedMaxP >= minP ? sanitizedMaxP : minP;
    const spreadSavingsVnd =
      itemCurrency === 'PCT'
        ? Math.round((maxP - minP) * 100) / 100
        : Math.max(0, maxP - minP);
    // Per star of the rating the card shows (D3).
    const ratingStars5 = displayedScore5(item.userScore5);
    const costPerStarVnd =
      itemCurrency !== 'PCT' && ratingStars5 > 0
        ? Math.round(minP / ratingStars5)
        : 0;

    scored.push({
      ...item,
      currency: itemCurrency,
      minPrice: minP,
      personaScore5,
      spreadSavingsVnd,
      costPerStarVnd,
    });
  }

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
  if (!(personaScore5 > 0)) return null;
  return formatScoreFixed(personaScore5, persona === 'default' ? 1 : 2);
}

export function buildDealJsonItem(
  d: ReturnType<typeof rankProductsForDealFinder>[number],
  signal: RadarSignal | null | undefined
) {
  return {
    rank: d.rank,
    slug: d.slug,
    name: d.name,
    brand: d.brand,
    category: d.categorySlug,
    currency: d.currency,
    dealRadar: radarExportFields(signal),
    personaScore5: d.personaScore5,
    userScore5: d.userScore5,
    ratingScore5: d.userScore5 > 0 ? displayedScore5(d.userScore5) : null,
    expertScore10: d.expertScore10,
    minPrice: d.minPrice,
    minPriceVnd: d.minPrice,
    spreadSavingsVnd: d.spreadSavingsVnd,
    costPerStarVnd: isServiceCategorySlug(d.categorySlug)
      ? null
      : d.costPerStarVnd,
    href: d.productHref,
  };
}

export function buildDealCsvRow(
  d: ReturnType<typeof rankProductsForDealFinder>[number],
  persona: PersonaKey,
  origin: string,
  signal: RadarSignal | null | undefined
): Array<string | number> {
  const expertStars5 = expertScore10ToStars5(d.expertScore10);
  return [
    d.rank,
    d.name,
    d.brand,
    d.categorySlug,
    formatDealPersonaScore(d.personaScore5, persona) ?? '',
    d.userScore5 > 0 ? formatScoreFixed(displayedScore5(d.userScore5), 1) : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    d.minPrice,
    d.spreadSavingsVnd,
    d.costPerStarVnd > 0 && !isServiceCategorySlug(d.categorySlug)
      ? d.costPerStarVnd
      : '',
    `${origin}${d.productHref}`,
    ...radarCsvCells(signal),
  ];
}

export function filterValidRadarDeals(
  items: readonly CrossPlatformDealRadarItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformDealRadarItem[] {
  if (
    !Array.isArray(items) ||
    (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter))
  ) {
    return [];
  }
  const out: CrossPlatformDealRadarItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isNonRetailDealEntity(item.categorySlug)) continue;
    if (categoryFilter !== 'all' && item.categorySlug !== categoryFilter) {
      continue;
    }
    const itemCurrency =
      item.currency ??
      resolveListingPriceCurrency({ categorySlug: item.categorySlug });
    const safeCurrent = sanitizeDealRadarPriceVnd(
      item.priceCurrent,
      itemCurrency
    );
    if (safeCurrent == null) continue;
    out.push({
      ...item,
      currency: itemCurrency,
      priceCurrent: safeCurrent,
      priceOriginal: resolveClaimedOriginalPriceVnd(
        item.priceOriginal,
        safeCurrent,
        itemCurrency
      ),
    });
  }
  return out;
}

export function filterValidRadarSpreads(
  items: readonly CrossPlatformPriceSpreadItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformPriceSpreadItem[] {
  if (
    !Array.isArray(items) ||
    (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter))
  ) {
    return [];
  }
  const out: CrossPlatformPriceSpreadItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isNonRetailDealEntity(item.categorySlug)) continue;
    if (categoryFilter !== 'all' && item.categorySlug !== categoryFilter) {
      continue;
    }
    const itemCurrency =
      item.currency ??
      resolveListingPriceCurrency({ categorySlug: item.categorySlug });
    const safeMin = sanitizeDealRadarPriceVnd(item.minPrice, itemCurrency);
    const safeMax = sanitizeDealRadarPriceVnd(item.maxPrice, itemCurrency);
    const safeSpread = sanitizeDealRadarPriceVnd(item.spreadVnd, itemCurrency);
    if (
      safeMin == null ||
      safeMax == null ||
      safeMax < safeMin ||
      safeSpread == null
    ) {
      continue;
    }
    out.push({
      ...item,
      minPrice: safeMin,
      maxPrice: safeMax,
      spreadVnd: safeSpread,
    });
  }
  return out;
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
  const safeClusters = Math.max(
    0,
    Math.round(parseStrictDecimalVnd(totalClustersAnalyzed) ?? 0)
  );
  const safeOffers = Math.max(
    0,
    Math.round(parseStrictDecimalVnd(totalOffersAnalyzed) ?? 0)
  );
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
    ...genuineDeals.map((g) => {
      const gCur =
        g.currency ??
        resolveListingPriceCurrency({ categorySlug: g.categorySlug });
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
    ...fakeSaleTraps.map((trap) => {
      const tCur =
        trap.currency ??
        resolveListingPriceCurrency({ categorySlug: trap.categorySlug });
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
    ...priceSpreadLeaders.map((s) => {
      const sCur =
        s.currency ??
        resolveListingPriceCurrency({ categorySlug: s.categorySlug });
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
  const allItems = [...genuineDeals, ...fakeSaleTraps];
  return [
    ...allItems.map((it) => {
      const itCur =
        it.currency ??
        resolveListingPriceCurrency({ categorySlug: it.categorySlug });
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
        localizedDealProductName(it, locale),
        it.brand,
        it.categorySlug,
        it.platform,
        it.merchantName,
        it.isOfficialMall ? 'Mall' : 'Standard',
        safeCurrent ?? '',
        safeOriginal ?? '',
        safeMedian ?? '',
        it.savingsVsMedianPct,
        it.fakeMarkupPct,
        expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
      ];
    }),
    ...priceSpreadLeaders.map((sp) => {
      const spCur =
        sp.currency ??
        resolveListingPriceCurrency({ categorySlug: sp.categorySlug });
      const safeMin = sanitizeDealRadarPriceVnd(sp.minPrice, spCur);
      const safeMax = sanitizeDealRadarPriceVnd(sp.maxPrice, spCur);
      const safeMedian = sanitizeDealRadarPriceVnd(sp.medianPrice, spCur);
      return [
        'price_spread_leader',
        localizedDealProductName(sp, locale),
        sp.brand,
        sp.categorySlug,
        `${sp.cheapestPlatform} vs ${sp.priciestPlatform}`,
        sp.cheapestMerchantName,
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
  const safeUrl = String(url ?? '')
    .replace(/[\r\n\p{Cc}]+/gu, '')
    .trim();
  const lines = [
    t('dealsMdHeader', { count: rankedDeals.length }),
    t('dealsMdBudgetLine', {
      budget: formatNumber(safeBudget, locale),
      persona: sanitizeDealFinderMarkdownCell(personaLabel),
    }),
    t('dealsMdUrlLine', { url: safeUrl }),
    '',
    t('dealsMdTableHead'),
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rankedDeals.slice(0, 20).map((d) => {
      const personaStr = formatDealPersonaScore(d.personaScore5, persona);
      const dPriceStr = hasListingUnitSuffix(d.currency, d.categorySlug)
        ? formatListingPrice(d.minPrice, d.currency, locale, {
            categorySlug: d.categorySlug,
          })
        : `${formatNumber(d.minPrice, locale)} ₫`;
      const dSpreadStr =
        d.spreadSavingsVnd > 0
          ? d.currency === 'PCT'
            ? `-${formatListingPrice(d.spreadSavingsVnd, d.currency, locale, {
                includeUnitSuffix: false,
              })}`
            : `-${formatNumber(d.spreadSavingsVnd, locale)} ₫`
          : t('samePrice');
      return `| #${d.rank} | ${sanitizeDealFinderMarkdownCell(d.name)} | ${sanitizeDealFinderMarkdownCell(d.brand)} | **${personaStr ? `${personaStr}/5.0` : t('noScore')}** | ★ ${d.userScore5 > 0 ? formatScoreFixed(displayedScore5(d.userScore5), 1) : t('noScore')} (${formatExpertStarsText(d.expertScore10, locale) != null ? `${expertPrefix} ${formatExpertStarsText(d.expertScore10, locale)}` : t('labNoScore')}) | **${dPriceStr}** | ${dSpreadStr} | ${radarMarkdownCell(getRadarSignal(radarIndex, d.slug), locale)} |`;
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
  const searchStr = searchParams.toString();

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
    cat: initialUrlState?.cat ?? initialCategory,
    persona: initialUrlState?.persona ?? DEFAULT_DEALS_URL_STATE.persona,
    saleMode: initialUrlState?.saleMode ?? DEFAULT_DEALS_URL_STATE.saleMode,
    sort: initialUrlState?.sort ?? DEFAULT_DEALS_URL_STATE.sort,
    q: initialUrlState?.q ?? DEFAULT_DEALS_URL_STATE.q,
    page: initialUrlState?.page ?? DEFAULT_DEALS_URL_STATE.page,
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
  const [copiedMarkdown, setCopiedMarkdown] = useState<boolean>(false);
  const [copiedRadarMd, setCopiedRadarMd] = useState<boolean>(false);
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
    if (syncDealsHistory(window.location, window.history, urlState)) {
      lastWrittenSearchRef.current = window.location.search;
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

  // After "show more", focus the first new card's link so keyboard and
  // screen-reader users land on the new results (the button may be gone).
  const focusCardIndex = useRef<number | null>(null);
  useEffect(() => {
    const index = focusCardIndex.current;
    if (index === null) return;
    focusCardIndex.current = null;
    document
      .querySelectorAll<HTMLElement>('#rate-ranked-deals > div')
      [index]?.querySelector<HTMLElement>('a[href]')
      ?.focus();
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
    if (Array.isArray(products)) {
      for (const p of products) {
        if (!p || typeof p !== 'object') continue;
        const slug = getMasterProductCategorySlug(p);
        if (isNonRetailDealEntity(slug, p.entity_type)) continue;
        counts.set(slug, (counts.get(slug) ?? 0) + 1);
      }
    }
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

  const filteredGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(dealRadar?.genuineDeals, categoryFilter),
    [dealRadar, categoryFilter]
  );

  const filteredFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(dealRadar?.fakeSaleTraps, categoryFilter),
    [dealRadar, categoryFilter]
  );

  const filteredPriceSpreadLeaders = useMemo<CrossPlatformPriceSpreadItem[]>(
    () =>
      filterValidRadarSpreads(dealRadar?.priceSpreadLeaders, categoryFilter),
    [dealRadar, categoryFilter]
  );

  const handleCopyRadarMarkdown = async () => {
    if (typeof window === 'undefined' || !dealRadar) return;
    try {
      const md = buildDealRadarMarkdown({
        t,
        locale,
        categoryLabel: selectedCategoryLabel,
        totalClustersAnalyzed: dealRadar.totalClustersAnalyzed,
        totalOffersAnalyzed: dealRadar.totalOffersAnalyzed,
        genuineDeals: filteredGenuineDeals,
        fakeSaleTraps: filteredFakeSaleTraps,
        priceSpreadLeaders: filteredPriceSpreadLeaders,
      });
      await navigator.clipboard.writeText(md);
      setCopiedRadarMd(true);
      setTimeout(() => setCopiedRadarMd(false), 2200);
    } catch {
      // Ignore clipboard errors
    }
  };

  const handleDownloadRadarCsv = () => {
    if (typeof window === 'undefined' || !dealRadar) return;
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
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-deal-radar-${categoryFilter}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadRadarJson = () => {
    if (typeof window === 'undefined' || !dealRadar) return;
    const payload = {
      source:
        'Rate.vn cross-store price lows and fake-sale warnings (22 stores)',
      categoryFilter,
      exportedAt: new Date().toISOString(),
      totalClustersAnalyzed: dealRadar.totalClustersAnalyzed,
      totalOffersAnalyzed: dealRadar.totalOffersAnalyzed,
      genuineDeals: filteredGenuineDeals,
      fakeSaleTraps: filteredFakeSaleTraps,
      priceSpreadLeaders: filteredPriceSpreadLeaders,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-deal-radar-${categoryFilter}.json`;
    a.click();
    URL.revokeObjectURL(url);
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
    try {
      const md = buildDealsMarkdown({
        t,
        locale,
        persona,
        personaLabel: selectedPersonaLabel,
        maxBudgetVnd,
        url: window.location.href,
        rankedDeals,
        radarIndex,
      });
      await navigator.clipboard.writeText(md);
      setCopiedMarkdown(true);
      setTimeout(() => setCopiedMarkdown(false), 2200);
    } catch {
      // Ignore clipboard permission errors
    }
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
    const rows = rankedDeals.map((d) =>
      buildDealCsvRow(
        d,
        persona,
        window.location.origin,
        getRadarSignal(radarIndex, d.slug)
      )
    );
    const csvContent = `\uFEFF${[
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-deals-${categoryFilter}-${persona}.csv`;
    a.click();
    URL.revokeObjectURL(url);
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
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-deals-${categoryFilter}-${persona}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <Suspense fallback={null}>
        <FiltersFromUrl onSearchChange={handleUrlSearchChange} />
      </Suspense>
      {/* Filter & Export Control Card */}
      <Card className="rate-card mb-[24px] p-[16px] md:p-[24px]">
        <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Badge variant="brand" className="max-w-full whitespace-normal">
              {t('filterBadge')}
            </Badge>
            <strong className="text-[14px] font-bold text-fg-primary">
              {t('showingCount', {
                visible: Math.min(visibleCount, rankedDeals.length),
                count: rankedDeals.length,
              })}
            </strong>
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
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
              className="min-h-[44px] sm:min-h-9"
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
              className="min-h-[44px] sm:min-h-9"
              disabled={rankedDeals.length === 0}
              onClick={handleDownloadDealsJson}
              data-testid="deals-export-json-btn"
            >
              {t('exportJsonBtn', { count: rankedDeals.length })}
            </Button>
          </div>
        </div>

        {/* Category Pills: the pressed one is exposed (DOS/Rate#1069) */}
        <div
          className="mb-[16px] flex flex-wrap items-center gap-[8px]"
          role="group"
          aria-labelledby={categoryLabelId}
        >
          <span
            id={categoryLabelId}
            className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
          >
            {t('categoryLabel')}
          </span>
          {visibleCategoryOptions.map((opt) => (
            <Button
              key={opt.slug}
              type="button"
              variant={categoryFilter === opt.slug ? 'secondary' : 'outline'}
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={categoryFilter === opt.slug}
              onClick={() => handleCategoryChange(opt.slug)}
            >
              {opt.label}
            </Button>
          ))}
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

        {/* Seasonal Sale Campaign Filter Chips (#1863) */}
        <div
          data-testid="deals-seasonal-campaign-filter"
          className="mb-[16px] flex flex-wrap items-center gap-[8px]"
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
              variant={campaignFilter === chip.key ? 'secondary' : 'outline'}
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

        {/* Budget Slider & Search */}
        <div className="grid grid-cols-1 items-center gap-[16px] md:grid-cols-2">
          <div>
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
          <div>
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
        </div>
      </Card>

      {/* Live Cross-Platform Deal & Fake-Sale Trap Radar */}
      {dealRadar &&
        (filteredGenuineDeals.length > 0 ||
          filteredFakeSaleTraps.length > 0 ||
          filteredPriceSpreadLeaders.length > 0) && (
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
                  {t('radarBannerBadge')}
                </Badge>
                <span>
                  {t('radarScannedSummary', {
                    offers: dealRadar.totalOffersAnalyzed,
                    clusters: dealRadar.totalClustersAnalyzed,
                  })}
                </span>
              </h2>
              <div className="flex flex-wrap items-center gap-[8px]">
                <Button
                  type="button"
                  variant="outline-primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  onClick={handleCopyRadarMarkdown}
                  data-testid="radar-copy-md-btn"
                >
                  {copiedRadarMd ? t('copiedRadarMdBtn') : t('copyRadarMdBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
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
                  className="min-h-[44px] sm:min-h-9"
                  onClick={handleDownloadRadarJson}
                  data-testid="radar-export-json-btn"
                >
                  {t('exportRadarJsonBtn')}
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-2">
              {campaignFilter !== 'inflated_presale_warnings' && (
                <div
                  className={
                    campaignFilter === 'genuine_sale_drops'
                      ? 'lg:col-span-2'
                      : ''
                  }
                >
                  <h3 className="rate-radar-list-title is-good mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
                    <BsGraphDownArrow aria-hidden="true" />
                    {t('genuineDealsHeader', {
                      count: filteredGenuineDeals.length,
                    })}
                  </h3>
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
                        return (
                          <li key={g.id}>
                            <div className="rate-radar-item-main">
                              <IntentLink
                                href={resolveRadarProductHref(g)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {localizedDealProductName(g, locale)}
                              </IntentLink>
                              <span className="rate-radar-item-meta truncate">
                                <span className="rate-radar-platform">
                                  {g.platform}
                                </span>
                                <ContentText
                                  text={g.merchantName}
                                  locale={locale}
                                />
                                {safeMedian != null && (
                                  <>
                                    {' '}
                                    ·{' '}
                                    {hasListingUnitSuffix(
                                      gCurrency,
                                      g.categorySlug
                                    )
                                      ? t('medianPriceLabelCurrency', {
                                          price: formatListingPrice(
                                            safeMedian,
                                            gCurrency,
                                            locale,
                                            { categorySlug: g.categorySlug }
                                          ),
                                        })
                                      : t('medianPriceLabel', {
                                          price: formatNumber(
                                            safeMedian,
                                            locale
                                          ),
                                        })}
                                  </>
                                )}
                              </span>
                            </div>
                            <div className="rate-radar-item-side">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  g.priceCurrent,
                                  locale,
                                  gCurrency,
                                  g.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-good">
                                {t('savingsVsMedianBadge', {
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
                    <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                      {t('radarNoGenuine')}
                    </p>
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
                  <h3 className="rate-radar-list-title is-bad mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
                    <BsExclamationTriangle aria-hidden="true" />
                    {t('fakeTrapsHeader', {
                      count: filteredFakeSaleTraps.length,
                    })}
                  </h3>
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
                        return (
                          <li key={trap.id}>
                            <div className="rate-radar-item-main">
                              <IntentLink
                                href={resolveRadarProductHref(trap)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {localizedDealProductName(trap, locale)}
                              </IntentLink>
                              <span className="rate-radar-item-meta truncate">
                                <span className="rate-radar-platform">
                                  {trap.platform}
                                </span>
                                <ContentText
                                  text={trap.merchantName}
                                  locale={locale}
                                />
                                {claimedOrig != null && (
                                  <>
                                    {' '}
                                    · {t('claimedOrigLabel')}{' '}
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
                                  </>
                                )}
                              </span>
                            </div>
                            <div className="rate-radar-item-side">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  trap.priceCurrent,
                                  locale,
                                  tCurrency,
                                  trap.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-bad">
                                {t('fakeMarkupBadge', {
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
                    <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                      {t('radarNoTraps')}
                    </p>
                  )}
                </div>
              )}
            </div>

            {filteredPriceSpreadLeaders.length > 0 && (
              <div
                data-testid="deals-price-spread-leaders"
                className="rate-radar-spread"
              >
                <h3 className="rate-radar-list-title mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
                  <BsArrowLeftRight aria-hidden="true" />
                  {t('spreadLeadersHeader', {
                    count: filteredPriceSpreadLeaders.length,
                  })}
                </h3>
                <div className="grid grid-cols-1 gap-[8px] md:grid-cols-2 lg:grid-cols-3">
                  {filteredPriceSpreadLeaders.slice(0, 6).map((s) => {
                    const sCurrency =
                      s.currency ??
                      resolveListingPriceCurrency({
                        categorySlug: s.categorySlug,
                      });
                    return (
                      <div key={s.id}>
                        <div className="rate-radar-spread-item">
                          <div className="rate-radar-item-main">
                            <IntentLink
                              href={resolveRadarProductHref(s)}
                              data-slot="link"
                              className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                            >
                              {localizedDealProductName(s, locale)}
                            </IntentLink>
                            <span className="rate-radar-item-meta">
                              <span className="rate-radar-platform">
                                {s.cheapestPlatform}
                              </span>
                              (
                              {formatDealRadarPriceVnd(
                                s.minPrice,
                                locale,
                                sCurrency,
                                s.categorySlug
                              )}
                              ) vs{' '}
                              <span className="rate-radar-platform">
                                {s.priciestPlatform}
                              </span>
                            </span>
                          </div>
                          <div className="rate-radar-item-side">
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
            variant="secondary"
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
                      <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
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
                            emptyLabel={t('labNoScore')}
                          />
                          <RadarBadge
                            signal={dealSignal}
                            minSpreadPct={Infinity}
                          />
                        </div>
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

                      <div className="my-[8px] flex items-center gap-[16px]">
                        <ThumbImage
                          src={deal.thumbnail}
                          alt={deal.name}
                          category={deal.categorySlug}
                          className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={64}
                        />
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <IntentLink
                            href={deal.productHref}
                            data-slot="link"
                            className="block min-h-[24px] max-w-full truncate leading-[24px] font-bold text-fg-primary no-underline hover:text-crimson"
                          >
                            {deal.name}
                          </IntentLink>
                          <div className="rate-tabular mt-[4px] font-bold text-ink-danger">
                            {formatListingPrice(
                              deal.minPrice,
                              dealCurrency,
                              locale,
                              { categorySlug: deal.categorySlug }
                            )}{' '}
                            {dealCurrency !== 'PCT' &&
                              !isServiceCategorySlug(deal.categorySlug) &&
                              deal.costPerStarVnd > 0 && (
                                <span className="text-[13px] font-normal text-fg-secondary">
                                  {t('costPerStarSub', {
                                    cost: formatNumber(
                                      deal.costPerStarVnd,
                                      locale
                                    ),
                                  })}
                                </span>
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
                        variant="secondary"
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
