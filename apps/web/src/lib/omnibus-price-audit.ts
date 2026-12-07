/**
 * EU Omnibus 30-Day Prior Price-Floor Audit & 90-Day Cycle Buy-vs-Wait Engine
 * (Package 8A Feature F1, DOS/Rate#1863).
 *
 * Inspired by Hlidac shopu (EU Directive 2019/2161 Article 6a) and Keepa/Prisjakt
 * 90-day price-cycle percentiles. Pure, deterministic, client-safe TypeScript:
 * zero database DDL, zero server-only imports, and strict window honesty.
 */
import {
  IMPLAUSIBLY_LOW_RATIO,
  MAX_VALID_VND_PRICE,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  implausiblyLowIndexes,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import type { RadarSignal } from '@/lib/deal-radar';
import {
  formatListingPrice,
  formatPlainPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';

const DAY_MS = 86_400_000;
const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;
const MAX_ARRAY_ITEMS = 20_000;
const MAX_SET_ITEMS = 10_000;
const MAX_ITERATOR_STEPS = 20_000;
const MAX_OFFER_ID_LEN = 256;
const MAX_LOCALE_LEN = 32;
const MAX_SLUG_LEN = 512;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const VALID_WINDOW_STATUSES: ReadonlySet<string> = new Set<OmnibusWindowStatus>(
  [
    'omnibus_30d_certified',
    'partial_window',
    'blackout_gap',
    'insufficient_history',
  ]
);
const VALID_VERDICTS: ReadonlySet<string> = new Set<OmnibusAuditVerdict>([
  'fake_strikethrough_above_floor',
  'exaggerated_strikethrough',
  'verified_omnibus_reduction',
  'below_30d_floor',
  'at_or_above_30d_floor',
  'unverified_window',
]);
const VALID_CYCLE_SIGNALS: ReadonlySet<string> = new Set<Cycle90dSignalKind>([
  'buy_now_floor',
  'fair_market',
  'above_recent_floor',
  'insufficient_data',
]);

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
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function setItem<T>(list: T[], index: number, item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, index, desc);
}

function readDenseOwnArray(
  raw: unknown,
  maxItems = MAX_ARRAY_ITEMS
): unknown[] {
  if (!safeIsArray(raw)) return [];
  let length: number;
  try {
    length = raw.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const items: unknown[] = [];
  for (let i = 0; i < keys.length && items.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(items, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return items;
}

function copyDenseArray<T>(items: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    appendItem(out, items[i]!);
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : null;
}

function nonNegIntOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : 0;
}

function finitePriceOrNull(value: unknown): number | null {
  const num = finiteOrNull(value);
  return num != null && num > 0 && num <= MAX_VALID_VND_PRICE ? num : null;
}

function finiteNonNegPriceOrNull(value: unknown): number | null {
  const num = finiteOrNull(value);
  return num != null && num >= 0 && num <= MAX_VALID_VND_PRICE ? num : null;
}

function finiteDeltaOrNull(value: unknown): number | null {
  const num = finiteOrNull(value);
  return num != null && Math.abs(num) <= MAX_VALID_VND_PRICE ? num : null;
}

function sanitizeTextWithoutLoneSurrogates(value: string): string {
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

function normalizeCurrencySafe(currency: unknown): 'VND' | 'PCT' {
  if (typeof currency !== 'string' || HAS_LONE_SURROGATE_RE.test(currency)) {
    return 'VND';
  }
  return normalizePriceCurrency(currency);
}

function isNativeSet(value: unknown): value is ReadonlySet<unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function readOwnSetStrings(raw: unknown): string[] {
  if (raw === null || typeof raw !== 'object') return [];
  const out: string[] = [];
  if (isNativeSet(raw)) {
    try {
      for (const item of Set.prototype.values.call(raw)) {
        if (out.length >= MAX_SET_ITEMS) break;
        if (typeof item === 'string') {
          appendItem(out, item);
        }
      }
    } catch {
      return out;
    }
    return out;
  }
  if (!isPlainRecord(raw)) return [];
  try {
    if (!Object.hasOwn(raw, Symbol.iterator)) return [];
    const iterFn = (raw as Record<PropertyKey, unknown>)[Symbol.iterator];
    if (typeof iterFn !== 'function') return [];
    const iterator = (iterFn as () => Iterator<unknown>).call(raw);
    if (!iterator || typeof iterator.next !== 'function') return [];
    let steps = 0;
    let step = iterator.next();
    while (
      steps < MAX_ITERATOR_STEPS &&
      out.length < MAX_SET_ITEMS &&
      step !== null &&
      typeof step === 'object' &&
      !step.done
    ) {
      steps += 1;
      if (typeof step.value === 'string') {
        appendItem(out, step.value);
      }
      step = iterator.next();
    }
  } catch {
    return out;
  }
  return out;
}

function isRecordOfferUnavailable(record: Record<string, unknown>): boolean {
  const availability = ownProp(record, 'availability');
  if (
    availability !== 'in_stock' &&
    availability !== 'out_of_stock' &&
    availability !== 'discontinued'
  ) {
    return false;
  }
  return isOfferUnavailable({ availability });
}

function sanitizeOfferIdToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = truncateUtf16Safe(
    sanitizeTextWithoutLoneSurrogates(raw).replace(CONTROL_CHAR_RE, '').trim(),
    MAX_OFFER_ID_LEN
  );
  return cleaned && !UNSAFE_KEYS.has(cleaned) ? cleaned : '';
}

/** Full days required before certifying EU Omnibus Article 6a 30-day prior floor. */
const OMNIBUS_WINDOW_DAYS = 30;
/** Minimum distinct observed day buckets required to certify a 30-day floor. */
const MIN_OMNIBUS_OBSERVATION_DAYS = 3;
/** Maximum allowed gap (in days) inside the 30-day window before withholding certification. */
const MAX_OMNIBUS_BLACKOUT_GAP_DAYS = 18;
/** Maximum duration (in days) of a new trailing price change treated as the current sale event. */
const MAX_CURRENT_EVENT_TAIL_DAYS = 7;

/** Reference lookback window for Buy-Now vs Wait percentile analysis. */
const CYCLE_90D_WINDOW_DAYS = 90;
/** Minimum distinct observed days required to emit a 90-day percentile call. */
const MIN_CYCLE_90D_POINTS = 5;
/** Minimum observed span (in days) required to emit a 90-day percentile call. */
const MIN_CYCLE_90D_SPAN_DAYS = 14;
/** <= P15 marks the 90-day floor zone ("Buy now"). */
const CYCLE_BUY_NOW_MAX_PERCENTILE = 15;
/** P16..P70 marks stable fair-market pricing; > P70 marks elevated ("Wait for sale"). */
const CYCLE_FAIR_MARKET_MAX_PERCENTILE = 70;
/** Minimum relative 90d price spread (1%) required before calling Buy-Now or Wait. */
const MIN_CYCLE_90D_RELATIVE_SPREAD = 0.01;

type OmnibusWindowStatus =
  | 'omnibus_30d_certified'
  | 'partial_window'
  | 'blackout_gap'
  | 'insufficient_history';

type OmnibusAuditVerdict =
  | 'fake_strikethrough_above_floor'
  | 'exaggerated_strikethrough'
  | 'verified_omnibus_reduction'
  | 'below_30d_floor'
  | 'at_or_above_30d_floor'
  | 'unverified_window';

type Cycle90dSignalKind =
  'buy_now_floor' | 'fair_market' | 'above_recent_floor' | 'insufficient_data';

export type SeasonalSaleFilterMode =
  'all' | 'genuine_sale_drops' | 'inflated_presale_warnings';

export interface OmnibusAuditPointInput {
  readonly product_id?: string | null;
  readonly price: unknown;
  readonly price_original?: unknown;
  readonly recorded_at: unknown;
  readonly source?: string | null;
  readonly availability?: OfferAvailability | null;
  readonly implausiblyLow?: boolean | null;
}

export interface OmnibusReferenceOfferInput {
  readonly id?: string | null;
  readonly product_id?: string | null;
  readonly price_current: number;
  readonly availability?: OfferAvailability | null;
  readonly implausiblyLow?: boolean | null;
}

export interface EvaluateOmnibusPriceAuditParams {
  readonly points: readonly OmnibusAuditPointInput[] | null | undefined;
  /** Current selling price of the listing or best verified offer. */
  readonly currentPriceVnd: unknown;
  /** Seller-claimed strikethrough original/list price, if any. */
  readonly claimedOriginalPriceVnd?: unknown;
  /**
   * Verified in-stock non-bait price used for the 90-day Buy-Now vs Wait call.
   * Defaults to `currentPriceVnd` unless `currentOfferUnavailable` is true;
   * pass `null` explicitly when no verified in-stock offer exists.
   */
  readonly currentInStockPriceVnd?: unknown;
  /** `'offer'` evaluates a single listing series; `'market'` computes daily floor across offers. */
  readonly mode?: 'offer' | 'market';
  readonly currentOfferUnavailable?: boolean;
  readonly currentOfferImplausiblyLow?: boolean;
  readonly referenceOffers?: readonly OmnibusReferenceOfferInput[] | null;
  readonly unavailableOfferIds?: ReadonlySet<string> | null;
  readonly implausibleOfferIds?: ReadonlySet<string> | null;
  readonly minValidPriceVnd?: number;
  /** Listing price currency (`'VND'` default, or `'PCT'` for percent rates). */
  readonly currency?: string | null;
  /** Optional deterministic anchor timestamp in ms; defaults to latest valid point timestamp. */
  readonly referenceTimestampMs?: number | null;
}

interface Cycle90dEvaluation {
  readonly signal: Cycle90dSignalKind;
  readonly percentile: number | null;
  readonly topPercentileDisplay: number | null;
  readonly low90dVnd: number | null;
  readonly high90dVnd: number | null;
  readonly median90dVnd: number | null;
  readonly aboveFloorVnd: number | null;
  readonly aboveFloorPct: number | null;
  readonly observedPointDays: number;
  readonly observedSpanDays90d: number;
}

export interface OmnibusPriceAuditResult {
  readonly currentPriceVnd: number | null;
  readonly claimedOriginalPriceVnd: number | null;
  readonly claimedDiscountVnd: number | null;
  readonly claimedDiscountPct: number | null;
  readonly priorFloorPriceVnd: number | null;
  readonly observedSpanDays: number;
  readonly windowDaysUsed: number;
  readonly isOmnibusCertified: boolean;
  readonly hasBlackoutGap: boolean;
  readonly windowStatus: OmnibusWindowStatus;
  readonly verdict: OmnibusAuditVerdict;
  readonly deltaVsPriorFloorVnd: number | null;
  readonly deltaVsPriorFloorPct: number | null;
  readonly claimedVsPriorFloorMarkupVnd: number | null;
  readonly claimedVsPriorFloorMarkupPct: number | null;
  readonly validObservationCount: number;
  readonly cycle90d: Cycle90dEvaluation;
  readonly currency?: 'VND' | 'PCT';
}

type OmnibusVerdictMessageKey =
  | 'oTitle'
  | 'oOk'
  | 'oPart'
  | 'oGap'
  | 'oPend'
  | 'oFlr'
  | 'oCur'
  | 'oClaim'
  | 'oNoOrig'
  | 'oMarkup'
  | 'oAlign'
  | 'oDrop'
  | 'oFake'
  | 'oUp'
  | 'oFlat'
  | 'oNeed'
  | 'oNoteP'
  | 'oNoteG'
  | 'oCyc'
  | 'oBuy'
  | 'oFair'
  | 'oWait'
  | 'oRng'
  | 'oCycP'
  | 'oCycN';

export type OmnibusVerdictTranslator = (
  key: OmnibusVerdictMessageKey,
  values?: Record<string, string | number>
) => string;

export interface FormattedOmnibusAuditCopy {
  readonly cardTitle: string;
  readonly statusBadgeText: string;
  readonly statusBadgeTone: 'good' | 'warn' | 'bad' | 'neutral';
  readonly colCurrentTitle: string;
  readonly currentPriceText: string;
  readonly claimedBadgeText: string | null;
  readonly currentSubText: string;
  readonly currentSubTone: 'bad' | 'good' | 'neutral';
  readonly colFloorTitle: string;
  readonly floorPriceText: string;
  readonly floorDeltaText: string;
  readonly floorDeltaTone: 'good' | 'bad' | 'neutral';
  readonly floorDisclaimerText: string | null;
  readonly colCycleTitle: string;
  readonly cycleValueText: string;
  readonly cycleValueTone: 'good' | 'bad' | 'neutral';
  readonly cycleSubText: string;
}

function parseStrictFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return null;
    const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    const num = Number(cleaned);
    return Number.isFinite(num) ? normalizeZero(num) : null;
  }
  return null;
}

function resolveOmnibusMinFloor(
  rawFloor: number | null | undefined,
  currency?: string | null
): number {
  const normalizedCurrency = normalizeCurrencySafe(currency);
  if (
    typeof rawFloor === 'number' &&
    Number.isFinite(rawFloor) &&
    rawFloor >= 0
  ) {
    return rawFloor === 0
      ? 0
      : normalizeZero(sanitizeCurrencyPriceValue(rawFloor, normalizedCurrency));
  }
  return normalizedCurrency === 'PCT' ? 0 : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
}

export function sanitizeOmnibusPriceVnd(
  raw: unknown,
  minFloorVnd?: number,
  currency?: string | null
): number | null {
  const normalizedCurrency = normalizeCurrencySafe(currency);
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed == null || parsed <= 0 || parsed > MAX_VALID_VND_PRICE) {
    return null;
  }
  const sanitized = normalizeZero(
    sanitizeCurrencyPriceValue(parsed, normalizedCurrency)
  );
  if (sanitized <= 0 || sanitized > MAX_VALID_VND_PRICE) {
    return null;
  }
  const safeFloor = resolveOmnibusMinFloor(minFloorVnd, normalizedCurrency);
  if (sanitized < safeFloor || sanitized > MAX_VALID_VND_PRICE) {
    return null;
  }
  return sanitized;
}

function parseRecordedAtMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw <= MAX_VALID_TIMESTAMP_MS
      ? normalizeZero(Math.round(raw))
      : null;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return null;
    const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 64) return null;
    const ms = Date.parse(cleaned);
    return Number.isFinite(ms) && ms > 0 && ms <= MAX_VALID_TIMESTAMP_MS
      ? normalizeZero(ms)
      : null;
  }
  if (raw !== null && typeof raw === 'object') {
    try {
      const ms = Date.prototype.getTime.call(raw);
      return Number.isFinite(ms) && ms > 0 && ms <= MAX_VALID_TIMESTAMP_MS
        ? normalizeZero(ms)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function roundDisplayPct(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs < 0.1) {
    const rounded2 = Math.round(abs * 100) / 100;
    const nonZero = Math.max(0.01, rounded2);
    return value < 0 ? -nonZero : nonZero;
  }
  const rounded1 = Math.round(value * 10) / 10;
  return Object.is(rounded1, -0) ? 0 : rounded1;
}

function computeSortedMedian(
  sortedAsc: readonly number[],
  currency?: string | null
): number | null {
  if (sortedAsc.length === 0) return null;
  const mid = Math.floor(sortedAsc.length / 2);
  if (sortedAsc.length % 2 === 1) {
    return sortedAsc[mid] ?? null;
  }
  return sanitizeCurrencyPriceValue(
    ((sortedAsc[mid - 1] ?? 0) + (sortedAsc[mid] ?? 0)) / 2,
    currency
  );
}

interface CleanHistoryPoint {
  readonly offerKey: string;
  readonly priceVnd: number;
  readonly recordedMs: number;
}

interface SeriesPoint {
  readonly priceVnd: number;
  readonly recordedMs: number;
}

function addExcludedOfferId(excludedIds: Set<string>, raw: unknown): void {
  const trimmed = sanitizeOfferIdToken(raw);
  if (!trimmed) return;
  excludedIds.add(trimmed);
  const clean = normalizeOfferId(trimmed);
  if (clean) excludedIds.add(clean);
}

function buildOfferExclusionSets(params: {
  readonly referenceOffers?: readonly OmnibusReferenceOfferInput[] | null;
  readonly unavailableOfferIds?: ReadonlySet<string> | null;
  readonly implausibleOfferIds?: ReadonlySet<string> | null;
  readonly minFloorVnd: number;
  readonly currency?: string | null;
}): {
  excludedIds: Set<string>;
  inStockPlausibleOffers: { id: string; price_current: number }[];
} {
  const excludedIds = new Set<string>();
  const unavailableIds = readOwnSetStrings(params.unavailableOfferIds);
  for (let i = 0; i < unavailableIds.length; i += 1) {
    addExcludedOfferId(excludedIds, unavailableIds[i]);
  }
  const implausibleIds = readOwnSetStrings(params.implausibleOfferIds);
  for (let i = 0; i < implausibleIds.length; i += 1) {
    addExcludedOfferId(excludedIds, implausibleIds[i]);
  }

  const rawRefOffers = readDenseOwnArray(params.referenceOffers);
  const inStockSized: { id: string; price_current: number }[] = [];
  const pricedAll: { rawId: string; id: string; price_current: number }[] = [];
  for (let i = 0; i < rawRefOffers.length; i += 1) {
    const off = rawRefOffers[i];
    if (!isPlainRecord(off)) continue;
    const idFromId = sanitizeOfferIdToken(ownProp(off, 'id'));
    const rawId = idFromId || sanitizeOfferIdToken(ownProp(off, 'product_id'));
    const id = normalizeOfferId(rawId) || rawId;
    const price = sanitizeOmnibusPriceVnd(
      ownProp(off, 'price_current'),
      params.minFloorVnd,
      params.currency
    );
    if (price != null) {
      appendItem(pricedAll, { rawId, id, price_current: price });
    }
    if (
      (rawId && excludedIds.has(rawId)) ||
      (id && excludedIds.has(id)) ||
      isRecordOfferUnavailable(off) ||
      ownProp(off, 'implausiblyLow') === true ||
      price == null
    ) {
      addExcludedOfferId(excludedIds, rawId);
      continue;
    }
    appendItem(inStockSized, { id, price_current: price });
  }

  const baitIdsFromInStock = implausiblyLowOfferIds(inStockSized);
  for (const bId of baitIdsFromInStock) excludedIds.add(bId);
  if (inStockSized.length > 0) {
    for (let i = 0; i < pricedAll.length; i += 1) {
      const off = pricedAll[i]!;
      if (
        isOfferImplausiblyLowAgainstInStock(
          off,
          inStockSized,
          baitIdsFromInStock
        )
      ) {
        addExcludedOfferId(excludedIds, off.rawId);
      }
    }
  }

  const inStockPlausibleOffers = copyDenseArray(
    plausibleOffers(inStockSized)
  ).sort((a, b) => a.price_current - b.price_current);
  return { excludedIds, inStockPlausibleOffers };
}

/**
 * Builds an ascending time series of verified prices:
 * - In `'offer'` mode, collapses identical timestamps to the lowest valid price.
 * - In `'market'` mode, computes the step-function market floor across active
 *   plausible offers at each observation timestamp (carrying each offer forward
 *   up to `MAX_OMNIBUS_BLACKOUT_GAP_DAYS` so staggered store crawls never create
 *   artificial spikes).
 */
function buildEffectiveSeries(
  points: readonly CleanHistoryPoint[],
  mode: 'offer' | 'market'
): { series: SeriesPoint[]; nonBaitPoints: CleanHistoryPoint[] } {
  if (points.length === 0) return { series: [], nonBaitPoints: [] };
  const sorted = copyDenseArray(points).sort(
    (a, b) => a.recordedMs - b.recordedMs || a.priceVnd - b.priceVnd
  );

  // When multiple offers are present without explicit referenceOffers, run
  // cross-offer outlier detection on each offer's latest observed price so a
  // bait listing inside raw points cannot set the 30d or 90d floor.
  const latestByOffer = new Map<string, number>();
  for (let i = 0; i < sorted.length; i += 1) {
    const pt = sorted[i]!;
    latestByOffer.set(pt.offerKey, pt.priceVnd);
  }
  const offerKeys: string[] = [];
  const offerPrices: number[] = [];
  for (const [k, p] of latestByOffer.entries()) {
    appendItem(offerKeys, k);
    appendItem(offerPrices, p);
  }
  const autoBaitKeys = new Set<string>();
  if (offerKeys.length >= 3) {
    const flagged = implausiblyLowIndexes(offerPrices);
    for (const idx of flagged) {
      const key = offerKeys[idx];
      if (key) autoBaitKeys.add(key);
    }
  }

  const filtered: CleanHistoryPoint[] = [];
  if (autoBaitKeys.size > 0) {
    for (let i = 0; i < sorted.length; i += 1) {
      const pt = sorted[i]!;
      if (!autoBaitKeys.has(pt.offerKey)) {
        appendItem(filtered, pt);
      }
    }
  } else {
    for (let i = 0; i < sorted.length; i += 1) {
      appendItem(filtered, sorted[i]!);
    }
  }
  if (filtered.length === 0) return { series: [], nonBaitPoints: [] };

  if (mode === 'offer' || latestByOffer.size <= 1) {
    const out: SeriesPoint[] = [];
    for (let i = 0; i < filtered.length; i += 1) {
      const pt = filtered[i]!;
      const prev = out[out.length - 1];
      if (prev && prev.recordedMs === pt.recordedMs) {
        if (pt.priceVnd < prev.priceVnd) {
          setItem(out, out.length - 1, {
            recordedMs: pt.recordedMs,
            priceVnd: pt.priceVnd,
          });
        }
      } else {
        appendItem(out, { recordedMs: pt.recordedMs, priceVnd: pt.priceVnd });
      }
    }
    return { series: out, nonBaitPoints: filtered };
  }

  const carryLimitMs = MAX_OMNIBUS_BLACKOUT_GAP_DAYS * DAY_MS;
  const activeOffers = new Map<
    string,
    { priceVnd: number; recordedMs: number }
  >();
  const out: SeriesPoint[] = [];

  let i = 0;
  while (i < filtered.length) {
    const tMs = filtered[i]!.recordedMs;
    while (i < filtered.length && filtered[i]!.recordedMs === tMs) {
      const pt = filtered[i]!;
      const existing = activeOffers.get(pt.offerKey);
      if (
        !existing ||
        existing.recordedMs < tMs ||
        pt.priceVnd < existing.priceVnd
      ) {
        activeOffers.set(pt.offerKey, {
          priceVnd: pt.priceVnd,
          recordedMs: tMs,
        });
      }
      i++;
    }
    let minActive = Number.POSITIVE_INFINITY;
    for (const [key, state] of activeOffers.entries()) {
      if (tMs - state.recordedMs > carryLimitMs) {
        activeOffers.delete(key);
        continue;
      }
      if (state.priceVnd < minActive) {
        minActive = state.priceVnd;
      }
    }
    if (Number.isFinite(minActive)) {
      appendItem(out, { recordedMs: tMs, priceVnd: minActive });
    }
  }
  return { series: out, nonBaitPoints: filtered };
}

const EMPTY_CYCLE_90D: Cycle90dEvaluation = {
  signal: 'insufficient_data',
  percentile: null,
  topPercentileDisplay: null,
  low90dVnd: null,
  high90dVnd: null,
  median90dVnd: null,
  aboveFloorVnd: null,
  aboveFloorPct: null,
  observedPointDays: 0,
  observedSpanDays90d: 0,
};

function evaluate90dCycleFromSeries(params: {
  readonly series: readonly SeriesPoint[];
  readonly anchorMs: number;
  readonly currentInStockPriceVnd: number | null;
  readonly currency?: string | null;
}): Cycle90dEvaluation {
  const { series, anchorMs, currentInStockPriceVnd, currency } = params;
  const cutoff90dMs = anchorMs - CYCLE_90D_WINDOW_DAYS * DAY_MS;
  const in90d: SeriesPoint[] = [];
  for (let i = 0; i < series.length; i += 1) {
    const pt = series[i]!;
    if (pt.recordedMs >= cutoff90dMs && pt.recordedMs <= anchorMs) {
      appendItem(in90d, pt);
    }
  }
  if (in90d.length === 0) return EMPTY_CYCLE_90D;

  const earliest90dMs = in90d[0]!.recordedMs;
  const latest90dMs = in90d[in90d.length - 1]!.recordedMs;
  const observedSpanDays90d = Math.max(
    0,
    Math.floor((latest90dMs - earliest90dMs) / DAY_MS)
  );

  // Bucket into 24-hour day slots anchored at `anchorMs` so burst crawls on a
  // single day never overweight one day in the 90-day empirical distribution.
  const dailyMinByBucket = new Map<number, number>();
  for (let i = 0; i < in90d.length; i += 1) {
    const pt = in90d[i]!;
    const dayBucket = Math.max(
      0,
      Math.floor((anchorMs - pt.recordedMs) / DAY_MS)
    );
    const prev = dailyMinByBucket.get(dayBucket);
    if (prev == null || pt.priceVnd < prev) {
      dailyMinByBucket.set(dayBucket, pt.priceVnd);
    }
  }

  const observedPointDays = dailyMinByBucket.size;
  const sortedDailyPrices: number[] = [];
  for (const val of dailyMinByBucket.values()) {
    appendItem(sortedDailyPrices, val);
  }
  sortedDailyPrices.sort((a, b) => a - b);
  const rawLow90d = sortedDailyPrices[0] ?? null;
  const rawHigh90d = sortedDailyPrices[sortedDailyPrices.length - 1] ?? null;
  const low90dVnd =
    rawLow90d != null && currentInStockPriceVnd != null
      ? Math.min(rawLow90d, currentInStockPriceVnd)
      : rawLow90d;
  const high90dVnd =
    rawHigh90d != null && currentInStockPriceVnd != null
      ? Math.max(rawHigh90d, currentInStockPriceVnd)
      : rawHigh90d;
  const median90dVnd = computeSortedMedian(sortedDailyPrices, currency);

  if (
    currentInStockPriceVnd == null ||
    observedPointDays < MIN_CYCLE_90D_POINTS ||
    observedSpanDays90d < MIN_CYCLE_90D_SPAN_DAYS ||
    low90dVnd == null ||
    high90dVnd == null
  ) {
    return {
      signal: 'insufficient_data',
      percentile: null,
      topPercentileDisplay: null,
      low90dVnd,
      high90dVnd,
      median90dVnd,
      aboveFloorVnd: null,
      aboveFloorPct: null,
      observedPointDays,
      observedSpanDays90d,
    };
  }

  let belowCount = 0;
  let equalCount = 0;
  for (const p of sortedDailyPrices) {
    if (p < currentInStockPriceVnd) belowCount++;
    else if (p === currentInStockPriceVnd) equalCount++;
  }

  const rawPercentile =
    ((belowCount + 0.5 * equalCount) / sortedDailyPrices.length) * 100;
  const percentile = Math.min(100, Math.max(0, Math.round(rawPercentile)));
  const topPercentileDisplay = Math.max(1, percentile);
  const aboveFloorVnd = sanitizeCurrencyPriceValue(
    Math.max(0, currentInStockPriceVnd - low90dVnd),
    currency
  );
  const aboveFloorPct =
    low90dVnd > 0 && aboveFloorVnd > 0
      ? roundDisplayPct((aboveFloorVnd / low90dVnd) * 100)
      : 0;
  const relativeSpread =
    low90dVnd > 0 ? (high90dVnd - low90dVnd) / low90dVnd : 0;

  let signal: Cycle90dSignalKind;
  if (relativeSpread < MIN_CYCLE_90D_RELATIVE_SPREAD) {
    signal = 'fair_market';
  } else if (rawPercentile <= CYCLE_BUY_NOW_MAX_PERCENTILE) {
    signal = 'buy_now_floor';
  } else if (
    rawPercentile <= CYCLE_FAIR_MARKET_MAX_PERCENTILE ||
    aboveFloorPct < 1
  ) {
    signal = 'fair_market';
  } else {
    signal = 'above_recent_floor';
  }

  return {
    signal,
    percentile,
    topPercentileDisplay,
    low90dVnd,
    high90dVnd,
    median90dVnd,
    aboveFloorVnd,
    aboveFloorPct,
    observedPointDays,
    observedSpanDays90d,
  };
}

function extractCleanHistoryPoints(params: {
  readonly points: readonly OmnibusAuditPointInput[] | null | undefined;
  readonly excludedIds: ReadonlySet<string>;
  readonly inStockPlausibleOffers: readonly {
    id: string;
    price_current: number;
  }[];
  readonly minFloorVnd: number;
  readonly explicitAnchorMs: number | null;
  readonly currency?: string | null;
}): CleanHistoryPoint[] {
  const rawPoints = readDenseOwnArray(params.points);
  const peerMedianVnd =
    params.inStockPlausibleOffers.length >= 2
      ? params.inStockPlausibleOffers[
          Math.floor((params.inStockPlausibleOffers.length - 1) / 2)
        ]!.price_current
      : null;
  const cleanPoints: CleanHistoryPoint[] = [];

  for (let i = 0; i < rawPoints.length; i += 1) {
    const pt = rawPoints[i];
    if (!isPlainRecord(pt)) continue;
    if (ownProp(pt, 'source') === 'live_listing') continue;
    if (
      isRecordOfferUnavailable(pt) ||
      ownProp(pt, 'implausiblyLow') === true
    ) {
      continue;
    }

    const rawOfferId = sanitizeOfferIdToken(ownProp(pt, 'product_id'));
    const canonOfferId = normalizeOfferId(rawOfferId);
    if (
      (canonOfferId && params.excludedIds.has(canonOfferId)) ||
      (rawOfferId && params.excludedIds.has(rawOfferId))
    ) {
      continue;
    }

    const priceVnd = sanitizeOmnibusPriceVnd(
      ownProp(pt, 'price'),
      params.minFloorVnd,
      params.currency
    );
    if (priceVnd == null) continue;
    if (
      peerMedianVnd != null &&
      priceVnd < peerMedianVnd * IMPLAUSIBLY_LOW_RATIO
    ) {
      continue;
    }

    const recordedMs = parseRecordedAtMs(ownProp(pt, 'recorded_at'));
    if (recordedMs == null) continue;
    if (
      params.explicitAnchorMs != null &&
      recordedMs > params.explicitAnchorMs
    ) {
      continue;
    }

    appendItem(cleanPoints, {
      offerKey: canonOfferId || rawOfferId || '__default__',
      priceVnd,
      recordedMs,
    });
  }
  return cleanPoints;
}

/**
 * Resolves the latest eligible observation timestamp across verified, non-bait,
 * available crawler points so callers share the exact same anchor rules as
 * `evaluateOmnibusPriceAudit`.
 */
export function resolveOmnibusReferenceAnchorMs(params: {
  readonly points: readonly OmnibusAuditPointInput[] | null | undefined;
  readonly referenceOffers?: readonly OmnibusReferenceOfferInput[] | null;
  readonly unavailableOfferIds?: ReadonlySet<string> | null;
  readonly implausibleOfferIds?: ReadonlySet<string> | null;
  readonly minValidPriceVnd?: number | null;
  readonly currency?: string | null;
}): number | null {
  if (!isPlainRecord(params)) return null;
  const currency = normalizeCurrencySafe(ownProp(params, 'currency'));
  const rawMinValidPriceVnd = ownProp(params, 'minValidPriceVnd');
  const minFloorVnd = resolveOmnibusMinFloor(
    typeof rawMinValidPriceVnd === 'number' ? rawMinValidPriceVnd : undefined,
    currency
  );
  const { excludedIds, inStockPlausibleOffers } = buildOfferExclusionSets({
    referenceOffers: ownProp(
      params,
      'referenceOffers'
    ) as EvaluateOmnibusPriceAuditParams['referenceOffers'],
    unavailableOfferIds: ownProp(
      params,
      'unavailableOfferIds'
    ) as EvaluateOmnibusPriceAuditParams['unavailableOfferIds'],
    implausibleOfferIds: ownProp(
      params,
      'implausibleOfferIds'
    ) as EvaluateOmnibusPriceAuditParams['implausibleOfferIds'],
    minFloorVnd,
    currency,
  });
  const cleanPoints = extractCleanHistoryPoints({
    points: ownProp(
      params,
      'points'
    ) as EvaluateOmnibusPriceAuditParams['points'],
    excludedIds,
    inStockPlausibleOffers,
    minFloorVnd,
    explicitAnchorMs: null,
    currency,
  });
  const { series } = buildEffectiveSeries(cleanPoints, 'market');
  return series.length > 0 ? series[series.length - 1]!.recordedMs : null;
}
function createUnverifiedAuditResult(fields: {
  readonly currentPriceVnd: number | null;
  readonly claimedOriginalPriceVnd: number | null;
  readonly claimedDiscountVnd: number | null;
  readonly claimedDiscountPct: number | null;
  readonly observedSpanDays: number;
  readonly validObservationCount: number;
  readonly cycle90d: Cycle90dEvaluation;
  readonly currency: 'VND' | 'PCT';
}): OmnibusPriceAuditResult {
  return {
    currentPriceVnd: fields.currentPriceVnd,
    claimedOriginalPriceVnd: fields.claimedOriginalPriceVnd,
    claimedDiscountVnd: fields.claimedDiscountVnd,
    claimedDiscountPct: fields.claimedDiscountPct,
    priorFloorPriceVnd: null,
    observedSpanDays: fields.observedSpanDays,
    windowDaysUsed: 0,
    isOmnibusCertified: false,
    hasBlackoutGap: false,
    windowStatus: 'insufficient_history',
    verdict: 'unverified_window',
    deltaVsPriorFloorVnd: null,
    deltaVsPriorFloorPct: null,
    claimedVsPriorFloorMarkupVnd: null,
    claimedVsPriorFloorMarkupPct: null,
    validObservationCount: fields.validObservationCount,
    cycle90d: fields.cycle90d,
    currency: fields.currency,
  };
}

function computeSignedCurrencyDelta(
  a: number,
  b: number,
  currency: 'VND' | 'PCT'
): number {
  const raw = currency === 'PCT' ? Math.round((a - b) * 100) / 100 : a - b;
  return normalizeZero(raw);
}

export function evaluateOmnibusPriceAudit(
  params: EvaluateOmnibusPriceAuditParams
): OmnibusPriceAuditResult {
  const safeParams: Record<string, unknown> = isPlainRecord(params)
    ? params
    : {
        points: [],
        currentPriceVnd: null,
      };

  const currency = normalizeCurrencySafe(ownProp(safeParams, 'currency'));
  const rawMinValidPriceVnd = ownProp(safeParams, 'minValidPriceVnd');
  const minFloorVnd = resolveOmnibusMinFloor(
    typeof rawMinValidPriceVnd === 'number' ? rawMinValidPriceVnd : undefined,
    currency
  );

  const { excludedIds, inStockPlausibleOffers } = buildOfferExclusionSets({
    referenceOffers: ownProp(
      safeParams,
      'referenceOffers'
    ) as EvaluateOmnibusPriceAuditParams['referenceOffers'],
    unavailableOfferIds: ownProp(
      safeParams,
      'unavailableOfferIds'
    ) as EvaluateOmnibusPriceAuditParams['unavailableOfferIds'],
    implausibleOfferIds: ownProp(
      safeParams,
      'implausibleOfferIds'
    ) as EvaluateOmnibusPriceAuditParams['implausibleOfferIds'],
    minFloorVnd,
    currency,
  });

  const rawCurrent = sanitizeOmnibusPriceVnd(
    ownProp(safeParams, 'currentPriceVnd'),
    minFloorVnd,
    currency
  );
  const currentIsBaitAgainstPeers =
    rawCurrent != null &&
    inStockPlausibleOffers.length >= 2 &&
    isImplausiblyLowPrice(rawCurrent, inStockPlausibleOffers);

  const currentPriceVnd =
    ownProp(safeParams, 'currentOfferUnavailable') === true ||
    ownProp(safeParams, 'currentOfferImplausiblyLow') === true ||
    currentIsBaitAgainstPeers
      ? null
      : rawCurrent;

  const rawClaimedOrig = sanitizeOmnibusPriceVnd(
    ownProp(safeParams, 'claimedOriginalPriceVnd'),
    minFloorVnd,
    currency
  );
  const claimedOriginalPriceVnd =
    currentPriceVnd != null &&
    rawClaimedOrig != null &&
    rawClaimedOrig > currentPriceVnd
      ? rawClaimedOrig
      : null;

  const claimedDiscountVnd =
    currentPriceVnd != null && claimedOriginalPriceVnd != null
      ? sanitizeCurrencyPriceValue(
          claimedOriginalPriceVnd - currentPriceVnd,
          currency
        )
      : null;
  const claimedDiscountPct =
    claimedDiscountVnd != null && claimedOriginalPriceVnd != null
      ? roundDisplayPct((claimedDiscountVnd / claimedOriginalPriceVnd) * 100)
      : null;

  const rawCurrentInStockPriceVnd = ownProp(
    safeParams,
    'currentInStockPriceVnd'
  );
  let resolvedInStockPrice: number | null;
  if (rawCurrentInStockPriceVnd !== undefined) {
    if (rawCurrentInStockPriceVnd === null) {
      resolvedInStockPrice = null;
    } else {
      const candidate = sanitizeOmnibusPriceVnd(
        rawCurrentInStockPriceVnd,
        minFloorVnd,
        currency
      );
      resolvedInStockPrice =
        candidate != null &&
        inStockPlausibleOffers.length >= 2 &&
        isImplausiblyLowPrice(candidate, inStockPlausibleOffers)
          ? null
          : candidate;
    }
  } else {
    resolvedInStockPrice = currentPriceVnd;
  }

  const rawReferenceTimestampMs = ownProp(safeParams, 'referenceTimestampMs');
  const explicitAnchorMs =
    typeof rawReferenceTimestampMs === 'number' &&
    Number.isFinite(rawReferenceTimestampMs) &&
    rawReferenceTimestampMs > 0 &&
    rawReferenceTimestampMs <= MAX_VALID_TIMESTAMP_MS
      ? normalizeZero(Math.round(rawReferenceTimestampMs))
      : null;

  const cleanPoints = extractCleanHistoryPoints({
    points: ownProp(
      safeParams,
      'points'
    ) as EvaluateOmnibusPriceAuditParams['points'],
    excludedIds,
    inStockPlausibleOffers,
    minFloorVnd,
    explicitAnchorMs,
    currency,
  });

  const mode = ownProp(safeParams, 'mode') === 'market' ? 'market' : 'offer';
  const { series, nonBaitPoints } = buildEffectiveSeries(cleanPoints, mode);

  if (series.length === 0) {
    return createUnverifiedAuditResult({
      currentPriceVnd,
      claimedOriginalPriceVnd,
      claimedDiscountVnd,
      claimedDiscountPct,
      observedSpanDays: 0,
      validObservationCount: 0,
      cycle90d: EMPTY_CYCLE_90D,
      currency,
    });
  }

  const seriesLatestMs = series[series.length - 1]!.recordedMs;
  const anchorMs = explicitAnchorMs ?? seriesLatestMs;
  const earliestMs = series[0]!.recordedMs;
  const seriesSpanMs = Math.max(0, seriesLatestMs - earliestMs);
  const anchorSpanMs = Math.max(0, anchorMs - earliestMs);
  const observedSpanDays =
    series.length >= 2 ? Math.floor(seriesSpanMs / DAY_MS) : 0;

  const cycle90d = evaluate90dCycleFromSeries({
    series,
    anchorMs,
    currentInStockPriceVnd: resolvedInStockPrice,
    currency,
  });

  // Require multi-day actual observations (>= 1 full day between real points
  // and >= 2 timestamps) before reporting any prior floor at all.
  if (series.length < 2 || seriesSpanMs < DAY_MS || currentPriceVnd == null) {
    return createUnverifiedAuditResult({
      currentPriceVnd,
      claimedOriginalPriceVnd,
      claimedDiscountVnd,
      claimedDiscountPct,
      observedSpanDays,
      validObservationCount: series.length,
      cycle90d,
      currency,
    });
  }

  const windowStartMs = anchorMs - OMNIBUS_WINDOW_DAYS * DAY_MS;
  const maxGapMs = MAX_OMNIBUS_BLACKOUT_GAP_DAYS * DAY_MS;
  const spansFull30d =
    seriesSpanMs >= OMNIBUS_WINDOW_DAYS * DAY_MS &&
    anchorSpanMs >= OMNIBUS_WINDOW_DAYS * DAY_MS;

  let carryInPoint: SeriesPoint | null = null;
  const inWindowPoints: SeriesPoint[] = [];
  for (let i = 0; i < series.length; i += 1) {
    const pt = series[i]!;
    if (pt.recordedMs <= windowStartMs) {
      if (mode === 'offer') carryInPoint = pt;
    } else if (pt.recordedMs <= anchorMs) {
      appendItem(inWindowPoints, pt);
    }
  }

  // In `'market'` mode, compute carry-in at `windowStartMs` strictly from offers
  // whose OWN latest observation at `<= windowStartMs` has not expired (`<= maxGapMs`),
  // so an offer that expired before the 30-day window began never leaks in via
  // another offer's aggregate timestamp.
  if (mode === 'market' && spansFull30d) {
    const boundaryOffers = new Map<
      string,
      { priceVnd: number; recordedMs: number }
    >();
    for (let i = 0; i < nonBaitPoints.length; i += 1) {
      const pt = nonBaitPoints[i]!;
      if (pt.recordedMs > windowStartMs) break;
      const prev = boundaryOffers.get(pt.offerKey);
      if (
        !prev ||
        prev.recordedMs < pt.recordedMs ||
        pt.priceVnd < prev.priceVnd
      ) {
        boundaryOffers.set(pt.offerKey, {
          priceVnd: pt.priceVnd,
          recordedMs: pt.recordedMs,
        });
      }
    }
    let minBoundaryVnd = Number.POSITIVE_INFINITY;
    let latestBoundaryMs = 0;
    for (const state of boundaryOffers.values()) {
      if (windowStartMs - state.recordedMs > maxGapMs) continue;
      if (state.priceVnd < minBoundaryVnd) minBoundaryVnd = state.priceVnd;
      if (state.recordedMs > latestBoundaryMs) {
        latestBoundaryMs = state.recordedMs;
      }
    }
    if (Number.isFinite(minBoundaryVnd) && latestBoundaryMs > 0) {
      carryInPoint = { priceVnd: minBoundaryVnd, recordedMs: latestBoundaryMs };
    }
  }

  let hasBlackoutGap = false;
  if (spansFull30d) {
    const checkTimes: number[] = [];
    if (carryInPoint) {
      appendItem(checkTimes, carryInPoint.recordedMs);
    } else {
      appendItem(checkTimes, windowStartMs);
    }
    for (let i = 0; i < inWindowPoints.length; i += 1) {
      appendItem(checkTimes, inWindowPoints[i]!.recordedMs);
    }
    appendItem(checkTimes, anchorMs);

    for (let i = 1; i < checkTimes.length; i += 1) {
      if (checkTimes[i]! - checkTimes[i - 1]! > maxGapMs) {
        hasBlackoutGap = true;
        break;
      }
    }
  }

  const windowCandidates: SeriesPoint[] = [];
  if (spansFull30d) {
    if (carryInPoint && windowStartMs - carryInPoint.recordedMs <= maxGapMs) {
      appendItem(windowCandidates, carryInPoint);
    }
    for (let i = 0; i < inWindowPoints.length; i += 1) {
      appendItem(windowCandidates, inWindowPoints[i]!);
    }
  } else {
    for (let i = 0; i < series.length; i += 1) {
      appendItem(windowCandidates, series[i]!);
    }
  }

  const distinctWindowDayBuckets = new Set<number>();
  for (let i = 0; i < inWindowPoints.length; i += 1) {
    distinctWindowDayBuckets.add(
      Math.floor((anchorMs - inWindowPoints[i]!.recordedMs) / DAY_MS)
    );
  }
  const distinctWindowDays = distinctWindowDayBuckets.size;

  // Separate the current price event tail from prior observations when the price
  // changed within the recent campaign window (`<= 7` days), so a genuine sale
  // starting today compares against the prior floor rather than against itself.
  let hasPriceVariationInWindow = false;
  for (let i = 0; i < windowCandidates.length; i += 1) {
    if (windowCandidates[i]!.priceVnd !== currentPriceVnd) {
      hasPriceVariationInWindow = true;
      break;
    }
  }
  const tailCutoffMs = hasPriceVariationInWindow
    ? anchorMs - MAX_CURRENT_EVENT_TAIL_DAYS * DAY_MS
    : anchorMs - 12 * 3_600_000;

  let trimEnd = windowCandidates.length;
  while (trimEnd > 1) {
    const tail = windowCandidates[trimEnd - 1]!;
    if (tail.priceVnd === currentPriceVnd && tail.recordedMs > tailCutoffMs) {
      trimEnd--;
    } else {
      break;
    }
  }

  let priorFloorPriceVnd: number | null = null;
  for (let i = 0; i < trimEnd; i += 1) {
    const pt = windowCandidates[i]!;
    if (priorFloorPriceVnd == null || pt.priceVnd < priorFloorPriceVnd) {
      priorFloorPriceVnd = pt.priceVnd;
    }
  }

  const isOmnibusCertified =
    spansFull30d &&
    !hasBlackoutGap &&
    distinctWindowDays >= MIN_OMNIBUS_OBSERVATION_DAYS &&
    priorFloorPriceVnd != null;

  const windowStatus: OmnibusWindowStatus =
    priorFloorPriceVnd == null
      ? 'insufficient_history'
      : isOmnibusCertified
        ? 'omnibus_30d_certified'
        : spansFull30d &&
            (hasBlackoutGap ||
              distinctWindowDays < MIN_OMNIBUS_OBSERVATION_DAYS)
          ? 'blackout_gap'
          : 'partial_window';

  const windowDaysUsed =
    priorFloorPriceVnd == null || windowStatus === 'blackout_gap'
      ? 0
      : isOmnibusCertified
        ? OMNIBUS_WINDOW_DAYS
        : Math.min(OMNIBUS_WINDOW_DAYS - 1, Math.max(1, observedSpanDays));

  const deltaVsPriorFloorVnd =
    priorFloorPriceVnd != null
      ? computeSignedCurrencyDelta(
          currentPriceVnd,
          priorFloorPriceVnd,
          currency
        )
      : null;
  const deltaVsPriorFloorPct =
    deltaVsPriorFloorVnd != null && priorFloorPriceVnd != null
      ? roundDisplayPct((deltaVsPriorFloorVnd / priorFloorPriceVnd) * 100)
      : null;

  const claimedVsPriorFloorMarkupVnd =
    claimedOriginalPriceVnd != null && priorFloorPriceVnd != null
      ? computeSignedCurrencyDelta(
          claimedOriginalPriceVnd,
          priorFloorPriceVnd,
          currency
        )
      : null;
  const claimedVsPriorFloorMarkupPct =
    claimedVsPriorFloorMarkupVnd != null && priorFloorPriceVnd != null
      ? roundDisplayPct(
          (claimedVsPriorFloorMarkupVnd / priorFloorPriceVnd) * 100
        )
      : null;

  const exaggeratedThreshold =
    priorFloorPriceVnd != null
      ? sanitizeCurrencyPriceValue(priorFloorPriceVnd * 1.02, currency)
      : null;

  let verdict: OmnibusAuditVerdict = 'unverified_window';
  if (isOmnibusCertified && priorFloorPriceVnd != null) {
    if (claimedOriginalPriceVnd != null) {
      if (
        claimedOriginalPriceVnd > priorFloorPriceVnd &&
        currentPriceVnd >= priorFloorPriceVnd
      ) {
        verdict = 'fake_strikethrough_above_floor';
      } else if (
        exaggeratedThreshold != null &&
        claimedOriginalPriceVnd > exaggeratedThreshold &&
        currentPriceVnd < priorFloorPriceVnd
      ) {
        verdict = 'exaggerated_strikethrough';
      } else if (currentPriceVnd < priorFloorPriceVnd) {
        verdict = 'verified_omnibus_reduction';
      } else {
        verdict = 'at_or_above_30d_floor';
      }
    } else if (currentPriceVnd < priorFloorPriceVnd) {
      verdict = 'below_30d_floor';
    } else {
      verdict = 'at_or_above_30d_floor';
    }
  }

  return {
    currentPriceVnd,
    claimedOriginalPriceVnd,
    claimedDiscountVnd,
    claimedDiscountPct,
    priorFloorPriceVnd,
    observedSpanDays,
    windowDaysUsed,
    isOmnibusCertified,
    hasBlackoutGap,
    windowStatus,
    verdict,
    deltaVsPriorFloorVnd,
    deltaVsPriorFloorPct,
    claimedVsPriorFloorMarkupVnd,
    claimedVsPriorFloorMarkupPct,
    validObservationCount: series.length,
    cycle90d,
    currency,
  };
}

function fallbackOmnibusTranslator(key: OmnibusVerdictMessageKey): string {
  return key;
}

function formatAuditPriceOrDash(
  amount: number | null,
  currency: 'VND' | 'PCT',
  locale: string | undefined
): string {
  return amount != null && Number.isFinite(amount) && amount > 0
    ? formatListingPrice(normalizeZero(amount), currency, locale)
    : '-';
}

/**
 * Formats an `OmnibusPriceAuditResult` into locale-ready strings and semantic
 * WCAG contrast tones (`good` / `warn` / `bad` / `neutral`) for `vi`, `en`, `cs`.
 */
export function formatOmnibusAuditCopy(
  audit: OmnibusPriceAuditResult,
  t: OmnibusVerdictTranslator,
  locale?: string | null,
  currency?: string | null
): FormattedOmnibusAuditCopy {
  const safeAudit: Record<string, unknown> = isPlainRecord(audit) ? audit : {};
  const rawWs = ownProp(safeAudit, 'windowStatus');
  const ws: OmnibusWindowStatus =
    typeof rawWs === 'string' && VALID_WINDOW_STATUSES.has(rawWs)
      ? (rawWs as OmnibusWindowStatus)
      : 'insufficient_history';
  const rawVd = ownProp(safeAudit, 'verdict');
  const vd: OmnibusAuditVerdict =
    typeof rawVd === 'string' && VALID_VERDICTS.has(rawVd)
      ? (rawVd as OmnibusAuditVerdict)
      : 'unverified_window';
  const curVnd = finitePriceOrNull(ownProp(safeAudit, 'currentPriceVnd'));
  const origVnd = finitePriceOrNull(
    ownProp(safeAudit, 'claimedOriginalPriceVnd')
  );
  const claimPct = finiteOrNull(ownProp(safeAudit, 'claimedDiscountPct'));
  const flrVnd = finitePriceOrNull(ownProp(safeAudit, 'priorFloorPriceVnd'));
  const days = nonNegIntOrZero(ownProp(safeAudit, 'windowDaysUsed'));
  const cert = ownProp(safeAudit, 'isOmnibusCertified') === true;
  const dVnd = finiteDeltaOrNull(ownProp(safeAudit, 'deltaVsPriorFloorVnd'));
  const dPct = finiteOrNull(ownProp(safeAudit, 'deltaVsPriorFloorPct'));
  const mkVnd = finiteDeltaOrNull(
    ownProp(safeAudit, 'claimedVsPriorFloorMarkupVnd')
  );
  const mkPct = finiteOrNull(
    ownProp(safeAudit, 'claimedVsPriorFloorMarkupPct')
  );

  const rawCycle = ownProp(safeAudit, 'cycle90d');
  const safeCycle: Record<string, unknown> = isPlainRecord(rawCycle)
    ? rawCycle
    : {};
  const rawCycleSignal = ownProp(safeCycle, 'signal');
  const c: Cycle90dEvaluation = {
    signal:
      typeof rawCycleSignal === 'string' &&
      VALID_CYCLE_SIGNALS.has(rawCycleSignal)
        ? (rawCycleSignal as Cycle90dSignalKind)
        : 'insufficient_data',
    percentile: finiteOrNull(ownProp(safeCycle, 'percentile')),
    topPercentileDisplay: finiteOrNull(
      ownProp(safeCycle, 'topPercentileDisplay')
    ),
    low90dVnd: finitePriceOrNull(ownProp(safeCycle, 'low90dVnd')),
    high90dVnd: finitePriceOrNull(ownProp(safeCycle, 'high90dVnd')),
    median90dVnd: finitePriceOrNull(ownProp(safeCycle, 'median90dVnd')),
    aboveFloorVnd: finiteNonNegPriceOrNull(ownProp(safeCycle, 'aboveFloorVnd')),
    aboveFloorPct: finiteOrNull(ownProp(safeCycle, 'aboveFloorPct')),
    observedPointDays: nonNegIntOrZero(ownProp(safeCycle, 'observedPointDays')),
    observedSpanDays90d: nonNegIntOrZero(
      ownProp(safeCycle, 'observedSpanDays90d')
    ),
  };

  const safeT: OmnibusVerdictTranslator = (key, values) => {
    if (typeof t !== 'function') return fallbackOmnibusTranslator(key);
    try {
      const rendered = t(key, values);
      return typeof rendered === 'string'
        ? sanitizeTextWithoutLoneSurrogates(rendered)
        : fallbackOmnibusTranslator(key);
    } catch {
      return fallbackOmnibusTranslator(key);
    }
  };
  const safeLocale =
    typeof locale === 'string' && !HAS_LONE_SURROGATE_RE.test(locale)
      ? truncateUtf16Safe(
          locale.replace(CONTROL_CHAR_RE, '').trim(),
          MAX_LOCALE_LEN
        ) || undefined
      : undefined;
  const resolvedCurrency = normalizeCurrencySafe(
    currency ?? ownProp(safeAudit, 'currency')
  );

  const isFake = vd === 'fake_strikethrough_above_floor';
  const isExag = vd === 'exaggerated_strikethrough';

  const statusBadgeText =
    ws === 'omnibus_30d_certified'
      ? safeT('oOk')
      : ws === 'partial_window'
        ? safeT('oPart', { days })
        : ws === 'blackout_gap'
          ? safeT('oGap')
          : safeT('oPend');
  const statusBadgeTone: 'good' | 'warn' | 'bad' | 'neutral' =
    ws === 'omnibus_30d_certified'
      ? isFake
        ? 'bad'
        : 'good'
      : ws === 'partial_window' || ws === 'blackout_gap'
        ? 'warn'
        : 'neutral';

  const claimedBadgeText =
    origVnd != null && claimPct != null
      ? safeT('oClaim', {
          pct: formatPlainPercent(normalizeZero(claimPct), safeLocale),
          original: formatListingPrice(
            normalizeZero(origVnd),
            resolvedCurrency,
            safeLocale
          ),
        })
      : null;

  let currentSubText: string;
  let currentSubTone: 'bad' | 'good' | 'neutral' = 'neutral';
  if (origVnd == null) {
    currentSubText = safeT('oNoOrig');
  } else if (flrVnd == null) {
    currentSubText = safeT('oNeed');
  } else if (
    (isFake ||
      isExag ||
      origVnd > sanitizeCurrencyPriceValue(flrVnd * 1.02, resolvedCurrency)) &&
    mkVnd != null &&
    mkVnd > 0 &&
    mkPct != null
  ) {
    currentSubText = safeT('oMarkup', {
      markup: formatListingPrice(
        normalizeZero(mkVnd),
        resolvedCurrency,
        safeLocale
      ),
      pct: formatPlainPercent(normalizeZero(mkPct), safeLocale),
    });
    currentSubTone = isFake || isExag ? 'bad' : 'neutral';
  } else {
    currentSubText = safeT('oAlign');
    currentSubTone = cert && origVnd <= flrVnd ? 'good' : 'neutral';
  }

  const colFloorTitle =
    ws === 'omnibus_30d_certified'
      ? safeT('oOk')
      : ws === 'partial_window'
        ? safeT('oPart', { days })
        : safeT('oFlr');

  let floorDeltaText: string;
  let floorDeltaTone: 'good' | 'bad' | 'neutral' = 'neutral';
  if (flrVnd == null || dVnd == null || dPct == null) {
    floorDeltaText = safeT('oNeed');
  } else if (dVnd < 0) {
    floorDeltaText = safeT('oDrop', {
      pct: formatPlainPercent(normalizeZero(Math.abs(dPct)), safeLocale),
      amount: formatListingPrice(
        normalizeZero(Math.abs(dVnd)),
        resolvedCurrency,
        safeLocale
      ),
    });
    floorDeltaTone = 'good';
  } else if (dVnd > 0) {
    floorDeltaText = safeT(isFake ? 'oFake' : 'oUp', {
      pct: formatPlainPercent(normalizeZero(dPct), safeLocale),
      amount: formatListingPrice(
        normalizeZero(dVnd),
        resolvedCurrency,
        safeLocale
      ),
    });
    floorDeltaTone = 'bad';
  } else if (isFake) {
    floorDeltaText = safeT('oFake', {
      pct: formatPlainPercent(0, safeLocale),
      amount: formatListingPrice(0, resolvedCurrency, safeLocale),
    });
    floorDeltaTone = 'bad';
  } else {
    floorDeltaText = safeT('oFlat');
  }

  const floorDisclaimerText =
    ws === 'partial_window'
      ? safeT('oNoteP', { days })
      : ws === 'blackout_gap'
        ? safeT('oNoteG')
        : null;

  let cycleValueText: string;
  let cycleValueTone: 'good' | 'bad' | 'neutral' = 'neutral';
  const rngSub =
    c.low90dVnd != null && c.high90dVnd != null
      ? safeT('oRng', {
          low: formatListingPrice(
            normalizeZero(c.low90dVnd),
            resolvedCurrency,
            safeLocale
          ),
          high: formatListingPrice(
            normalizeZero(c.high90dVnd),
            resolvedCurrency,
            safeLocale
          ),
        })
      : null;
  let cycleSubText: string;

  if (
    c.signal === 'buy_now_floor' &&
    c.topPercentileDisplay != null &&
    rngSub != null
  ) {
    cycleValueText = safeT('oBuy', {
      pct: formatPlainPercent(
        normalizeZero(c.topPercentileDisplay),
        safeLocale
      ),
    });
    cycleValueTone = 'good';
    cycleSubText = rngSub;
  } else if (
    c.signal === 'fair_market' &&
    c.percentile != null &&
    rngSub != null
  ) {
    cycleValueText = safeT('oFair', {
      pct: formatPlainPercent(normalizeZero(c.percentile), safeLocale),
    });
    cycleSubText = rngSub;
  } else if (
    c.signal === 'above_recent_floor' &&
    c.aboveFloorVnd != null &&
    rngSub != null
  ) {
    cycleValueText = safeT('oWait', {
      gap: formatListingPrice(
        normalizeZero(c.aboveFloorVnd),
        resolvedCurrency,
        safeLocale
      ),
    });
    cycleValueTone = 'bad';
    cycleSubText = rngSub;
  } else {
    cycleValueText = safeT('oCycP');
    cycleSubText = safeT('oCycN', {
      points: c.observedPointDays,
      days: c.observedSpanDays90d,
    });
  }

  return {
    cardTitle: safeT('oTitle'),
    statusBadgeText,
    statusBadgeTone,
    colCurrentTitle: safeT('oCur'),
    currentPriceText: formatAuditPriceOrDash(
      curVnd,
      resolvedCurrency,
      safeLocale
    ),
    claimedBadgeText,
    currentSubText,
    currentSubTone,
    colFloorTitle,
    floorPriceText: formatAuditPriceOrDash(
      flrVnd,
      resolvedCurrency,
      safeLocale
    ),
    floorDeltaText,
    floorDeltaTone,
    floorDisclaimerText,
    colCycleTitle: safeT('oCyc'),
    cycleValueText,
    cycleValueTone,
    cycleSubText,
  };
}

const validPosAmount = (
  v: unknown,
  currency?: string | null
): number | null => {
  const n = parseStrictFiniteNumber(v);
  if (n == null || n <= 0 || n > MAX_VALID_VND_PRICE) return null;
  const r = normalizeZero(
    sanitizeCurrencyPriceValue(n, normalizeCurrencySafe(currency))
  );
  return r > 0 && r <= MAX_VALID_VND_PRICE ? r : null;
};

function readSafeSignalCurrency(
  obj: Record<string, unknown> | null
): string | undefined {
  if (!obj) return undefined;
  const rawCurrency = ownProp(obj, 'currency');
  return typeof rawCurrency === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawCurrency)
    ? rawCurrency
    : undefined;
}

/**
 * Seasonal sale campaign filter predicate for `/deals` (`DealFinderWorkspace`).
 */
export function matchesSeasonalSaleFilter(
  signal: RadarSignal | null | undefined,
  mode: SeasonalSaleFilterMode
): boolean {
  if (mode === 'all') return true;
  if (!isPlainRecord(signal)) return false;
  const rawGenuineDeal = ownProp(signal, 'genuineDeal');
  const genuineDeal = isPlainRecord(rawGenuineDeal) ? rawGenuineDeal : null;
  const rawFakeSaleTrap = ownProp(signal, 'fakeSaleTrap');
  const fakeSaleTrap = isPlainRecord(rawFakeSaleTrap) ? rawFakeSaleTrap : null;
  const rawPriceSpread = ownProp(signal, 'priceSpread');
  const priceSpread = isPlainRecord(rawPriceSpread) ? rawPriceSpread : null;
  const signalCurrency =
    readSafeSignalCurrency(signal) ??
    readSafeSignalCurrency(genuineDeal) ??
    readSafeSignalCurrency(fakeSaleTrap) ??
    readSafeSignalCurrency(priceSpread);
  if (mode === 'genuine_sale_drops') {
    const savingsPct = ownProp(signal, 'savingsPct');
    return Boolean(
      genuineDeal &&
      typeof savingsPct === 'number' &&
      Number.isFinite(savingsPct) &&
      savingsPct > 0 &&
      validPosAmount(ownProp(genuineDeal, 'priceCurrent'), signalCurrency) !=
        null &&
      validPosAmount(
        ownProp(genuineDeal, 'savingsVsMedianVnd'),
        signalCurrency
      ) != null
    );
  }
  if (mode === 'inflated_presale_warnings') {
    const fakeMarkupPct = ownProp(signal, 'fakeMarkupPct');
    const cur = fakeSaleTrap
      ? validPosAmount(ownProp(fakeSaleTrap, 'priceCurrent'), signalCurrency)
      : null;
    const orig = fakeSaleTrap
      ? validPosAmount(ownProp(fakeSaleTrap, 'priceOriginal'), signalCurrency)
      : null;
    return Boolean(
      typeof fakeMarkupPct === 'number' &&
      Number.isFinite(fakeMarkupPct) &&
      fakeMarkupPct > 0 &&
      cur != null &&
      orig != null &&
      orig > cur
    );
  }
  return true;
}

export function countSeasonalSaleCampaignDeals<T extends { slug: string }>(
  deals: readonly T[],
  getSignal: (slug: string) => RadarSignal | null | undefined
): {
  genuineSaleCount: number;
  inflatedWarningCount: number;
} {
  if (typeof getSignal !== 'function') {
    return { genuineSaleCount: 0, inflatedWarningCount: 0 };
  }
  const safeDeals = readDenseOwnArray(deals);
  let genuineSaleCount = 0;
  let inflatedWarningCount = 0;
  for (let i = 0; i < safeDeals.length; i += 1) {
    const d = safeDeals[i];
    if (!isPlainRecord(d)) continue;
    const slug = ownProp(d, 'slug');
    if (
      typeof slug !== 'string' ||
      slug.length > MAX_SLUG_LEN ||
      HAS_LONE_SURROGATE_RE.test(slug)
    ) {
      continue;
    }
    let sig: RadarSignal | null | undefined;
    try {
      sig = getSignal(slug);
    } catch {
      continue;
    }
    if (matchesSeasonalSaleFilter(sig, 'genuine_sale_drops')) {
      genuineSaleCount++;
    }
    if (matchesSeasonalSaleFilter(sig, 'inflated_presale_warnings')) {
      inflatedWarningCount++;
    }
  }
  return { genuineSaleCount, inflatedWarningCount };
}
