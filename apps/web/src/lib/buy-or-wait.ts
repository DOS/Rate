/**
 * Deterministic AI Buy-or-Wait Timing Engine (DOS/Rate#5953).
 *
 * Combines 30-day EU Omnibus prior price-floor certification, 90-day cycle
 * percentile positioning, genuine-deal / fake-strikethrough auditing, review
 * trust signals, and verified in-stock offer depth.
 *
 * Pure, deterministic, client-safe TypeScript: zero `node:*` imports, zero
 * server-only imports, zero DB migrations, and zero `/10` rating strings.
 */
import {
  MAX_VALID_VND_PRICE,
  implausiblyLowOfferIds,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  HAS_CONTROL_CHAR_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import {
  formatListingPrice,
  formatPlainPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  evaluateOmnibusPriceAudit,
  type OmnibusAuditPointInput,
  type OmnibusPriceAuditResult,
  type OmnibusReferenceOfferInput,
} from '@/lib/omnibus-price-audit';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';

const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
const FULL_OMNIBUS_WINDOW_DAYS = 30;
const TRUSTED_MERCHANT_MAX_RISK_SCORE = 35;
const REVIEW_VERIFIED_MIN_ANALYZED = 5;
const REVIEW_VERIFIED_MIN_AUTHENTIC_PCT = 70;
const REVIEW_CAUTION_MIN_FAKE_PCT = 25;
const REVIEW_SEVERE_FAKE_PCT = 40;
const INFLATED_DELTA_PCT_THRESHOLD = 10;
const INFLATED_MARKUP_PCT_THRESHOLD = 5;
const BUY_NOW_MAX_PERCENTILE_90D = 20;
const GOOD_PRICE_MAX_DELTA_PCT = 5;
const MAX_ARRAY_ITEMS = 20_000;
const MAX_SLUG_LEN = 120;
const MAX_PATH_LEN = 512;
const MAX_FORMAT_PARAM_LENGTH = 64;
const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const BIDI_OR_FORMAT_CHAR_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

export const BUY_OR_WAIT_FORMATS = ['json', 'markdown'] as const;
export type BuyOrWaitFormat = (typeof BUY_OR_WAIT_FORMATS)[number];
const BUY_OR_WAIT_FORMAT_SET: ReadonlySet<string> = new Set(
  BUY_OR_WAIT_FORMATS
);

export type BuyOrWaitLocale = 'vi' | 'en';
export type BuyOrWaitVerdict =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';
export type BuyOrWaitConfidenceBand = 'high' | 'medium' | 'low';
export type BuyOrWaitReviewTrustStatus = 'verified' | 'caution' | 'unverified';
export type BuyOrWaitDataStatus = 'ok' | 'insufficient_data';

export interface BuyOrWaitMerchantInput {
  readonly is_official?: boolean | null;
  readonly risk_score?: number | null;
  readonly bait_price_warning?: boolean | null;
}

export interface BuyOrWaitOfferInput {
  readonly id?: string | null;
  readonly title?: string | null;
  readonly platform?: string | null;
  readonly price_current: unknown;
  readonly price_original?: unknown;
  readonly currency?: string | null;
  readonly availability?: OfferAvailability | null;
  readonly observed_at?: string | null;
  readonly price_observed_at?: string | null;
  readonly last_crawled_at?: string | null;
  readonly is_official?: boolean | null;
  readonly merchant?: BuyOrWaitMerchantInput | null;
}

export interface BuyOrWaitReviewSummaryInput {
  readonly total_analyzed?: number | null;
  readonly authentic_pct?: number | null;
  readonly suspicious_pct?: number | null;
  readonly fake_pct?: number | null;
}

export interface EvaluateBuyOrWaitInput {
  readonly slug: string;
  readonly canonicalPath?: string | null;
  readonly locale?: string | null;
  readonly currency?: string | null;
  readonly offers: readonly BuyOrWaitOfferInput[] | null | undefined;
  readonly historyPoints: readonly OmnibusAuditPointInput[] | null | undefined;
  readonly reviewSummary?: BuyOrWaitReviewSummaryInput | null;
  readonly windowTruncated?: boolean | null;
  readonly minValidPriceVnd?: number | null;
  readonly referenceTimestampMs?: number | null;
  readonly observedAt?: string | null;
}

export interface BuyOrWaitSignals {
  readonly omnibusStatus: OmnibusPriceAuditResult['windowStatus'];
  readonly omnibusVerdict: OmnibusPriceAuditResult['verdict'];
  readonly isOmnibusCertified: boolean;
  readonly observedSpanDays: number;
  readonly validObservationCount: number;
  readonly percentile90d: number | null;
  readonly cycle90dSignal: OmnibusPriceAuditResult['cycle90d']['signal'];
  readonly lowestInStockPriceVnd: number | null;
  readonly claimedOriginalPriceVnd: number | null;
  readonly priorFloorPriceVnd: number | null;
  readonly low90dVnd: number | null;
  readonly high90dVnd: number | null;
  readonly median90dVnd: number | null;
  readonly deltaVsPriorFloorPct: number | null;
  readonly claimedVsPriorFloorMarkupPct: number | null;
  readonly trustedOfferCount: number;
  readonly inStockOfferCount: number;
  readonly outOfStockOfferCount: number;
  readonly reviewTrustStatus: BuyOrWaitReviewTrustStatus;
  readonly reviewAuthenticPct: number | null;
  readonly reviewTotalAnalyzed: number;
  readonly stockCount: number;
  readonly windowTruncated: boolean;
}

export interface BuyOrWaitResult {
  readonly slug: string;
  readonly locale: BuyOrWaitLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: BuyOrWaitVerdict;
  readonly dataStatus: BuyOrWaitDataStatus;
  readonly insufficientData: boolean;
  readonly confidence: number;
  readonly confidenceBand: BuyOrWaitConfidenceBand;
  readonly suggestedTargetPriceVnd: number | null;
  readonly reasons: readonly string[];
  readonly signals: BuyOrWaitSignals;
  readonly observedAt: string;
  readonly canonicalUrl: string;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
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
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= length) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[idx]);
    } catch {
      // Skip throwing array slot getters.
    }
  }
  return out;
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .slice(0, maxLen);
}

function finiteNumberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    const cleaned = cleanText(raw, 40);
    if (!cleaned || /^[+-]?0[xbo]/i.test(cleaned)) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? normalizeZero(num) : null;
  }
  return null;
}

function sanitizePositivePrice(
  raw: unknown,
  currency: 'VND' | 'PCT',
  minFloorVnd?: number
): number | null {
  const num = finiteNumberOrNull(raw);
  if (num === null || num <= 0 || num > MAX_VALID_VND_PRICE) return null;
  const sanitized = normalizeZero(sanitizeCurrencyPriceValue(num, currency));
  if (sanitized <= 0 || sanitized > MAX_VALID_VND_PRICE) return null;
  if (
    currency === 'VND' &&
    minFloorVnd !== undefined &&
    minFloorVnd > 0 &&
    sanitized < minFloorVnd
  ) {
    return null;
  }
  return sanitized;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw <= MAX_VALID_TIMESTAMP_MS
      ? normalizeZero(Math.round(raw))
      : null;
  }
  if (typeof raw === 'string') {
    const cleaned = cleanText(raw, 64);
    if (!cleaned) return null;
    const parsed = Date.parse(cleaned);
    return Number.isFinite(parsed) &&
      parsed > 0 &&
      parsed <= MAX_VALID_TIMESTAMP_MS
      ? normalizeZero(parsed)
      : null;
  }
  return null;
}

function normalizeLocale(raw: unknown): BuyOrWaitLocale {
  const cleaned = cleanText(raw, 16).toLowerCase();
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
  return 'vi';
}

function sanitizeSlug(raw: unknown): string {
  const cleaned = cleanText(raw, MAX_SLUG_LEN);
  if (!cleaned || cleaned.includes('..') || !SLUG_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function buildCanonicalUrl(slug: string, canonicalPath: unknown): string {
  const rawPath = cleanText(canonicalPath, MAX_PATH_LEN);
  if (
    rawPath.startsWith('/') &&
    !rawPath.startsWith('//') &&
    !rawPath.includes('..') &&
    !rawPath.includes('\\') &&
    !rawPath.includes('?') &&
    !rawPath.includes('#')
  ) {
    return `${CANONICAL_RATE_ORIGIN}${rawPath}`;
  }
  if (slug) {
    return `${CANONICAL_RATE_ORIGIN}/products/${encodeURIComponent(slug)}`;
  }
  return CANONICAL_RATE_ORIGIN;
}

function clampPct(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const bounded = Math.max(0, Math.min(100, Math.round(value * 10) / 10));
  return normalizeZero(bounded);
}

function roundTargetVnd(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const rounded =
    value >= 100_000 ? Math.round(value / 1_000) * 1_000 : Math.round(value);
  if (
    !Number.isSafeInteger(rounded) ||
    rounded <= 0 ||
    rounded > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return normalizeZero(rounded);
}

function isTrustedOffer(offer: CleanedOffer): boolean {
  if (offer.baitWarning) return false;
  if (offer.isOfficial) return true;
  if (
    offer.riskScore !== null &&
    offer.riskScore >= 0 &&
    offer.riskScore <= TRUSTED_MERCHANT_MAX_RISK_SCORE
  ) {
    return true;
  }
  return false;
}

interface CleanedOffer {
  readonly id: string;
  readonly priceCurrent: number;
  readonly priceOriginal: number | null;
  readonly availability: OfferAvailability;
  readonly unavailable: boolean;
  readonly stale: boolean;
  readonly nonNew: boolean;
  readonly isOfficial: boolean;
  readonly riskScore: number | null;
  readonly baitWarning: boolean;
  readonly observedMs: number | null;
}

function normalizeAvailability(raw: unknown): OfferAvailability {
  if (raw === 'out_of_stock' || raw === 'discontinued') return raw;
  return 'in_stock';
}

function resolveNewestOfferObservedIso(raw: Record<string, unknown>): {
  readonly iso: string | null;
  readonly ms: number | null;
} {
  let latestMs: number | null = null;
  const candidates = [
    ownProp(raw, 'price_observed_at'),
    ownProp(raw, 'observed_at'),
    ownProp(raw, 'last_crawled_at'),
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const ms = parseTimestampMs(candidates[i]);
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }
  return {
    iso: latestMs !== null ? new Date(latestMs).toISOString() : null,
    ms: latestMs,
  };
}

function cleanOffers(
  rawOffers: unknown,
  currency: 'VND' | 'PCT',
  referenceNowMs: number,
  minFloorVnd?: number
): CleanedOffer[] {
  const items = readDenseOwnArray(rawOffers);
  const out: CleanedOffer[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!isPlainRecord(raw)) continue;
    const priceCurrent = sanitizePositivePrice(
      ownProp(raw, 'price_current'),
      currency,
      minFloorVnd
    );
    if (priceCurrent === null) continue;
    const rawOrig = sanitizePositivePrice(
      ownProp(raw, 'price_original'),
      currency,
      minFloorVnd
    );
    const priceOriginal =
      rawOrig !== null && rawOrig > priceCurrent ? rawOrig : null;
    const availability = normalizeAvailability(ownProp(raw, 'availability'));
    const unavailable = isOfferUnavailable({ availability });
    const nonNew = isOfferNonNew(raw);
    const platform = cleanText(ownProp(raw, 'platform'), 64) || null;
    const { iso: observedIso, ms: observedMs } =
      resolveNewestOfferObservedIso(raw);
    const stale =
      !unavailable &&
      !isOfferCurrent(
        {
          availability,
          platform,
          observed_at: observedIso,
        },
        referenceNowMs
      );
    const merchant = ownProp(raw, 'merchant');
    const isOfficial =
      ownProp(raw, 'is_official') === true ||
      (isPlainRecord(merchant) && ownProp(merchant, 'is_official') === true);
    const riskScore = isPlainRecord(merchant)
      ? finiteNumberOrNull(ownProp(merchant, 'risk_score'))
      : null;
    const baitWarning =
      isPlainRecord(merchant) &&
      ownProp(merchant, 'bait_price_warning') === true;
    const id = cleanText(ownProp(raw, 'id'), 256);

    appendItem(out, {
      id,
      priceCurrent,
      priceOriginal,
      availability,
      unavailable,
      stale,
      nonNew,
      isOfficial,
      riskScore,
      baitWarning,
      observedMs,
    });
  }
  return out;
}

function evaluateReviewTrust(rawSummary: unknown): {
  readonly status: BuyOrWaitReviewTrustStatus;
  readonly totalAnalyzed: number;
  readonly authenticPct: number | null;
  readonly suspiciousPct: number | null;
  readonly fakePct: number | null;
} {
  if (!isPlainRecord(rawSummary)) {
    return {
      status: 'unverified',
      totalAnalyzed: 0,
      authenticPct: null,
      suspiciousPct: null,
      fakePct: null,
    };
  }
  const rawTotal = finiteNumberOrNull(ownProp(rawSummary, 'total_analyzed'));
  const totalAnalyzed =
    rawTotal !== null && rawTotal > 0 ? Math.floor(rawTotal) : 0;
  if (totalAnalyzed <= 0) {
    return {
      status: 'unverified',
      totalAnalyzed: 0,
      authenticPct: null,
      suspiciousPct: null,
      fakePct: null,
    };
  }
  const authenticPct = clampPct(
    finiteNumberOrNull(ownProp(rawSummary, 'authentic_pct'))
  );
  const suspiciousPct = clampPct(
    finiteNumberOrNull(ownProp(rawSummary, 'suspicious_pct'))
  );
  const fakePct = clampPct(finiteNumberOrNull(ownProp(rawSummary, 'fake_pct')));
  if (fakePct !== null && fakePct >= REVIEW_CAUTION_MIN_FAKE_PCT) {
    return {
      status: 'caution',
      totalAnalyzed,
      authenticPct,
      suspiciousPct,
      fakePct,
    };
  }
  if (
    totalAnalyzed >= REVIEW_VERIFIED_MIN_ANALYZED &&
    authenticPct !== null &&
    authenticPct >= REVIEW_VERIFIED_MIN_AUTHENTIC_PCT
  ) {
    return {
      status: 'verified',
      totalAnalyzed,
      authenticPct,
      suspiciousPct,
      fakePct,
    };
  }
  if (authenticPct !== null && authenticPct < 50) {
    return {
      status: 'caution',
      totalAnalyzed,
      authenticPct,
      suspiciousPct,
      fakePct,
    };
  }
  return {
    status: 'unverified',
    totalAnalyzed,
    authenticPct,
    suspiciousPct,
    fakePct,
  };
}

function resolveObservedAtIso(params: {
  readonly explicitObservedAt: unknown;
  readonly explicitRefMs: number | null;
  readonly offers: readonly CleanedOffer[];
  readonly historyPoints: readonly unknown[];
}): string {
  const explicitMs = parseTimestampMs(params.explicitObservedAt);
  if (explicitMs !== null) {
    return new Date(explicitMs).toISOString();
  }
  let latestMs: number | null = null;
  for (let i = 0; i < params.offers.length; i += 1) {
    const ms = params.offers[i]!.observedMs;
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }
  for (let i = 0; i < params.historyPoints.length; i += 1) {
    const pt = params.historyPoints[i];
    if (!isPlainRecord(pt)) continue;
    const ms = parseTimestampMs(ownProp(pt, 'recorded_at'));
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }
  if (latestMs !== null) {
    return new Date(latestMs).toISOString();
  }
  if (params.explicitRefMs !== null) {
    return new Date(params.explicitRefMs).toISOString();
  }
  return new Date().toISOString();
}

function formatPriceText(
  amount: number,
  currency: 'VND' | 'PCT',
  locale: BuyOrWaitLocale
): string {
  return formatListingPrice(normalizeZero(amount), currency, locale);
}

function formatSignedPctText(value: number, locale: BuyOrWaitLocale): string {
  const formatted = `${formatPlainPercent(Math.abs(normalizeZero(value)), locale)}%`;
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `-${formatted}`;
  return formatted;
}

function computeSuggestedTargetPrice(params: {
  readonly verdict: BuyOrWaitVerdict;
  readonly insufficientData: boolean;
  readonly currency: 'VND' | 'PCT';
  readonly lowestInStockPriceVnd: number | null;
  readonly priorFloorPriceVnd: number | null;
  readonly low90dVnd: number | null;
  readonly median90dVnd: number | null;
}): number | null {
  if (
    params.insufficientData ||
    params.currency !== 'VND' ||
    params.lowestInStockPriceVnd === null
  ) {
    return null;
  }
  const current = params.lowestInStockPriceVnd;
  const priorFloor = params.priorFloorPriceVnd;
  const low90d = params.low90dVnd;
  const median90d = params.median90dVnd;

  if (params.verdict === 'buy_now') {
    const anchor =
      priorFloor !== null && priorFloor > 0 && priorFloor < current
        ? priorFloor
        : current;
    return roundTargetVnd(anchor);
  }

  if (params.verdict === 'good_price') {
    const candidates: number[] = [];
    if (priorFloor !== null && priorFloor > 0 && priorFloor < current) {
      appendItem(candidates, priorFloor);
    }
    if (low90d !== null && low90d > 0 && low90d < current) {
      appendItem(candidates, low90d);
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a - b);
      return roundTargetVnd(candidates[0]!);
    }
    return roundTargetVnd(current * 0.95);
  }

  if (priorFloor !== null && priorFloor > 0 && priorFloor < current) {
    return roundTargetVnd(priorFloor);
  }
  if (low90d !== null && low90d > 0 && low90d < current) {
    return roundTargetVnd(low90d);
  }
  if (median90d !== null && median90d > 0 && median90d < current) {
    return roundTargetVnd(median90d);
  }
  return roundTargetVnd(current * 0.92);
}

function buildReasons(params: {
  readonly locale: BuyOrWaitLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: BuyOrWaitVerdict;
  readonly insufficientData: boolean;
  readonly audit: OmnibusPriceAuditResult;
  readonly lowestInStockPriceVnd: number | null;
  readonly trustedOfferCount: number;
  readonly inStockOfferCount: number;
  readonly outOfStockOfferCount: number;
  readonly reviewTrust: {
    readonly status: BuyOrWaitReviewTrustStatus;
    readonly totalAnalyzed: number;
    readonly authenticPct: number | null;
    readonly suspiciousPct: number | null;
    readonly fakePct: number | null;
  };
  readonly windowTruncated: boolean;
}): string[] {
  const { locale, currency, audit } = params;
  const reasons: string[] = [];

  // 1. Primary price-floor / window-honesty reason.
  if (params.lowestInStockPriceVnd === null) {
    if (locale === 'en') {
      appendItem(
        reasons,
        params.outOfStockOfferCount > 0
          ? `No verified in-stock listing is currently available (${params.outOfStockOfferCount} tracked listing(s) out of stock or discontinued).`
          : 'No verified in-stock listing is currently available to score a safe purchase price.'
      );
    } else {
      appendItem(
        reasons,
        params.outOfStockOfferCount > 0
          ? `Hiện chưa có nơi bán còn hàng đã xác minh (${params.outOfStockOfferCount} nguồn đang hết hàng hoặc ngừng kinh doanh).`
          : 'Hiện chưa có giá bán còn hàng đã xác minh để đánh giá thời điểm mua.'
      );
    }
  } else if (params.windowTruncated) {
    appendItem(
      reasons,
      locale === 'en'
        ? 'History window reached the pagination cap, so certified price lows and buy-now recommendations are withheld.'
        : 'Cửa sổ lịch sử giá chạm giới hạn phân trang nên tạm ẩn đáy giá chứng nhận và khuyến nghị mua ngay.'
    );
  } else if (audit.windowStatus === 'blackout_gap') {
    appendItem(
      reasons,
      locale === 'en'
        ? `Price history contains a tracking gap inside the 30-day EU Omnibus window, so certification is withheld.`
        : `Lịch sử giá có khoảng trống dữ liệu trong cửa sổ 30 ngày chuẩn EU Omnibus nên chưa thể chứng nhận đáy giá.`
    );
  } else if (
    !audit.isOmnibusCertified ||
    audit.observedSpanDays < FULL_OMNIBUS_WINDOW_DAYS
  ) {
    appendItem(
      reasons,
      locale === 'en'
        ? `Only ${audit.observedSpanDays} day(s) of verified price history recorded (minimum 30 days required for EU Omnibus certification).`
        : `Mới ghi nhận ${audit.observedSpanDays} ngày lịch sử giá xác minh (cần tối thiểu 30 ngày để chứng nhận EU Omnibus).`
    );
  } else if (audit.verdict === 'fake_strikethrough_above_floor') {
    const floorText =
      audit.priorFloorPriceVnd !== null
        ? formatPriceText(audit.priorFloorPriceVnd, currency, locale)
        : '';
    const markupText =
      audit.claimedVsPriorFloorMarkupPct !== null
        ? formatSignedPctText(audit.claimedVsPriorFloorMarkupPct, locale)
        : '';
    appendItem(
      reasons,
      locale === 'en'
        ? `Inflated strikethrough detected: claimed list price sits ${markupText} above the verified 30-day prior floor (${floorText}).`
        : `Phát hiện giá gạch ngang thổi phồng: giá niêm yết cao hơn ${markupText} so với đáy 30 ngày đã xác minh (${floorText}).`
    );
  } else if (audit.verdict === 'exaggerated_strikethrough') {
    const floorText =
      audit.priorFloorPriceVnd !== null
        ? formatPriceText(audit.priorFloorPriceVnd, currency, locale)
        : '';
    appendItem(
      reasons,
      locale === 'en'
        ? `Real price dropped below the 30-day floor (${floorText}), though the claimed strikethrough original price is exaggerated.`
        : `Giá bán thật thấp hơn đáy 30 ngày (${floorText}), nhưng giá gạch ngang do người bán niêm yết bị thổi phồng.`
    );
  } else if (params.verdict === 'avoid_inflated') {
    const deltaText =
      audit.deltaVsPriorFloorPct !== null
        ? formatSignedPctText(audit.deltaVsPriorFloorPct, locale)
        : '';
    const floorText =
      audit.priorFloorPriceVnd !== null
        ? formatPriceText(audit.priorFloorPriceVnd, currency, locale)
        : '';
    appendItem(
      reasons,
      locale === 'en'
        ? `Current price is ${deltaText} above the certified 30-day floor (${floorText}) with an inflated reference price.`
        : `Giá hiện tại cao hơn ${deltaText} so với đáy 30 ngày đã chứng nhận (${floorText}) kèm giá gốc tham khảo bị đẩy cao.`
    );
  } else if (
    audit.verdict === 'verified_omnibus_reduction' ||
    audit.verdict === 'below_30d_floor'
  ) {
    const deltaText =
      audit.deltaVsPriorFloorPct !== null
        ? formatSignedPctText(audit.deltaVsPriorFloorPct, locale)
        : '';
    const floorText =
      audit.priorFloorPriceVnd !== null
        ? formatPriceText(audit.priorFloorPriceVnd, currency, locale)
        : '';
    appendItem(
      reasons,
      locale === 'en'
        ? `Verified Omnibus drop: current price is ${deltaText} versus the prior 30-day floor (${floorText}).`
        : `Giảm giá thật chuẩn Omnibus: giá hiện tại thấp hơn đáy 30 ngày trước đó (${floorText}, ${deltaText}).`
    );
  } else {
    const floorText =
      audit.priorFloorPriceVnd !== null
        ? formatPriceText(audit.priorFloorPriceVnd, currency, locale)
        : '';
    const deltaText =
      audit.deltaVsPriorFloorPct !== null
        ? formatSignedPctText(audit.deltaVsPriorFloorPct, locale)
        : '0%';
    appendItem(
      reasons,
      locale === 'en'
        ? `Current price sits at ${deltaText} versus the certified 30-day floor (${floorText}).`
        : `Giá hiện tại chênh lệch ${deltaText} so với đáy 30 ngày đã chứng nhận (${floorText}).`
    );
  }

  // 2. 90-day cycle context.
  if (
    !params.windowTruncated &&
    audit.cycle90d.percentile !== null &&
    audit.cycle90d.median90dVnd !== null
  ) {
    const medianText = formatPriceText(
      audit.cycle90d.median90dVnd,
      currency,
      locale
    );
    appendItem(
      reasons,
      locale === 'en'
        ? `90-day cycle position: P${audit.cycle90d.percentile} against a median of ${medianText} across ${audit.cycle90d.observedPointDays} observed day(s).`
        : `Vị trí chu kỳ 90 ngày: mức P${audit.cycle90d.percentile} so với trung vị ${medianText} trên ${audit.cycle90d.observedPointDays} ngày ghi nhận.`
    );
  } else if (params.windowTruncated) {
    appendItem(
      reasons,
      locale === 'en'
        ? '90-day cycle percentiles are withheld until full un-truncated price history is available.'
        : 'Tạm ẩn chỉ số chu kỳ 90 ngày cho đến khi có đầy đủ lịch sử giá không bị cắt.'
    );
  } else {
    appendItem(
      reasons,
      locale === 'en'
        ? `90-day cycle percentile is still building (${audit.cycle90d.observedPointDays} observed day(s)); target price is withheld until coverage reaches 30 certified days.`
        : `Dữ liệu chu kỳ 90 ngày đang được tích lũy (${audit.cycle90d.observedPointDays} ngày ghi nhận); tạm ẩn giá mục tiêu cho đến khi đủ 30 ngày chuẩn.`
    );
  }

  // 3. Stock / trusted merchant coverage (or truncation notice).
  if (params.windowTruncated) {
    appendItem(
      reasons,
      locale === 'en'
        ? 'History window reached the pagination cap, so confidence is conservatively reduced.'
        : 'Cửa sổ lịch sử giá chạm giới hạn phân trang nên mức độ tin cậy được hạ xuống thận trọng.'
    );
  } else if (params.inStockOfferCount > 0) {
    appendItem(
      reasons,
      locale === 'en'
        ? `${params.inStockOfferCount} plausible in-stock listing(s) tracked (${params.trustedOfferCount} from official or low-risk verified stores).`
        : `Đang theo dõi ${params.inStockOfferCount} nơi bán còn hàng hợp lý (${params.trustedOfferCount} từ gian hàng chính hãng hoặc rủi ro thấp).`
    );
  }

  // 4. Review trust summary (up to 4 bullets total).
  if (reasons.length < 4) {
    if (params.reviewTrust.status === 'verified') {
      const authText = `${formatPlainPercent(
        params.reviewTrust.authenticPct ?? 0,
        locale
      )}%`;
      appendItem(
        reasons,
        locale === 'en'
          ? `Review trust is verified: ${authText} authentic across ${params.reviewTrust.totalAnalyzed} analyzed review(s).`
          : `Độ tin cậy đánh giá đã xác minh: ${authText} tự nhiên trên ${params.reviewTrust.totalAnalyzed} đánh giá đã phân tích.`
      );
    } else if (params.reviewTrust.status === 'caution') {
      const fakeText = `${formatPlainPercent(
        params.reviewTrust.fakePct ?? 0,
        locale
      )}%`;
      const suspiciousText = `${formatPlainPercent(
        params.reviewTrust.suspiciousPct ?? 0,
        locale
      )}%`;
      const authPart =
        params.reviewTrust.authenticPct !== null
          ? locale === 'en'
            ? `, ${formatPlainPercent(params.reviewTrust.authenticPct, locale)}% authentic`
            : `, ${formatPlainPercent(params.reviewTrust.authenticPct, locale)}% tự nhiên`
          : '';
      appendItem(
        reasons,
        locale === 'en'
          ? `Review trust caution: ${fakeText} fake, ${suspiciousText} suspicious${authPart} across ${params.reviewTrust.totalAnalyzed} analyzed review(s).`
          : `Cần lưu ý đánh giá: ${fakeText} giả mạo, ${suspiciousText} đáng ngờ${authPart} trên ${params.reviewTrust.totalAnalyzed} đánh giá đã phân tích.`
      );
    } else if (params.inStockOfferCount === 0 && reasons.length < 2) {
      appendItem(
        reasons,
        locale === 'en'
          ? 'Monitor stock and fresh verified prices before placing an order.'
          : 'Nên theo dõi khi có hàng và cập nhật giá mới đã xác minh trước khi đặt mua.'
      );
    }
  }

  return reasons.slice(0, 4);
}

/**
 * Pure deterministic Buy-or-Wait timing advisor reusing
 * `evaluateOmnibusPriceAudit`.
 */
export function evaluateBuyOrWait(
  input: EvaluateBuyOrWaitInput
): BuyOrWaitResult {
  const safeInput: Record<string, unknown> = isPlainRecord(input) ? input : {};
  const slug = sanitizeSlug(ownProp(safeInput, 'slug'));
  const locale = normalizeLocale(ownProp(safeInput, 'locale'));
  const currency = normalizePriceCurrency(
    typeof ownProp(safeInput, 'currency') === 'string'
      ? (ownProp(safeInput, 'currency') as string)
      : undefined
  );
  const windowTruncated = ownProp(safeInput, 'windowTruncated') === true;
  const rawMinFloor = ownProp(safeInput, 'minValidPriceVnd');
  const minValidPriceVnd =
    typeof rawMinFloor === 'number' &&
    Number.isFinite(rawMinFloor) &&
    rawMinFloor >= 0
      ? rawMinFloor
      : undefined;
  const rawRefMs = ownProp(safeInput, 'referenceTimestampMs');
  const explicitRefMs = parseTimestampMs(rawRefMs);
  const freshnessNowMs = explicitRefMs ?? Date.now();

  const cleanedOffers = cleanOffers(
    ownProp(safeInput, 'offers'),
    currency,
    freshnessNowMs,
    minValidPriceVnd
  );
  const inStockRaw = cleanedOffers.filter(
    (o) => !o.unavailable && !o.stale && !o.nonNew
  );
  const outOfStockOfferCount = cleanedOffers.filter(
    (o) => o.unavailable
  ).length;

  const nonBaitFlagged = inStockRaw.filter((o) => !o.baitWarning);
  const baitIdsInStock = implausiblyLowOfferIds(
    nonBaitFlagged.map((o) => ({ id: o.id, price_current: o.priceCurrent }))
  );
  const plausibleInStockRaw = plausibleOffers(
    nonBaitFlagged.map((o) => ({ id: o.id, price_current: o.priceCurrent }))
  );
  const plausibleKeySet = new Set<string>();
  const plausiblePriceSet = new Set<number>();
  for (let i = 0; i < plausibleInStockRaw.length; i += 1) {
    const p = plausibleInStockRaw[i]!;
    if (p.id) {
      plausibleKeySet.add(p.id);
      const norm = normalizeOfferId(p.id);
      if (norm) plausibleKeySet.add(norm);
    }
    plausiblePriceSet.add(p.price_current);
  }

  const plausibleInStockOffers = nonBaitFlagged
    .filter((o) => {
      if (o.id) {
        const norm = normalizeOfferId(o.id);
        return (
          plausibleKeySet.has(o.id) ||
          (norm !== '' && plausibleKeySet.has(norm))
        );
      }
      return plausiblePriceSet.has(o.priceCurrent);
    })
    .sort((a, b) => a.priceCurrent - b.priceCurrent);

  const unavailableOfferIds = new Set<string>();
  const implausibleOfferIds = new Set<string>();
  for (let i = 0; i < cleanedOffers.length; i += 1) {
    const o = cleanedOffers[i]!;
    if (!o.id) continue;
    const norm = normalizeOfferId(o.id);
    if (o.unavailable) {
      unavailableOfferIds.add(o.id);
      if (norm) unavailableOfferIds.add(norm);
    } else if (
      o.nonNew ||
      o.baitWarning ||
      baitIdsInStock.has(o.id) ||
      (norm && baitIdsInStock.has(norm))
    ) {
      implausibleOfferIds.add(o.id);
      if (norm) implausibleOfferIds.add(norm);
    }
  }

  const referenceOffers: OmnibusReferenceOfferInput[] = [];
  for (let i = 0; i < cleanedOffers.length; i += 1) {
    const o = cleanedOffers[i]!;
    if (o.stale) continue;
    const norm = o.id ? normalizeOfferId(o.id) : '';
    const isBait =
      o.nonNew ||
      o.baitWarning ||
      (o.id !== '' &&
        (implausibleOfferIds.has(o.id) ||
          (norm !== '' && implausibleOfferIds.has(norm))));
    appendItem(referenceOffers, {
      id: o.id || null,
      product_id: o.id || null,
      price_current: o.priceCurrent,
      availability: o.availability,
      implausiblyLow: isBait,
    });
  }

  const lowestInStockOffer = plausibleInStockOffers[0] ?? null;
  const lowestInStockPriceVnd = lowestInStockOffer?.priceCurrent ?? null;
  const claimedOriginalPriceVnd = lowestInStockOffer?.priceOriginal ?? null;
  const inStockOfferCount = plausibleInStockOffers.length;
  const stockCount = inStockOfferCount;

  let trustedOfferCount = 0;
  for (let i = 0; i < plausibleInStockOffers.length; i += 1) {
    if (isTrustedOffer(plausibleInStockOffers[i]!)) {
      trustedOfferCount += 1;
    }
  }

  const rawHistoryPoints = readDenseOwnArray(
    ownProp(safeInput, 'historyPoints')
  );
  const reviewTrust = evaluateReviewTrust(ownProp(safeInput, 'reviewSummary'));

  const observedAt = resolveObservedAtIso({
    explicitObservedAt: ownProp(safeInput, 'observedAt'),
    explicitRefMs,
    offers: cleanedOffers,
    historyPoints: rawHistoryPoints,
  });

  const canonicalUrl = buildCanonicalUrl(
    slug,
    ownProp(safeInput, 'canonicalPath')
  );

  // Percentage-yield products (e.g. bank savings rates) are higher-is-better,
  // so lower-is-better retail discount advice must never run on them.
  if (currency === 'PCT') {
    const unsupportedReasons =
      locale === 'en'
        ? [
            'Buy-or-wait discount timing is not supported for percentage yield products (for example bank savings rates, where higher rates are generally better).',
            'Target price in VND is withheld because this listing tracks percentage yields rather than retail purchase prices.',
          ]
        : [
            'Chưa hỗ trợ khuyến nghị thời điểm mua cho sản phẩm lãi suất theo phần trăm (ví dụ lãi suất tiết kiệm, nơi mức cao hơn thường có lợi hơn).',
            'Tạm ẩn giá mục tiêu VND vì dữ liệu theo dõi tỷ suất phần trăm thay vì giá bán lẻ.',
          ];
    return {
      slug,
      locale,
      currency,
      verdict: 'wait_for_drop',
      dataStatus: 'insufficient_data',
      insufficientData: true,
      confidence: 0,
      confidenceBand: 'low',
      suggestedTargetPriceVnd: null,
      reasons: unsupportedReasons,
      signals: {
        omnibusStatus: 'insufficient_history',
        omnibusVerdict: 'unverified_window',
        isOmnibusCertified: false,
        observedSpanDays: 0,
        validObservationCount: 0,
        percentile90d: null,
        cycle90dSignal: 'insufficient_data',
        lowestInStockPriceVnd: null,
        claimedOriginalPriceVnd: null,
        priorFloorPriceVnd: null,
        low90dVnd: null,
        high90dVnd: null,
        median90dVnd: null,
        deltaVsPriorFloorPct: null,
        claimedVsPriorFloorMarkupPct: null,
        trustedOfferCount,
        inStockOfferCount,
        outOfStockOfferCount,
        reviewTrustStatus: reviewTrust.status,
        reviewAuthenticPct: reviewTrust.authenticPct,
        reviewTotalAnalyzed: reviewTrust.totalAnalyzed,
        stockCount,
        windowTruncated,
      },
      observedAt,
      canonicalUrl,
    };
  }

  const sanitizedHistoryPoints: OmnibusAuditPointInput[] = [];
  for (let i = 0; i < rawHistoryPoints.length; i += 1) {
    const pt = rawHistoryPoints[i];
    if (!isPlainRecord(pt)) continue;
    appendItem(sanitizedHistoryPoints, {
      product_id: cleanText(ownProp(pt, 'product_id'), 256) || null,
      price: ownProp(pt, 'price'),
      price_original: ownProp(pt, 'price_original'),
      recorded_at: ownProp(pt, 'recorded_at'),
      source: cleanText(ownProp(pt, 'source'), 64) || null,
    });
  }

  const audit = evaluateOmnibusPriceAudit({
    points: sanitizedHistoryPoints,
    currentPriceVnd: lowestInStockPriceVnd,
    claimedOriginalPriceVnd,
    currentInStockPriceVnd: lowestInStockPriceVnd,
    mode: 'market',
    currentOfferUnavailable: lowestInStockPriceVnd === null,
    referenceOffers,
    unavailableOfferIds,
    implausibleOfferIds,
    minValidPriceVnd,
    currency,
    referenceTimestampMs: explicitRefMs,
  });

  const insufficientData =
    lowestInStockPriceVnd === null ||
    windowTruncated ||
    !audit.isOmnibusCertified ||
    audit.observedSpanDays < FULL_OMNIBUS_WINDOW_DAYS;
  const dataStatus: BuyOrWaitDataStatus = insufficientData
    ? 'insufficient_data'
    : 'ok';

  let verdict: BuyOrWaitVerdict;
  if (lowestInStockPriceVnd === null || windowTruncated) {
    verdict = 'wait_for_drop';
  } else if (insufficientData) {
    verdict =
      audit.cycle90d.percentile !== null && audit.cycle90d.percentile > 70
        ? 'wait_for_drop'
        : 'good_price';
  } else if (
    audit.verdict === 'fake_strikethrough_above_floor' ||
    (audit.deltaVsPriorFloorPct !== null &&
      audit.deltaVsPriorFloorPct >= INFLATED_DELTA_PCT_THRESHOLD &&
      audit.claimedVsPriorFloorMarkupPct !== null &&
      audit.claimedVsPriorFloorMarkupPct >= INFLATED_MARKUP_PCT_THRESHOLD) ||
    (audit.verdict === 'exaggerated_strikethrough' &&
      audit.cycle90d.percentile !== null &&
      audit.cycle90d.percentile >= 70)
  ) {
    verdict = 'avoid_inflated';
  } else if (
    audit.verdict === 'verified_omnibus_reduction' ||
    audit.verdict === 'below_30d_floor' ||
    (audit.cycle90d.signal === 'buy_now_floor' &&
      audit.cycle90d.percentile !== null &&
      audit.cycle90d.percentile <= BUY_NOW_MAX_PERCENTILE_90D)
  ) {
    const severeReviewRisk =
      reviewTrust.fakePct !== null &&
      reviewTrust.fakePct >= REVIEW_SEVERE_FAKE_PCT;
    verdict = severeReviewRisk ? 'good_price' : 'buy_now';
  } else if (
    audit.verdict === 'exaggerated_strikethrough' ||
    audit.cycle90d.signal === 'fair_market' ||
    (audit.deltaVsPriorFloorPct !== null &&
      audit.deltaVsPriorFloorPct <= GOOD_PRICE_MAX_DELTA_PCT)
  ) {
    verdict = 'good_price';
  } else {
    verdict = 'wait_for_drop';
  }

  // Confidence scoring (0..100).
  let confidence = 0;
  if (audit.windowStatus === 'omnibus_30d_certified') {
    confidence += 40;
  } else if (audit.windowStatus === 'partial_window') {
    confidence += Math.min(
      24,
      Math.max(10, Math.round((audit.observedSpanDays / 30) * 24))
    );
  } else if (audit.windowStatus === 'blackout_gap') {
    confidence += 10;
  } else {
    confidence += 5;
  }

  if (
    audit.cycle90d.observedSpanDays90d >= 60 &&
    audit.cycle90d.observedPointDays >= 15
  ) {
    confidence += 25;
  } else if (
    audit.cycle90d.observedSpanDays90d >= 30 &&
    audit.cycle90d.observedPointDays >= 10
  ) {
    confidence += 18;
  } else if (
    audit.cycle90d.observedSpanDays90d >= 14 &&
    audit.cycle90d.observedPointDays >= 5
  ) {
    confidence += 10;
  }

  if (trustedOfferCount >= 2) {
    confidence += 15;
  } else if (trustedOfferCount === 1) {
    confidence += 10;
  } else if (inStockOfferCount >= 1) {
    confidence += 5;
  }

  if (reviewTrust.status === 'verified') {
    confidence += 15;
  } else if (
    reviewTrust.totalAnalyzed >= 3 &&
    reviewTrust.authenticPct !== null &&
    reviewTrust.authenticPct >= 50
  ) {
    confidence += 8;
  } else if (reviewTrust.status === 'caution') {
    confidence += 4;
  }

  if (audit.validObservationCount >= 30) {
    confidence += 5;
  }
  if (windowTruncated) {
    confidence -= 10;
  }
  if (lowestInStockPriceVnd === null) {
    confidence = Math.min(confidence, 30);
  } else if (insufficientData) {
    confidence = Math.min(confidence, 44);
  }
  confidence = normalizeZero(
    Math.max(0, Math.min(100, Math.round(confidence)))
  );

  const confidenceBand: BuyOrWaitConfidenceBand =
    confidence >= 75 ? 'high' : confidence >= 45 ? 'medium' : 'low';

  const suggestedTargetPriceVnd = computeSuggestedTargetPrice({
    verdict,
    insufficientData,
    currency,
    lowestInStockPriceVnd,
    priorFloorPriceVnd: audit.priorFloorPriceVnd,
    low90dVnd: audit.cycle90d.low90dVnd,
    median90dVnd: audit.cycle90d.median90dVnd,
  });

  const reasons = buildReasons({
    locale,
    currency,
    verdict,
    insufficientData,
    audit,
    lowestInStockPriceVnd,
    trustedOfferCount,
    inStockOfferCount,
    outOfStockOfferCount,
    reviewTrust,
    windowTruncated,
  });

  return {
    slug,
    locale,
    currency,
    verdict,
    dataStatus,
    insufficientData,
    confidence,
    confidenceBand,
    suggestedTargetPriceVnd,
    reasons,
    signals: {
      omnibusStatus: audit.windowStatus,
      omnibusVerdict: windowTruncated ? 'unverified_window' : audit.verdict,
      isOmnibusCertified: windowTruncated ? false : audit.isOmnibusCertified,
      observedSpanDays: audit.observedSpanDays,
      validObservationCount: audit.validObservationCount,
      percentile90d: windowTruncated ? null : audit.cycle90d.percentile,
      cycle90dSignal: windowTruncated
        ? 'insufficient_data'
        : audit.cycle90d.signal,
      lowestInStockPriceVnd,
      claimedOriginalPriceVnd: audit.claimedOriginalPriceVnd,
      priorFloorPriceVnd: windowTruncated ? null : audit.priorFloorPriceVnd,
      low90dVnd: windowTruncated ? null : audit.cycle90d.low90dVnd,
      high90dVnd: windowTruncated ? null : audit.cycle90d.high90dVnd,
      median90dVnd: windowTruncated ? null : audit.cycle90d.median90dVnd,
      deltaVsPriorFloorPct: windowTruncated ? null : audit.deltaVsPriorFloorPct,
      claimedVsPriorFloorMarkupPct: windowTruncated
        ? null
        : audit.claimedVsPriorFloorMarkupPct,
      trustedOfferCount,
      inStockOfferCount,
      outOfStockOfferCount,
      reviewTrustStatus: reviewTrust.status,
      reviewAuthenticPct: reviewTrust.authenticPct,
      reviewTotalAnalyzed: reviewTrust.totalAnalyzed,
      stockCount,
      windowTruncated,
    },
    observedAt,
    canonicalUrl,
  };
}

/** Strict parser for `format=json|markdown` (defaults to `json`). */
export function parseBuyOrWaitFormatStrict(
  raw: string | undefined
): BuyOrWaitFormat | null {
  if (raw === undefined) return 'json';
  if (
    raw.length > MAX_FORMAT_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!BUY_OR_WAIT_FORMAT_SET.has(normalized)) return null;
  return normalized as BuyOrWaitFormat;
}

function sanitizeMarkdownText(raw: unknown, maxLen = 400): string {
  if (typeof raw !== 'string') return '';
  const bound =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.trunc(maxLen)
      : 400;
  const preBounded =
    raw.length > bound * 4 ? sliceUtf16Safe(raw, bound * 4) : raw;
  const cleaned = sanitizeLoneSurrogates(preBounded)
    .replace(BIDI_OR_FORMAT_CHAR_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(EM_EN_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, bound).trim();
}

function sanitizeMarkdownCell(raw: unknown, maxLen = 160): string {
  return sanitizeMarkdownText(raw, maxLen)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

function toSafeCanonicalRateUrl(rawUrl: unknown, slug: string): string {
  const cleaned = cleanText(rawUrl, MAX_PATH_LEN + 64);
  if (
    cleaned === CANONICAL_RATE_ORIGIN ||
    cleaned.startsWith(`${CANONICAL_RATE_ORIGIN}/`)
  ) {
    try {
      const parsed = new URL(cleaned);
      if (
        parsed.protocol === 'https:' &&
        parsed.origin === CANONICAL_RATE_ORIGIN
      ) {
        return parsed.toString().replace(EM_EN_DASH_RE, '-');
      }
    } catch {
      // Fall back to canonical slug URL below.
    }
  }
  return buildCanonicalUrl(sanitizeSlug(slug), null);
}

function formatVerdictLabel(
  verdict: BuyOrWaitVerdict,
  locale: BuyOrWaitLocale
): string {
  if (locale === 'en') {
    switch (verdict) {
      case 'buy_now':
        return 'Buy now';
      case 'good_price':
        return 'Good price';
      case 'wait_for_drop':
        return 'Wait for drop';
      case 'avoid_inflated':
        return 'Avoid (inflated price)';
    }
  }
  switch (verdict) {
    case 'buy_now':
      return 'Nên mua ngay';
    case 'good_price':
      return 'Giá tốt';
    case 'wait_for_drop':
      return 'Nên chờ giảm thêm';
    case 'avoid_inflated':
      return 'Tránh mua (giá thổi phồng)';
  }
}

function formatConfidenceBandLabel(
  band: BuyOrWaitConfidenceBand,
  locale: BuyOrWaitLocale
): string {
  if (locale === 'en') {
    return band;
  }
  switch (band) {
    case 'high':
      return 'cao';
    case 'medium':
      return 'trung bình';
    case 'low':
      return 'thấp';
  }
}

function formatYesNo(value: boolean, locale: BuyOrWaitLocale): string {
  if (locale === 'en') return value ? 'yes' : 'no';
  return value ? 'có' : 'không';
}

function formatOptionalPriceCell(
  value: number | null,
  currency: 'VND' | 'PCT',
  locale: BuyOrWaitLocale
): string {
  const num = finiteNumberOrNull(value);
  if (num === null || num <= 0) return '-';
  return sanitizeMarkdownCell(formatPriceText(num, currency, locale), 64);
}

/**
 * Renders a `BuyOrWaitResult` as compact, RAG-friendly Markdown with a
 * canonical https://rate.vn citation, observedAt timestamp, strict 5-star
 * rating scale notice, and ASCII hyphens only.
 */
export function formatBuyOrWaitMarkdown(result: BuyOrWaitResult): string {
  const safeResult: Record<string, unknown> = isPlainRecord(result)
    ? result
    : {};
  const locale = normalizeLocale(ownProp(safeResult, 'locale'));
  const isEn = locale === 'en';
  const currency = normalizePriceCurrency(
    typeof ownProp(safeResult, 'currency') === 'string'
      ? (ownProp(safeResult, 'currency') as string)
      : undefined
  );
  const slug = sanitizeSlug(ownProp(safeResult, 'slug')) || 'unknown';
  const rawVerdict = ownProp(safeResult, 'verdict');
  const verdict: BuyOrWaitVerdict =
    rawVerdict === 'buy_now' ||
    rawVerdict === 'good_price' ||
    rawVerdict === 'wait_for_drop' ||
    rawVerdict === 'avoid_inflated'
      ? rawVerdict
      : 'wait_for_drop';
  const insufficientData = ownProp(safeResult, 'insufficientData') === true;
  const rawDataStatus = ownProp(safeResult, 'dataStatus');
  const dataStatus: BuyOrWaitDataStatus =
    rawDataStatus === 'ok' && !insufficientData ? 'ok' : 'insufficient_data';
  const rawConfidence = finiteNumberOrNull(ownProp(safeResult, 'confidence'));
  const confidence =
    rawConfidence === null
      ? 0
      : normalizeZero(Math.max(0, Math.min(100, Math.round(rawConfidence))));
  const rawBand = ownProp(safeResult, 'confidenceBand');
  const confidenceBand: BuyOrWaitConfidenceBand =
    rawBand === 'high' || rawBand === 'medium' || rawBand === 'low'
      ? rawBand
      : confidence >= 75
        ? 'high'
        : confidence >= 45
          ? 'medium'
          : 'low';
  const targetPrice = finiteNumberOrNull(
    ownProp(safeResult, 'suggestedTargetPriceVnd')
  );
  const observedAtRaw = sanitizeMarkdownText(
    ownProp(safeResult, 'observedAt'),
    64
  );
  const observedAt = observedAtRaw || (isEn ? 'Unknown' : 'Không rõ');
  const canonicalUrl = toSafeCanonicalRateUrl(
    ownProp(safeResult, 'canonicalUrl'),
    slug
  );
  const signals = isPlainRecord(ownProp(safeResult, 'signals'))
    ? (ownProp(safeResult, 'signals') as Record<string, unknown>)
    : {};

  const targetText =
    targetPrice !== null && targetPrice > 0
      ? sanitizeMarkdownText(formatPriceText(targetPrice, currency, locale), 64)
      : isEn
        ? 'Withheld (insufficient data)'
        : 'Tạm ẩn (chưa đủ dữ liệu)';

  const lines: string[] = [];
  lines.push(
    isEn
      ? `# Rate Buy-or-Wait Verdict: ${slug}`
      : `# Khuyến nghị Mua hay Chờ Rate: ${slug}`
  );
  lines.push('');
  lines.push(
    `- ${isEn ? 'Verdict' : 'Kết luận'}: ${formatVerdictLabel(verdict, locale)} (\`${verdict}\`)`
  );
  lines.push(
    `- ${isEn ? 'Data status' : 'Trạng thái dữ liệu'}: \`${dataStatus}\``
  );
  lines.push(
    `- ${isEn ? 'Confidence' : 'Độ tin cậy'}: ${confidence}% (${formatConfidenceBandLabel(confidenceBand, locale)})`
  );
  lines.push(
    `- ${isEn ? 'Suggested target price' : 'Giá mục tiêu gợi ý'}: ${targetText}`
  );
  lines.push(`- ${isEn ? 'Observed at' : 'Thời điểm ghi nhận'}: ${observedAt}`);
  lines.push(`- ${isEn ? 'Canonical URL' : 'URL chính thức'}: ${canonicalUrl}`);
  lines.push(
    `- ${
      isEn
        ? 'Rating scale: all Rate ratings use a 5-star scale.'
        : 'Thang đánh giá: mọi điểm đánh giá trên Rate đều dùng thang 5 sao.'
    }`
  );
  lines.push('');

  lines.push(isEn ? '## Reasons' : '## Lý do');
  lines.push('');
  const rawReasons = readDenseOwnArray(ownProp(safeResult, 'reasons'), 10);
  const safeReasons: string[] = [];
  for (let i = 0; i < rawReasons.length; i += 1) {
    const cleaned = sanitizeMarkdownText(rawReasons[i], 400);
    if (cleaned) appendItem(safeReasons, cleaned);
  }
  if (safeReasons.length === 0) {
    lines.push(
      isEn
        ? '- No additional rationale provided.'
        : '- Chưa có thêm lý do chi tiết.'
    );
  } else {
    for (const reason of safeReasons) {
      lines.push(`- ${reason}`);
    }
  }
  lines.push('');

  lines.push(isEn ? '## Verification Signals' : '## Chỉ số kiểm chứng');
  lines.push('');
  lines.push(isEn ? '| Signal | Value |' : '| Chỉ số | Giá trị |');
  lines.push('| --- | --- |');

  const windowTruncated = ownProp(signals, 'windowTruncated') === true;
  const omnibusStatus = sanitizeMarkdownCell(
    ownProp(signals, 'omnibusStatus') ?? 'insufficient_history',
    64
  );
  const omnibusVerdict = sanitizeMarkdownCell(
    windowTruncated
      ? 'unverified_window'
      : (ownProp(signals, 'omnibusVerdict') ?? 'unverified_window'),
    64
  );
  const isOmnibusCertified =
    !windowTruncated && ownProp(signals, 'isOmnibusCertified') === true;
  const observedSpanDays = finiteNumberOrNull(
    ownProp(signals, 'observedSpanDays')
  );
  const validObservationCount = finiteNumberOrNull(
    ownProp(signals, 'validObservationCount')
  );
  const percentile90d = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'percentile90d'));
  const cycle90dSignal = sanitizeMarkdownCell(
    windowTruncated
      ? 'insufficient_data'
      : (ownProp(signals, 'cycle90dSignal') ?? 'insufficient_data'),
    64
  );
  const lowestInStock = finiteNumberOrNull(
    ownProp(signals, 'lowestInStockPriceVnd')
  );
  const claimedOrig = finiteNumberOrNull(
    ownProp(signals, 'claimedOriginalPriceVnd')
  );
  const priorFloor = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'priorFloorPriceVnd'));
  const low90d = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'low90dVnd'));
  const median90d = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'median90dVnd'));
  const high90d = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'high90dVnd'));
  const deltaPct = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'deltaVsPriorFloorPct'));
  const markupPct = windowTruncated
    ? null
    : finiteNumberOrNull(ownProp(signals, 'claimedVsPriorFloorMarkupPct'));
  const inStockCount =
    finiteNumberOrNull(ownProp(signals, 'inStockOfferCount')) ?? 0;
  const trustedCount =
    finiteNumberOrNull(ownProp(signals, 'trustedOfferCount')) ?? 0;
  const outOfStockCount =
    finiteNumberOrNull(ownProp(signals, 'outOfStockOfferCount')) ?? 0;
  const reviewTrustStatus = sanitizeMarkdownCell(
    ownProp(signals, 'reviewTrustStatus') ?? 'unverified',
    32
  );
  const reviewAuthPct = finiteNumberOrNull(
    ownProp(signals, 'reviewAuthenticPct')
  );
  const reviewTotal =
    finiteNumberOrNull(ownProp(signals, 'reviewTotalAnalyzed')) ?? 0;

  const rows: Array<[string, string]> = [
    [
      isEn ? 'EU Omnibus 30d status' : 'Trạng thái EU Omnibus 30 ngày',
      `\`${omnibusStatus}\``,
    ],
    [
      isEn ? 'EU Omnibus verdict' : 'Kết luận EU Omnibus',
      `\`${omnibusVerdict}\``,
    ],
    [
      isEn ? 'Omnibus certified' : 'Chứng nhận Omnibus',
      formatYesNo(isOmnibusCertified, locale),
    ],
    [
      isEn ? 'Observed span (days)' : 'Khoảng theo dõi (ngày)',
      observedSpanDays !== null ? String(Math.round(observedSpanDays)) : '-',
    ],
    [
      isEn ? 'Valid observations' : 'Số mẫu giá hợp lệ',
      validObservationCount !== null
        ? String(Math.round(validObservationCount))
        : '-',
    ],
    [
      isEn ? '90d cycle percentile' : 'Phân vị chu kỳ 90 ngày',
      percentile90d !== null ? `P${normalizeZero(percentile90d)}` : '-',
    ],
    [
      isEn ? '90d cycle signal' : 'Tín hiệu chu kỳ 90 ngày',
      `\`${cycle90dSignal}\``,
    ],
    [
      isEn ? 'Lowest in-stock price' : 'Giá còn hàng thấp nhất',
      formatOptionalPriceCell(lowestInStock, currency, locale),
    ],
    [
      isEn ? 'Claimed original price' : 'Giá gốc niêm yết',
      formatOptionalPriceCell(claimedOrig, currency, locale),
    ],
    [
      isEn ? '30d prior floor' : 'Đáy 30 ngày trước đó',
      formatOptionalPriceCell(priorFloor, currency, locale),
    ],
    [
      isEn ? '90d low / median / high' : '90 ngày (thấp / trung vị / cao)',
      low90d === null && median90d === null && high90d === null
        ? '-'
        : `${formatOptionalPriceCell(low90d, currency, locale)} / ${formatOptionalPriceCell(median90d, currency, locale)} / ${formatOptionalPriceCell(high90d, currency, locale)}`,
    ],
    [
      isEn ? 'Delta vs 30d floor' : 'Chênh lệch so với đáy 30 ngày',
      deltaPct !== null
        ? sanitizeMarkdownCell(formatSignedPctText(deltaPct, locale), 32)
        : '-',
    ],
    [
      isEn ? 'Claimed vs prior floor markup' : 'Giá gốc so với đáy 30 ngày',
      markupPct !== null
        ? sanitizeMarkdownCell(formatSignedPctText(markupPct, locale), 32)
        : '-',
    ],
    [
      isEn ? 'Offer coverage' : 'Độ phủ nơi bán',
      isEn
        ? `${Math.max(0, Math.round(inStockCount))} in stock, ${Math.max(0, Math.round(trustedCount))} trusted, ${Math.max(0, Math.round(outOfStockCount))} out of stock`
        : `${Math.max(0, Math.round(inStockCount))} còn hàng, ${Math.max(0, Math.round(trustedCount))} tin cậy, ${Math.max(0, Math.round(outOfStockCount))} hết hàng`,
    ],
    [
      isEn ? 'Review trust' : 'Độ tin cậy đánh giá',
      reviewAuthPct !== null
        ? `\`${reviewTrustStatus}\` (${formatPlainPercent(normalizeZero(reviewAuthPct), locale)}% ${isEn ? 'authentic' : 'tự nhiên'}, ${Math.max(0, Math.round(reviewTotal))} ${isEn ? 'analyzed' : 'đã phân tích'})`
        : `\`${reviewTrustStatus}\` (${Math.max(0, Math.round(reviewTotal))} ${isEn ? 'analyzed' : 'đã phân tích'})`,
    ],
    [
      isEn ? 'Window truncated' : 'Giới hạn phân trang lịch sử',
      formatYesNo(windowTruncated, locale),
    ],
  ];

  for (const [label, value] of rows) {
    lines.push(`| ${label} | ${value} |`);
  }
  lines.push('');

  return lines.join('\n').replace(EM_EN_DASH_RE, '-');
}
