'use client';

import '@/app/style/responsive-table.css';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasReviewRiskEvidence,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { localizeBankSavingsText } from '@/lib/bank-savings-locale';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  ProductUiIcon,
  type ProductUiIconName,
} from '@/components/product/ProductUiIcon';
import {
  discountVerdictCopy,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '@/lib/rate-domain';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  classifySellerChannel,
  detectProductOrigin,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  type ProductOrigin,
  type SellerChannel,
} from '@repo/shared-data/rules';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferStale,
  isOfferUnavailable,
} from '@/lib/product-market-stats';
import { contentLang } from '@/lib/content-lang';
import ContentText from '@/components/elementary/ContentText';
import StarRating from '@/components/elementary/StarRating';
import {
  collapseWhitespace,
  formatDate,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './ProductOffersExplorer.module.css';

// A fixed zone, so the server render and the browser print the same day.
const OBSERVED_ON_FORMAT: Intl.DateTimeFormatOptions = {
  timeZone: 'Asia/Ho_Chi_Minh',
};

export interface OfferStoreBrandTile {
  readonly key: string;
  readonly monogram: string;
  readonly badgeClass: string;
}

interface ProductOffersExplorerProps {
  readonly productName: string;
  readonly productSlug: string;
  readonly offers: readonly MerchantOffer[];
  readonly byOffer: MasterProductPriceHistorySummary['byOffer'];
  readonly radarSignal?: RadarSignal | null;
  readonly storeBrandByPlatform?: Readonly<Record<string, OfferStoreBrandTile>>;
  readonly initialHighTrustOnly?: boolean;
  readonly initialOfficialVnaOnly?: boolean;
}

/**
 * A marketplace listing title as shown. A bank-savings listing
 * (`BIDV VND Savings (12 tháng)`) reads its Vietnamese tenor and channel words
 * in the page language, like the name above it (DOS/Rate#2635); every other
 * title stays as the seller wrote it.
 */
function listingTitle(title: string, locale: string): string {
  return /savings|tiết\s+kiệm/iu.test(title)
    ? localizeBankSavingsText(title, locale)
    : title;
}

export type OfferSortKey = 'price_asc' | 'trust_desc' | 'discount_desc';

export function computeMerchantTrustScore(riskScore: unknown): number {
  const num = Number(riskScore);
  const clampedRisk = Number.isFinite(num)
    ? Math.max(0, Math.min(100, Math.round(num)))
    : 0;
  return 100 - clampedRisk;
}

/**
 * An offer seller's trust, or null when the seller has no score at all: no
 * DOSafe score and no stored review score (DOS/Rate#1484). Never 100 from no data.
 */
export function offerTrustScore(riskScore: unknown): number | null {
  if (
    typeof riskScore === 'string'
      ? !riskScore.trim()
      : typeof riskScore !== 'number'
  ) {
    return null;
  }
  const num = typeof riskScore === 'number' ? riskScore : Number(riskScore);
  if (!Number.isFinite(num)) return null;
  return computeMerchantTrustScore(num);
}

export function offerRiskTone(riskScore: unknown): MerchantRiskTone | null {
  const trust = offerTrustScore(riskScore);
  if (trust == null) return null;
  return merchantRiskTone(100 - trust);
}

export function offerTrustBadgeVariant(
  riskScore: unknown
): NonNullable<BadgeProps['variant']> {
  const tone = offerRiskTone(riskScore);
  if (tone == null) return 'secondary';
  if (tone === 'good') return 'success';
  if (tone === 'warn') return 'warning';
  return 'danger';
}

function hasPositiveOfferPrice(price: unknown): boolean {
  const num = typeof price === 'number' ? price : Number(price);
  return Number.isFinite(num) && num > 0 && num <= MAX_VALID_VND_PRICE;
}

export function buildExplorerInspectHref(
  safeOfferUrl: string,
  priceCurrent: unknown
): string {
  const base = `/inspect?q=${encodeURIComponent(safeOfferUrl)}`;
  if (!hasPositiveOfferPrice(priceCurrent)) {
    return base;
  }
  return `${base}&price=${Math.round(Number(priceCurrent))}`;
}

export function sanitizeOfferRiskScore100(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(100, Math.round(num));
}

// Defensive: a score that is not a usable number renders as "-" rather than
// "0", so malformed data never reads as "no risk".
export function formatOfferRiskScore100(value: unknown): string {
  if (typeof value === 'string' ? !value.trim() : typeof value !== 'number') {
    return '-';
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '-';
  return String(sanitizeOfferRiskScore100(num));
}

// The CSV leaves a missing score empty where the UI shows "-" (#1099).
export function offerRiskScoreCsvCell(value: unknown): string {
  const formatted = formatOfferRiskScore100(value);
  return formatted === '-' ? '' : formatted;
}

export function isSafeExternalOfferUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (/\p{Cc}/u.test(trimmed)) return false;
  if (!trimmed || trimmed.length > 2048 || !/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function sanitizeOffersMarkdownCell(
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

export function sanitizeOffersFileToken(value: unknown): string {
  if (typeof value !== 'string') return 'audit';
  const collapsed = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const cleaned = trimTrailingChars(
    trimOuterChars(collapsed, '-').slice(0, 120),
    '-'
  );
  return cleaned || 'audit';
}

export function isExplorerOfferImplausiblyLow(
  offer: Pick<MerchantOffer, 'id' | 'price_current' | 'availability'>,
  inStockOffers: readonly Pick<MerchantOffer, 'id' | 'price_current'>[],
  implausibleOfferIds: ReadonlySet<string>
): boolean {
  return isOfferImplausiblyLowAgainstInStock(
    offer,
    inStockOffers,
    implausibleOfferIds
  );
}

export function resolveExplorerOfferDiscountAnalysis(
  offer: Pick<MerchantOffer, 'id' | 'price_current' | 'availability'>,
  byOffer: MasterProductPriceHistorySummary['byOffer'] | null | undefined,
  inStockOffers: readonly Pick<MerchantOffer, 'id' | 'price_current'>[],
  implausibleOfferIds: ReadonlySet<string>
): MasterProductPriceHistorySummary['byOffer'][string] | null {
  if (!hasPositiveOfferPrice(offer.price_current)) {
    return null;
  }
  if (
    isExplorerOfferImplausiblyLow(offer, inStockOffers, implausibleOfferIds)
  ) {
    return null;
  }
  const canonicalId = normalizeOfferId(offer.id);
  const raw =
    byOffer && typeof byOffer === 'object'
      ? Object.hasOwn(byOffer, offer.id)
        ? (byOffer[offer.id] ?? null)
        : canonicalId && Object.hasOwn(byOffer, canonicalId)
          ? (byOffer[canonicalId] ?? null)
          : null
      : null;
  if (!raw) return null;
  if (
    isOfferUnavailable(offer) &&
    raw.verdict !== 'fake_discount' &&
    raw.verdict !== 'suspicious_discount'
  ) {
    return null;
  }
  return raw;
}

export function resolveExplorerMarkdownVerdictCell(params: {
  offer: Pick<MerchantOffer, 'price_current' | 'availability'>;
  isBait: boolean;
  analysis: MasterProductPriceHistorySummary['byOffer'][string] | null;
  t: (
    key:
      | 'offersImplausiblyLowBadge'
      | 'offersDiscontinuedBadge'
      | 'offersUnavailableBadge'
  ) => string;
  tVerdict: VerdictTranslator;
  locale: string;
}): string {
  const { offer, isBait, analysis, t, tVerdict, locale } = params;
  if (isBait) return t('offersImplausiblyLowBadge');
  if (analysis) return discountVerdictCopy(tVerdict, analysis, locale).label;
  if (isOfferUnavailable(offer)) {
    return offer.availability === 'discontinued'
      ? t('offersDiscontinuedBadge')
      : t('offersUnavailableBadge');
  }
  return hasPositiveOfferPrice(offer.price_current)
    ? tVerdict('labelNormal')
    : '-';
}

export function resolveExplorerExportVerdictCode(
  offer: Pick<MerchantOffer, 'price_current' | 'availability'>,
  isBait: boolean,
  analysis: MasterProductPriceHistorySummary['byOffer'][string] | null
): string {
  if (isBait) return 'implausibly_low';
  if (analysis) return analysis.verdict;
  if (isOfferUnavailable(offer)) {
    return offer.availability === 'discontinued'
      ? 'discontinued'
      : 'out_of_stock';
  }
  return hasPositiveOfferPrice(offer.price_current)
    ? 'normal'
    : 'insufficient_data';
}

export function computeOffersPriceSpreadAudit(
  offers: readonly MerchantOffer[],
  implausibleOfferIds?: ReadonlySet<string>
) {
  if (!Array.isArray(offers)) return null;
  const inStockOffers = offers.filter(
    (o) => isOfferCurrent(o) && !isOfferNonNew(o)
  );
  const effectiveBaitIds =
    implausibleOfferIds ?? implausiblyLowOfferIds(inStockOffers);
  const valid = inStockOffers.filter((o) => {
    const p = Number(o?.price_current);
    return (
      Number.isFinite(p) &&
      p > 0 &&
      p <= MAX_VALID_VND_PRICE &&
      !isOfferImplausiblyLowAgainstInStock(o, inStockOffers, effectiveBaitIds)
    );
  });
  if (valid.length < 2) return null;
  const sorted = [...valid].sort((a, b) => a.price_current - b.price_current);
  const cheapest = sorted[0]!;
  const priciest = sorted[sorted.length - 1]!;
  const spreadVnd = Math.max(
    0,
    priciest.price_current - cheapest.price_current
  );
  if (spreadVnd <= 0) return null;
  const spreadPct = Number(
    ((spreadVnd / cheapest.price_current) * 100).toFixed(1)
  );
  return {
    cheapest,
    priciest,
    spreadVnd,
    spreadPct,
    platformCount: new Set(
      valid.map((o) =>
        typeof o.platform === 'string' ? o.platform.toLowerCase() : ''
      )
    ).size,
  };
}

export type OffersMarkdownTranslatorKey =
  | 'offersImplausiblyLowBadge'
  | 'offersDiscontinuedBadge'
  | 'offersUnavailableBadge'
  | 'offersTrustBadgeNoData'
  | 'offersMdRadarPrefix'
  | 'offersMdSpreadLine';

export function buildOffersMarkdown(params: {
  readonly productName: string;
  readonly offers: readonly MerchantOffer[];
  readonly inStockOffers?: readonly Pick<
    MerchantOffer,
    'id' | 'price_current'
  >[];
  readonly implausibleOfferIds?: ReadonlySet<string>;
  readonly byOffer?: MasterProductPriceHistorySummary['byOffer'] | null;
  readonly radarSignal?: RadarSignal | null;
  readonly priceSpreadAudit?: ReturnType<typeof computeOffersPriceSpreadAudit>;
  readonly locale?: string | null;
  readonly t: (
    key: OffersMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ) => string;
  readonly tVerdict: VerdictTranslator;
}): string {
  const locale =
    typeof params.locale === 'string' && params.locale.trim()
      ? params.locale
      : 'vi';
  const safeOffers = Array.isArray(params.offers) ? params.offers : [];
  const resolvedInStock =
    params.inStockOffers ??
    (() => {
      const s = safeOffers.filter((o) => isOfferCurrent(o));
      return s.length > 0 ? s : safeOffers;
    })();
  const resolvedImplausibleIds =
    params.implausibleOfferIds ?? implausiblyLowOfferIds(resolvedInStock);
  const resolvedSpreadAudit =
    params.priceSpreadAudit === undefined
      ? computeOffersPriceSpreadAudit(safeOffers, resolvedImplausibleIds)
      : params.priceSpreadAudit;

  const headers = [
    'Platform',
    'Merchant',
    'Official Mall',
    'Trust Score',
    'Current Price (VND)',
    'Original Price (VND)',
    'Price Verdict',
  ];
  const sep = headers.map(() => '---');
  const rows = safeOffers.map((o) => {
    const trust = offerTrustScore(o.merchant.risk_score);
    const isBait = isExplorerOfferImplausiblyLow(
      o,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const analysis = resolveExplorerOfferDiscountAnalysis(
      o,
      params.byOffer,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const hasValidCurrentPrice = hasPositiveOfferPrice(o.price_current);
    const hasValidOrig =
      hasValidCurrentPrice &&
      o.price_original != null &&
      Number.isFinite(Number(o.price_original)) &&
      Number(o.price_original) > Number(o.price_current) &&
      Number(o.price_original) <= MAX_VALID_VND_PRICE;
    const verdictCell = resolveExplorerMarkdownVerdictCell({
      offer: o,
      isBait,
      analysis,
      t: params.t,
      tVerdict: params.tVerdict,
      locale,
    });
    return [
      sanitizeOffersMarkdownCell(o.platform.toUpperCase(), locale),
      sanitizeOffersMarkdownCell(o.merchant.name, locale),
      o.merchant.is_official ? 'Yes' : 'No',
      trust == null
        ? params.t('offersTrustBadgeNoData')
        : formatPercent(trust, locale),
      hasValidCurrentPrice
        ? o.currency === 'PCT'
          ? formatListingPrice(
              sanitizeCurrencyPriceValue(Number(o.price_current), o.currency),
              o.currency,
              locale
            )
          : formatPriceVnd(Math.round(Number(o.price_current)), locale)
        : '-',
      hasValidOrig
        ? o.currency === 'PCT'
          ? formatListingPrice(
              sanitizeCurrencyPriceValue(Number(o.price_original), o.currency),
              o.currency,
              locale
            )
          : formatPriceVnd(Math.round(Number(o.price_original)), locale)
        : '-',
      sanitizeOffersMarkdownCell(verdictCell, locale),
    ];
  });

  const radarLine = params.radarSignal
    ? params.t('offersMdRadarPrefix', {
        signal: radarMarkdownCell(params.radarSignal, locale),
      })
    : '';
  const spreadLine = resolvedSpreadAudit
    ? params.t('offersMdSpreadLine', {
        count: resolvedSpreadAudit.platformCount,
        spreadVnd: formatNumber(resolvedSpreadAudit.spreadVnd, locale),
        spreadPct: formatPlainPercent(resolvedSpreadAudit.spreadPct, locale),
        cheapestPlatform: sanitizeOffersMarkdownCell(
          resolvedSpreadAudit.cheapest.platform.toUpperCase(),
          locale
        ),
        cheapestMerchant: sanitizeOffersMarkdownCell(
          resolvedSpreadAudit.cheapest.merchant.name,
          locale
        ),
        priciestPlatform: sanitizeOffersMarkdownCell(
          resolvedSpreadAudit.priciest.platform.toUpperCase(),
          locale
        ),
      })
    : '';

  return [
    `### 🛡️ Rate cross-store price check: ${sanitizeOffersMarkdownCell(params.productName, locale)}`,
    radarLine + spreadLine,
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

function resolveOfferOriginBadgeVariant(
  origin: ProductOrigin
): NonNullable<BadgeProps['variant']> {
  if (origin === 'official_vna') return 'info';
  if (origin === 'imported') return 'warning';
  return 'secondary';
}

function resolveSellerChannelBadgeVariant(
  channel: SellerChannel
): NonNullable<BadgeProps['variant']> {
  if (channel === 'authorized_vat') return 'success';
  if (channel === 'official_mall') return 'success';
  return 'secondary';
}

export default function ProductOffersExplorer({
  productName,
  productSlug,
  offers,
  byOffer,
  radarSignal,
  storeBrandByPlatform,
  initialHighTrustOnly = false,
  initialOfficialVnaOnly = false,
}: ProductOffersExplorerProps) {
  const t = useTranslations('productDetail');
  const tVerdict = useTranslations('priceVerdict');
  const locale = useLocale();
  const [selectedPlatform, setSelectedPlatform] = useState<string>('all');
  const [officialOnly, setOfficialOnly] = useState(false);
  const [officialVnaOnly, setOfficialVnaOnly] = useState(
    initialOfficialVnaOnly
  );
  const [highTrustOnly, setHighTrustOnly] = useState(initialHighTrustOnly);
  const [sortBy, setSortBy] = useState<OfferSortKey>('price_asc');
  const [copiedOffersMd, setCopiedOffersMd] = useState(false);

  const safeOffers = useMemo(
    () => (Array.isArray(offers) ? offers : []),
    [offers]
  );

  const platforms = useMemo(() => {
    const counts = new Map<string, number>();
    for (const o of safeOffers) {
      const p = typeof o.platform === 'string' ? o.platform.toLowerCase() : '';
      if (!p) continue;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [safeOffers]);

  // Bait-price listings far below every other store (DOS/Rate#797): labelled,
  // listed after the plausible offers and left out of the price spread. Judged
  // among the in-stock listings, as the stored min_price is (DOS/Rate#1141).
  const inStockOffers = useMemo(() => {
    const inStock = safeOffers.filter(
      (o) => isOfferCurrent(o) && !isOfferNonNew(o)
    );
    if (inStock.length > 0) return inStock;
    const currentAny = safeOffers.filter((o) => isOfferCurrent(o));
    return currentAny.length > 0 ? currentAny : safeOffers;
  }, [safeOffers]);
  const implausibleOfferIds = useMemo(
    () => implausiblyLowOfferIds(inStockOffers),
    [inStockOffers]
  );

  const priceSpreadAudit = useMemo(
    () => computeOffersPriceSpreadAudit(safeOffers, implausibleOfferIds),
    [safeOffers, implausibleOfferIds]
  );

  const filteredOffers = useMemo(() => {
    const base = safeOffers.filter((o) => {
      const plat =
        typeof o.platform === 'string' ? o.platform.toLowerCase() : '';
      if (selectedPlatform !== 'all' && plat !== selectedPlatform) {
        return false;
      }
      if (officialOnly && !o.merchant.is_official) {
        return false;
      }
      if (officialVnaOnly && detectProductOrigin(o.title) !== 'official_vna') {
        return false;
      }
      if (highTrustOnly && offerRiskTone(o.merchant.risk_score) !== 'good') {
        return false;
      }
      return true;
    });

    return [...base].sort((a, b) => {
      // Sold-out and stale listings keep their last price: listed last
      // (DOS/Rate#1141, #2531). Non-new/already-activated titles are also
      // pushed below current new listings (DOS/Rate#4818).
      const unavailableA = isOfferCurrent(a) ? 0 : 1;
      const unavailableB = isOfferCurrent(b) ? 0 : 1;
      if (unavailableA !== unavailableB) return unavailableA - unavailableB;
      const nonNewA = isOfferNonNew(a) ? 1 : 0;
      const nonNewB = isOfferNonNew(b) ? 1 : 0;
      if (nonNewA !== nonNewB) return nonNewA - nonNewB;
      const implausibleA = isExplorerOfferImplausiblyLow(
        a,
        inStockOffers,
        implausibleOfferIds
      )
        ? 1
        : 0;
      const implausibleB = isExplorerOfferImplausiblyLow(
        b,
        inStockOffers,
        implausibleOfferIds
      )
        ? 1
        : 0;
      if (implausibleA !== implausibleB) return implausibleA - implausibleB;
      const hasPriceA = hasPositiveOfferPrice(a.price_current);
      const hasPriceB = hasPositiveOfferPrice(b.price_current);
      if (hasPriceA !== hasPriceB) return hasPriceA ? -1 : 1;
      const priceDiff = hasPriceA
        ? Number(a.price_current) - Number(b.price_current)
        : 0;
      // A seller with no score sorts after every scored one (DOS/Rate#1484).
      const trustA = offerTrustScore(a.merchant.risk_score) ?? -1;
      const trustB = offerTrustScore(b.merchant.risk_score) ?? -1;
      const discA =
        hasPriceA &&
        a.price_original &&
        a.price_original <= MAX_VALID_VND_PRICE &&
        a.price_original > a.price_current
          ? (a.price_original - a.price_current) / a.price_original
          : 0;
      const discB =
        hasPriceB &&
        b.price_original &&
        b.price_original <= MAX_VALID_VND_PRICE &&
        b.price_original > b.price_current
          ? (b.price_original - b.price_current) / b.price_original
          : 0;

      if (sortBy === 'trust_desc') {
        return trustB - trustA || priceDiff;
      }
      if (sortBy === 'discount_desc') {
        return discB - discA || priceDiff;
      }
      return priceDiff || trustB - trustA;
    });
  }, [
    safeOffers,
    inStockOffers,
    selectedPlatform,
    officialOnly,
    officialVnaOnly,
    highTrustOnly,
    sortBy,
    implausibleOfferIds,
  ]);

  const safeSlugFileToken = sanitizeOffersFileToken(productSlug);

  const handleCopyOffersMarkdown = async () => {
    if (typeof navigator === 'undefined' || filteredOffers.length === 0) return;
    const md = buildOffersMarkdown({
      productName,
      offers: filteredOffers,
      inStockOffers,
      implausibleOfferIds,
      byOffer,
      radarSignal,
      priceSpreadAudit,
      locale,
      t,
      tVerdict,
    });

    try {
      await navigator.clipboard.writeText(md);
      setCopiedOffersMd(true);
      setTimeout(() => setCopiedOffersMd(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadOffersCsv = () => {
    if (typeof document === 'undefined' || filteredOffers.length === 0) return;
    const escapeCsv = escapeCsvCell;
    const headers = [
      'OfferID',
      'Platform',
      'MerchantName',
      'IsOfficialMall',
      'TrustScorePercent',
      'DosafeRiskScore',
      'CombinedRiskScore',
      'ReviewRiskScore',
      'PriceCurrentVND',
      'PriceOriginalVND',
      'PriceVerdict',
      'OfferURL',
      ...(radarSignal ? RADAR_CSV_HEADERS : []),
    ];
    const rows = filteredOffers.map((o) => {
      const trust = offerTrustScore(o.merchant.risk_score);
      const isBait = isExplorerOfferImplausiblyLow(
        o,
        inStockOffers,
        implausibleOfferIds
      );
      const analysis = resolveExplorerOfferDiscountAnalysis(
        o,
        byOffer,
        inStockOffers,
        implausibleOfferIds
      );
      const hasValidCurrentPrice = hasPositiveOfferPrice(o.price_current);
      const hasValidOrig =
        hasValidCurrentPrice &&
        o.price_original != null &&
        Number.isFinite(Number(o.price_original)) &&
        Number(o.price_original) > Number(o.price_current) &&
        Number(o.price_original) <= MAX_VALID_VND_PRICE;
      return [
        o.id,
        o.platform,
        o.merchant.name,
        o.merchant.is_official ? 'true' : 'false',
        trust == null ? '' : String(trust),
        offerRiskScoreCsvCell(o.merchant.dosafe_risk_score),
        offerRiskScoreCsvCell(o.merchant.risk_score),
        hasReviewRiskEvidence(o.merchant.review_risk_breakdown)
          ? offerRiskScoreCsvCell(o.merchant.review_risk_score)
          : '',
        hasValidCurrentPrice ? String(Math.round(Number(o.price_current))) : '',
        hasValidOrig ? String(Math.round(Number(o.price_original))) : '',
        resolveExplorerExportVerdictCode(o, isBait, analysis),
        isSafeExternalOfferUrl(o.url) ? o.url.trim() : '',
        ...(radarSignal ? radarCsvCells(radarSignal) : []),
      ];
    });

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
    a.download = `rate-offers-${safeSlugFileToken}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadOffersJson = () => {
    if (typeof document === 'undefined' || filteredOffers.length === 0) return;
    const payload = {
      source: 'Rate Cross-Platform Offers Explorer',
      productSlug,
      productName,
      exportedAt: new Date().toISOString(),
      offerCount: filteredOffers.length,
      dealRadar: radarSignal ? radarExportFields(radarSignal) : null,
      priceSpreadAudit: priceSpreadAudit
        ? {
            spreadVnd: priceSpreadAudit.spreadVnd,
            spreadPct: priceSpreadAudit.spreadPct,
            cheapestPlatform: priceSpreadAudit.cheapest.platform,
            cheapestMerchantName: priceSpreadAudit.cheapest.merchant.name,
            minPriceVnd: priceSpreadAudit.cheapest.price_current,
            priciestPlatform: priceSpreadAudit.priciest.platform,
            priciestMerchantName: priceSpreadAudit.priciest.merchant.name,
            maxPriceVnd: priceSpreadAudit.priciest.price_current,
          }
        : null,
      offers: filteredOffers.map((o) => {
        const isBait = isExplorerOfferImplausiblyLow(
          o,
          inStockOffers,
          implausibleOfferIds
        );
        const analysis = resolveExplorerOfferDiscountAnalysis(
          o,
          byOffer,
          inStockOffers,
          implausibleOfferIds
        );
        const hasValidCurrentPrice = hasPositiveOfferPrice(o.price_current);
        const hasValidOrig =
          hasValidCurrentPrice &&
          o.price_original != null &&
          Number.isFinite(Number(o.price_original)) &&
          Number(o.price_original) > Number(o.price_current) &&
          Number(o.price_original) <= MAX_VALID_VND_PRICE;
        return {
          id: o.id,
          platform: o.platform,
          merchantName: o.merchant.name,
          isOfficialMall: o.merchant.is_official,
          trustScorePercent: offerTrustScore(o.merchant.risk_score),
          priceCurrentVnd: hasValidCurrentPrice
            ? Math.round(Number(o.price_current))
            : null,
          priceOriginalVnd: hasValidOrig
            ? Math.round(Number(o.price_original))
            : null,
          verdict: resolveExplorerExportVerdictCode(o, isBait, analysis),
          implausiblyLow: isBait,
          url: isSafeExternalOfferUrl(o.url) ? o.url.trim() : '',
        };
      }),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-offers-${safeSlugFileToken}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      {priceSpreadAudit && (
        <Card
          tone="success"
          data-testid="price-spread-audit-banner"
          className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px] p-[12px]"
        >
          {(() => {
            const spreadCurrency = priceSpreadAudit.cheapest.currency;
            const fmtSpreadVal = (val: number) =>
              spreadCurrency === 'PCT'
                ? formatListingPrice(
                    sanitizeCurrencyPriceValue(val, spreadCurrency),
                    spreadCurrency,
                    locale
                  )
                : formatPriceVnd(val, locale);
            return (
              <>
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Badge variant="success" className="bg-surface">
                    {t('offersSpreadBadge', {
                      count: priceSpreadAudit.platformCount,
                    })}
                  </Badge>
                  <strong className="text-[13px] text-fg-primary">
                    {t('offersSpreadSavePrefix')}{' '}
                    <span className="rate-tabular text-ink-success">
                      {fmtSpreadVal(priceSpreadAudit.spreadVnd)} (
                      {formatPercent(priceSpreadAudit.spreadPct, locale)})
                    </span>{' '}
                    {t('offersSpreadBuyAt')}{' '}
                    <span className="uppercase">
                      {priceSpreadAudit.cheapest.platform}
                    </span>{' '}
                    (
                    <ContentText
                      text={priceSpreadAudit.cheapest.merchant.name}
                      locale={locale}
                    />
                    ) {t('offersSpreadInsteadOf')}{' '}
                    <span className="uppercase">
                      {priceSpreadAudit.priciest.platform}
                    </span>
                  </strong>
                </div>
                <div className="rate-tabular text-[13px] text-fg-secondary">
                  {t('offersSpreadLowLabel')}{' '}
                  <strong className="text-ink-success">
                    {fmtSpreadVal(priceSpreadAudit.cheapest.price_current)}
                  </strong>{' '}
                  • {t('offersSpreadHighLabel')}{' '}
                  <strong className="text-ink-danger">
                    {fmtSpreadVal(priceSpreadAudit.priciest.price_current)}
                  </strong>
                </div>
              </>
            );
          })()}
        </Card>
      )}

      {/* Interactive Filter, Sort & Export Toolbar */}
      <Card tone="elevated" className="mb-[12px] p-[12px]">
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <div
            className="flex flex-wrap items-center gap-[4px]"
            role="group"
            aria-label={t('offersColPlatformMerchant')}
          >
            <Button
              type="button"
              variant={selectedPlatform === 'all' ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={selectedPlatform === 'all'}
              onClick={() => setSelectedPlatform('all')}
            >
              {t('offersFilterAll', { count: safeOffers.length })}
            </Button>
            {platforms.map(([plat, count]) => (
              <Button
                key={plat}
                type="button"
                variant={selectedPlatform === plat ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={selectedPlatform === plat}
                onClick={() => setSelectedPlatform(plat)}
                className="min-h-[44px] sm:min-h-9 uppercase"
              >
                {plat} ({count})
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-[8px]">
            <ExportMenu label={t('exportMenu')}>
              {(close) => (
                <>
                  <button
                    type="button"
                    onClick={handleCopyOffersMarkdown}
                    data-testid="copy-offers-md-btn"
                  >
                    {copiedOffersMd ? t('offersCopiedMd') : t('offersCopyMd')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleDownloadOffersCsv();
                      close();
                    }}
                    data-testid="download-offers-csv-btn"
                  >
                    {t('offersExportCsv')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleDownloadOffersJson();
                      close();
                    }}
                    data-testid="download-offers-json-btn"
                  >
                    {t('offersExportJson')}
                  </button>
                </>
              )}
            </ExportMenu>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant={officialOnly ? 'success' : 'outline-success'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={officialOnly}
              onClick={() => setOfficialOnly((v) => !v)}
            >
              {t('offersOfficialOnlyBtn')}
            </Button>
            <Button
              type="button"
              variant={officialVnaOnly ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={officialVnaOnly}
              onClick={() => setOfficialVnaOnly((v) => !v)}
              data-testid="offers-official-vna-filter-btn"
            >
              {t('oVnaBtn')}
            </Button>
            <Button
              type="button"
              variant={highTrustOnly ? 'primary' : 'outline-primary'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={highTrustOnly}
              onClick={() => setHighTrustOnly((v) => !v)}
            >
              {t('offersHighTrustOnlyBtn')}
            </Button>
          </div>

          <div className="flex items-center gap-[8px]">
            <span className="text-[13px] text-fg-secondary">
              {t('offersSortLabel')}
            </span>
            <Select
              size="sm"
              className="min-h-[44px] sm:min-h-9 w-auto"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as OfferSortKey)}
              aria-label={t('offersSortAria')}
            >
              <option value="price_asc">{t('offersSortPriceAsc')}</option>
              <option value="trust_desc">{t('offersSortTrustDesc')}</option>
              <option value="discount_desc">
                {t('offersSortDiscountDesc')}
              </option>
            </Select>
          </div>
        </div>
      </Card>

      <div role="status" aria-live="polite" className="sr-only">
        {filteredOffers.length === 0
          ? t('offersEmptyFilterText')
          : `${t('offersTitle', { count: filteredOffers.length })}${
              sortBy === 'trust_desc'
                ? ` - ${t('offersSortTrustDesc')}`
                : sortBy === 'discount_desc'
                  ? ` - ${t('offersSortDiscountDesc')}`
                  : ''
            }`}
      </div>

      {filteredOffers.length === 0 ? (
        <Card className="p-[16px] text-center">
          <p className="mb-[8px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('offersEmptyFilterText')}
          </p>
          <Button
            type="button"
            variant="outline-primary"
            size="sm"
            className="min-h-[44px] sm:min-h-9"
            onClick={() => {
              setSelectedPlatform('all');
              setOfficialOnly(false);
              setOfficialVnaOnly(false);
              setHighTrustOnly(false);
            }}
          >
            {t('offersResetFiltersBtn')}
          </Button>
        </Card>
      ) : (
        <div
          data-slot="table-container"
          role="region"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable table region requires keyboard focusability
          tabIndex={0}
          aria-label={t('offersTitle', { count: filteredOffers.length })}
          className={cn(
            scrollStyles.scrollFadeX,
            'overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
          )}
        >
          <table className={styles.tbl}>
            <caption className="sr-only">
              {t('offersTitle', { count: filteredOffers.length })}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="w-[25%]">
                  {t('offersColPlatformMerchant')}
                </th>
                <th scope="col">{t('offersColListingTitle')}</th>
                <th scope="col">{t('offersColTrustScore')}</th>
                <th scope="col">{t('offersColRecordedPrice')}</th>
                <th scope="col" className="text-right">
                  {t('offersColAuditSource')}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredOffers.map((offer) => {
                const hasValidCurrentPrice = hasPositiveOfferPrice(
                  offer.price_current
                );
                const price = hasValidCurrentPrice
                  ? offer.currency === 'PCT'
                    ? formatListingPrice(
                        sanitizeCurrencyPriceValue(
                          Number(offer.price_current),
                          offer.currency
                        ),
                        offer.currency,
                        locale
                      )
                    : formatPriceVnd(
                        Math.round(Number(offer.price_current)),
                        locale
                      )
                  : '-';
                const origPrice =
                  hasValidCurrentPrice &&
                  offer.price_original != null &&
                  Number.isFinite(Number(offer.price_original)) &&
                  Number(offer.price_original) > Number(offer.price_current) &&
                  Number(offer.price_original) <= MAX_VALID_VND_PRICE
                    ? offer.currency === 'PCT'
                      ? formatListingPrice(
                          sanitizeCurrencyPriceValue(
                            Number(offer.price_original),
                            offer.currency
                          ),
                          offer.currency,
                          locale
                        )
                      : formatPriceVnd(
                          Math.round(Number(offer.price_original)),
                          locale
                        )
                    : null;
                const trustScore = offerTrustScore(offer.merchant.risk_score);
                const safeOfferUrl = isSafeExternalOfferUrl(offer.url)
                  ? offer.url.trim()
                  : null;
                const trustBadgeVariant = offerTrustBadgeVariant(
                  offer.merchant.risk_score
                );
                const trustBadgeText =
                  trustScore == null
                    ? t('offersTrustBadgeNoData')
                    : t('offersTrustBadge', { score: trustScore });

                const origin = detectProductOrigin(offer.title);
                const sellerChannel = classifySellerChannel({
                  platform: offer.platform,
                  isOfficial: offer.merchant.is_official,
                  merchantName: offer.merchant.name,
                  title: offer.title,
                });
                const originBadgeLabel =
                  origin === 'official_vna'
                    ? t('oVna')
                    : origin === 'imported'
                      ? t('oImp')
                      : t('oUnk');
                const channelBadgeLabel =
                  sellerChannel === 'authorized_vat'
                    ? t('oVat')
                    : sellerChannel === 'official_mall'
                      ? t('offersOfficialMallBadge')
                      : t('oShop');

                const isBait = isExplorerOfferImplausiblyLow(
                  offer,
                  inStockOffers,
                  implausibleOfferIds
                );
                const discountAnalysis = resolveExplorerOfferDiscountAnalysis(
                  offer,
                  byOffer,
                  inStockOffers,
                  implausibleOfferIds
                );
                const discountBadgeVariant: NonNullable<BadgeProps['variant']> =
                  discountAnalysis?.verdict === 'fake_discount'
                    ? 'danger'
                    : discountAnalysis?.verdict === 'suspicious_discount'
                      ? 'warning'
                      : discountAnalysis?.verdict === 'genuine_deal'
                        ? 'success'
                        : 'secondary';
                const discountIconName: ProductUiIconName =
                  discountAnalysis?.verdict === 'fake_discount'
                    ? 'exclamationOctagon'
                    : discountAnalysis?.verdict === 'suspicious_discount'
                      ? 'exclamationTriangle'
                      : discountAnalysis?.verdict === 'genuine_deal'
                        ? 'checkCircle'
                        : 'barChart';

                const brandTile =
                  storeBrandByPlatform &&
                  offer.platform &&
                  Object.hasOwn(storeBrandByPlatform, offer.platform)
                    ? storeBrandByPlatform[offer.platform]
                    : null;

                return (
                  <tr key={offer.id}>
                    <td
                      data-label={t('offersColPlatformMerchant')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className={styles.m}>
                        {brandTile && (
                          <span
                            aria-hidden="true"
                            data-store-brand={brandTile.key}
                            className={`${styles.sl} ${brandTile.badgeClass}`}
                          >
                            {brandTile.monogram}
                          </span>
                        )}
                        <div>
                          <div className="font-semibold">
                            {offer.merchant.id ? (
                              <IntentLink
                                href={`/merchants/${offer.merchant.id}`}
                                data-slot="link"
                                className={
                                  styles.lnk
                                    ? `rate-tap-link ${styles.lnk}`
                                    : 'rate-tap-link'
                                }
                              >
                                <ContentText
                                  text={offer.merchant.name}
                                  locale={locale}
                                />
                              </IntentLink>
                            ) : (
                              <ContentText
                                text={offer.merchant.name}
                                locale={locale}
                              />
                            )}
                          </div>
                          <div className={styles.badges}>
                            <Badge
                              variant={resolveOfferOriginBadgeVariant(origin)}
                              data-testid="offer-origin-badge"
                              data-origin={origin}
                            >
                              {originBadgeLabel}
                            </Badge>
                            <Badge
                              variant={resolveSellerChannelBadgeVariant(
                                sellerChannel
                              )}
                              data-testid="offer-channel-pill"
                              data-channel={sellerChannel}
                            >
                              {channelBadgeLabel}
                            </Badge>
                            {isBait && (
                              <Badge
                                variant="danger"
                                data-testid="offer-implausibly-low"
                                title={t('offersImplausiblyLowTitle')}
                              >
                                {t('offersImplausiblyLowBadge')}
                              </Badge>
                            )}
                            {isOfferUnavailable(offer) && (
                              <Badge
                                variant="secondary"
                                data-testid="offer-unavailable"
                                title={t('offersUnavailableTitle')}
                              >
                                {offer.availability === 'discontinued'
                                  ? t('offersDiscontinuedBadge')
                                  : t('offersUnavailableBadge')}
                              </Badge>
                            )}
                            {isOfferStale(offer) && (
                              <Badge
                                variant="secondary"
                                data-testid="offer-stale"
                                title={t('offersStaleTitle', {
                                  date: formatDate(
                                    offer.observed_at!,
                                    locale,
                                    OBSERVED_ON_FORMAT
                                  ),
                                })}
                              >
                                {t('offersStaleBadge')}
                              </Badge>
                            )}
                          </div>
                          {isOfferStale(offer) && (
                            <div
                              className="mt-1.5 text-xs text-fg-secondary"
                              data-testid="offer-observed-on"
                            >
                              <time dateTime={offer.observed_at!}>
                                {t('offersStaleObservedOn', {
                                  date: formatDate(
                                    offer.observed_at!,
                                    locale,
                                    OBSERVED_ON_FORMAT
                                  ),
                                })}
                              </time>
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td
                      data-label={t('offersColListingTitle')}
                      className="overflow-hidden break-words text-fg-secondary lg:max-w-[280px] lg:overflow-visible"
                      lang={contentLang(
                        listingTitle(offer.title, locale),
                        locale
                      )}
                    >
                      {listingTitle(offer.title, locale)}
                    </td>
                    <td
                      data-label={t('offersColTrustScore')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className={styles.trust}>
                        <div className="flex flex-wrap items-center gap-[6px]">
                          {trustScore != null && (
                            <StarRating
                              variant="single"
                              value={trustScore / 20}
                              size="sm"
                              testId="offer-seller-star"
                            />
                          )}
                          {offer.merchant.id ? (
                            <Badge variant={trustBadgeVariant} asChild>
                              <IntentLink
                                href={`/merchants/${offer.merchant.id}`}
                                title={t('offersMerchantTrustTitle')}
                              >
                                {trustBadgeText} ↗
                              </IntentLink>
                            </Badge>
                          ) : (
                            <Badge variant={trustBadgeVariant}>
                              {trustBadgeText}
                            </Badge>
                          )}
                          {offer.merchant.bait_price_warning === true && (
                            <Badge
                              variant="warning"
                              data-testid="offer-bait-price-warning"
                            >
                              {t('offersBaitWarningTag')}
                            </Badge>
                          )}
                          {offer.merchant.id && (
                            <Badge variant="secondary" asChild>
                              <IntentLink
                                href={`/merchants/${encodeURIComponent(offer.merchant.id)}?report_bait=1&product=${encodeURIComponent(offer.id)}${hasPositiveOfferPrice(offer.price_current) ? `&price=${Math.round(Number(offer.price_current))}` : ''}#mer-reviews`}
                                data-testid="offer-report-bait-btn"
                              >
                                {t('offersReportBaitBtn')}
                              </IntentLink>
                            </Badge>
                          )}
                        </div>
                        <div className="text-fg-secondary">
                          {/* Every label from the catalogue (DOS/Rate#1269, #4817). */}
                          {t('offersScamRiskLabel')}:{' '}
                          {offer.merchant.dosafe_risk_score != null
                            ? `${formatOfferRiskScore100(
                                offer.merchant.dosafe_risk_score
                              )}/100`
                            : t('offersDosafeNoData')}
                          {(() => {
                            const pricingRisk = resolveMerchantPricingRisk(
                              offer.merchant
                            );
                            if (pricingRisk == null) return null;
                            const pricingReason =
                              formatMerchantPricingRiskSummaryText(
                                pricingRisk,
                                locale
                              );
                            return (
                              <>
                                {' | '}
                                {t('offersPricingRiskLabel')}:{' '}
                                {formatOfferRiskScore100(pricingRisk.score)}
                                /100
                                {pricingReason ? ` (${pricingReason})` : ''}
                              </>
                            );
                          })()}
                          {' | '}
                          {t('offersCombinedRiskLabel')}:{' '}
                          {offer.merchant.risk_score != null
                            ? `${formatOfferRiskScore100(offer.merchant.risk_score)}/100`
                            : t('offersDosafeNoData')}
                          {' | '}
                          {t('offersReviewRiskLabel')}:{' '}
                          {/* No analysed reviews: no number (#1258). */}
                          {hasReviewRiskEvidence(
                            offer.merchant.review_risk_breakdown
                          )
                            ? `${formatOfferRiskScore100(
                                offer.merchant.review_risk_score
                              )}/100`
                            : t('offersReviewRiskNoData')}
                        </div>
                      </div>
                    </td>
                    <td
                      data-label={t('offersColRecordedPrice')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className="rate-tabular whitespace-nowrap font-bold">
                        {price}
                      </div>
                      {origPrice && (
                        <div className="rate-tabular whitespace-nowrap text-fg-secondary line-through">
                          {origPrice}
                        </div>
                      )}
                      {discountAnalysis && (
                        <div className="mt-[4px]">
                          <Badge
                            variant={discountBadgeVariant}
                            className="whitespace-nowrap"
                            asChild
                          >
                            <a
                              href="#price-history-section"
                              title={
                                discountVerdictCopy(
                                  tVerdict,
                                  discountAnalysis,
                                  locale
                                ).explanation
                              }
                            >
                              <ProductUiIcon
                                name={discountIconName}
                                aria-hidden="true"
                              />
                              {
                                discountVerdictCopy(
                                  tVerdict,
                                  discountAnalysis,
                                  locale
                                ).label
                              }
                            </a>
                          </Badge>
                        </div>
                      )}
                    </td>
                    <td
                      data-label={t('offersColAuditSource')}
                      className="overflow-hidden text-right lg:overflow-visible"
                    >
                      {safeOfferUrl && (
                        <div className={styles.acts}>
                          <Button variant="outline-primary" size="sm" asChild>
                            <IntentLink
                              href={buildExplorerInspectHref(
                                safeOfferUrl,
                                offer.price_current
                              )}
                              title={t('offersInspectBtnTitle')}
                            >
                              {t('offersInspectBtn')}
                            </IntentLink>
                          </Button>
                          <Button variant="outline" size="sm" asChild>
                            {(() => {
                              const outbound = buildAffiliateOutboundLink(
                                safeOfferUrl,
                                { placement: 'product_offers' }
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
                                >
                                  {t('offersSourceLinkBtn')}
                                </a>
                              );
                            })()}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
