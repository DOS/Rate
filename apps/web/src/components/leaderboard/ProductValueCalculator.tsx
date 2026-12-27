'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { escapeCsvCell } from '@/lib/csv-safe';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';
import {
  computeEffectivePrice,
  INSTALLMENT_TERMS,
  MAX_INSTALLMENT_FEE_PERCENT,
  MAX_VOUCHER_PERCENT,
  sanitizeVndAmount,
  selectEffectivePriceBaseOffers,
  TRADE_IN_CONDITION_FACTORS,
  type EffectivePriceOfferCandidate,
  type InstallmentTerm,
  type TradeInConditionTier,
  type VoucherDiscountMode,
} from '@/lib/effective-price';
import {
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
} from '@/lib/locale-format';
import ContentText from '@/components/elementary/ContentText';
import { formatExpertStarsText } from '@/lib/rating-display';
import StarRating from '@/components/elementary/StarRating';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';

interface ProductValueCalculatorProps {
  readonly productName: string;
  readonly brand: string;
  readonly categorySlug: string;
  readonly minPriceVnd: number;
  readonly maxPriceVnd: number;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly valueCriterionScore5: number;
  readonly radarSignal?: RadarSignal | null;
  readonly initialIncludeResale?: boolean;
  readonly offers?: readonly EffectivePriceOfferCandidate[];
  readonly initialEffectivePanelOpen?: boolean;
  readonly initialTradeInEnabled?: boolean;
}

export type HorizonMonths = 12 | 24 | 36;

export const VALUE_CALC_OBJECT_URL_REVOKE_DELAY_MS = 1_000;

export interface ValueCalcDownloadAnchorLike {
  href: string;
  download: string;
  click: () => void;
  remove?: () => void;
}

export interface ValueCalcDownloadDocumentLike {
  readonly createElement: (tag: 'a') => ValueCalcDownloadAnchorLike;
  readonly body?: {
    readonly appendChild?: (node: ValueCalcDownloadAnchorLike) => unknown;
  } | null;
}

export interface DeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

export interface BoundOfferSourceMeta {
  readonly merchantName: string | null;
  readonly platformLabel: string;
}

export function normalizeHorizonMonths(value: unknown): HorizonMonths {
  return value === 12 || value === 24 || value === 36 ? value : 24;
}

export function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const parsed = parseSafeDecimalNumber(value);
  if (parsed === null) return null;
  if (parsed === 0 && value.trim().startsWith('-')) return null;
  return normalizeZero(parsed);
}

export function parseEffectivePriceInputNumber(value: unknown): number {
  const parsed = parseStrictFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : 0;
}

export function parseOptionalEffectivePriceCap(value: unknown): number | null {
  const parsed = parseStrictFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

export function sanitizeValueCriterionScore5(value: unknown): number {
  const num = parseStrictFiniteNumber(value);
  if (num === null || num <= 0) return 0;
  return normalizeZero(Math.round(Math.min(5, num) * 10) / 10);
}

export function sanitizeValueCalcFileToken(value: unknown): string {
  if (typeof value !== 'string') return 'devices';
  const withoutSurrogates = sanitizeLoneSurrogates(value);
  const withoutControlChars = HAS_CONTROL_CHAR_RE.test(withoutSurrogates)
    ? withoutSurrogates.replace(CONTROL_CHARS_RE, '')
    : withoutSurrogates;
  const normalized = withoutControlChars
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const cleaned = trimTrailingChars(
    trimOuterChars(normalized, '-').slice(0, 80),
    '-'
  );
  return cleaned || 'devices';
}

export function estimateResaleRetentionRatio(
  brand: string,
  categorySlug: string,
  months: HorizonMonths
): number {
  const safeMonths = normalizeHorizonMonths(months);
  const b = sanitizeInlineText(brand, 100, true).toLowerCase();
  const safeCategory = sanitizeInlineText(categorySlug, 80, true);
  const isApple = b.includes('apple');
  const isLaptop = safeCategory === 'laptops';
  const isEarbuds = safeCategory === 'earbuds';

  if (isEarbuds) {
    if (safeMonths === 12) return 0.35;
    if (safeMonths === 24) return 0.2;
    return 0.1;
  }

  const base12 = isApple ? (isLaptop ? 0.66 : 0.62) : isLaptop ? 0.56 : 0.52;
  if (safeMonths === 12) return base12;
  if (safeMonths === 24) return Math.round(base12 * 0.74 * 100) / 100;
  return Math.round(base12 * 0.54 * 100) / 100;
}

export interface ProductValueMetricsInput {
  readonly brand: string;
  readonly categorySlug: string;
  readonly minPriceVnd: number;
  readonly maxPriceVnd: number;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly months: HorizonMonths;
  readonly includeResale: boolean;
}

export function computeProductValueMetrics(input: ProductValueMetricsInput) {
  const safeBrand = sanitizeInlineText(
    readSafeOwnProp(input, 'brand'),
    100,
    true
  );
  const safeCategorySlug = sanitizeInlineText(
    readSafeOwnProp(input, 'categorySlug'),
    80,
    true
  );
  const rawMin = parseStrictFiniteNumber(readSafeOwnProp(input, 'minPriceVnd'));
  const safeMinPrice =
    rawMin !== null && rawMin > 0 && rawMin <= MAX_VALID_VND_PRICE
      ? normalizeZero(Math.round(rawMin))
      : 0;
  const rawMax = parseStrictFiniteNumber(readSafeOwnProp(input, 'maxPriceVnd'));
  const safeMaxPrice =
    rawMax !== null && rawMax >= safeMinPrice && rawMax <= MAX_VALID_VND_PRICE
      ? normalizeZero(Math.round(rawMax))
      : safeMinPrice;
  const rawUser5 = parseStrictFiniteNumber(
    readSafeOwnProp(input, 'userScore5')
  );
  const safeUser5 =
    rawUser5 !== null && rawUser5 > 0 ? Math.min(5, rawUser5) : 0;
  const rawExpert = parseStrictFiniteNumber(
    readSafeOwnProp(input, 'expertScore10')
  );
  const safeExpert10 =
    rawExpert !== null && rawExpert > 0
      ? Math.min(10, rawExpert <= 5 ? rawExpert * 2 : rawExpert)
      : null;

  const rawCombined10 =
    safeUser5 > 0 && safeExpert10 != null
      ? safeUser5 * 2 * 0.6 + safeExpert10 * 0.4
      : safeUser5 > 0
        ? safeUser5 * 2
        : (safeExpert10 ?? 0);
  const combined10 =
    rawCombined10 > 0
      ? normalizeZero(Math.round(rawCombined10 * 100) / 100)
      : 0;
  // Price per star: the page shows stars on a 5-star scale, so the cost is per
  // 1.0 star (combined10 / 2), never per point of the stored 0-10 value.
  const costPerStar =
    safeMinPrice > 0 && combined10 > 0
      ? normalizeZero(Math.round(safeMinPrice / (combined10 / 2)))
      : 0;

  const safeMonths = normalizeHorizonMonths(readSafeOwnProp(input, 'months'));
  const includeResale = readSafeOwnProp(input, 'includeResale') === true;
  const retentionRatio = includeResale
    ? estimateResaleRetentionRatio(safeBrand, safeCategorySlug, safeMonths)
    : 0;
  const estimatedResaleVnd = normalizeZero(
    Math.round(safeMinPrice * retentionRatio)
  );
  const netOwnershipCostVnd = normalizeZero(
    Math.max(0, safeMinPrice - estimatedResaleVnd)
  );
  const totalDays = safeMonths * 30.4;
  const dailyCostVnd =
    safeMinPrice > 0
      ? normalizeZero(Math.round(netOwnershipCostVnd / totalDays))
      : 0;
  const monthlyCostVnd =
    safeMinPrice > 0
      ? normalizeZero(Math.round(netOwnershipCostVnd / safeMonths))
      : 0;
  const maxSpreadSavingsVnd = normalizeZero(
    Math.max(0, safeMaxPrice - safeMinPrice)
  );

  return {
    safeMinPrice,
    safeMaxPrice,
    combined10,
    costPerStar,
    retentionPct: normalizeZero(Math.round(retentionRatio * 100)),
    estimatedResaleVnd,
    netOwnershipCostVnd,
    dailyCostVnd,
    monthlyCostVnd,
    maxSpreadSavingsVnd,
  };
}

export function resolveBoundOfferSourceMeta(
  boundOffer: unknown,
  radarSignal: unknown
): BoundOfferSourceMeta | null {
  if (isPlainRecord(boundOffer)) {
    const offer = readSafeOwnProp(boundOffer, 'offer');
    if (isPlainRecord(offer)) {
      const merchant = readSafeOwnProp(offer, 'merchant');
      const merchantName =
        sanitizeInlineText(readSafeOwnProp(merchant, 'name'), 160, true) ||
        null;
      const platformLabel = sanitizeInlineText(
        readSafeOwnProp(offer, 'platform'),
        64,
        true
      ).toUpperCase();
      if (merchantName || platformLabel) {
        return { merchantName, platformLabel };
      }
    }
  }

  const genuineDeal = readSafeOwnProp(radarSignal, 'genuineDeal');
  if (isPlainRecord(genuineDeal)) {
    const merchantName =
      sanitizeInlineText(
        readSafeOwnProp(genuineDeal, 'merchantName'),
        160,
        true
      ) || null;
    const platformLabel = sanitizeInlineText(
      readSafeOwnProp(genuineDeal, 'platform'),
      64,
      true
    ).toUpperCase();
    if (merchantName) {
      return { merchantName, platformLabel };
    }
  }

  return null;
}

export function buildProductValueDownloadFilename(
  categorySlug: unknown,
  months: unknown,
  ext: 'csv' | 'json'
): string {
  const safeCategoryFileToken = sanitizeValueCalcFileToken(categorySlug);
  const safeMonths = normalizeHorizonMonths(months);
  return `rate-tco-${safeCategoryFileToken}-${safeMonths}m.${ext}`;
}

export function buildProductValueCsvContent(input: {
  readonly headers: readonly string[];
  readonly brand: unknown;
  readonly categorySlug: unknown;
  readonly safeMinPrice: number;
  readonly includeResale: boolean;
  readonly radarSignal?: unknown;
}): string {
  const safeRadarSignal = isPlainRecord(input.radarSignal)
    ? (input.radarSignal as unknown as RadarSignal)
    : null;
  const rawMin = parseStrictFiniteNumber(input.safeMinPrice);
  const safeMinPrice =
    rawMin !== null && rawMin > 0 && rawMin <= MAX_VALID_VND_PRICE
      ? normalizeZero(Math.round(rawMin))
      : 0;
  const includeResale = input.includeResale === true;
  const safeBrand = sanitizeInlineText(input.brand, 100, true);
  const safeCategorySlug = sanitizeInlineText(input.categorySlug, 80, true);

  const sanitizedHeaders: string[] = [];
  if (safeIsArray(input.headers)) {
    for (let i = 0; i < input.headers.length; i += 1) {
      if (!Object.hasOwn(input.headers, i)) continue;
      sanitizedHeaders.push(sanitizeInlineText(input.headers[i], 120, true));
    }
  }

  const headers = [
    ...sanitizedHeaders,
    ...(safeRadarSignal ? RADAR_CSV_HEADERS : []),
  ];
  const radarCells = safeRadarSignal ? radarCsvCells(safeRadarSignal) : [];
  const horizons: readonly HorizonMonths[] = [12, 24, 36];
  const rows = horizons.map((h) => {
    const ratio = includeResale
      ? estimateResaleRetentionRatio(safeBrand, safeCategorySlug, h)
      : 0;
    const resale = normalizeZero(Math.round(safeMinPrice * ratio));
    const net = normalizeZero(Math.max(0, safeMinPrice - resale));
    return [
      h,
      safeMinPrice,
      normalizeZero(Math.round(ratio * 100)),
      resale,
      net,
      normalizeZero(Math.round(net / h)),
      normalizeZero(Math.round(net / (h * 30.4))),
      ...radarCells,
    ];
  });

  return `\uFEFF${[
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ].join('\n')}`;
}

export function buildProductValueJsonPayload(input: {
  readonly productName: unknown;
  readonly brand: unknown;
  readonly categorySlug: unknown;
  readonly months: unknown;
  readonly includeResale: boolean;
  readonly metrics: ReturnType<typeof computeProductValueMetrics>;
  readonly radarSignal?: unknown;
  readonly exportedAt?: string;
}) {
  const safeRadarSignal = isPlainRecord(input.radarSignal)
    ? (input.radarSignal as unknown as RadarSignal)
    : null;
  const safeMonths = normalizeHorizonMonths(input.months);
  const safeExportedAt =
    sanitizeInlineText(input.exportedAt, 64, true) || new Date().toISOString();
  return {
    source: 'Rate Value Efficiency & TCO Calculator',
    productName: sanitizeInlineText(input.productName, 200, true),
    brand: sanitizeInlineText(input.brand, 100, true),
    categorySlug: sanitizeInlineText(input.categorySlug, 80, true),
    selectedHorizonMonths: safeMonths,
    includeResale: input.includeResale === true,
    minPriceVnd: input.metrics.safeMinPrice,
    maxPriceVnd: input.metrics.safeMaxPrice,
    metrics: input.metrics,
    dealRadar: safeRadarSignal ? radarExportFields(safeRadarSignal) : null,
    exportedAt: safeExportedAt,
  };
}

export function createDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): DeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  const delayMs =
    typeof options?.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(60_000, Math.floor(options.delayMs))
      : VALUE_CALC_OBJECT_URL_REVOKE_DELAY_MS;

  const revokeNow = (objectUrl: string) => {
    try {
      if (typeof options?.revokeObjectURL === 'function') {
        options.revokeObjectURL(objectUrl);
      } else if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Ignore object URL revoke failures
    }
  };

  const schedule = (objectUrl: string) => {
    if (typeof objectUrl !== 'string' || !objectUrl) return;
    try {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      timer = setTimeout(() => {
        fired = true;
        if (timer !== null) pending.delete(timer);
        revokeNow(objectUrl);
      }, delayMs);
      if (!fired) {
        pending.set(timer, objectUrl);
      }
    } catch {
      revokeNow(objectUrl);
    }
  };

  const flushAll = () => {
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [timer, objectUrl] of entries) {
      try {
        clearTimeout(timer);
      } catch {
        // Ignore timer cleanup failures
      }
      revokeNow(objectUrl);
    }
  };

  const pendingCount = () => pending.size;

  return { schedule, flushAll, pendingCount };
}

export function triggerValueCalcBlobDownload(
  blob: Blob,
  filename: string,
  options?: {
    readonly document?: ValueCalcDownloadDocumentLike;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: DeferredObjectUrlRevoker;
  }
): boolean {
  if (typeof filename !== 'string' || !filename.trim()) {
    return false;
  }

  let doc: ValueCalcDownloadDocumentLike | undefined;
  try {
    doc =
      options?.document ??
      (typeof document !== 'undefined'
        ? (document as unknown as ValueCalcDownloadDocumentLike)
        : undefined);
  } catch {
    return false;
  }
  if (!doc || typeof doc.createElement !== 'function') {
    return false;
  }

  let createUrl: ((b: Blob) => string) | null = null;
  let revokeUrl: ((u: string) => void) | null = null;
  try {
    const hasGlobalUrl = typeof URL !== 'undefined' && URL !== null;
    createUrl =
      typeof options?.createObjectURL === 'function'
        ? options.createObjectURL
        : hasGlobalUrl && typeof URL.createObjectURL === 'function'
          ? (b: Blob) => URL.createObjectURL(b)
          : null;
    revokeUrl =
      typeof options?.revokeObjectURL === 'function'
        ? options.revokeObjectURL
        : hasGlobalUrl && typeof URL.revokeObjectURL === 'function'
          ? (u: string) => URL.revokeObjectURL(u)
          : null;
  } catch {
    return false;
  }
  if (!createUrl || !revokeUrl) {
    return false;
  }

  let objectUrl: string | null = null;
  let anchor: ValueCalcDownloadAnchorLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;
  try {
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) {
      return false;
    }
    anchor = doc.createElement('a');
    if (!anchor || typeof anchor.click !== 'function') {
      return false;
    }
    anchor.href = objectUrl;
    anchor.download = filename;
    let body: ValueCalcDownloadDocumentLike['body'] = null;
    try {
      body = doc.body ?? null;
    } catch {
      body = null;
    }
    if (body && typeof body.appendChild === 'function') {
      body.appendChild(anchor);
      appended = true;
    }
    anchor.click();
    if (options?.revoker && typeof options.revoker.schedule === 'function') {
      options.revoker.schedule(objectUrl);
      scheduledDeferredRevoke = true;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended && typeof anchor.remove === 'function') {
      try {
        anchor.remove();
      } catch {
        // Ignore anchor cleanup failures
      }
    }
    if (objectUrl && !scheduledDeferredRevoke) {
      try {
        revokeUrl(objectUrl);
      } catch {
        // Ignore immediate revoke failures
      }
    }
  }
}

export default function ProductValueCalculator({
  productName,
  brand,
  categorySlug,
  minPriceVnd,
  maxPriceVnd,
  userScore5,
  expertScore10,
  valueCriterionScore5,
  radarSignal,
  initialIncludeResale = true,
  offers,
  initialEffectivePanelOpen = false,
  initialTradeInEnabled = false,
}: ProductValueCalculatorProps) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const baseId = useId();
  const effectivePanelId = `${baseId}-effective-panel`;
  const basePriceInputId = `${baseId}-base-price`;
  const voucherAmountInputId = `${baseId}-voucher-amount`;
  const voucherPercentInputId = `${baseId}-voucher-percent`;
  const voucherCapInputId = `${baseId}-voucher-cap`;
  const oldBenchmarkInputId = `${baseId}-old-benchmark`;
  const tradeInBonusInputId = `${baseId}-trade-in-bonus`;
  const installmentFeeInputId = `${baseId}-installment-fee`;

  const [months, setMonths] = useState<HorizonMonths>(24);
  const [includeResale, setIncludeResale] = useState<boolean>(
    initialIncludeResale !== false
  );
  const [isEffectiveOpen, setIsEffectiveOpen] = useState<boolean>(
    initialEffectivePanelOpen === true
  );
  const [offerTier, setOfferTier] = useState<'lowest' | 'vna'>('lowest');
  const [customBasePriceInput, setCustomBasePriceInput] = useState<
    string | null
  >(null);
  const [discountMode, setDiscountMode] =
    useState<VoucherDiscountMode>('fixed');
  const [discountAmountInput, setDiscountAmountInput] = useState<string>('');
  const [discountPercentInput, setDiscountPercentInput] = useState<string>('');
  const [discountCapInput, setDiscountCapInput] = useState<string>('');
  const [tradeInEnabled, setTradeInEnabled] = useState<boolean>(
    initialTradeInEnabled === true
  );
  const [oldBenchmarkInput, setOldBenchmarkInput] = useState<string>('');
  const [conditionTier, setConditionTier] =
    useState<TradeInConditionTier>('grade_1_mint');
  const [tradeInBonusInput, setTradeInBonusInput] = useState<string>('');
  const [installmentTerm, setInstallmentTerm] =
    useState<InstallmentTerm>('cash');
  const [installmentFeeInput, setInstallmentFeeInput] = useState<string>('0');

  const objectUrlRevokerRef = useRef<DeferredObjectUrlRevoker | null>(null);
  const getObjectUrlRevoker = () => {
    if (objectUrlRevokerRef.current === null) {
      objectUrlRevokerRef.current = createDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(
    () => () => {
      objectUrlRevokerRef.current?.flushAll();
    },
    []
  );

  const safeMonths = normalizeHorizonMonths(months);
  const safeProductName = sanitizeInlineText(productName, 200, true);
  const safeBrand = sanitizeInlineText(brand, 100, true);
  const safeCategorySlug = sanitizeInlineText(categorySlug, 80, true);
  const safeRadarSignal = isPlainRecord(radarSignal)
    ? (radarSignal as RadarSignal)
    : null;

  const metrics = useMemo(
    () =>
      computeProductValueMetrics({
        brand: safeBrand,
        categorySlug: safeCategorySlug,
        minPriceVnd,
        maxPriceVnd,
        userScore5,
        expertScore10,
        months: safeMonths,
        includeResale,
      }),
    [
      safeBrand,
      safeCategorySlug,
      expertScore10,
      includeResale,
      maxPriceVnd,
      minPriceVnd,
      safeMonths,
      userScore5,
    ]
  );

  const baseOffers = useMemo(
    () => selectEffectivePriceBaseOffers(offers, metrics.safeMinPrice),
    [offers, metrics.safeMinPrice]
  );
  const hasDistinctVnaOffer =
    baseOffers.bestOfficialVnaOffer !== null &&
    baseOffers.bestOfficialVnaOffer.offer.id !==
      baseOffers.bestPlausibleOffer?.offer.id;
  const activeOfferTier: 'lowest' | 'vna' =
    offerTier === 'vna' && baseOffers.bestOfficialVnaOffer ? 'vna' : 'lowest';
  const boundOffer =
    activeOfferTier === 'vna'
      ? baseOffers.bestOfficialVnaOffer
      : baseOffers.bestPlausibleOffer;
  const boundPriceVnd =
    activeOfferTier === 'vna' && baseOffers.bestOfficialVnaPriceVnd !== null
      ? baseOffers.bestOfficialVnaPriceVnd
      : baseOffers.bestPlausiblePriceVnd;
  const activeBasePriceVnd =
    customBasePriceInput !== null
      ? sanitizeVndAmount(customBasePriceInput)
      : boundPriceVnd;

  const effectiveResult = useMemo(
    () =>
      computeEffectivePrice({
        basePriceVnd: activeBasePriceVnd,
        discountMode,
        discountAmountVnd: parseEffectivePriceInputNumber(discountAmountInput),
        discountPercent: parseEffectivePriceInputNumber(discountPercentInput),
        discountMaxCapVnd: parseOptionalEffectivePriceCap(discountCapInput),
        tradeInEnabled,
        oldDeviceResaleBenchmarkVnd:
          parseEffectivePriceInputNumber(oldBenchmarkInput),
        tradeInConditionTier: conditionTier,
        tradeInBonusVnd: parseEffectivePriceInputNumber(tradeInBonusInput),
        installmentTerm,
        installmentFeePercent:
          parseEffectivePriceInputNumber(installmentFeeInput),
      }),
    [
      activeBasePriceVnd,
      conditionTier,
      discountAmountInput,
      discountCapInput,
      discountMode,
      discountPercentInput,
      installmentFeeInput,
      installmentTerm,
      oldBenchmarkInput,
      tradeInBonusInput,
      tradeInEnabled,
    ]
  );

  const boundOfferSourceMeta = resolveBoundOfferSourceMeta(
    boundOffer,
    safeRadarSignal
  );

  if (metrics.safeMinPrice <= 0) {
    return null;
  }

  const safeValueCriterionScore5 =
    sanitizeValueCriterionScore5(valueCriterionScore5);

  const handleDownloadValueCsv = () => {
    if (typeof window === 'undefined' || typeof Blob !== 'function') return;
    try {
      const csvContent = buildProductValueCsvContent({
        headers: [
          t('valueCalcCsvColHorizon'),
          t('valueCalcCsvColMinPrice'),
          t('valueCalcCsvColRetentionPct'),
          t('valueCalcCsvColResaleVnd'),
          t('valueCalcCsvColNetCostVnd'),
          t('valueCalcCsvColMonthlyCostVnd'),
          t('valueCalcCsvColDailyCostVnd'),
        ],
        brand: safeBrand,
        categorySlug: safeCategorySlug,
        safeMinPrice: metrics.safeMinPrice,
        includeResale,
        radarSignal: safeRadarSignal,
      });
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      triggerValueCalcBlobDownload(
        blob,
        buildProductValueDownloadFilename(categorySlug, safeMonths, 'csv'),
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore export errors in restricted browser contexts
    }
  };

  const handleDownloadValueJson = () => {
    if (typeof window === 'undefined' || typeof Blob !== 'function') return;
    try {
      const payload = buildProductValueJsonPayload({
        productName: safeProductName,
        brand: safeBrand,
        categorySlug: safeCategorySlug,
        months: safeMonths,
        includeResale,
        metrics,
        radarSignal: safeRadarSignal,
      });
      const serialized = JSON.stringify(payload, null, 2);
      if (typeof serialized !== 'string') return;
      const blob = new Blob([serialized], {
        type: 'application/json;charset=utf-8;',
      });
      triggerValueCalcBlobDownload(
        blob,
        buildProductValueDownloadFilename(categorySlug, safeMonths, 'json'),
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore export errors in restricted browser contexts
    }
  };

  return (
    <Card className="mb-[24px] p-[16px] sm:p-[24px]">
      <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
        <div>
          <span className="rate-eyebrow mb-[4px] text-ink-primary!">
            {t('valueCalcEyebrow')}
          </span>
          <h3 className="mt-[0px]! mb-[4px]! text-lg! leading-[1.3]! font-bold! text-fg-primary!">
            {t('valueCalcHeading', { name: safeProductName })}
          </h3>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('valueCalcSubtitle', {
              price: formatNumber(metrics.safeMinPrice, locale),
              score:
                metrics.combined10 > 0
                  ? (formatExpertStarsText(metrics.combined10, locale) ?? '')
                  : t('valueCalcNoScoreYet'),
            })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-[8px]">
          <div
            className="inline-flex flex-wrap gap-[4px]"
            role="group"
            aria-label={t('valueCalcHorizonAria')}
          >
            {([12, 24, 36] as HorizonMonths[]).map((m) => (
              <Button
                key={m}
                type="button"
                variant={safeMonths === m ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={safeMonths === m}
                onClick={() => setMonths(m)}
              >
                {t('valueCalcMonthsBtn', { months: m })}
              </Button>
            ))}
          </div>

          <Button
            type="button"
            variant={includeResale ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={includeResale}
            onClick={() => setIncludeResale((prev) => !prev)}
          >
            {includeResale
              ? t('valueCalcIncludeResaleOn', {
                  pct: formatPlainPercent(metrics.retentionPct, locale),
                })
              : t('valueCalcIncludeResaleOff')}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleDownloadValueCsv}
            data-testid="download-value-csv-btn"
          >
            CSV
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleDownloadValueJson}
            data-testid="download-value-json-btn"
          >
            JSON
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-[12px] text-[13px] text-fg-secondary md:grid-cols-4">
        <Card tone="elevated" className="h-full p-[12px] text-fg-secondary">
          <div className="mb-[4px]">{t('valueCalcCardCostPerPointTitle')}</div>
          <div className="rate-tabular mb-[4px] text-lg font-bold text-fg-primary">
            {metrics.costPerStar > 0
              ? formatPriceVnd(metrics.costPerStar, locale)
              : t('valueCalcNotAvailable')}
          </div>
          <div>
            {metrics.combined10 > 0
              ? t('valueCalcCardCostPerPointSub', {
                  score:
                    formatExpertStarsText(metrics.combined10, locale) ?? '',
                })
              : t('valueCalcCardCostPerPointEmpty')}
          </div>
        </Card>

        <Card tone="elevated" className="h-full p-[12px] text-fg-secondary">
          <div className="mb-[4px]">
            {t('valueCalcCardDailyCostTitle', { months: safeMonths })}
          </div>
          <div className="rate-tabular mb-[4px] text-lg font-bold text-ink-danger">
            {formatPriceVnd(metrics.dailyCostVnd, locale, {
              symbol: t('valueCalcPerDayUnit'),
            })}
          </div>
          <div className="rate-tabular">
            ~
            {formatPriceVnd(metrics.monthlyCostVnd, locale, {
              symbol: t('valueCalcPerMonthUnit'),
            })}
          </div>
        </Card>

        <Card tone="elevated" className="h-full p-[12px] text-fg-secondary">
          <div className="mb-[4px]">
            {t('valueCalcCardResaleTitle', { months: safeMonths })}
          </div>
          <div
            className={`rate-tabular mb-[4px] text-lg font-bold ${
              includeResale ? 'text-ink-success' : 'text-fg-muted'
            }`}
          >
            {includeResale
              ? formatPriceVnd(metrics.estimatedResaleVnd, locale)
              : t('valueCalcNotAvailable')}
          </div>
          <div>
            {includeResale
              ? t('valueCalcCardResaleSubOn', {
                  pct: formatPlainPercent(metrics.retentionPct, locale),
                  brand: safeBrand,
                })
              : t('valueCalcCardResaleSubOff')}
          </div>
        </Card>

        <Card tone="elevated" className="h-full p-[12px] text-fg-secondary">
          <div className="mb-[4px]">{t('valueCalcCardValueScoreTitle')}</div>
          <div className="mb-[4px]">
            <StarRating
              value={safeValueCriterionScore5}
              emptyLabel={t('valueCalcNotAvailable')}
            />
          </div>
          <div className="rate-tabular">
            {metrics.maxSpreadSavingsVnd > 0
              ? t('valueCalcSpreadSavingsSub', {
                  amount: formatNumber(metrics.maxSpreadSavingsVnd, locale),
                })
              : t('valueCalcUniformPriceSub')}
          </div>
        </Card>
      </div>

      <div className="mt-[16px] border-t border-border-subtle pt-[16px]">
        <Button
          type="button"
          variant={isEffectiveOpen ? 'secondary' : 'outline'}
          size="sm"
          aria-expanded={isEffectiveOpen}
          aria-controls={isEffectiveOpen ? effectivePanelId : undefined}
          onClick={() => setIsEffectiveOpen((prev) => !prev)}
          data-testid="effective-price-toggle-btn"
        >
          {t('effToggle')}
        </Button>

        {isEffectiveOpen && (
          <Card
            tone="elevated"
            id={effectivePanelId}
            data-testid="effective-price-panel"
            className="mt-[12px] p-[16px]"
          >
            <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[8px]">
              <div>
                <h4 className="mt-[0px]! mb-[4px]! text-[1rem]! leading-[1.35]! font-bold! text-fg-primary!">
                  {t('effToggle')}
                </h4>
                {boundOfferSourceMeta && (
                  <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {boundOfferSourceMeta.merchantName ? (
                      <>
                        <ContentText
                          text={boundOfferSourceMeta.merchantName}
                          locale={locale}
                        />
                        {boundOfferSourceMeta.platformLabel
                          ? ` (${boundOfferSourceMeta.platformLabel})`
                          : null}
                      </>
                    ) : (
                      boundOfferSourceMeta.platformLabel
                    )}{' '}
                    - {formatPriceVnd(boundPriceVnd, locale)}
                  </p>
                )}
              </div>

              {hasDistinctVnaOffer && baseOffers.bestOfficialVnaPriceVnd && (
                <div
                  className="inline-flex flex-wrap gap-[4px]"
                  role="group"
                  aria-label={t('effBase')}
                >
                  <Button
                    type="button"
                    variant={
                      activeOfferTier === 'lowest' ? 'secondary' : 'outline'
                    }
                    size="sm"
                    aria-pressed={activeOfferTier === 'lowest'}
                    onClick={() => {
                      setOfferTier('lowest');
                      setCustomBasePriceInput(null);
                    }}
                  >
                    {t('offersSpreadLowLabel')}{' '}
                    {formatPriceVnd(baseOffers.bestPlausiblePriceVnd, locale)}
                  </Button>
                  <Button
                    type="button"
                    variant={
                      activeOfferTier === 'vna' ? 'secondary' : 'outline'
                    }
                    size="sm"
                    aria-pressed={activeOfferTier === 'vna'}
                    onClick={() => {
                      setOfferTier('vna');
                      setCustomBasePriceInput(null);
                    }}
                  >
                    {t('oVna')} (
                    {formatPriceVnd(baseOffers.bestOfficialVnaPriceVnd, locale)}
                    )
                  </Button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-[12px] md:grid-cols-12">
              <div className="md:col-span-4">
                <label
                  htmlFor={basePriceInputId}
                  className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                >
                  {t('effBase')}
                </label>
                <Input
                  id={basePriceInputId}
                  type="number"
                  min={0}
                  max={MAX_VALID_VND_PRICE}
                  step={10000}
                  value={customBasePriceInput ?? String(boundPriceVnd)}
                  onChange={(e) => setCustomBasePriceInput(e.target.value)}
                  className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                />
              </div>

              <div className="md:col-span-8">
                <div
                  className="mb-[8px] flex flex-wrap items-center gap-[8px]"
                  role="group"
                  aria-label={t('effDisc')}
                >
                  <Button
                    type="button"
                    variant={discountMode === 'fixed' ? 'secondary' : 'outline'}
                    size="sm"
                    aria-pressed={discountMode === 'fixed'}
                    onClick={() => setDiscountMode('fixed')}
                  >
                    VND
                  </Button>
                  <Button
                    type="button"
                    variant={
                      discountMode === 'percent' ? 'secondary' : 'outline'
                    }
                    size="sm"
                    aria-pressed={discountMode === 'percent'}
                    onClick={() => setDiscountMode('percent')}
                  >
                    %
                  </Button>
                </div>

                {discountMode === 'fixed' ? (
                  <div>
                    <label
                      htmlFor={voucherAmountInputId}
                      className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                    >
                      {t('effDisc')} (VND)
                    </label>
                    <Input
                      id={voucherAmountInputId}
                      type="number"
                      min={0}
                      max={MAX_VALID_VND_PRICE}
                      step={50000}
                      value={discountAmountInput}
                      placeholder="0"
                      onChange={(e) => setDiscountAmountInput(e.target.value)}
                      className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor={voucherPercentInputId}
                        className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                      >
                        {t('effDisc')} (0-
                        {formatPercent(MAX_VOUCHER_PERCENT, locale)})
                      </label>
                      <Input
                        id={voucherPercentInputId}
                        type="number"
                        min={0}
                        max={MAX_VOUCHER_PERCENT}
                        step={1}
                        value={discountPercentInput}
                        placeholder="0"
                        onChange={(e) =>
                          setDiscountPercentInput(e.target.value)
                        }
                        className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={voucherCapInputId}
                        className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                      >
                        {t('effCap')}
                      </label>
                      <Input
                        id={voucherCapInputId}
                        type="number"
                        min={0}
                        max={MAX_VALID_VND_PRICE}
                        step={50000}
                        value={discountCapInput}
                        placeholder="0"
                        onChange={(e) => setDiscountCapInput(e.target.value)}
                        className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="md:col-span-12">
                <div className="border-t-[1px] border-solid border-border-subtle pt-[12px]">
                  <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                    <Button
                      type="button"
                      variant={tradeInEnabled ? 'secondary' : 'outline'}
                      size="sm"
                      aria-pressed={tradeInEnabled}
                      onClick={() => setTradeInEnabled((prev) => !prev)}
                      data-testid="effective-trade-in-toggle-btn"
                    >
                      {t('effTrade')}
                    </Button>

                    <div
                      className="flex flex-wrap items-center gap-[4px]"
                      role="group"
                      aria-label={t('effTerm')}
                    >
                      {INSTALLMENT_TERMS.map((term) => (
                        <Button
                          key={String(term)}
                          type="button"
                          variant={
                            installmentTerm === term ? 'primary' : 'outline'
                          }
                          size="sm"
                          aria-pressed={installmentTerm === term}
                          onClick={() => setInstallmentTerm(term)}
                        >
                          {term === 'cash'
                            ? t('effCash')
                            : t('valueCalcMonthsBtn', {
                                months: term,
                              })}
                        </Button>
                      ))}
                    </div>
                  </div>

                  {tradeInEnabled && (
                    <div className="mb-[12px] grid grid-cols-1 gap-[8px] md:grid-cols-3">
                      <div>
                        <label
                          htmlFor={oldBenchmarkInputId}
                          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                        >
                          {t('effOld')}
                        </label>
                        <Input
                          id={oldBenchmarkInputId}
                          type="number"
                          min={0}
                          max={MAX_VALID_VND_PRICE}
                          step={100000}
                          value={oldBenchmarkInput}
                          placeholder="0"
                          onChange={(e) => setOldBenchmarkInput(e.target.value)}
                          className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={tradeInBonusInputId}
                          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                        >
                          {t('effBonus')}
                        </label>
                        <Input
                          id={tradeInBonusInputId}
                          type="number"
                          min={0}
                          max={MAX_VALID_VND_PRICE}
                          step={100000}
                          value={tradeInBonusInput}
                          placeholder="0"
                          onChange={(e) => setTradeInBonusInput(e.target.value)}
                          className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                        />
                      </div>
                      <div className="flex flex-col justify-end">
                        <div
                          className="flex flex-wrap gap-[4px]"
                          role="group"
                          aria-label={t('effTrade')}
                        >
                          {(
                            [
                              'grade_1_mint',
                              'grade_2_light_wear',
                              'grade_3_battery_under_85',
                            ] as const
                          ).map((tier, idx) => {
                            const pct = Math.round(
                              TRADE_IN_CONDITION_FACTORS[tier] * 100
                            );
                            return (
                              <Button
                                key={tier}
                                type="button"
                                variant={
                                  conditionTier === tier
                                    ? 'secondary'
                                    : 'outline'
                                }
                                size="sm"
                                aria-pressed={conditionTier === tier}
                                onClick={() => setConditionTier(tier)}
                              >
                                {t('effC', { n: idx + 1 })} (
                                {formatPercent(pct, locale)})
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {installmentTerm !== 'cash' && (
                    <div className="mb-[12px] grid grid-cols-1 gap-[8px] md:grid-cols-3">
                      <div>
                        <label
                          htmlFor={installmentFeeInputId}
                          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                        >
                          {t('effFee')} (0-
                          {formatPercent(MAX_INSTALLMENT_FEE_PERCENT, locale)})
                        </label>
                        <Input
                          id={installmentFeeInputId}
                          type="number"
                          min={0}
                          max={MAX_INSTALLMENT_FEE_PERCENT}
                          step={0.5}
                          value={installmentFeeInput}
                          onChange={(e) =>
                            setInstallmentFeeInput(e.target.value)
                          }
                          className="rate-tabular h-9 border-[var(--rate-input-border)] text-[13px] placeholder:text-fg-muted!"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="mt-[12px] grid grid-cols-1 gap-[12px] md:grid-cols-12">
              <Card className="h-full p-[12px] md:col-span-4">
                <div className="mb-[4px] text-[13px] text-fg-secondary">
                  {t('effNet')}
                </div>
                <div
                  className="rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-fg-primary"
                  data-testid="effective-net-payable"
                >
                  {formatPriceVnd(effectiveResult.netCashPayableVnd, locale)}
                </div>
                {effectiveResult.voucherSavingsVnd > 0 && (
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {t('effDisc')}: -
                    {formatPriceVnd(effectiveResult.voucherSavingsVnd, locale)}
                  </div>
                )}
              </Card>

              {tradeInEnabled && effectiveResult.oldDeviceBenchmarkVnd > 0 && (
                <Card className="h-full p-[12px] md:col-span-4">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('effStore')} / {t('effSelf')}
                  </div>
                  <div className="rate-tabular mb-[4px] text-[13px] text-fg-primary">
                    {t('effStore')}:{' '}
                    {formatPriceVnd(
                      effectiveResult.storeTradeInCreditVnd,
                      locale
                    )}{' '}
                    / {t('effSelf')}:{' '}
                    {formatPriceVnd(
                      effectiveResult.oldDeviceBenchmarkVnd,
                      locale
                    )}
                  </div>
                  <div
                    className={`rate-tabular text-[13px] font-semibold ${
                      effectiveResult.selfResaleComparisonDeltaVnd > 0
                        ? 'text-ink-success'
                        : effectiveResult.selfResaleComparisonDeltaVnd < 0
                          ? 'text-status-warn-fg'
                          : 'text-fg-muted'
                    }`}
                  >
                    {effectiveResult.selfResaleComparisonDeltaVnd === 0
                      ? `${t('effStore')} = ${t('effSelf')}`
                      : effectiveResult.netCashPayableVnd === 0 &&
                          effectiveResult.selfResaleNetPayableVnd === 0
                        ? `${
                            effectiveResult.selfResaleComparisonDeltaVnd > 0
                              ? t('effStore')
                              : t('effSelf')
                          }: +${formatPriceVnd(
                            Math.abs(
                              effectiveResult.selfResaleComparisonDeltaVnd
                            ),
                            locale
                          )}`
                        : effectiveResult.selfResaleComparisonDeltaVnd > 0
                          ? `${t('effStore')}: ${t('cheaperByBadge', {
                              amount: formatNumber(
                                effectiveResult.selfResaleComparisonDeltaVnd,
                                locale
                              ),
                            })}`
                          : `${t('effSelf')}: ${t('cheaperByBadge', {
                              amount: formatNumber(
                                Math.abs(
                                  effectiveResult.selfResaleComparisonDeltaVnd
                                ),
                                locale
                              ),
                            })}`}
                  </div>
                </Card>
              )}

              <Card
                className={
                  tradeInEnabled && effectiveResult.oldDeviceBenchmarkVnd > 0
                    ? 'h-full p-[12px] md:col-span-4'
                    : 'h-full p-[12px] md:col-span-8'
                }
              >
                <div className="mb-[4px] text-[13px] text-fg-secondary">
                  {installmentTerm === 'cash'
                    ? t('effCash')
                    : `${t('effTerm')} (${t('valueCalcMonthsBtn', {
                        months: effectiveResult.installmentMonths,
                      })})`}
                </div>
                {installmentTerm === 'cash' ? (
                  <div className="rate-tabular mb-[0px] text-[1.125rem] leading-tight font-bold text-fg-primary">
                    {formatPriceVnd(effectiveResult.netCashPayableVnd, locale)}
                  </div>
                ) : (
                  <>
                    <div className="rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-ink-danger">
                      {formatPriceVnd(
                        effectiveResult.monthlyPaymentVnd,
                        locale,
                        {
                          symbol: t('valueCalcPerMonthUnit'),
                        }
                      )}
                    </div>
                    <div className="rate-tabular text-[13px] text-fg-secondary">
                      {t('effFee')}:{' '}
                      {formatPriceVnd(effectiveResult.conversionFeeVnd, locale)}{' '}
                      / {t('effTotal')}:{' '}
                      {formatPriceVnd(effectiveResult.totalPaidVnd, locale)}
                      {effectiveResult.totalDiffVsCashVnd > 0
                        ? ` (+${formatPriceVnd(
                            effectiveResult.totalDiffVsCashVnd,
                            locale
                          )})`
                        : ''}
                    </div>
                  </>
                )}
              </Card>
            </div>

            <p
              className="mt-[12px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!"
              data-testid="effective-price-disclaimer"
            >
              {t('effNote')}
            </p>
          </Card>
        )}
      </div>
    </Card>
  );
}
