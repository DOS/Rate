'use client';

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import ContentText from '@/components/elementary/ContentText';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { contentLang } from '@/lib/content-lang';
import {
  ProductUiIcon,
  type ProductUiIconName,
} from '@/components/product/ProductUiIcon';
import {
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  resolveOmnibusReferenceAnchorMs,
  sanitizeOmnibusPriceVnd,
  type OmnibusPriceAuditResult,
  type OmnibusReferenceOfferInput,
  type OmnibusVerdictTranslator,
} from '@/lib/omnibus-price-audit';
import {
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  isOfferUnavailable,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import {
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import type {
  DiscountVerdictType,
  MasterProductPriceHistorySummary,
  OfferAvailability,
  OfferDiscountAnalysis,
  PriceHistoryPoint,
} from '@/lib/rate-domain';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import {
  discountVerdictCopy,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';

interface PriceHistorySectionProps {
  productName: string;
  categorySlug?: string;
  currency?: string | null;
  history: MasterProductPriceHistorySummary;
  radarSignal?: RadarSignal | null;
  offers?: readonly OmnibusReferenceOfferInput[] | null;
}

type TimeRangeKey = '30d' | '90d' | 'all';

const SERIES_COLORS = [
  '#dc2626',
  '#2563eb',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#0891b2',
];

function getVerdictBadgeStyle(verdict: DiscountVerdictType): {
  variant: NonNullable<BadgeProps['variant']>;
  iconName: ProductUiIconName;
} {
  switch (verdict) {
    case 'fake_discount':
      return {
        variant: 'danger',
        iconName: 'exclamationOctagon',
      };
    case 'suspicious_discount':
      return {
        variant: 'warning',
        iconName: 'exclamationTriangle',
      };
    case 'genuine_deal':
      return {
        variant: 'success',
        iconName: 'checkCircle',
      };
    default:
      return {
        variant: 'secondary',
        iconName: 'barChart',
      };
  }
}

const STABLE_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'normal_price',
  'normal',
  'stable',
  'insufficient_data',
  '',
]);

const FAKE_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'fake_discount',
  'inflated',
]);

const DEAL_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'genuine_deal',
  'real_deal',
  'historic_low',
]);

export function isStableMerchantVerdict(
  verdict: string | null | undefined
): boolean {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  return STABLE_MERCHANT_VERDICTS.has(normalized);
}

export function isNotableMerchantVerdict(
  verdict: string | null | undefined
): boolean {
  return !isStableMerchantVerdict(verdict);
}

function normalizeDiscountVerdict(
  verdict: string | null | undefined
): DiscountVerdictType {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  if (FAKE_MERCHANT_VERDICTS.has(normalized)) return 'fake_discount';
  if (normalized === 'suspicious_discount') return 'suspicious_discount';
  if (DEAL_MERCHANT_VERDICTS.has(normalized)) return 'genuine_deal';
  return 'normal_price';
}

function getMerchantVerdictPriority(
  verdict: string | null | undefined
): number {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  if (FAKE_MERCHANT_VERDICTS.has(normalized)) return 0;
  if (normalized === 'suspicious_discount') return 1;
  if (DEAL_MERCHANT_VERDICTS.has(normalized)) return 2;
  if (!STABLE_MERCHANT_VERDICTS.has(normalized)) return 3;
  return 4;
}

function normalizedFinitePositivePrice(price: unknown): number {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return Number.POSITIVE_INFINITY;
  }
  return num;
}

function normalizedMerchantAuditStoreKey(oa: OfferDiscountAnalysis): string {
  const platform =
    typeof oa.platform === 'string' ? oa.platform.trim().toLowerCase() : '';
  const merchant =
    typeof oa.merchant_name === 'string'
      ? oa.merchant_name.trim().toLowerCase().replace(/\s+/g, ' ')
      : '';
  if (!platform && !merchant) {
    return `id::${String(oa.product_id ?? '')}`;
  }
  return `${platform}::${merchant}`;
}

function compareMerchantOfferAnalyses(
  a: OfferDiscountAnalysis,
  b: OfferDiscountAnalysis
): number {
  const prioDiff =
    getMerchantVerdictPriority(a.verdict) -
    getMerchantVerdictPriority(b.verdict);
  if (prioDiff !== 0) return prioDiff;

  const priceA = normalizedFinitePositivePrice(a.price_current);
  const priceB = normalizedFinitePositivePrice(b.price_current);
  if (priceA !== priceB) return priceA < priceB ? -1 : 1;

  const obsA = Number.isFinite(Number(a.observation_count))
    ? Number(a.observation_count)
    : 0;
  const obsB = Number.isFinite(Number(b.observation_count))
    ? Number(b.observation_count)
    : 0;
  if (obsB !== obsA) return obsB - obsA;

  return String(a.product_id ?? '').localeCompare(String(b.product_id ?? ''));
}

export function deduplicateMerchantOfferAnalyses(
  analyses: readonly OfferDiscountAnalysis[]
): OfferDiscountAnalysis[] {
  const byStore = new Map<string, OfferDiscountAnalysis>();
  for (const oa of analyses) {
    if (!oa || typeof oa !== 'object') continue;
    const key = normalizedMerchantAuditStoreKey(oa);
    const existing = byStore.get(key);
    if (!existing || compareMerchantOfferAnalyses(oa, existing) < 0) {
      byStore.set(key, oa);
    }
  }
  return Array.from(byStore.values()).sort(compareMerchantOfferAnalyses);
}

export function hasNotableMerchantAuditVerdict(
  analyses: readonly OfferDiscountAnalysis[]
): boolean {
  return analyses.some((oa) => isNotableMerchantVerdict(oa.verdict));
}

export function formatMerchantHistoricalRange(params: {
  minPrice: unknown;
  maxPrice: unknown;
  medianPrice?: unknown;
  currency?: string | null;
  locale?: string | null;
  categorySlug?: string | null;
}): string {
  const { minPrice, maxPrice, medianPrice, currency, locale, categorySlug } =
    params;
  const resolvedCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency,
  });
  const toValidPrice = (raw: unknown): number | null => {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
      return null;
    }
    const sanitized = sanitizeCurrencyPriceValue(num, resolvedCurrency);
    return sanitized > 0 ? sanitized : null;
  };
  const fmt = (val: number) =>
    formatPriceHistoryVnd(val, locale, resolvedCurrency, categorySlug);

  const min = toValidPrice(minPrice);
  const max = toValidPrice(maxPrice);

  if (min != null && max != null) {
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    const lowText = fmt(low);
    const highText = fmt(high);
    if (low === high || lowText === highText) {
      return lowText;
    }
    return `${lowText} - ${highText}`;
  }
  if (min != null) return fmt(min);
  if (max != null) return fmt(max);
  const median = toValidPrice(medianPrice);
  if (median != null) return fmt(median);
  return '-';
}

const PRICE_HISTORY_CONTROL_CHARS_RE = /\p{Cc}+/gu;

export function formatPriceHistoryVnd(
  price: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return '-';
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  if (normalized <= 0) return '-';
  return currency || categorySlug
    ? formatListingPrice(normalized, currency ?? 'VND', locale, {
        categorySlug,
      })
    : formatPriceVnd(normalized, locale);
}

export function formatCompactPriceHistoryVnd(
  price: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const isPct = normalizePriceCurrency(currency) === 'PCT';
  const num = Number(price);
  if (!Number.isFinite(num) || num < 0 || num > MAX_VALID_VND_PRICE) {
    return isPct ? formatPercent(0, locale) : '0';
  }
  if (num === 0) {
    return isPct ? formatPercent(0, locale) : '0';
  }
  if (isPct) {
    const pct = sanitizeCurrencyPriceValue(num, 'PCT');
    return formatPercent(pct, locale);
  }
  const rounded = Math.round(num);
  if (rounded >= 1_000_000) {
    const tr = rounded / 1_000_000;
    return `${formatDecimal(tr, locale, tr % 1 === 0 ? 0 : 1)}tr`;
  }
  if (rounded >= 1_000) {
    return `${Math.round(rounded / 1_000)}k`;
  }
  return `${rounded}`;
}

export function computePriceHistoryChartYBounds(
  values: readonly number[],
  currency?: string | null
): { minY: number; maxY: number; yRange: number } {
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  if (normalizePriceCurrency(currency) === 'PCT') {
    const span = Math.max(rawMax - rawMin, rawMin * 0.08, 0.2);
    const step =
      span <= 0.4
        ? 0.05
        : span <= 1
          ? 0.1
          : span <= 2.5
            ? 0.25
            : span <= 5
              ? 0.5
              : 1;
    const roundPct = (v: number) => Math.round(v * 100) / 100;
    const minY = roundPct(
      Math.max(0, Math.floor((rawMin - span * 0.15) / step) * step)
    );
    let maxY = roundPct(Math.ceil((rawMax + span * 0.15) / step) * step);
    if (maxY <= minY) {
      maxY = roundPct(minY + step);
    }
    return { minY, maxY, yRange: roundPct(Math.max(maxY - minY, 0.01)) };
  }
  const span = Math.max(rawMax - rawMin, rawMin * 0.08, 500_000);
  const minY = Math.max(
    0,
    Math.floor((rawMin - span * 0.15) / 100_000) * 100_000
  );
  const maxY = Math.ceil((rawMax + span * 0.15) / 100_000) * 100_000;
  return { minY, maxY, yRange: Math.max(maxY - minY, 1) };
}

export function sanitizePriceHistoryCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

export function sanitizePriceHistoryMarkdownCell(
  value: unknown,
  fallback = '-',
  locale?: string | null
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = collapseWhitespace(
    value.replace(PRICE_HISTORY_CONTROL_CHARS_RE, ' ').replace(/\|/g, '-'),
    locale
  )
    .trim()
    .slice(0, 160);
  return cleaned || fallback;
}

type PriceHistoryMarkdownKey =
  | 'priceHistoryMdHeading'
  | 'priceHistoryMdCurrentLowest'
  | 'priceHistoryMdAllTimeLowest'
  | 'priceHistoryMdFakeAlerts'
  | 'priceHistoryMdGenuineDeals'
  | 'priceHistoryMdPriceSignal'
  | 'priceHistoryMdColMerchant'
  | 'priceHistoryMdColPlatform'
  | 'priceHistoryMdColCurrentPrice'
  | 'priceHistoryMdColOriginalPrice'
  | 'priceHistoryMdColMedian90d'
  | 'priceHistoryMdColLow90d'
  | 'priceHistoryMdColVerdict';

export type PriceHistoryMarkdownTranslator = (
  key: PriceHistoryMarkdownKey,
  values?: Record<string, string | number>
) => string;

const FALLBACK_PRICE_HISTORY_MD_COPY: Record<
  'vi' | 'en' | 'cs',
  Record<PriceHistoryMarkdownKey, string>
> = {
  vi: {
    priceHistoryMdHeading:
      '### 📈 Lịch sử giá và kiểm tra giảm giá ảo trên Rate.vn: {name}',
    priceHistoryMdCurrentLowest: 'Giá thấp nhất hiện tại',
    priceHistoryMdAllTimeLowest: 'Giá thấp nhất từng ghi nhận',
    priceHistoryMdFakeAlerts: 'Cảnh báo giảm giá ảo',
    priceHistoryMdGenuineDeals: 'Giá tốt thật',
    priceHistoryMdPriceSignal: 'Tín hiệu giá',
    priceHistoryMdColMerchant: 'Gian hàng',
    priceHistoryMdColPlatform: 'Sàn',
    priceHistoryMdColCurrentPrice: 'Giá hiện tại (VND)',
    priceHistoryMdColOriginalPrice: 'Giá gốc (VND)',
    priceHistoryMdColMedian90d: 'Trung vị 90 ngày (VND)',
    priceHistoryMdColLow90d: 'Thấp nhất 90 ngày (VND)',
    priceHistoryMdColVerdict: 'Kết luận giá',
  },
  en: {
    priceHistoryMdHeading:
      '### 📈 Rate.vn price history and fake-sale check: {name}',
    priceHistoryMdCurrentLowest: 'Current lowest price',
    priceHistoryMdAllTimeLowest: 'Lowest price recorded',
    priceHistoryMdFakeAlerts: 'Fake-sale warnings',
    priceHistoryMdGenuineDeals: 'Genuine deals',
    priceHistoryMdPriceSignal: 'Price signal',
    priceHistoryMdColMerchant: 'Merchant',
    priceHistoryMdColPlatform: 'Platform',
    priceHistoryMdColCurrentPrice: 'Current price (VND)',
    priceHistoryMdColOriginalPrice: 'Original price (VND)',
    priceHistoryMdColMedian90d: '90d median (VND)',
    priceHistoryMdColLow90d: '90d low (VND)',
    priceHistoryMdColVerdict: 'Price verdict',
  },
  cs: {
    priceHistoryMdHeading:
      '### 📈 Historie cen a kontrola falešných slev na Rate.vn: {name}',
    priceHistoryMdCurrentLowest: 'Aktuální nejnižší cena',
    priceHistoryMdAllTimeLowest: 'Nejnižší zaznamenaná cena',
    priceHistoryMdFakeAlerts: 'Upozornění na falešné slevy',
    priceHistoryMdGenuineDeals: 'Skutečné slevy',
    priceHistoryMdPriceSignal: 'Cenový signál',
    priceHistoryMdColMerchant: 'Obchod',
    priceHistoryMdColPlatform: 'Platforma',
    priceHistoryMdColCurrentPrice: 'Aktuální cena (VND)',
    priceHistoryMdColOriginalPrice: 'Původní cena (VND)',
    priceHistoryMdColMedian90d: '90d medián (VND)',
    priceHistoryMdColLow90d: '90d minimum (VND)',
    priceHistoryMdColVerdict: 'Verdikt ceny',
  },
};

function defaultPriceHistoryMarkdownTranslator(
  locale?: string | null
): PriceHistoryMarkdownTranslator {
  const dict = FALLBACK_PRICE_HISTORY_MD_COPY[toFormatLocale(locale)];
  return (key, values) => {
    const template = dict[key];
    if (!values) return template;
    return template.replace(/\{(\w+)\}/g, (_, name: string) =>
      name in values ? String(values[name]) : ''
    );
  };
}

export function formatPriceHistoryPriceHeader(
  label: string,
  currency: 'VND' | 'PCT'
): string {
  return currency === 'PCT'
    ? label.replace(/(?<!\s)\s*\(VND\)$/i, ' (%)')
    : label;
}

export function buildPriceHistoryMarkdown(params: {
  productName: string;
  currency?: string | null;
  categorySlug?: string | null;
  history: MasterProductPriceHistorySummary;
  offerAnalyses: readonly OfferDiscountAnalysis[];
  radarSignal?: RadarSignal | null;
  t?: PriceHistoryMarkdownTranslator;
  tVerdict: VerdictTranslator;
  locale: string;
}): string {
  const {
    productName,
    currency,
    categorySlug,
    history,
    offerAnalyses,
    radarSignal,
    tVerdict,
    locale,
  } = params;
  const resolvedCur = resolveListingPriceCurrency({
    categorySlug,
    currency: currency ?? history.points?.[0]?.currency,
  });
  const fmtPrice = (val: unknown, loc?: string | null) =>
    formatPriceHistoryVnd(val, loc, resolvedCur, categorySlug);
  const tr = params.t ?? defaultPriceHistoryMarkdownTranslator(locale);
  const fmtPriceCol = (key: PriceHistoryMarkdownKey) => {
    const label = sanitizePriceHistoryMarkdownCell(tr(key), '-', locale);
    return formatPriceHistoryPriceHeader(label, resolvedCur);
  };
  const headers = [
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColMerchant'),
      '-',
      locale
    ),
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColPlatform'),
      '-',
      locale
    ),
    fmtPriceCol('priceHistoryMdColCurrentPrice'),
    fmtPriceCol('priceHistoryMdColOriginalPrice'),
    fmtPriceCol('priceHistoryMdColMedian90d'),
    fmtPriceCol('priceHistoryMdColLow90d'),
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColVerdict'),
      '-',
      locale
    ),
  ];
  const sep = headers.map(() => '---');
  const safeFakeCount = sanitizePriceHistoryCount(history.fakeDiscountCount);
  const safeGenuineCount = sanitizePriceHistoryCount(history.genuineDealCount);
  const rows = offerAnalyses.map((oa) => [
    sanitizePriceHistoryMarkdownCell(oa.merchant_name, '-', locale),
    sanitizePriceHistoryMarkdownCell(oa.platform, '-', locale).toUpperCase(),
    fmtPrice(oa.price_current, locale),
    fmtPrice(oa.price_original, locale),
    fmtPrice(oa.historical_median_price, locale),
    fmtPrice(oa.historical_min_price, locale),
    sanitizePriceHistoryMarkdownCell(
      discountVerdictCopy(tVerdict, oa, locale).label,
      '-',
      locale
    ),
  ]);
  return [
    tr('priceHistoryMdHeading', {
      name: sanitizePriceHistoryMarkdownCell(productName, '-', locale),
    }),
    `- **${tr('priceHistoryMdCurrentLowest')}**: ${fmtPrice(history.currentMinPrice, locale)}`,
    `- **${tr('priceHistoryMdAllTimeLowest')}**: ${fmtPrice(history.lowestEverPrice, locale)}`,
    `- **${tr('priceHistoryMdFakeAlerts')}**: ${formatNumber(safeFakeCount, locale)} | **${tr('priceHistoryMdGenuineDeals')}**: ${formatNumber(safeGenuineCount, locale)}`,
    ...(radarSignal
      ? [
          `- **${tr('priceHistoryMdPriceSignal')}**: ${radarMarkdownCell(radarSignal, locale)}`,
        ]
      : []),
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

function formatDateShort(locale: string, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatDate(d, locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  });
}

export default function PriceHistorySection({
  productName,
  categorySlug,
  currency,
  history,
  radarSignal,
  offers,
}: PriceHistorySectionProps) {
  const t = useTranslations('productDetail');
  const tVerdict = useTranslations('priceVerdict');
  const locale = useLocale();
  const firstOfferCurrency = Array.isArray(offers)
    ? offers.find(
        (
          off
        ): off is OmnibusReferenceOfferInput & { currency?: string | null } =>
          Boolean(off && typeof off === 'object') &&
          typeof (off as { currency?: unknown }).currency === 'string'
      )?.currency
    : undefined;
  const firstPointCurrency = Array.isArray(history?.points)
    ? history.points.find(
        (pt) =>
          Boolean(pt && typeof pt === 'object') &&
          typeof pt.currency === 'string'
      )?.currency
    : undefined;
  const sectionCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency: currency ?? firstOfferCurrency ?? firstPointCurrency,
  });
  const formatVnd = (p: unknown, loc?: string | null) =>
    formatPriceHistoryVnd(p, loc, sectionCurrency, categorySlug);
  const formatCompactVnd = (p: unknown, loc?: string | null) =>
    formatCompactPriceHistoryVnd(p, loc, sectionCurrency);
  const storeFilterLabelId = useId();
  const auditHeadingId = useId();
  const [selectedProductId, setSelectedProductId] = useState<string>('ALL');
  const [timeRange, setTimeRange] = useState<TimeRangeKey>('all');
  const [activePointIndex, setActivePointIndex] = useState<number | null>(null);

  const offerAnalyses = useMemo<OfferDiscountAnalysis[]>(
    () => Object.values(history.byOffer),
    [history.byOffer]
  );

  const deduplicatedMerchantOffers = useMemo<OfferDiscountAnalysis[]>(
    () => deduplicateMerchantOfferAnalyses(offerAnalyses),
    [offerAnalyses]
  );

  const hasNotableVerdict = useMemo<boolean>(
    () => hasNotableMerchantAuditVerdict(deduplicatedMerchantOffers),
    [deduplicatedMerchantOffers]
  );

  const auditSummaryCounts = useMemo(() => {
    let fakeCount = 0;
    let suspiciousCount = 0;
    let dealCount = 0;
    for (const oa of deduplicatedMerchantOffers) {
      const norm =
        typeof oa.verdict === 'string' ? oa.verdict.trim().toLowerCase() : '';
      if (FAKE_MERCHANT_VERDICTS.has(norm)) fakeCount += 1;
      else if (norm === 'suspicious_discount') suspiciousCount += 1;
      else if (DEAL_MERCHANT_VERDICTS.has(norm)) dealCount += 1;
    }
    return { fakeCount, suspiciousCount, dealCount };
  }, [deduplicatedMerchantOffers]);

  const [isAuditOpen, setIsAuditOpen] = useState<boolean>(hasNotableVerdict);
  const [prevAuditKey, setPrevAuditKey] = useState<{
    byOffer: MasterProductPriceHistorySummary['byOffer'];
    hasNotableVerdict: boolean;
  }>({
    byOffer: history.byOffer,
    hasNotableVerdict,
  });
  if (
    prevAuditKey.byOffer !== history.byOffer ||
    prevAuditKey.hasNotableVerdict !== hasNotableVerdict
  ) {
    setPrevAuditKey({ byOffer: history.byOffer, hasNotableVerdict });
    setIsAuditOpen(hasNotableVerdict);
  }

  // Filter history.points once to valid positive prices and parseable timestamps
  const validPoints = useMemo<PriceHistoryPoint[]>(() => {
    return history.points.filter((pt) => {
      const price = Number(pt.price);
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        price > MAX_VALID_VND_PRICE
      ) {
        return false;
      }
      const ms = new Date(pt.recorded_at).getTime();
      return Number.isFinite(ms) && ms > 0;
    });
  }, [history.points]);

  // Reference anchor timestamp = latest observation in dataset (deterministic for SSR/Client)
  const latestTimestampMs = useMemo(() => {
    if (validPoints.length === 0) return 0;
    let maxMs = 0;
    for (const pt of validPoints) {
      const ms = new Date(pt.recorded_at).getTime();
      if (ms > maxMs) maxMs = ms;
    }
    return maxMs;
  }, [validPoints]);

  const filteredPoints = useMemo<PriceHistoryPoint[]>(() => {
    let pts = validPoints;
    if (selectedProductId !== 'ALL') {
      pts = pts.filter((p) => p.product_id === selectedProductId);
    }
    if (timeRange !== 'all' && latestTimestampMs > 0) {
      const days = timeRange === '30d' ? 30 : 90;
      const cutoff = latestTimestampMs - days * 24 * 60 * 60 * 1000;
      const withinRange = pts.filter(
        (p) => new Date(p.recorded_at).getTime() >= cutoff
      );
      if (withinRange.length > 0) {
        pts = withinRange;
      }
    }
    return pts;
  }, [validPoints, selectedProductId, timeRange, latestTimestampMs]);

  // Axis labels are sized in viewBox units; scale them so they render at 13px
  // (the text floor) whatever width the chart is drawn at.
  // A callback ref re-attaches the observer whenever the SVG remounts (it is
  // unmounted while the selected offer has no points).
  const [labelUnits, setLabelUnits] = useState(13);
  const chartObserver = useRef<ResizeObserver | null>(null);
  const chartRef = useCallback((el: SVGSVGElement | null) => {
    chartObserver.current?.disconnect();
    chartObserver.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const scale = Math.min(rect.width / 820, rect.height / 280);
      setLabelUnits(Math.round((13 / scale) * 10) / 10);
    };
    update();
    chartObserver.current = new ResizeObserver(update);
    chartObserver.current.observe(el);
  }, []);

  // SVG Chart dimensions & coordinate mapping
  const chartGeometry = useMemo(() => {
    const width = 820;
    const height = 280;
    // Room for the y labels and x labels grows with their size
    const padLeft = Math.round(30 + 3.3 * labelUnits);
    const padRight = 28;
    const padTop = 26;
    const padBottom = Math.round(16 + 2 * labelUnits);
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    if (filteredPoints.length === 0) {
      return null;
    }

    const allValues: number[] = [];
    for (const pt of filteredPoints) {
      if (pt.price > 0 && pt.price <= MAX_VALID_VND_PRICE) {
        allValues.push(pt.price);
      }
      if (
        pt.price_original &&
        pt.price_original > pt.price &&
        pt.price_original <= MAX_VALID_VND_PRICE
      ) {
        allValues.push(pt.price_original);
      }
    }

    if (allValues.length === 0) {
      return null;
    }

    const { minY, maxY, yRange } = computePriceHistoryChartYBounds(
      allValues,
      sectionCurrency
    );

    const times = filteredPoints.map((p) => new Date(p.recorded_at).getTime());
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const tRange = maxT - minT;
    const isSingleMoment = tRange < 60_000;

    const getX = (index: number, total: number, tMs: number) => {
      if (total <= 1) return padLeft + plotW / 2;
      if (isSingleMoment) {
        const bandW = Math.min(plotW * 0.6, total * 90);
        const startX = padLeft + (plotW - bandW) / 2;
        return startX + (index / (total - 1)) * bandW;
      }
      return padLeft + ((tMs - minT) / tRange) * plotW;
    };

    const getY = (val: number) => {
      return padTop + plotH - ((val - minY) / yRange) * plotH;
    };

    const mapped = filteredPoints.map((pt, idx) => {
      const tMs = new Date(pt.recorded_at).getTime();
      const x = getX(idx, filteredPoints.length, tMs);
      const yPrice = getY(pt.price);
      const yOriginal =
        pt.price_original &&
        pt.price_original > pt.price &&
        pt.price_original <= MAX_VALID_VND_PRICE
          ? getY(pt.price_original)
          : null;
      return {
        pt,
        idx,
        x,
        yPrice,
        yOriginal,
      };
    });

    // Group by product_id to draw separate lines per merchant offer
    const seriesMap = new Map<
      string,
      {
        productId: string;
        merchantName: string;
        color: string;
        nodes: typeof mapped;
      }
    >();

    offerAnalyses.forEach((oa, i) => {
      seriesMap.set(oa.product_id, {
        productId: oa.product_id,
        merchantName: oa.merchant_name,
        color: SERIES_COLORS[i % SERIES_COLORS.length] ?? SERIES_COLORS[0]!,
        nodes: [],
      });
    });

    for (const node of mapped) {
      const existing = seriesMap.get(node.pt.product_id);
      if (existing) {
        existing.nodes.push(node);
      } else {
        seriesMap.set(node.pt.product_id, {
          productId: node.pt.product_id,
          merchantName: node.pt.merchant_name,
          color: SERIES_COLORS[0]!,
          nodes: [node],
        });
      }
    }

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const rawValue = minY + ratio * yRange;
      const value =
        sectionCurrency === 'PCT' ? Math.round(rawValue * 100) / 100 : rawValue;
      return {
        value,
        y: getY(rawValue),
      };
    });

    const lowestEverY =
      history.lowestEverPrice &&
      history.lowestEverPrice >= minY &&
      history.lowestEverPrice <= maxY
        ? getY(history.lowestEverPrice)
        : null;

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      plotH,
      isSingleMoment,
      mapped,
      series: Array.from(seriesMap.values()).filter((s) => s.nodes.length > 0),
      yTicks,
      lowestEverY,
    };
  }, [
    filteredPoints,
    offerAnalyses,
    history.lowestEverPrice,
    labelUnits,
    sectionCurrency,
  ]);

  const [copiedHistoryMd, setCopiedHistoryMd] = useState(false);

  const handleCopyPriceHistoryMarkdown = async () => {
    if (typeof navigator === 'undefined') return;
    const md = buildPriceHistoryMarkdown({
      productName,
      currency: sectionCurrency,
      categorySlug,
      history,
      offerAnalyses,
      radarSignal,
      t: (key, values) => t(key, values),
      tVerdict,
      locale,
    });

    try {
      await navigator.clipboard.writeText(md);
      setCopiedHistoryMd(true);
      setTimeout(() => setCopiedHistoryMd(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadPriceHistoryCsv = () => {
    if (typeof document === 'undefined' || filteredPoints.length === 0) return;
    const isPercent = sectionCurrency === 'PCT';
    const headers = [
      'RecordedAt',
      'ProductID',
      'Platform',
      'MerchantName',
      isPercent ? 'Price' : 'PriceVND',
      isPercent ? 'OriginalPrice' : 'OriginalPriceVND',
      'Currency',
      ...(radarSignal ? RADAR_CSV_HEADERS : []),
    ];
    const rows = filteredPoints.map((pt) => [
      pt.recorded_at,
      pt.product_id,
      pt.platform,
      pt.merchant_name,
      String(pt.price),
      String(pt.price_original || ''),
      sectionCurrency,
      ...(radarSignal ? radarCsvCells(radarSignal) : []),
    ]);
    const csvContent =
      '\uFEFF' +
      [
        headers.map(escapeCsvCell).join(','),
        ...rows.map((r) => r.map(escapeCsvCell).join(',')),
      ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-price-history-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPriceHistoryJson = () => {
    if (typeof document === 'undefined' || filteredPoints.length === 0) return;
    const payload = {
      source: 'Rate.vn price history and fake sale check',
      productName,
      currency: sectionCurrency,
      exportedAt: new Date().toISOString(),
      currentMinPrice: history.currentMinPrice,
      lowestEverPrice: history.lowestEverPrice,
      currentMinPriceVnd: history.currentMinPrice,
      lowestEverPriceVnd: history.lowestEverPrice,
      fakeDiscountCount: sanitizePriceHistoryCount(history.fakeDiscountCount),
      genuineDealCount: sanitizePriceHistoryCount(history.genuineDealCount),
      dealRadar: radarSignal ? radarExportFields(radarSignal) : null,
      offerAnalyses,
      points: filteredPoints,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-price-history-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const hasAuditEvidence = validPoints.length > 0 || offerAnalyses.length > 0;

  const minValidPriceVnd = useMemo(
    () =>
      minimumListingPriceVnd([productName], {
        categorySlug,
        currency: sectionCurrency,
      }),
    [productName, categorySlug, sectionCurrency]
  );

  const safeCurrentMinPrice = useMemo<number | null>(() => {
    const raw = Number(history.currentMinPrice);
    if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_VALID_VND_PRICE) {
      return null;
    }
    const normalized = sanitizeCurrencyPriceValue(raw, sectionCurrency);
    return normalized > 0 ? normalized : null;
  }, [history.currentMinPrice, sectionCurrency]);

  const safeOffersInput = useMemo<OmnibusReferenceOfferInput[]>(
    () =>
      Array.isArray(offers)
        ? offers.filter((off): off is OmnibusReferenceOfferInput =>
            Boolean(off && typeof off === 'object' && !Array.isArray(off))
          )
        : [],
    [offers]
  );

  // Identify unavailable (sold-out / discontinued) offers from explicit `offers`,
  // explicit `availability` on `offerAnalyses`, or fallback heuristics when
  // availability is unknown (prices strictly below the verified in-stock minimum,
  // DOS/Rate#1141, or `rate-api`'s unavailable `normal_price` suppression).
  const unavailableOfferIds = useMemo<Set<string>>(() => {
    const ids = new Set<string>();
    const addId = (rawId: string | null | undefined) => {
      if (typeof rawId !== 'string') return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      ids.add(rawId);
      ids.add(trimmed);
      const canon = normalizeOfferId(trimmed);
      if (canon) ids.add(canon);
    };

    const setAvailInMap = (
      map: Map<string, OfferAvailability>,
      rawId: string | null | undefined,
      avail: OfferAvailability
    ) => {
      if (typeof rawId !== 'string') return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      const canon = normalizeOfferId(trimmed);
      for (const key of [rawId, trimmed, canon]) {
        if (!key) continue;
        const prev = map.get(key);
        if (!prev || isOfferUnavailable({ availability: avail })) {
          map.set(key, avail);
        }
      }
    };

    const explicitAvailFromAnalyses = new Map<string, OfferAvailability>();
    for (const oa of offerAnalyses) {
      const avail = toOfferAvailability(oa.availability);
      if (avail) {
        setAvailInMap(explicitAvailFromAnalyses, oa.product_id, avail);
      }
    }

    const explicitAvailFromOffers = new Map<string, OfferAvailability>();
    for (const off of safeOffersInput) {
      const rawId =
        typeof off.id === 'string' && off.id.trim()
          ? off.id
          : typeof off.product_id === 'string' && off.product_id.trim()
            ? off.product_id
            : null;
      const avail = toOfferAvailability(off.availability);
      if (avail) {
        setAvailInMap(explicitAvailFromOffers, rawId, avail);
        if (isOfferUnavailable({ availability: avail })) {
          addId(rawId);
        }
        continue;
      }
      if (!rawId) continue;
      const trimmed = rawId.trim();
      const canon = normalizeOfferId(trimmed);
      const oaAvail =
        explicitAvailFromAnalyses.get(rawId) ??
        explicitAvailFromAnalyses.get(trimmed) ??
        (canon ? explicitAvailFromAnalyses.get(canon) : undefined);
      if (oaAvail) {
        if (isOfferUnavailable({ availability: oaAvail })) {
          addId(rawId);
        }
        continue;
      }
      const p = Number(off.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(rawId);
      }
    }

    for (const oa of offerAnalyses) {
      const canonOaId = normalizeOfferId(oa.product_id);
      const explicitAvail =
        explicitAvailFromOffers.get(oa.product_id) ??
        explicitAvailFromOffers.get(oa.product_id.trim()) ??
        (canonOaId ? explicitAvailFromOffers.get(canonOaId) : undefined) ??
        toOfferAvailability(oa.availability);
      if (explicitAvail) {
        if (isOfferUnavailable({ availability: explicitAvail })) {
          addId(oa.product_id);
        }
        continue;
      }

      const p = Number(oa.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(oa.product_id);
        continue;
      }
      // In rate-api.ts, an offer with real_discount_vs_median_pct >= 3 (or at
      // multi-point historical min below max) that is neither fake nor
      // suspicious is assigned `normal_price` ONLY when `offerUnavailable` is true.
      const claimsDiscount =
        oa.price_original != null && oa.claimed_discount_pct >= 5;
      const wouldBeFakeOrSuspicious =
        claimsDiscount &&
        oa.claimed_discount_pct - oa.real_discount_vs_median_pct >= 6;
      const qualifiesForGenuine =
        oa.real_discount_vs_median_pct >= 3 ||
        (!claimsDiscount &&
          oa.observation_count >= 2 &&
          oa.price_current <= oa.historical_min_price &&
          oa.historical_min_price < oa.historical_max_price) ||
        (claimsDiscount && oa.price_current <= oa.historical_min_price);
      if (
        oa.verdict === 'normal_price' &&
        !wouldBeFakeOrSuspicious &&
        qualifiesForGenuine
      ) {
        addId(oa.product_id);
      }
    }
    return ids;
  }, [offerAnalyses, safeCurrentMinPrice, safeOffersInput, sectionCurrency]);

  const isUnavailId = useCallback(
    (id: string) =>
      unavailableOfferIds.has(id) ||
      unavailableOfferIds.has(id.trim()) ||
      unavailableOfferIds.has(normalizeOfferId(id)),
    [unavailableOfferIds]
  );

  const effectiveReferenceOffers = useMemo<OmnibusReferenceOfferInput[]>(() => {
    if (safeOffersInput.length > 0) {
      return safeOffersInput.map((off) => {
        const rawId =
          typeof off.id === 'string' && off.id.trim()
            ? off.id
            : typeof off.product_id === 'string' && off.product_id.trim()
              ? off.product_id
              : undefined;
        const explicit = toOfferAvailability(off.availability);
        const explicitUnavailable =
          explicit != null && isOfferUnavailable({ availability: explicit });
        const unavailable =
          explicitUnavailable || Boolean(rawId && isUnavailId(rawId));
        return {
          id: rawId,
          price_current: off.price_current,
          availability: unavailable
            ? explicitUnavailable
              ? explicit
              : ('out_of_stock' as const)
            : ('in_stock' as const),
          implausiblyLow: off.implausiblyLow,
        };
      });
    }
    return offerAnalyses.map((oa) => {
      const explicit = toOfferAvailability(oa.availability);
      const explicitUnavailable =
        explicit != null && isOfferUnavailable({ availability: explicit });
      const unavailable = explicitUnavailable || isUnavailId(oa.product_id);
      return {
        id: oa.product_id,
        price_current: oa.price_current,
        availability: unavailable
          ? explicitUnavailable
            ? explicit
            : ('out_of_stock' as const)
          : ('in_stock' as const),
      };
    });
  }, [isUnavailId, offerAnalyses, safeOffersInput]);

  const allKnownOffersUnavailable = useMemo<boolean>(() => {
    if (effectiveReferenceOffers.length === 0) return false;
    const inStockSized: { id: string; price_current: number }[] = [];
    effectiveReferenceOffers.forEach((off, idx) => {
      if (isOfferUnavailable(off) || off.implausiblyLow === true) return;
      const price = sanitizeOmnibusPriceVnd(
        off.price_current,
        minValidPriceVnd,
        sectionCurrency
      );
      if (price == null) return;
      inStockSized.push({
        id:
          typeof off.id === 'string' && off.id.trim()
            ? off.id.trim()
            : `__idx_${idx}`,
        price_current: price,
      });
    });
    return plausibleOffers(inStockSized).length === 0;
  }, [effectiveReferenceOffers, minValidPriceVnd, sectionCurrency]);

  // Historical anchor uses the exact same evidence-eligibility rules as the
  // Omnibus evaluator so rows below `minValidPriceVnd`, `live_listing` rows,
  // bait listings, and unavailable offers never advance the anchor (#1863).
  const omnibusAnchorMs = useMemo<number | null>(
    () =>
      resolveOmnibusReferenceAnchorMs({
        points: validPoints,
        referenceOffers: effectiveReferenceOffers,
        unavailableOfferIds,
        minValidPriceVnd,
        currency: sectionCurrency,
      }),
    [
      effectiveReferenceOffers,
      minValidPriceVnd,
      sectionCurrency,
      unavailableOfferIds,
      validPoints,
    ]
  );

  const omnibusSharedOpts = useMemo(
    () => ({
      referenceOffers: effectiveReferenceOffers,
      unavailableOfferIds,
      minValidPriceVnd,
      currency: sectionCurrency,
      referenceTimestampMs: omnibusAnchorMs,
    }),
    [
      effectiveReferenceOffers,
      minValidPriceVnd,
      omnibusAnchorMs,
      sectionCurrency,
      unavailableOfferIds,
    ]
  );

  const omnibusByOffer = useMemo<Map<string, OmnibusPriceAuditResult>>(() => {
    const map = new Map<string, OmnibusPriceAuditResult>();
    if (
      validPoints.length === 0 ||
      offerAnalyses.length === 0 ||
      safeCurrentMinPrice == null
    ) {
      return map;
    }
    const pointsByOfferId = new Map<string, PriceHistoryPoint[]>();
    for (const pt of validPoints) {
      if (pt.source === 'live_listing') continue;
      const list = pointsByOfferId.get(pt.product_id);
      if (list) list.push(pt);
      else pointsByOfferId.set(pt.product_id, [pt]);
    }
    for (const oa of offerAnalyses) {
      if (isUnavailId(oa.product_id)) continue;
      const pts = pointsByOfferId.get(oa.product_id);
      if (!pts) continue;
      map.set(
        oa.product_id,
        evaluateOmnibusPriceAudit({
          ...omnibusSharedOpts,
          points: pts,
          currentPriceVnd: oa.price_current,
          claimedOriginalPriceVnd: oa.price_original,
          currentInStockPriceVnd: oa.price_current,
          mode: 'offer',
        })
      );
    }
    return map;
  }, [
    isUnavailId,
    offerAnalyses,
    omnibusSharedOpts,
    safeCurrentMinPrice,
    validPoints,
  ]);

  const omnibusAudit = useMemo<OmnibusPriceAuditResult>(() => {
    if (selectedProductId !== 'ALL') {
      const cached = omnibusByOffer.get(selectedProductId);
      if (cached) return cached;
      const selectedOa = offerAnalyses.find(
        (oa) => oa.product_id === selectedProductId
      );
      return evaluateOmnibusPriceAudit({
        ...omnibusSharedOpts,
        points: validPoints.filter((pt) => pt.product_id === selectedProductId),
        currentPriceVnd: selectedOa?.price_current ?? null,
        claimedOriginalPriceVnd: selectedOa?.price_original ?? null,
        currentInStockPriceVnd: null,
        currentOfferUnavailable: true,
        mode: 'offer',
      });
    }

    let bestClaimedOrig: number | null = null;
    if (safeCurrentMinPrice != null) {
      const atMin = offerAnalyses.filter(
        (oa) =>
          sanitizeCurrencyPriceValue(
            Number(oa.price_current),
            sectionCurrency
          ) === safeCurrentMinPrice && !isUnavailId(oa.product_id)
      );
      const genuines = atMin.filter((oa) => oa.verdict === 'genuine_deal');
      for (const oa of genuines.length > 0 ? genuines : atMin) {
        const orig = Number(oa.price_original);
        const normalizedOrig = sanitizeCurrencyPriceValue(
          orig,
          sectionCurrency
        );
        if (
          Number.isFinite(orig) &&
          normalizedOrig > safeCurrentMinPrice &&
          orig <= MAX_VALID_VND_PRICE &&
          (bestClaimedOrig == null || normalizedOrig > bestClaimedOrig)
        ) {
          bestClaimedOrig = normalizedOrig;
        }
      }
    }

    return evaluateOmnibusPriceAudit({
      ...omnibusSharedOpts,
      points: validPoints,
      currentPriceVnd: allKnownOffersUnavailable ? null : safeCurrentMinPrice,
      claimedOriginalPriceVnd: allKnownOffersUnavailable
        ? null
        : bestClaimedOrig,
      currentInStockPriceVnd: allKnownOffersUnavailable
        ? null
        : safeCurrentMinPrice,
      currentOfferUnavailable: allKnownOffersUnavailable,
      mode: 'market',
    });
  }, [
    allKnownOffersUnavailable,
    isUnavailId,
    offerAnalyses,
    omnibusByOffer,
    omnibusSharedOpts,
    safeCurrentMinPrice,
    sectionCurrency,
    selectedProductId,
    validPoints,
  ]);

  const tOmnibus: OmnibusVerdictTranslator = (key, values) =>
    tVerdict(key, values);
  const omnibusCopy =
    validPoints.length > 0 && omnibusAudit.currentPriceVnd != null
      ? formatOmnibusAuditCopy(omnibusAudit, tOmnibus, locale, sectionCurrency)
      : null;

  const activeNode =
    chartGeometry && activePointIndex != null
      ? chartGeometry.mapped[activePointIndex] ||
        chartGeometry.mapped[chartGeometry.mapped.length - 1]
      : chartGeometry?.mapped[chartGeometry.mapped.length - 1] || null;

  return (
    <Card
      id="price-history-section"
      className="mb-[32px] p-[16px] shadow-xs md:p-[32px]"
    >
      {/* Header & Summary Badges */}
      <div className="mb-[16px] flex flex-col items-start justify-between gap-[12px] lg:flex-row lg:items-center">
        <div>
          <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[1.25rem]! leading-[1.3]! font-bold! text-fg-primary!">
            <ProductUiIcon name="graphUp" aria-hidden="true" />{' '}
            {t('priceHistoryHeading')}
          </h2>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('priceHistorySubtitlePrefix')}{' '}
            <strong className="text-fg-primary">{productName}</strong>{' '}
            {t('priceHistorySubtitleSuffix')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-[8px]">
          <ExportMenu label={t('exportMenu')}>
            {(close) => (
              <>
                <button
                  type="button"
                  onClick={handleCopyPriceHistoryMarkdown}
                  data-testid="copy-price-history-md-btn"
                >
                  {copiedHistoryMd
                    ? t('priceHistoryCopiedMdBtn')
                    : t('priceHistoryCopyMdBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadPriceHistoryCsv();
                    close();
                  }}
                  data-testid="download-price-history-csv-btn"
                >
                  {t('priceHistoryExportCsvBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadPriceHistoryJson();
                    close();
                  }}
                  data-testid="download-price-history-json-btn"
                >
                  {t('priceHistoryExportJsonBtn')}
                </button>
              </>
            )}
          </ExportMenu>
          {history.fakeDiscountCount > 0 ? (
            <Badge variant="danger">
              {t('priceHistoryFakeAlertBadge', {
                count: history.fakeDiscountCount,
              })}
            </Badge>
          ) : hasAuditEvidence ? (
            <Badge variant="success">{t('priceHistoryCleanBadge')}</Badge>
          ) : null}
          {history.genuineDealCount > 0 && (
            <Badge variant="success">
              {t('priceHistoryGenuineDealBadge', {
                count: history.genuineDealCount,
              })}
            </Badge>
          )}
        </div>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="mb-[16px] grid grid-cols-2 gap-[12px] lg:grid-cols-4">
        <Card tone="elevated" className="h-full p-[12px]">
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistoryKpiCurrentMinTitle')}
          </div>
          <div className="rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-ink-danger">
            {formatVnd(history.currentMinPrice, locale)}
          </div>
          <div className="text-[13px] text-fg-secondary">
            {t('priceHistoryKpiCurrentMinSub', {
              count: offerAnalyses.length,
            })}
          </div>
        </Card>

        <Card tone="success" className="h-full p-[12px]">
          <div className="mb-[4px] text-[13px] text-status-good-fg">
            {t('priceHistoryKpiLowestEverTitle')}
          </div>
          <div className="rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-ink-success">
            {formatVnd(history.lowestEverPrice, locale)}
          </div>
          <div className="text-[13px] text-status-good-fg">
            {history.lowestEverMerchant ? (
              <>
                <ContentText
                  text={history.lowestEverMerchant}
                  locale={locale}
                />
                {` (${history.lowestEverDate ? formatDateShort(locale, history.lowestEverDate) : ''})`}
              </>
            ) : (
              t('priceHistoryKpiLowestEverDefaultSub')
            )}
          </div>
        </Card>

        <Card tone="elevated" className="h-full p-[12px]">
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistoryKpiHighestEverTitle')}
          </div>
          <div className="rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-fg-primary">
            {formatVnd(history.highestEverPrice, locale)}
          </div>
          <div className="text-[13px] text-fg-secondary">
            {t('priceHistoryKpiHighestEverSub', {
              count: history.points.length,
            })}
          </div>
        </Card>

        <Card
          tone={history.fakeDiscountCount > 0 ? 'danger' : 'elevated'}
          className="h-full p-[12px]"
        >
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistoryKpiAiAuditTitle')}
          </div>
          <div
            className={`mb-[4px] text-[1.125rem] leading-tight font-bold ${
              history.fakeDiscountCount > 0
                ? 'text-ink-danger'
                : hasAuditEvidence
                  ? 'text-ink-success'
                  : 'text-fg-secondary'
            }`}
          >
            {history.fakeDiscountCount > 0
              ? t('priceHistoryKpiAiAuditFakeCount', {
                  count: history.fakeDiscountCount,
                })
              : hasAuditEvidence
                ? t('priceHistoryKpiAiAuditTransparent')
                : t('valueCalcNotAvailable')}
          </div>
          <div className="text-[13px] text-fg-secondary">
            {t('priceHistoryKpiAiAuditSub')}
          </div>
        </Card>
      </div>

      {/* 3-Column EU Omnibus 30-Day Floor Audit & 90-Day Cycle Signal (#1863) */}
      {omnibusCopy && (
        <Card
          tone="elevated"
          className="mb-[16px] p-[12px] md:p-[16px]"
          data-testid="omnibus-price-audit-card"
        >
          <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
            <h3 className="mt-[0px]! mb-[0px]! flex items-center gap-[8px] text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
              <ProductUiIcon
                name="checkCircle"
                aria-hidden="true"
                className="shrink-0 text-ink-danger"
              />
              <span>{omnibusCopy.cardTitle}</span>
            </h3>
            <Badge
              data-testid="omnibus-window-badge"
              variant={
                omnibusCopy.statusBadgeTone === 'good'
                  ? 'success'
                  : omnibusCopy.statusBadgeTone === 'bad'
                    ? 'danger'
                    : omnibusCopy.statusBadgeTone === 'warn'
                      ? 'warning'
                      : 'secondary'
              }
            >
              {omnibusCopy.statusBadgeText}
            </Badge>
          </div>

          <div className="grid grid-cols-1 gap-[12px] lg:grid-cols-3">
            {[
              {
                k: 'cur',
                title: omnibusCopy.colCurrentTitle,
                val: omnibusCopy.currentPriceText,
                valCls:
                  'rate-tabular mb-[0px] text-[1.125rem] leading-tight font-bold text-ink-danger',
                badge: omnibusCopy.claimedBadgeText,
                sub: omnibusCopy.currentSubText,
                subCls:
                  omnibusCopy.currentSubTone === 'bad'
                    ? 'font-semibold text-ink-danger'
                    : omnibusCopy.currentSubTone === 'good'
                      ? 'text-ink-success'
                      : 'text-fg-secondary',
                note: null,
                testId: undefined,
              },
              {
                k: 'flr',
                title: omnibusCopy.colFloorTitle,
                val: omnibusCopy.floorPriceText,
                valCls:
                  'rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-fg-primary',
                badge: null,
                sub: omnibusCopy.floorDeltaText,
                subCls:
                  omnibusCopy.floorDeltaTone === 'good'
                    ? 'font-semibold text-ink-success'
                    : omnibusCopy.floorDeltaTone === 'bad'
                      ? 'font-semibold text-ink-danger'
                      : 'text-fg-secondary',
                note: omnibusCopy.floorDisclaimerText,
                testId: undefined,
              },
              {
                k: 'cyc',
                title: omnibusCopy.colCycleTitle,
                val: omnibusCopy.cycleValueText,
                valCls: `mb-[4px] font-bold ${
                  omnibusCopy.cycleValueTone === 'good'
                    ? 'text-ink-success'
                    : omnibusCopy.cycleValueTone === 'bad'
                      ? 'text-ink-danger'
                      : 'text-fg-primary'
                }`,
                badge: null,
                sub: omnibusCopy.cycleSubText,
                subCls: 'text-fg-secondary',
                note: null,
                testId: 'omnibus-cycle-signal',
              },
            ].map((col) => (
              <Card key={col.k} className="h-full p-[12px]">
                <div className="mb-[4px] text-[13px] text-fg-secondary">
                  {col.title}
                </div>
                {col.badge ? (
                  <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                    <span className={col.valCls}>{col.val}</span>
                    <Badge variant="warning">{col.badge}</Badge>
                  </div>
                ) : (
                  <div data-testid={col.testId} className={col.valCls}>
                    {col.val}
                  </div>
                )}
                <div className={`text-[13px] ${col.subCls}`}>{col.sub}</div>
                {col.note && (
                  <div className="mt-[4px] text-[13px] text-fg-secondary">
                    {col.note}
                  </div>
                )}
              </Card>
            ))}
          </div>
        </Card>
      )}

      {/* Controls: Merchant Filter & Time Range. Single-select groups that
          expose the pressed choice, not only its colour (DOS/Rate#1069). */}
      <div className="mb-[12px] flex flex-col items-start justify-between gap-[12px] md:flex-row md:items-center">
        <div
          className="flex max-w-full flex-wrap items-center gap-[8px]"
          role="group"
          aria-labelledby={storeFilterLabelId}
        >
          <span
            id={storeFilterLabelId}
            className="mr-[4px] text-[13px] font-medium text-fg-secondary"
          >
            {t('priceHistoryMerchantFilterLabel')}
          </span>
          <Button
            type="button"
            variant={selectedProductId === 'ALL' ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={selectedProductId === 'ALL'}
            onClick={() => {
              setSelectedProductId('ALL');
              setActivePointIndex(null);
            }}
          >
            {t('priceHistoryMerchantFilterAll', {
              count: offerAnalyses.length,
            })}
          </Button>
          {offerAnalyses.map((oa, idx) => {
            const color =
              SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0]!;
            const isSelected = selectedProductId === oa.product_id;
            return (
              <Button
                key={oa.product_id}
                type="button"
                variant={isSelected ? 'secondary' : 'outline'}
                size="sm"
                className="max-w-full"
                aria-pressed={isSelected}
                onClick={() => {
                  setSelectedProductId(oa.product_id);
                  setActivePointIndex(null);
                }}
              >
                <span
                  className="inline-block h-[8px] w-[8px] shrink-0 rounded-[50%]"
                  style={{ backgroundColor: color }}
                />
                <span
                  className="truncate"
                  lang={contentLang(oa.merchant_name, locale)}
                >
                  {oa.merchant_name}
                </span>
              </Button>
            );
          })}
        </div>

        <div
          className="inline-flex flex-wrap gap-[4px]"
          role="group"
          aria-label={t('priceHistoryRangeAria')}
        >
          {(
            [
              { key: '30d', label: t('priceHistoryRange30d') },
              { key: '90d', label: t('priceHistoryRange90d') },
              { key: 'all', label: t('priceHistoryRangeAll') },
            ] as const
          ).map((item) => (
            <Button
              key={item.key}
              type="button"
              variant={timeRange === item.key ? 'primary' : 'outline'}
              size="sm"
              aria-pressed={timeRange === item.key}
              onClick={() => {
                setTimeRange(item.key);
                setActivePointIndex(null);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Interactive SVG Time-Series Chart */}
      {chartGeometry ? (
        <Card className="mb-[16px] p-[12px]">
          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] px-[8px]">
            <div className="flex flex-wrap items-center gap-[12px] text-[13px]">
              <span className="inline-flex items-center gap-[4px] font-medium text-fg-primary">
                <span className="inline-block h-[3px] w-[18px] bg-ink-danger" />
                {t('priceHistoryLegendActual')}
              </span>
              <span className="inline-flex items-center gap-[4px] text-fg-secondary">
                <span className="inline-block h-0 w-[18px] border-t-2 border-dashed border-fg-muted" />
                {t('priceHistoryLegendOriginal')}
              </span>
              <span className="inline-flex items-center gap-[4px] text-ink-success">
                <span className="inline-block h-0 w-[18px] border-t-2 border-dotted border-ink-success" />
                {t('priceHistoryLegendLowest', {
                  price: formatVnd(history.lowestEverPrice, locale),
                })}
              </span>
            </div>

            {activeNode && (
              <Badge variant="default" className="rate-tabular flex-wrap">
                <ProductUiIcon name="calendar3" aria-hidden="true" />
                <span>
                  {formatDateShort(locale, activeNode.pt.recorded_at)} -{' '}
                  <strong>
                    <ContentText
                      text={activeNode.pt.merchant_name}
                      locale={locale}
                    />
                  </strong>
                  :{' '}
                  <span className="font-bold text-ink-danger">
                    {formatVnd(activeNode.pt.price, locale)}
                  </span>
                  {activeNode.pt.price_original &&
                    activeNode.pt.price_original > activeNode.pt.price && (
                      <span className="ml-[8px] text-fg-secondary line-through">
                        {formatVnd(activeNode.pt.price_original, locale)}
                      </span>
                    )}
                </span>
              </Badge>
            )}
          </div>

          {/* Scrolls sideways on phones; focusable so keyboard users can scroll it
              (WCAG 2.1.1, axe scrollable-region-focusable). */}
          <div
            className={cn(scrollStyles.scrollFadeX, 'overflow-x-auto')}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be focusable
            tabIndex={0}
            role="region"
            aria-label={t('priceHistoryChartAria', { name: productName })}
          >
            <svg
              ref={chartRef}
              viewBox={`0 0 ${chartGeometry.width} ${chartGeometry.height}`}
              fontSize={labelUnits}
              className="max-h-[300px] w-full min-w-[580px]"
              role="img"
              aria-label={t('priceHistoryChartAria', { name: productName })}
            >
              {/* Horizontal Grid Lines & Y-Axis Labels */}
              {chartGeometry.yTicks.map((tk, i) => (
                <g key={i}>
                  <line
                    x1={chartGeometry.padLeft}
                    y1={tk.y}
                    x2={chartGeometry.width - chartGeometry.padRight}
                    y2={tk.y}
                    stroke="var(--rate-border-subtle)"
                    strokeWidth="1"
                  />
                  <text
                    x={chartGeometry.padLeft - 8}
                    y={tk.y + 4}
                    textAnchor="end"
                    fill="var(--rate-fg-muted)"
                  >
                    {formatCompactVnd(tk.value, locale)}
                  </text>
                </g>
              ))}

              {/* Historical Lowest Price Reference Line */}
              {chartGeometry.lowestEverY != null && (
                <line
                  x1={chartGeometry.padLeft}
                  y1={chartGeometry.lowestEverY}
                  x2={chartGeometry.width - chartGeometry.padRight}
                  y2={chartGeometry.lowestEverY}
                  stroke="var(--rate-ink-success)"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                />
              )}

              {/* Merchant Series Lines */}
              {chartGeometry.series.map((s) => {
                const actualPointsAttr = s.nodes
                  .map((n) => `${n.x.toFixed(1)},${n.yPrice.toFixed(1)}`)
                  .join(' ');
                const origNodes = s.nodes.filter((n) => n.yOriginal != null);
                const origPointsAttr = origNodes
                  .map(
                    (n) =>
                      `${n.x.toFixed(1)},${(n.yOriginal ?? n.yPrice).toFixed(1)}`
                  )
                  .join(' ');

                return (
                  <g key={s.productId}>
                    {origNodes.length >= 2 && (
                      <polyline
                        fill="none"
                        stroke="var(--rate-fg-muted)"
                        strokeWidth="1.75"
                        strokeDasharray="5 4"
                        points={origPointsAttr}
                      />
                    )}
                    {s.nodes.length >= 2 && (
                      <polyline
                        fill="none"
                        stroke={s.color}
                        strokeWidth="2.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={actualPointsAttr}
                      />
                    )}

                    {/* Data Points */}
                    {s.nodes.map((n) => {
                      const isHovered = activeNode?.idx === n.idx;
                      return (
                        <g
                          key={`${s.productId}-${n.idx}`}
                          className="cursor-pointer"
                          onMouseEnter={() => setActivePointIndex(n.idx)}
                          onClick={() => setActivePointIndex(n.idx)}
                        >
                          {n.yOriginal != null && (
                            <>
                              <line
                                x1={n.x}
                                y1={n.yOriginal}
                                x2={n.x}
                                y2={n.yPrice}
                                stroke="var(--rate-border-strong)"
                                strokeWidth="1"
                                strokeDasharray="2 2"
                              />
                              <circle
                                cx={n.x}
                                cy={n.yOriginal}
                                r={isHovered ? 5 : 3.5}
                                fill="var(--rate-bg-surface)"
                                stroke="var(--rate-fg-muted)"
                                strokeWidth="2"
                              />
                            </>
                          )}
                          <circle
                            cx={n.x}
                            cy={n.yPrice}
                            r={isHovered ? 6.5 : 4.5}
                            fill={s.color}
                            stroke="var(--rate-bg-surface)"
                            strokeWidth="2"
                          />
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* X-Axis Date Labels */}
              {chartGeometry.mapped.length > 0 && (
                <g fill="var(--rate-fg-muted)">
                  {chartGeometry.isSingleMoment ? (
                    <text
                      x={chartGeometry.padLeft + chartGeometry.plotW / 2}
                      y={chartGeometry.height - 12}
                      textAnchor="middle"
                    >
                      {formatDateShort(
                        locale,
                        chartGeometry.mapped[0]?.pt.recorded_at || ''
                      )}
                    </text>
                  ) : (
                    <>
                      <text
                        x={chartGeometry.mapped[0]?.x ?? chartGeometry.padLeft}
                        y={chartGeometry.height - 12}
                        textAnchor="start"
                      >
                        {formatDateShort(
                          locale,
                          chartGeometry.mapped[0]?.pt.recorded_at || ''
                        )}
                      </text>
                      {chartGeometry.mapped.length >= 3 && (
                        <text
                          x={
                            chartGeometry.mapped[
                              Math.floor(chartGeometry.mapped.length / 2)
                            ]?.x ?? chartGeometry.width / 2
                          }
                          y={chartGeometry.height - 12}
                          textAnchor="middle"
                        >
                          {formatDateShort(
                            locale,
                            chartGeometry.mapped[
                              Math.floor(chartGeometry.mapped.length / 2)
                            ]?.pt.recorded_at || ''
                          )}
                        </text>
                      )}
                      {chartGeometry.mapped.length >= 2 && (
                        <text
                          x={
                            chartGeometry.mapped[
                              chartGeometry.mapped.length - 1
                            ]?.x ?? chartGeometry.width - chartGeometry.padRight
                          }
                          y={chartGeometry.height - 12}
                          textAnchor="end"
                        >
                          {formatDateShort(
                            locale,
                            chartGeometry.mapped[
                              chartGeometry.mapped.length - 1
                            ]?.pt.recorded_at || ''
                          )}
                        </text>
                      )}
                    </>
                  )}
                </g>
              )}
            </svg>
          </div>
        </Card>
      ) : (
        <div className="mb-[16px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-elevated px-[16px] py-[12px] text-[13px] text-fg-secondary">
          {t('priceHistoryEmptyRange')}
        </div>
      )}

      {/* Per-Merchant Price Integrity Compact Deduplicated Table (#3879) */}
      {deduplicatedMerchantOffers.length > 0 && (
        <details
          open={isAuditOpen}
          onToggle={(e) => {
            const nextOpen = e.currentTarget.open;
            if (nextOpen !== isAuditOpen) {
              setIsAuditOpen(nextOpen);
            }
          }}
          data-testid="merchant-price-audit-details"
          className="rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface"
        >
          <summary className="cursor-pointer p-[12px]">
            <span className="inline-flex flex-wrap items-center gap-[8px]">
              <span
                id={auditHeadingId}
                className="flex items-center gap-[8px] text-[15px]! leading-[1.35]! font-bold! text-fg-primary!"
              >
                <ProductUiIcon name="search" aria-hidden="true" />{' '}
                {t('priceHistoryMerchantAuditHeading')}
              </span>
              {!hasNotableVerdict ? (
                <Badge variant="secondary">
                  {t('priceHistoryAuditSummaryStable', {
                    count: deduplicatedMerchantOffers.length,
                  })}
                </Badge>
              ) : (
                <>
                  <Badge variant="default">
                    {t('priceHistoryAuditStoreCount', {
                      count: deduplicatedMerchantOffers.length,
                    })}
                  </Badge>
                  {auditSummaryCounts.fakeCount > 0 && (
                    <Badge variant="danger">
                      {t('priceHistoryAuditSummaryFake', {
                        count: auditSummaryCounts.fakeCount,
                      })}
                    </Badge>
                  )}
                  {auditSummaryCounts.suspiciousCount > 0 && (
                    <Badge variant="warning">
                      {t('priceHistoryAuditSummarySuspicious', {
                        count: auditSummaryCounts.suspiciousCount,
                      })}
                    </Badge>
                  )}
                  {auditSummaryCounts.dealCount > 0 && (
                    <Badge variant="success">
                      {t('priceHistoryAuditSummaryDeal', {
                        count: auditSummaryCounts.dealCount,
                      })}
                    </Badge>
                  )}
                </>
              )}
            </span>
          </summary>

          <div
            className={cn(
              scrollStyles.scrollFadeX,
              'overflow-x-auto border-t-[1px] border-solid border-border-subtle'
            )}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be focusable
            tabIndex={0}
            role="region"
            aria-labelledby={auditHeadingId}
          >
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="bg-elevated text-fg-secondary">
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColStore')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColPrice')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColRange')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColVerdict')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {deduplicatedMerchantOffers.map((oa) => {
                  const normalizedVerdict = normalizeDiscountVerdict(
                    oa.verdict
                  );
                  const style = getVerdictBadgeStyle(normalizedVerdict);
                  const verdictAnalysis =
                    oa.verdict === normalizedVerdict
                      ? oa
                      : { ...oa, verdict: normalizedVerdict };
                  const verdictCopy = discountVerdictCopy(
                    tVerdict,
                    verdictAnalysis,
                    locale
                  );
                  const isStable = isStableMerchantVerdict(oa.verdict);

                  const rawCurrent = Number(oa.price_current);
                  const sanitizedCurrent =
                    Number.isFinite(rawCurrent) &&
                    rawCurrent > 0 &&
                    rawCurrent <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawCurrent, sectionCurrency)
                      : 0;

                  const rawOriginal = Number(oa.price_original);
                  const sanitizedOriginal =
                    Number.isFinite(rawOriginal) &&
                    rawOriginal > 0 &&
                    rawOriginal <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawOriginal, sectionCurrency)
                      : 0;
                  const showStrikethrough =
                    sanitizedOriginal > 0 &&
                    sanitizedCurrent > 0 &&
                    sanitizedOriginal > sanitizedCurrent;
                  const rawClaimedPct = Number(oa.claimed_discount_pct);
                  const showClaimedPct =
                    Number.isFinite(rawClaimedPct) &&
                    rawClaimedPct > 0 &&
                    rawClaimedPct <= 100;

                  const rangeText = formatMerchantHistoricalRange({
                    minPrice: oa.historical_min_price,
                    maxPrice: oa.historical_max_price,
                    medianPrice: oa.historical_median_price,
                    currency: sectionCurrency,
                    locale,
                    categorySlug,
                  });

                  const offerOmnibus = omnibusByOffer.get(oa.product_id);
                  const rawMin = Number(oa.historical_min_price);
                  const sanitizedMin =
                    Number.isFinite(rawMin) &&
                    rawMin > 0 &&
                    rawMin <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawMin, sectionCurrency)
                      : 0;
                  const omnibusFloorRaw =
                    offerOmnibus &&
                    offerOmnibus.priorFloorPriceVnd != null &&
                    (offerOmnibus.windowStatus === 'omnibus_30d_certified' ||
                      offerOmnibus.windowStatus === 'partial_window')
                      ? sanitizeCurrencyPriceValue(
                          offerOmnibus.priorFloorPriceVnd,
                          sectionCurrency
                        )
                      : 0;
                  const showOmnibusFloor =
                    omnibusFloorRaw > 0 &&
                    omnibusFloorRaw !== sanitizedCurrent &&
                    omnibusFloorRaw !== sanitizedMin;

                  return (
                    <tr
                      key={oa.product_id}
                      className="border-t-[1px] border-solid border-border-subtle"
                    >
                      <td className="p-[12px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <Badge variant="brand" className="uppercase">
                            {oa.platform}
                          </Badge>
                          <strong className="text-fg-primary">
                            <ContentText
                              text={oa.merchant_name}
                              locale={locale}
                            />
                          </strong>
                        </div>
                      </td>
                      <td className="p-[12px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <span className="rate-tabular font-bold text-ink-danger">
                            {formatVnd(oa.price_current, locale)}
                          </span>
                          {isUnavailId(oa.product_id) && (
                            <Badge variant="secondary">
                              {t('offersDiscontinuedBadge')}
                            </Badge>
                          )}
                          {showStrikethrough && (
                            <>
                              <span className="text-fg-secondary line-through">
                                {formatVnd(oa.price_original, locale)}
                              </span>
                              {showClaimedPct && (
                                <Badge variant="default">
                                  {t('priceHistoryClaimedPctBadge', {
                                    pct: formatPlainPercent(
                                      rawClaimedPct,
                                      locale
                                    ),
                                  })}
                                </Badge>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                      <td className="p-[12px]">
                        <span className="rate-tabular text-fg-primary">
                          {rangeText}
                        </span>
                        {showOmnibusFloor && offerOmnibus && (
                          <div className="text-fg-secondary">
                            {offerOmnibus.windowStatus ===
                            'omnibus_30d_certified'
                              ? tOmnibus('oOk')
                              : tOmnibus('oPart', {
                                  days: offerOmnibus.windowDaysUsed,
                                })}
                            {': '}
                            <strong className="text-fg-primary">
                              {formatVnd(omnibusFloorRaw, locale)}
                            </strong>
                          </div>
                        )}
                      </td>
                      <td className="p-[12px]">
                        <Badge variant={style.variant}>
                          <ProductUiIcon
                            name={style.iconName}
                            aria-hidden="true"
                          />
                          {verdictCopy.label}
                        </Badge>
                        {!isStable && verdictCopy.explanation && (
                          <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-snug! text-fg-secondary!">
                            {verdictCopy.explanation}
                          </p>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </Card>
  );
}
