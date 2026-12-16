/**
 * Pure Effective Price, Trade-In Reality Check, and 0% Installment Calculator.
 *
 * All VND arithmetic operates on strict finite integers clamped to
 * [0, MAX_VALID_VND_PRICE], rejecting NaN, Infinity, and negative inputs.
 * Results are reference estimates from user-supplied inputs and catalog
 * offers, never binding retailer quotes.
 */

import {
  classifySellerChannel,
  detectProductOrigin,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  MAX_VALID_VND_PRICE,
  type ProductOrigin,
  type SellerChannel,
} from '@repo/shared-data/rules';
import { isOfferCurrent, type OfferAvailability } from './product-market-stats';

export type VoucherDiscountMode = 'fixed' | 'percent';

export type TradeInConditionTier =
  'grade_1_mint' | 'grade_2_light_wear' | 'grade_3_battery_under_85';

export type InstallmentTerm = 'cash' | 3 | 6 | 9 | 12;

export const MAX_VOUCHER_PERCENT = 80;
export const MAX_INSTALLMENT_FEE_PERCENT = 15;
export const INSTALLMENT_TERMS: readonly InstallmentTerm[] = [
  'cash',
  3,
  6,
  9,
  12,
];

export const TRADE_IN_CONDITION_FACTORS: Record<TradeInConditionTier, number> =
  {
    grade_1_mint: 1,
    grade_2_light_wear: 0.85,
    grade_3_battery_under_85: 0.7,
  };

export interface EffectivePriceInput {
  readonly basePriceVnd: number;
  readonly discountMode?: VoucherDiscountMode;
  readonly discountAmountVnd?: number;
  readonly discountPercent?: number;
  /** Optional VND cap when discountMode is 'percent'. 0 or null/undefined means uncapped. */
  readonly discountMaxCapVnd?: number | null;
  readonly tradeInEnabled?: boolean;
  readonly oldDeviceResaleBenchmarkVnd?: number;
  readonly tradeInConditionTier?: TradeInConditionTier;
  readonly tradeInBonusVnd?: number;
  readonly installmentTerm?: InstallmentTerm;
  /** Conversion fee % (0..15, default 0). Applied only when installmentTerm !== 'cash'. */
  readonly installmentFeePercent?: number;
}

export interface EffectivePriceResult {
  readonly basePriceVnd: number;
  readonly discountMode: VoucherDiscountMode;
  readonly discountPercentApplied: number;
  readonly discountCapAppliedVnd: number | null;
  readonly voucherSavingsVnd: number;
  readonly priceAfterVoucherVnd: number;
  readonly tradeInEnabled: boolean;
  readonly tradeInConditionTier: TradeInConditionTier;
  readonly tradeInConditionPct: number;
  readonly oldDeviceBenchmarkVnd: number;
  readonly conditionAdjustedTradeInVnd: number;
  readonly tradeInBonusVnd: number;
  readonly storeTradeInCreditVnd: number;
  /** Positive: store trade-in returns more than self-resale; negative: self-resale wins. */
  readonly selfResaleComparisonDeltaVnd: number;
  readonly netCashPayableVnd: number;
  readonly selfResaleNetPayableVnd: number;
  readonly installmentTerm: InstallmentTerm;
  readonly installmentMonths: 0 | 3 | 6 | 9 | 12;
  readonly installmentFeePercent: number;
  readonly conversionFeeVnd: number;
  readonly totalPaidVnd: number;
  readonly monthlyPaymentVnd: number;
  readonly totalDiffVsCashVnd: number;
}

export interface EffectivePriceOfferCandidate {
  readonly id: string;
  readonly platform: string;
  readonly title: string;
  readonly price_current: number;
  readonly availability?: OfferAvailability | null;
  readonly merchant?: {
    readonly name?: string | null;
    readonly is_official?: boolean | null;
    readonly risk_score?: number | null;
  } | null;
}

export interface SelectedOfferCandidate<
  T extends EffectivePriceOfferCandidate = EffectivePriceOfferCandidate,
> {
  readonly offer: T;
  readonly priceVnd: number;
  readonly origin: ProductOrigin;
  readonly sellerChannel: SellerChannel;
  readonly trustScore: number | null;
}

export interface EffectivePriceBaseSelection<
  T extends EffectivePriceOfferCandidate = EffectivePriceOfferCandidate,
> {
  readonly bestPlausibleOffer: SelectedOfferCandidate<T> | null;
  readonly bestOfficialVnaOffer: SelectedOfferCandidate<T> | null;
  readonly bestPlausiblePriceVnd: number;
  readonly bestOfficialVnaPriceVnd: number | null;
}

const MAX_OFFERS = 5_000;
const MAX_CLONE_KEYS = 256;
const MAX_ID_LEN = 256;
const MAX_PLATFORM_LEN = 64;
const MAX_TITLE_LEN = 512;
const MAX_MERCHANT_NAME_LEN = 256;
const MAX_OBSERVED_AT_LEN = 64;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const NON_DECIMAL_PREFIX_RE = /^[+-]?0[xbo]/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  // Allow plain-prototype objects (e.g. Object.create({ ... })); own keys are
  // still read exclusively via ownProp, while Date/Map/Set/class instances are rejected.
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function hasOwnKey(obj: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function ownString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number
): string {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : '';
}

function ownOptionalString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number
): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : null;
}

function ownOptionalBoolean(
  obj: Record<string, unknown>,
  key: string
): boolean | null {
  const value = ownProp(obj, key);
  return typeof value === 'boolean' ? value : null;
}

function ownOptionalFiniteNumber(
  obj: Record<string, unknown>,
  key: string
): number | null {
  const value = ownProp(obj, key);
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : null;
}

function toOfferAvailabilityValue(raw: unknown): OfferAvailability | null {
  return raw === 'in_stock' || raw === 'out_of_stock' || raw === 'discontinued'
    ? raw
    : null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forOwnArrayElements(
  raw: unknown,
  visit: (element: unknown) => void,
  maxVisited = MAX_OFFERS
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxVisited; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let element: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      element = raw[Number(key)];
    } catch {
      continue;
    }
    visited += 1;
    visit(element);
  }
}

function cloneOwnProperties(
  obj: Record<string, unknown>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return copy;
  }
  let copied = 0;
  for (let i = 0; i < keys.length && copied < MAX_CLONE_KEYS; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    setOwnProperty(copy, key, ownProp(obj, key));
    copied += 1;
  }
  return copy;
}

function parseFiniteNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : Number.NaN;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return Number.NaN;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      NON_DECIMAL_PREFIX_RE.test(trimmed)
    ) {
      return Number.NaN;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Sanitizes any VND input into a finite integer clamped to [0, MAX_VALID_VND_PRICE].
 * Rejects NaN, Infinity, negative numbers, and non-numeric values to 0.
 */
export function sanitizeVndAmount(raw: unknown): number {
  const num = parseFiniteNumber(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return normalizeZero(Math.min(MAX_VALID_VND_PRICE, Math.round(num)));
}

function sanitizePositiveCatalogPrice(raw: unknown): number {
  const num = parseFiniteNumber(raw);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) return 0;
  return normalizeZero(Math.round(num));
}

/**
 * Sanitizes a percentage input into [0, maxPercent] rounded to 2 decimal places.
 */
function sanitizeClampedPercent(raw: unknown, maxPercent: number): number {
  const num = parseFiniteNumber(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const clamped = Math.min(maxPercent, num);
  return normalizeZero(Math.round(clamped * 100) / 100);
}

function normalizeConditionTier(raw: unknown): TradeInConditionTier {
  if (
    typeof raw === 'string' &&
    !UNSAFE_KEYS.has(raw) &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    Object.hasOwn(TRADE_IN_CONDITION_FACTORS, raw)
  ) {
    return raw as TradeInConditionTier;
  }
  return 'grade_1_mint';
}

function normalizeInstallmentTerm(raw: unknown): InstallmentTerm {
  if (raw === 3 || raw === 6 || raw === 9 || raw === 12) return raw;
  return 'cash';
}

export function computeEffectivePrice(
  input: EffectivePriceInput | null | undefined
): EffectivePriceResult {
  const safeInput: Record<string, unknown> = isPlainRecord(input) ? input : {};
  const basePriceVnd = sanitizeVndAmount(ownProp(safeInput, 'basePriceVnd'));
  const discountMode: VoucherDiscountMode =
    ownProp(safeInput, 'discountMode') === 'percent' ? 'percent' : 'fixed';
  const tradeInConditionTier = normalizeConditionTier(
    ownProp(safeInput, 'tradeInConditionTier')
  );
  const tradeInConditionFactor =
    TRADE_IN_CONDITION_FACTORS[tradeInConditionTier];
  const tradeInConditionPct = Math.round(tradeInConditionFactor * 100);
  const tradeInEnabled = ownProp(safeInput, 'tradeInEnabled') === true;
  const installmentTerm = normalizeInstallmentTerm(
    ownProp(safeInput, 'installmentTerm')
  );
  const installmentMonths: 0 | 3 | 6 | 9 | 12 =
    installmentTerm === 'cash' ? 0 : installmentTerm;
  const rawInstallmentFeePct =
    installmentTerm === 'cash'
      ? 0
      : sanitizeClampedPercent(
          ownProp(safeInput, 'installmentFeePercent'),
          MAX_INSTALLMENT_FEE_PERCENT
        );

  if (basePriceVnd <= 0) {
    return {
      basePriceVnd: 0,
      discountMode,
      discountPercentApplied: 0,
      discountCapAppliedVnd: null,
      voucherSavingsVnd: 0,
      priceAfterVoucherVnd: 0,
      tradeInEnabled,
      tradeInConditionTier,
      tradeInConditionPct,
      oldDeviceBenchmarkVnd: 0,
      conditionAdjustedTradeInVnd: 0,
      tradeInBonusVnd: 0,
      storeTradeInCreditVnd: 0,
      selfResaleComparisonDeltaVnd: 0,
      netCashPayableVnd: 0,
      selfResaleNetPayableVnd: 0,
      installmentTerm,
      installmentMonths,
      installmentFeePercent: rawInstallmentFeePct,
      conversionFeeVnd: 0,
      totalPaidVnd: 0,
      monthlyPaymentVnd: 0,
      totalDiffVsCashVnd: 0,
    };
  }

  let voucherSavingsVnd = 0;
  let discountPercentApplied = 0;
  let discountCapAppliedVnd: number | null = null;

  if (discountMode === 'percent') {
    discountPercentApplied = sanitizeClampedPercent(
      ownProp(safeInput, 'discountPercent'),
      MAX_VOUCHER_PERCENT
    );
    const rawPctSavings = Math.round(
      (basePriceVnd * discountPercentApplied) / 100
    );
    const capVnd = sanitizeVndAmount(ownProp(safeInput, 'discountMaxCapVnd'));
    if (capVnd > 0) {
      discountCapAppliedVnd = capVnd;
      voucherSavingsVnd = Math.min(basePriceVnd, rawPctSavings, capVnd);
    } else {
      voucherSavingsVnd = Math.min(basePriceVnd, rawPctSavings);
    }
  } else {
    voucherSavingsVnd = Math.min(
      basePriceVnd,
      sanitizeVndAmount(ownProp(safeInput, 'discountAmountVnd'))
    );
  }

  const priceAfterVoucherVnd = Math.max(0, basePriceVnd - voucherSavingsVnd);

  let oldDeviceBenchmarkVnd = 0;
  let conditionAdjustedTradeInVnd = 0;
  let tradeInBonusVnd = 0;
  let storeTradeInCreditVnd = 0;
  let selfResaleComparisonDeltaVnd = 0;

  if (tradeInEnabled) {
    oldDeviceBenchmarkVnd = sanitizeVndAmount(
      ownProp(safeInput, 'oldDeviceResaleBenchmarkVnd')
    );
    if (oldDeviceBenchmarkVnd > 0) {
      conditionAdjustedTradeInVnd = Math.min(
        MAX_VALID_VND_PRICE,
        Math.round(oldDeviceBenchmarkVnd * tradeInConditionFactor)
      );
      tradeInBonusVnd = sanitizeVndAmount(
        ownProp(safeInput, 'tradeInBonusVnd')
      );
      storeTradeInCreditVnd = Math.min(
        MAX_VALID_VND_PRICE,
        conditionAdjustedTradeInVnd + tradeInBonusVnd
      );
      selfResaleComparisonDeltaVnd = normalizeZero(
        storeTradeInCreditVnd - oldDeviceBenchmarkVnd
      );
    }
  }

  const netCashPayableVnd = normalizeZero(
    Math.max(0, priceAfterVoucherVnd - storeTradeInCreditVnd)
  );
  const selfResaleNetPayableVnd = normalizeZero(
    Math.max(0, priceAfterVoucherVnd - oldDeviceBenchmarkVnd)
  );

  if (installmentTerm === 'cash') {
    return {
      basePriceVnd,
      discountMode,
      discountPercentApplied,
      discountCapAppliedVnd,
      voucherSavingsVnd,
      priceAfterVoucherVnd,
      tradeInEnabled,
      tradeInConditionTier,
      tradeInConditionPct,
      oldDeviceBenchmarkVnd,
      conditionAdjustedTradeInVnd,
      tradeInBonusVnd,
      storeTradeInCreditVnd,
      selfResaleComparisonDeltaVnd,
      netCashPayableVnd,
      selfResaleNetPayableVnd,
      installmentTerm: 'cash',
      installmentMonths: 0,
      installmentFeePercent: 0,
      conversionFeeVnd: 0,
      totalPaidVnd: netCashPayableVnd,
      monthlyPaymentVnd: 0,
      totalDiffVsCashVnd: 0,
    };
  }

  const conversionFeeVnd = normalizeZero(
    Math.min(
      MAX_VALID_VND_PRICE,
      Math.round((netCashPayableVnd * rawInstallmentFeePct) / 100)
    )
  );
  const totalPaidVnd = normalizeZero(
    Math.min(MAX_VALID_VND_PRICE, netCashPayableVnd + conversionFeeVnd)
  );
  const monthlyPaymentVnd = normalizeZero(
    Math.round(totalPaidVnd / installmentTerm)
  );
  const totalDiffVsCashVnd = normalizeZero(
    Math.max(0, totalPaidVnd - netCashPayableVnd)
  );

  return {
    basePriceVnd,
    discountMode,
    discountPercentApplied,
    discountCapAppliedVnd,
    voucherSavingsVnd,
    priceAfterVoucherVnd,
    tradeInEnabled,
    tradeInConditionTier,
    tradeInConditionPct,
    oldDeviceBenchmarkVnd,
    conditionAdjustedTradeInVnd,
    tradeInBonusVnd,
    storeTradeInCreditVnd,
    selfResaleComparisonDeltaVnd,
    netCashPayableVnd,
    selfResaleNetPayableVnd,
    installmentTerm,
    installmentMonths,
    installmentFeePercent: rawInstallmentFeePct,
    conversionFeeVnd,
    totalPaidVnd,
    monthlyPaymentVnd,
    totalDiffVsCashVnd,
  };
}

function channelSortRank(channel: SellerChannel): number {
  if (channel === 'authorized_vat') return 0;
  if (channel === 'official_mall') return 1;
  return 2;
}

function comparePlausibleCandidates<T extends EffectivePriceOfferCandidate>(
  a: SelectedOfferCandidate<T>,
  b: SelectedOfferCandidate<T>
): number {
  if (a.priceVnd !== b.priceVnd) return a.priceVnd - b.priceVnd;
  const rankDiff =
    channelSortRank(a.sellerChannel) - channelSortRank(b.sellerChannel);
  if (rankDiff !== 0) return rankDiff;
  return (b.trustScore ?? -1) - (a.trustScore ?? -1);
}

function safeOfferTrustScore(riskScore: unknown): number | null {
  const num = parseFiniteNumber(riskScore);
  if (!Number.isFinite(num)) return null;
  const clampedRisk = Math.max(0, Math.min(100, Math.round(num)));
  return normalizeZero(100 - clampedRisk);
}

interface SanitizedMerchantSnapshot {
  readonly name: string | null;
  readonly is_official: boolean | null;
  readonly risk_score: number | null;
}

interface NormalizedOfferEntry<T extends EffectivePriceOfferCandidate> {
  readonly offer: T;
  readonly plausibilitySnapshot: {
    readonly id: string;
    readonly platform: string;
    readonly title: string;
    readonly price_current: number;
    readonly availability: OfferAvailability | null;
    readonly observed_at: string | null;
  };
  readonly priceVnd: number;
  readonly merchantSnapshot: SanitizedMerchantSnapshot | null;
  readonly trustScore: number | null;
}

function sanitizeOfferMerchant(rawMerchant: unknown): {
  readonly snapshot: SanitizedMerchantSnapshot;
  readonly trustScore: number | null;
  readonly record: Record<string, unknown>;
} | null {
  if (!isPlainRecord(rawMerchant)) return null;
  const name = ownOptionalString(rawMerchant, 'name', MAX_MERCHANT_NAME_LEN);
  const isOfficial = ownOptionalBoolean(rawMerchant, 'is_official');
  const rawRiskScore = ownProp(rawMerchant, 'risk_score');
  const riskScore = ownOptionalFiniteNumber(rawMerchant, 'risk_score');
  const trustScore = safeOfferTrustScore(rawRiskScore);

  const record = cloneOwnProperties(rawMerchant);
  setOwnProperty(record, 'name', name);
  setOwnProperty(record, 'is_official', isOfficial);
  setOwnProperty(record, 'risk_score', riskScore);

  return {
    snapshot: {
      name,
      is_official: isOfficial,
      risk_score: riskScore,
    },
    trustScore,
    record,
  };
}

function normalizeOfferEntry<T extends EffectivePriceOfferCandidate>(
  raw: unknown
): NormalizedOfferEntry<T> | null {
  if (!isPlainRecord(raw)) return null;

  const id = ownString(raw, 'id', MAX_ID_LEN);
  const platform = ownString(raw, 'platform', MAX_PLATFORM_LEN);
  const title = ownString(raw, 'title', MAX_TITLE_LEN);
  const priceVnd = sanitizePositiveCatalogPrice(ownProp(raw, 'price_current'));
  const availability = toOfferAvailabilityValue(ownProp(raw, 'availability'));
  const observedAt = ownOptionalString(raw, 'observed_at', MAX_OBSERVED_AT_LEN);
  // Exclude `updated_at` from staleness gating (`isOfferCurrent`) so non-crawl
  // row touches neither resurrect stale offers nor reject uncrawled (`last_crawled_at: null`)
  // offers; `cloneOwnProperties(raw)` below still preserves `updated_at` for
  // MCP freshness reporting.
  const candidateObsTimestamps = [
    observedAt,
    ownOptionalString(raw, 'price_observed_at', MAX_OBSERVED_AT_LEN),
    ownOptionalString(raw, 'last_crawled_at', MAX_OBSERVED_AT_LEN),
  ];
  let plausibilityObservedAt: string | null = observedAt;
  let newestObsMs = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < candidateObsTimestamps.length; i += 1) {
    const candidate = candidateObsTimestamps[i];
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && ms > newestObsMs) {
      newestObsMs = ms;
      plausibilityObservedAt = candidate;
    }
  }

  const plausibilitySnapshot = {
    id,
    platform,
    title,
    price_current: priceVnd,
    availability,
    observed_at: plausibilityObservedAt,
  };

  if (!isOfferCurrent(plausibilitySnapshot)) {
    return null;
  }

  const merchantResult = sanitizeOfferMerchant(ownProp(raw, 'merchant'));
  const sanitizedOffer = cloneOwnProperties(raw);
  setOwnProperty(sanitizedOffer, 'id', id);
  setOwnProperty(sanitizedOffer, 'platform', platform);
  setOwnProperty(sanitizedOffer, 'title', title);
  setOwnProperty(
    sanitizedOffer,
    'price_current',
    ownOptionalFiniteNumber(raw, 'price_current') ?? priceVnd
  );
  setOwnProperty(sanitizedOffer, 'availability', availability);
  if (hasOwnKey(raw, 'observed_at')) {
    setOwnProperty(sanitizedOffer, 'observed_at', observedAt);
  }
  setOwnProperty(
    sanitizedOffer,
    'merchant',
    merchantResult ? merchantResult.record : null
  );

  return {
    offer: sanitizedOffer as unknown as T,
    plausibilitySnapshot,
    priceVnd,
    merchantSnapshot: merchantResult ? merchantResult.snapshot : null,
    trustScore: merchantResult ? merchantResult.trustScore : null,
  };
}

/**
 * Picks the best plausible in-stock offer overall and best plausible in-stock
 * Official VN/A offer, ignoring unavailable and bait-price listings.
 */
export function selectEffectivePriceBaseOffers<
  T extends EffectivePriceOfferCandidate,
>(
  offers: readonly T[] | null | undefined,
  fallbackMinPriceVnd: number
): EffectivePriceBaseSelection<T> {
  const safeFallback = sanitizePositiveCatalogPrice(fallbackMinPriceVnd);
  if (!safeIsArray(offers) || safeArrayLength(offers) === 0) {
    return {
      bestPlausibleOffer: null,
      bestOfficialVnaOffer: null,
      bestPlausiblePriceVnd: safeFallback,
      bestOfficialVnaPriceVnd: null,
    };
  }

  const inStockEntries: NormalizedOfferEntry<T>[] = [];
  const inStockSnapshots: NormalizedOfferEntry<T>['plausibilitySnapshot'][] =
    [];
  forOwnArrayElements(offers, (raw) => {
    const entry = normalizeOfferEntry<T>(raw);
    if (entry) {
      appendItem(inStockEntries, entry);
      appendItem(inStockSnapshots, entry.plausibilitySnapshot);
    }
  });
  if (inStockEntries.length === 0) {
    return {
      bestPlausibleOffer: null,
      bestOfficialVnaOffer: null,
      bestPlausiblePriceVnd: safeFallback,
      bestOfficialVnaPriceVnd: null,
    };
  }
  const implausibleIds = implausiblyLowOfferIds(inStockSnapshots);

  let bestPlausibleOffer: SelectedOfferCandidate<T> | null = null;
  let bestOfficialVnaOffer: SelectedOfferCandidate<T> | null = null;

  for (let i = 0; i < inStockEntries.length; i += 1) {
    const entry = inStockEntries[i]!;
    if (
      isOfferImplausiblyLowAgainstInStock(
        entry.plausibilitySnapshot,
        inStockSnapshots,
        implausibleIds
      )
    ) {
      continue;
    }
    if (entry.priceVnd <= 0) continue;

    const origin = detectProductOrigin(entry.plausibilitySnapshot.title);
    const sellerChannel = classifySellerChannel({
      platform: entry.plausibilitySnapshot.platform,
      isOfficial: entry.merchantSnapshot?.is_official ?? null,
      merchantName: entry.merchantSnapshot?.name ?? null,
      title: entry.plausibilitySnapshot.title,
    });

    const candidate: SelectedOfferCandidate<T> = {
      offer: entry.offer,
      priceVnd: entry.priceVnd,
      origin,
      sellerChannel,
      trustScore: entry.trustScore,
    };

    if (
      !bestPlausibleOffer ||
      comparePlausibleCandidates(candidate, bestPlausibleOffer) < 0
    ) {
      bestPlausibleOffer = candidate;
    }
    if (
      origin === 'official_vna' &&
      (!bestOfficialVnaOffer ||
        comparePlausibleCandidates(candidate, bestOfficialVnaOffer) < 0)
    ) {
      bestOfficialVnaOffer = candidate;
    }
  }

  return {
    bestPlausibleOffer,
    bestOfficialVnaOffer,
    bestPlausiblePriceVnd: bestPlausibleOffer?.priceVnd ?? safeFallback,
    bestOfficialVnaPriceVnd: bestOfficialVnaOffer?.priceVnd ?? null,
  };
}

/**
 * Extracts up to two lightweight candidate offers (best overall + best Official
 * VN/A) for client serialization on product detail pages without duplicating
 * full offer telemetry and merchant breakdown payloads into RSC HTML.
 */
export function pickEffectivePriceCandidates<
  T extends EffectivePriceOfferCandidate,
>(
  offers: readonly T[] | null | undefined,
  fallbackMinPriceVnd: number
): EffectivePriceOfferCandidate[] {
  const { bestPlausibleOffer, bestOfficialVnaOffer } =
    selectEffectivePriceBaseOffers(offers, fallbackMinPriceVnd);
  const picked: EffectivePriceOfferCandidate[] = [];
  const seen = new Set<string>();
  const candidates: readonly (SelectedOfferCandidate<T> | null)[] = [
    bestPlausibleOffer,
    bestOfficialVnaOffer,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate || !isPlainRecord(candidate.offer)) continue;
    const raw = candidate.offer;
    const id = ownString(raw, 'id', MAX_ID_LEN);
    if (seen.has(id)) continue;
    seen.add(id);
    const availability = toOfferAvailabilityValue(ownProp(raw, 'availability'));
    const rawMerchant = ownProp(raw, 'merchant');
    const merchant = isPlainRecord(rawMerchant)
      ? {
          name: ownOptionalString(rawMerchant, 'name', MAX_MERCHANT_NAME_LEN),
          is_official: ownOptionalBoolean(rawMerchant, 'is_official'),
          risk_score: ownOptionalFiniteNumber(rawMerchant, 'risk_score'),
        }
      : null;
    appendItem(picked, {
      id,
      platform: ownString(raw, 'platform', MAX_PLATFORM_LEN),
      title: ownString(raw, 'title', MAX_TITLE_LEN),
      price_current:
        ownOptionalFiniteNumber(raw, 'price_current') ?? candidate.priceVnd,
      availability,
      merchant,
    });
  }
  return picked;
}
