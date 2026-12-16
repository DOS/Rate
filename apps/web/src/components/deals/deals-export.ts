import { escapeCsvCell } from '@/lib/csv-safe';
import {
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  RADAR_CSV_HEADERS,
  type CrossPlatformDealRadarItem,
  type CrossPlatformPriceSpreadItem,
  type RadarIndex,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sanitizeInlineText,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  formatListingPrice,
  formatNumber,
  formatPlainPercent,
  hasListingUnitSuffix,
  toFormatLocale,
} from '@/lib/locale-format';
import {
  type CanonicalCategorySlug,
  isCanonicalCategorySlug,
  isServiceCategorySlug,
  MAX_VALID_VND_PRICE,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
} from '@/lib/rating-display';
import {
  filterValidRadarDeals,
  filterValidRadarSpreads,
  formatDealPersonaScore,
  localizedDealProductName,
  MAX_DEAL_PRODUCTS_SCAN,
  MAX_DEAL_SLUG_LEN,
  resolveClaimedOriginalPriceVnd,
  safeResolveDealCurrency,
  sanitizeDealFinderBudgetVnd,
  sanitizeDealFinderCount,
  sanitizeDealFinderCsvText,
  sanitizeDealFinderCurrency,
  sanitizeDealFinderExpertScore,
  sanitizeDealFinderExportFilename,
  sanitizeDealFinderExternalUrl,
  sanitizeDealFinderMarkdownCell,
  sanitizeDealFinderPath,
  sanitizeDealFinderScore5,
  sanitizeDealFinderSlug,
  sanitizeDealRadarPriceVnd,
  type PersonaKey,
  type RankedDealRow,
} from './deals-scoring';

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

export function buildDealJsonItem(
  d: RankedDealRow,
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
    safeResolveDealCurrency(categorySlug);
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
  const safeScoreOrigin = readExpertScoreOrigin(d);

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
    ...(safeScoreOrigin ? { expertScoreOrigin: safeScoreOrigin } : {}),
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
  d: RankedDealRow,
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
    safeResolveDealCurrency(categorySlug);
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

export type RadarMarkdownTranslateKey =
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
      const gCur = g.currency ?? safeResolveDealCurrency(g.categorySlug);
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
      const tCur = trap.currency ?? safeResolveDealCurrency(trap.categorySlug);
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
      const sCur = s.currency ?? safeResolveDealCurrency(s.categorySlug);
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
      const itCur = it.currency ?? safeResolveDealCurrency(it.categorySlug);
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
      const spCur = sp.currency ?? safeResolveDealCurrency(sp.categorySlug);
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

export type DealsMarkdownTranslateKey =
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
  readonly rankedDeals: readonly RankedDealRow[];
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
  const automatedPrefix =
    fmtLocale === 'vi'
      ? 'Điểm benchmark tự động'
      : fmtLocale === 'cs'
        ? 'Automatické benchmarkové skóre'
        : 'Automated benchmark score';
  const safeUrl =
    sanitizeDealFinderExternalUrl(url) ?? sanitizeDealFinderPath(url) ?? '';
  const safeRanked: RankedDealRow[] = [];
  forEachOwnArrayEntry(rankedDeals, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (isPlainRecord(entry)) {
      safeRanked.push(entry as unknown as RankedDealRow);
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
        safeResolveDealCurrency(dCat);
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
      const rowPrefix = isRecordAutomatedBenchmarkOnly(d)
        ? automatedPrefix
        : expertPrefix;
      return `| #${dRank} | ${sanitizeDealFinderMarkdownCell(readSafeOwnProp(d, 'name'))} | ${sanitizeDealFinderMarkdownCell(readSafeOwnProp(d, 'brand'))} | **${personaStr ? `${personaStr}/5.0` : t('noScore')}** | ★ ${dUserScore5 > 0 ? formatScoreFixed(displayedScore5(dUserScore5), 1) : t('noScore')} (${expertText != null ? `${rowPrefix} ${expertText}` : t('labNoScore')}) | **${dPriceStr}** | ${dSpreadStr} | ${radarMarkdownCell(getRadarSignal(radarIndex, dSlug), locale)} |`;
    }),
  ];
  return lines.join('\n');
}

export function downloadDealRadarCsv(params: {
  readonly categoryFilter: CanonicalCategorySlug | 'all';
  readonly activeRadarStore: string;
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly fakeSaleTraps: readonly CrossPlatformDealRadarItem[];
  readonly priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[];
  readonly locale: string;
}): boolean {
  const {
    categoryFilter,
    activeRadarStore,
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
    locale,
  } = params;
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
    'Rate Score (/5.0)',
  ];
  const rows = buildDealRadarCsvRows(
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
    locale
  );
  const csvContent = `\uFEFF${[
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ].join('\n')}`;
  const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
  const safeStore =
    activeRadarStore !== 'all'
      ? `-${sanitizeDealFinderExportFilename(activeRadarStore, 'all')}`
      : '';
  return triggerDealFinderDownload(
    csvContent,
    'text/csv;charset=utf-8;',
    `rate-deal-radar-${safeCat}${safeStore}.csv`
  );
}

export function downloadDealRadarJson(params: {
  readonly categoryFilter: CanonicalCategorySlug | 'all';
  readonly activeRadarStore: string;
  readonly totalClustersAnalyzed: number;
  readonly totalOffersAnalyzed: number;
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly fakeSaleTraps: readonly CrossPlatformDealRadarItem[];
  readonly priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[];
}): boolean {
  const {
    categoryFilter,
    activeRadarStore,
    totalClustersAnalyzed,
    totalOffersAnalyzed,
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
  } = params;
  const safeGenuine = filterValidRadarDeals(genuineDeals, 'all');
  const safeTraps = filterValidRadarDeals(fakeSaleTraps, 'all');
  const safeSpreads = filterValidRadarSpreads(priceSpreadLeaders, 'all');
  const payload = {
    source: 'Rate.vn cross-store price lows and fake-sale warnings (22 stores)',
    categoryFilter,
    storeFilter: activeRadarStore,
    exportedAt: new Date().toISOString(),
    totalClustersAnalyzed: sanitizeDealFinderCount(totalClustersAnalyzed),
    totalOffersAnalyzed: sanitizeDealFinderCount(totalOffersAnalyzed),
    genuineDeals: safeGenuine,
    fakeSaleTraps: safeTraps,
    priceSpreadLeaders: safeSpreads,
  };
  let serialized = '';
  try {
    serialized = JSON.stringify(payload, null, 2);
  } catch {
    return false;
  }
  const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
  const safeStore =
    activeRadarStore !== 'all'
      ? `-${sanitizeDealFinderExportFilename(activeRadarStore, 'all')}`
      : '';
  return triggerDealFinderDownload(
    serialized,
    'application/json;charset=utf-8;',
    `rate-deal-radar-${safeCat}${safeStore}.json`
  );
}

export function downloadRankedDealsCsv(params: {
  readonly categoryFilter: CanonicalCategorySlug | 'all';
  readonly persona: PersonaKey;
  readonly origin: string;
  readonly rankedDeals: readonly RankedDealRow[];
  readonly radarIndex: RadarIndex;
}): boolean {
  const { categoryFilter, persona, origin, rankedDeals, radarIndex } = params;
  let scoredCount = 0;
  let automatedCount = 0;
  const rows: (string | number)[][] = [];
  forEachOwnArrayEntry(rankedDeals, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    if (
      sanitizeDealFinderExpertScore(readSafeOwnProp(entry, 'expertScore10')) !=
      null
    ) {
      scoredCount += 1;
      if (isRecordAutomatedBenchmarkOnly(entry)) {
        automatedCount += 1;
      }
    }
    const slug = sanitizeDealFinderSlug(readSafeOwnProp(entry, 'slug')) ?? '';
    rows.push(
      buildDealCsvRow(
        entry as unknown as RankedDealRow,
        persona,
        origin,
        slug ? getRadarSignal(radarIndex, slug) : undefined
      )
    );
  });
  const headers = [
    'Rank',
    'Device',
    'Brand',
    'Category',
    'Persona Score (/5.0)',
    'User Score (/5.0)',
    scoredCount > 0 && automatedCount === scoredCount
      ? 'Automated Benchmark Score (/5.0)'
      : 'Expert Score (/5.0)',
    'Lowest Price (VND)',
    'Spread Savings (VND)',
    'Cost / Rate star (VND)',
    'URL',
    ...RADAR_CSV_HEADERS,
  ];
  const csvContent = `\uFEFF${[
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ].join('\n')}`;
  const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
  const safePersona = sanitizeDealFinderExportFilename(persona, 'default');
  return triggerDealFinderDownload(
    csvContent,
    'text/csv;charset=utf-8;',
    `rate-deals-${safeCat}-${safePersona}.csv`
  );
}

export function downloadRankedDealsJson(params: {
  readonly categoryFilter: CanonicalCategorySlug | 'all';
  readonly persona: PersonaKey;
  readonly maxBudgetVnd: number;
  readonly rankedDeals: readonly RankedDealRow[];
  readonly radarIndex: RadarIndex;
}): boolean {
  const { categoryFilter, persona, maxBudgetVnd, rankedDeals, radarIndex } =
    params;
  const deals: ReturnType<typeof buildDealJsonItem>[] = [];
  forEachOwnArrayEntry(rankedDeals, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const slug = sanitizeDealFinderSlug(readSafeOwnProp(entry, 'slug')) ?? '';
    deals.push(
      buildDealJsonItem(
        entry as unknown as RankedDealRow,
        slug ? getRadarSignal(radarIndex, slug) : undefined
      )
    );
  });
  const payload = {
    source: 'Rate.vn Verified Deal Finder',
    categoryFilter,
    persona,
    maxBudgetVnd: sanitizeDealFinderBudgetVnd(maxBudgetVnd),
    exportedAt: new Date().toISOString(),
    dealCount: deals.length,
    deals,
  };
  let serialized = '';
  try {
    serialized = JSON.stringify(payload, null, 2);
  } catch {
    return false;
  }
  const safeCat = sanitizeDealFinderExportFilename(categoryFilter, 'all');
  const safePersona = sanitizeDealFinderExportFilename(persona, 'default');
  return triggerDealFinderDownload(
    serialized,
    'application/json;charset=utf-8;',
    `rate-deals-${safeCat}-${safePersona}.json`
  );
}
