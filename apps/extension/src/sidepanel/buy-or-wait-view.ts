/**
 * Live AI Buy-or-Wait card for the Rate MV3 extension sidepanel (DOS/Rate#6020).
 *
 * Fetches GET /api/v1/rate/buy-or-wait?slug=<slug>&locale=<vi|en> with strict
 * prototype-safe parsing, bounded timeout/byte guards, redirect blocking, and
 * stale-tab cancellation. All UI copy comes from _locales via t().
 */
import {
  createBoundedTimeoutSignal,
  readBoundedJsonResponse,
  releaseResponseBody,
} from '../bounded-json.js';
import { contentTextHtml, escapeHtml, t } from '../i18n.js';
import {
  ALLOWED_API_BASE_ORIGINS,
  DEFAULT_API_BASE_URL,
  formatSafeExtensionVnd,
  formatSafeNumber,
  isNonRetailEntity,
  MAX_VALID_EXTENSION_VND_PRICE,
  normalizeAllowedApiBaseUrl,
  normalizeExtensionPriceCurrency,
  resolveSafeApiRelativeUrl,
} from '../security-guards.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../surrogate-safe.js';
import {
  buildExtensionAiDealHuntHref,
  buildExtensionCompareAlternativesHref,
  getBuyOrWaitHandoffCopy,
  isSmartTargetReached,
  SMART_TARGET_STEP_PCT,
} from './buy-or-wait-handoff.js';

export type BuyOrWaitLocale = 'vi' | 'en';
export type BuyOrWaitVerdict =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';
export type BuyOrWaitConfidenceBand = 'high' | 'medium' | 'low';

export interface BuyOrWaitSignalsSummary {
  omnibusStatus: string;
  isOmnibusCertified: boolean;
  observedSpanDays: number;
  percentile90d: number | null;
  lowestInStockPriceVnd: number | null;
  inStockOfferCount: number;
  windowTruncated: boolean;
}

export interface BuyOrWaitAdvicePayload {
  slug: string;
  locale: BuyOrWaitLocale;
  currency: 'VND';
  verdict: BuyOrWaitVerdict;
  dataStatus: 'ok' | 'insufficient_data';
  insufficientData: boolean;
  confidence: number;
  confidenceBand: BuyOrWaitConfidenceBand;
  suggestedTargetPriceVnd: number | null;
  reasons: string[];
  signals: BuyOrWaitSignalsSummary | null;
  canonicalUrl: string;
}

export interface BuyOrWaitCopy {
  eyebrow: string;
  heading: string;
  verdicts: Record<BuyOrWaitVerdict, string>;
  confidenceLabel: string;
  confidenceBands: Record<BuyOrWaitConfidenceBand, string>;
  insufficientBadge: string;
  insufficientNotice: string;
  windowTruncatedBadge: string;
  windowTruncatedNotice: string;
  blackoutGapNotice: string;
  noInStockNotice: string;
  omnibusCertifiedBadge: string;
  observedDays: (days: string) => string;
  percentile90d: (pct: string) => string;
  inStockCount: (count: string) => string;
  targetPriceLabel: string;
  pinSmartTarget: string;
  pinSmartTargetActive: (target: string) => string;
  openOnRate: string;
  confidenceAria: (pct: string, band: string) => string;
}

export const BUY_OR_WAIT_TIMEOUT_MS = 8_000;
export const BUY_OR_WAIT_MAX_RESPONSE_BYTES = 128 * 1024;
const MIN_VALID_TARGET_VND = 10_000;
const MAX_SLUG_LENGTH = 120;
const MAX_REASONS = 4;
const MAX_REASON_CODE_POINTS = 320;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i;
const RESERVED_SLUGS_RE =
  /^(?:__proto__|constructor|prototype|toString|valueOf|null|undefined|nan|infinity|-infinity|true|false|0+)$/i;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_VERDICTS: ReadonlySet<BuyOrWaitVerdict> = new Set([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);

const VALID_CONFIDENCE_BANDS: ReadonlySet<BuyOrWaitConfidenceBand> = new Set([
  'high',
  'medium',
  'low',
]);

const VERDICT_CLASS_BY_KEY: Record<BuyOrWaitVerdict, string> = {
  buy_now: 'bow-verdict-buy_now',
  good_price: 'bow-verdict-good_price',
  wait_for_drop: 'bow-verdict-wait_for_drop',
  avoid_inflated: 'bow-verdict-avoid_inflated',
};

const BAND_CLASS_BY_KEY: Record<BuyOrWaitConfidenceBand, string> = {
  high: 'bow-band-high',
  medium: 'bow-band-medium',
  low: 'bow-band-low',
};

function buildBuyOrWaitCopy(): BuyOrWaitCopy {
  return {
    eyebrow: t('buyOrWaitEyebrow'),
    heading: t('buyOrWaitHeading'),
    verdicts: {
      buy_now: t('buyOrWaitVerdictBuyNow'),
      good_price: t('buyOrWaitVerdictGoodPrice'),
      wait_for_drop: t('buyOrWaitVerdictWaitForDrop'),
      avoid_inflated: t('buyOrWaitVerdictAvoidInflated'),
    },
    confidenceLabel: t('buyOrWaitConfidenceLabel'),
    confidenceBands: {
      high: t('buyOrWaitBandHigh'),
      medium: t('buyOrWaitBandMedium'),
      low: t('buyOrWaitBandLow'),
    },
    insufficientBadge: t('buyOrWaitInsufficientBadge'),
    insufficientNotice: t('buyOrWaitInsufficientNotice'),
    windowTruncatedBadge: t('buyOrWaitWindowTruncatedBadge'),
    windowTruncatedNotice: t('buyOrWaitWindowTruncatedNotice'),
    blackoutGapNotice: t('buyOrWaitBlackoutGapNotice'),
    noInStockNotice: t('buyOrWaitNoInStockNotice'),
    omnibusCertifiedBadge: t('buyOrWaitOmnibusCertifiedBadge'),
    observedDays: (days) => t('buyOrWaitObservedDays', [days]),
    percentile90d: (pct) => t('buyOrWaitPercentile90d', [pct]),
    inStockCount: (count) => t('buyOrWaitInStockCount', [count]),
    targetPriceLabel: t('buyOrWaitTargetPriceLabel'),
    pinSmartTarget: t('buyOrWaitPinSmartTarget'),
    pinSmartTargetActive: (target) =>
      t('buyOrWaitPinSmartTargetActive', [target]),
    openOnRate: t('buyOrWaitOpenOnRate'),
    confidenceAria: (pct, band) => t('buyOrWaitConfidenceAria', [pct, band]),
  };
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0)
  ) {
    return null;
  }
  return value;
}

function safeNonNegativeInt(value: unknown, max = 1_000_000): number {
  const n = safeFiniteNumber(value);
  if (n === null || n < 0) return 0;
  return Math.min(max, Math.floor(n));
}

function cleanText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

function readOwnStringArray(
  raw: unknown,
  maxItems: number,
  maxCodePoints: number
): string[] {
  if (!safeIsArray(raw) || maxItems <= 0) return [];
  let length = 0;
  try {
    length =
      Number.isSafeInteger(raw.length) && raw.length >= 0 ? raw.length : 0;
  } catch {
    return [];
  }
  if (length === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const text = cleanText(raw[index], maxCodePoints);
      if (text) out.push(text);
    } catch {
      // Skip poisoned array slot getters.
    }
  }
  return out;
}

export function resolveBuyOrWaitUiLocale(rawLocale?: unknown): BuyOrWaitLocale {
  if (typeof rawLocale !== 'string') return 'vi';
  const cleaned = cleanText(rawLocale, 32).toLowerCase();
  return cleaned === 'en' || cleaned.startsWith('en-') ? 'en' : 'vi';
}

export function getBuyOrWaitCopy(_rawLocale?: unknown): BuyOrWaitCopy {
  return buildBuyOrWaitCopy();
}

export function sanitizeBuyOrWaitSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (stripLoneSurrogates(raw) !== raw || /\p{Cc}/u.test(raw)) {
    return '';
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > MAX_SLUG_LENGTH ||
    trimmed.includes('..') ||
    RESERVED_SLUGS_RE.test(trimmed) ||
    !VALID_SLUG_RE.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

function sanitizeValidVndTarget(raw: unknown): number | null {
  const n = safeFiniteNumber(raw);
  if (n === null) return null;
  const rounded = Math.round(n);
  if (
    !Number.isSafeInteger(rounded) ||
    rounded < MIN_VALID_TARGET_VND ||
    rounded > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  return rounded;
}

function resolveSafeRatePath(
  rawCanonicalUrl: unknown,
  fallbackSlug: string,
  includeSearch = false
): string {
  const fallbackPath = `/products/${encodeSurrogateSafeUriComponent(fallbackSlug, MAX_SLUG_LENGTH)}`;
  if (typeof rawCanonicalUrl !== 'string') return fallbackPath;
  const cleaned = cleanText(rawCanonicalUrl, 2048);
  if (!cleaned || /\s/.test(cleaned)) return fallbackPath;
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return fallbackPath;
    }
    const origin = parsed.origin.toLowerCase();
    const isAllowedOrigin = (
      ALLOWED_API_BASE_ORIGINS as readonly string[]
    ).includes(origin);
    if (!isAllowedOrigin) {
      return fallbackPath;
    }
    const pathname = parsed.pathname || '/';
    if (
      !pathname.startsWith('/') ||
      pathname.startsWith('//') ||
      pathname.includes('..') ||
      pathname.includes('\\')
    ) {
      return fallbackPath;
    }
    return includeSearch ? `${pathname}${parsed.search}` : pathname;
  } catch {
    return fallbackPath;
  }
}

export interface BuyOrWaitEligibilityInput {
  entityType?: unknown;
  categorySlug?: unknown;
  currency?: unknown;
  slug?: unknown;
}

/**
 * Returns the sanitized product slug when Buy-or-Wait should be fetched, or
 * null for PCT/bank-savings, non-retail entities (organization/place), or
 * invalid slugs.
 */
export function shouldFetchBuyOrWait(
  input: BuyOrWaitEligibilityInput | null | undefined
): string | null {
  if (!isPlainRecord(input)) return null;
  const rawEntityType = safeGetOwn(input, 'entityType');
  const rawCategorySlug = safeGetOwn(input, 'categorySlug');
  const categorySlug =
    typeof rawCategorySlug === 'string'
      ? cleanText(rawCategorySlug, 64).toLowerCase()
      : '';
  if (
    isNonRetailEntity({
      entityType: typeof rawEntityType === 'string' ? rawEntityType : null,
      categorySlug: categorySlug || null,
    })
  ) {
    return null;
  }
  if (categorySlug === 'bank-savings') {
    return null;
  }
  const rawCurrency = safeGetOwn(input, 'currency');
  if (
    typeof rawCurrency === 'string' &&
    normalizeExtensionPriceCurrency(rawCurrency) === 'PCT'
  ) {
    return null;
  }
  const slug = sanitizeBuyOrWaitSlug(safeGetOwn(input, 'slug'));
  return slug || null;
}

/**
 * Strictly parses GET /api/v1/rate/buy-or-wait JSON responses without reading
 * prototype properties. Returns null for PCT payloads, error envelopes, or
 * malformed structures. Forces suggestedTargetPriceVnd to null whenever
 * insufficientData is true.
 */
export function parseBuyOrWaitPayload(
  raw: unknown
): BuyOrWaitAdvicePayload | null {
  if (!isPlainRecord(raw)) return null;
  if (safeGetOwn(raw, 'ok') !== true) return null;
  const data = safeGetOwn(raw, 'data');
  if (!isPlainRecord(data)) return null;

  const slug = sanitizeBuyOrWaitSlug(safeGetOwn(data, 'slug'));
  if (!slug) return null;

  const rawCurrency = safeGetOwn(data, 'currency');
  if (
    typeof rawCurrency === 'string' &&
    normalizeExtensionPriceCurrency(rawCurrency) === 'PCT'
  ) {
    return null;
  }

  const rawVerdict = safeGetOwn(data, 'verdict');
  if (
    typeof rawVerdict !== 'string' ||
    !VALID_VERDICTS.has(rawVerdict as BuyOrWaitVerdict)
  ) {
    return null;
  }
  const verdict = rawVerdict as BuyOrWaitVerdict;

  const locale = resolveBuyOrWaitUiLocale(safeGetOwn(data, 'locale'));
  const rawConfidence = safeFiniteNumber(safeGetOwn(data, 'confidence'));
  const confidence =
    rawConfidence !== null
      ? Math.max(0, Math.min(100, Math.round(rawConfidence)))
      : 0;

  const rawBand = safeGetOwn(data, 'confidenceBand');
  const confidenceBand: BuyOrWaitConfidenceBand =
    typeof rawBand === 'string' &&
    VALID_CONFIDENCE_BANDS.has(rawBand as BuyOrWaitConfidenceBand)
      ? (rawBand as BuyOrWaitConfidenceBand)
      : confidence >= 75
        ? 'high'
        : confidence >= 45
          ? 'medium'
          : 'low';

  const rawSignals = safeGetOwn(data, 'signals');
  let signals: BuyOrWaitSignalsSummary | null = null;
  if (isPlainRecord(rawSignals)) {
    const rawPct90 = safeFiniteNumber(safeGetOwn(rawSignals, 'percentile90d'));
    const percentile90d =
      rawPct90 !== null
        ? Math.max(0, Math.min(100, Math.round(rawPct90)))
        : null;
    signals = {
      omnibusStatus: cleanText(safeGetOwn(rawSignals, 'omnibusStatus'), 64),
      isOmnibusCertified: safeGetOwn(rawSignals, 'isOmnibusCertified') === true,
      observedSpanDays: safeNonNegativeInt(
        safeGetOwn(rawSignals, 'observedSpanDays'),
        36_500
      ),
      percentile90d,
      lowestInStockPriceVnd: sanitizeValidVndTarget(
        safeGetOwn(rawSignals, 'lowestInStockPriceVnd')
      ),
      inStockOfferCount: safeNonNegativeInt(
        safeGetOwn(rawSignals, 'inStockOfferCount'),
        10_000
      ),
      windowTruncated: safeGetOwn(rawSignals, 'windowTruncated') === true,
    };
  }

  const rawDataStatus = safeGetOwn(data, 'dataStatus');
  const noInStock =
    signals !== null &&
    Object.hasOwn(rawSignals as Record<string, unknown>, 'inStockOfferCount') &&
    signals.inStockOfferCount === 0;
  const insufficientData =
    safeGetOwn(data, 'insufficientData') === true ||
    rawDataStatus === 'insufficient_data' ||
    Boolean(signals?.windowTruncated) ||
    noInStock;
  const dataStatus: 'ok' | 'insufficient_data' = insufficientData
    ? 'insufficient_data'
    : 'ok';

  // Never expose an auto-pin target price when data is insufficient.
  const suggestedTargetPriceVnd = insufficientData
    ? null
    : sanitizeValidVndTarget(safeGetOwn(data, 'suggestedTargetPriceVnd'));

  const reasons = readOwnStringArray(
    safeGetOwn(data, 'reasons'),
    MAX_REASONS,
    MAX_REASON_CODE_POINTS
  );

  const safePath = resolveSafeRatePath(safeGetOwn(data, 'canonicalUrl'), slug);
  const canonicalUrl = `${DEFAULT_API_BASE_URL}${safePath}`;

  return {
    slug,
    locale,
    currency: 'VND',
    verdict,
    dataStatus,
    insufficientData,
    confidence,
    confidenceBand,
    suggestedTargetPriceVnd,
    reasons,
    signals,
    canonicalUrl,
  };
}

export interface BuyOrWaitRequestHandle {
  generation: number;
  signal: AbortSignal | undefined;
  isCurrent: () => boolean;
  abort: () => void;
}

export interface BuyOrWaitRequestTracker {
  start: () => BuyOrWaitRequestHandle;
  cancel: () => void;
  currentGeneration: () => number;
}

/**
 * Tracks active Buy-or-Wait fetches and aborts any superseded request when
 * the user switches tabs, selects another variant, or triggers a reload.
 */
export function createBuyOrWaitRequestTracker(): BuyOrWaitRequestTracker {
  let generation = 0;
  let activeController: AbortController | null = null;

  const cancel = (): void => {
    generation += 1;
    if (activeController) {
      const prev = activeController;
      activeController = null;
      try {
        prev.abort();
      } catch {
        // Ignore abort errors on already-settled controllers.
      }
    }
  };

  const start = (): BuyOrWaitRequestHandle => {
    cancel();
    const myGen = generation;
    let controller: AbortController | null = null;
    if (typeof AbortController === 'function') {
      try {
        controller = new AbortController();
        activeController = controller;
      } catch {
        controller = null;
      }
    }
    return {
      generation: myGen,
      signal: controller?.signal,
      isCurrent: () => myGen === generation,
      abort: () => {
        if (controller) {
          try {
            controller.abort();
          } catch {
            // Ignore abort errors on closed controllers.
          }
          if (activeController === controller) {
            activeController = null;
          }
        }
      },
    };
  };

  return {
    start,
    cancel,
    currentGeneration: () => generation,
  };
}

export interface FetchBuyOrWaitOptions {
  apiBaseUrl: string | null | undefined;
  slug: string;
  locale?: string | null;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

function combineAbortSignals(
  externalSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal | undefined
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!externalSignal) return { signal: timeoutSignal, cleanup: () => {} };
  if (!timeoutSignal) return { signal: externalSignal, cleanup: () => {} };
  if (typeof AbortController !== 'function') {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const forwardAbort = () => {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on closed controllers.
    }
  };
  if (externalSignal.aborted || timeoutSignal.aborted) {
    forwardAbort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  externalSignal.addEventListener('abort', forwardAbort, { once: true });
  timeoutSignal.addEventListener('abort', forwardAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      try {
        externalSignal.removeEventListener('abort', forwardAbort);
        timeoutSignal.removeEventListener('abort', forwardAbort);
      } catch {
        // Ignore cleanup errors on mocked AbortSignals.
      }
    },
  };
}

/**
 * Fetches GET /api/v1/rate/buy-or-wait?slug=<slug>&locale=<vi|en> with a
 * bounded timeout, response byte limit, redirect: 'error', and caller abort
 * support. Returns null on any failure or abort.
 */
export async function fetchBuyOrWaitAdvice(
  options: FetchBuyOrWaitOptions
): Promise<BuyOrWaitAdvicePayload | null> {
  if (!isPlainRecord(options)) return null;
  const cleanSlug = sanitizeBuyOrWaitSlug(safeGetOwn(options, 'slug'));
  if (!cleanSlug) return null;

  const fetchFn =
    options.fetchFn ?? (typeof fetch === 'function' ? fetch : null);
  if (typeof fetchFn !== 'function') return null;

  const externalSignal = options.signal;
  if (externalSignal?.aborted) return null;

  const safeBaseUrl = normalizeAllowedApiBaseUrl(options.apiBaseUrl);
  const locale = resolveBuyOrWaitUiLocale(options.locale);
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isSafeInteger(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : BUY_OR_WAIT_TIMEOUT_MS;
  const maxBytes =
    typeof options.maxBytes === 'number' &&
    Number.isSafeInteger(options.maxBytes) &&
    options.maxBytes > 0
      ? options.maxBytes
      : BUY_OR_WAIT_MAX_RESPONSE_BYTES;

  const { signal: timeoutSignal, cleanup: cleanupTimeout } =
    createBoundedTimeoutSignal(timeoutMs);
  const { signal: requestSignal, cleanup: cleanupCombined } =
    combineAbortSignals(externalSignal, timeoutSignal);

  let res: Response | undefined;
  let bodyConsumed = false;
  try {
    const endpoint = `${safeBaseUrl}/api/v1/rate/buy-or-wait?slug=${encodeSurrogateSafeUriComponent(cleanSlug, MAX_SLUG_LENGTH)}&locale=${locale}`;
    res = await fetchFn(
      endpoint,
      requestSignal
        ? { redirect: 'error', signal: requestSignal }
        : { redirect: 'error' }
    );
    if (!res) return null;
    if (externalSignal?.aborted || requestSignal?.aborted) {
      releaseResponseBody(res);
      return null;
    }
    if (res.ok !== true || res.status === 204) {
      releaseResponseBody(res);
      return null;
    }
    const rawJson = await readBoundedJsonResponse(
      res,
      maxBytes,
      requestSignal ? { signal: requestSignal } : undefined
    );
    bodyConsumed = true;
    if (externalSignal?.aborted || requestSignal?.aborted) {
      return null;
    }
    return parseBuyOrWaitPayload(rawJson);
  } catch {
    if (res && !bodyConsumed) {
      releaseResponseBody(res);
    }
    return null;
  } finally {
    cleanupCombined();
    cleanupTimeout();
  }
}

export interface RenderBuyOrWaitCardOptions {
  apiBaseUrl: string | null | undefined;
  detailUrl?: string | null;
  productName?: string | null;
  categorySlug?: string | null;
  liveBestPriceVnd?: number | null;
  locale?: string | null;
  isPinned?: boolean;
  pinnedTargetVnd?: number | null;
  canPinTarget?: boolean;
}

function buildInsufficientNotice(
  advice: BuyOrWaitAdvicePayload,
  copy: BuyOrWaitCopy
): string {
  if (advice.signals?.windowTruncated) {
    return copy.windowTruncatedNotice;
  }
  if (advice.signals?.omnibusStatus === 'blackout_gap') {
    return copy.blackoutGapNotice;
  }
  if (advice.signals && advice.signals.inStockOfferCount === 0) {
    return copy.noInStockNotice;
  }
  return copy.insufficientNotice;
}

function buildOpenOnRateHref(
  advice: BuyOrWaitAdvicePayload,
  options: RenderBuyOrWaitCardOptions
): string {
  const safeBaseUrl = normalizeAllowedApiBaseUrl(options.apiBaseUrl);
  const fallbackPath = `/products/${encodeSurrogateSafeUriComponent(advice.slug, MAX_SLUG_LENGTH)}`;
  const rawDetail = options.detailUrl;
  if (typeof rawDetail === 'string' && rawDetail.trim()) {
    const cleanedDetail = cleanText(rawDetail, 2048);
    if (cleanedDetail.startsWith('/') && !cleanedDetail.startsWith('//')) {
      return resolveSafeApiRelativeUrl(
        safeBaseUrl,
        cleanedDetail,
        fallbackPath
      );
    }
    const detailPath = resolveSafeRatePath(cleanedDetail, advice.slug, true);
    return resolveSafeApiRelativeUrl(safeBaseUrl, detailPath, fallbackPath);
  }
  const canonicalPath = resolveSafeRatePath(advice.canonicalUrl, advice.slug);
  return resolveSafeApiRelativeUrl(safeBaseUrl, canonicalPath, fallbackPath);
}

/**
 * Renders the compact dark-theme AI Buy-or-Wait card HTML. All dynamic strings
 * are escaped via escapeHtml/contentTextHtml and URLs are locked to the allowed
 * Rate origin. Never renders an auto-pin target when insufficientData is true.
 */
export function renderBuyOrWaitCardHtml(
  advice: BuyOrWaitAdvicePayload,
  options: RenderBuyOrWaitCardOptions
): string {
  if (!isPlainRecord(advice)) return '';
  const uiLocale = resolveBuyOrWaitUiLocale(options.locale ?? advice.locale);
  const copy = getBuyOrWaitCopy(uiLocale);
  const handoffCopy = getBuyOrWaitHandoffCopy(uiLocale);
  const verdictClass = VERDICT_CLASS_BY_KEY[advice.verdict];
  const bandClass = BAND_CLASS_BY_KEY[advice.confidenceBand];
  const confidencePctText = `${formatSafeNumber(advice.confidence, { min: 0, max: 100 }, uiLocale)}%`;
  const bandLabel = copy.confidenceBands[advice.confidenceBand];
  const openHref = buildOpenOnRateHref(advice, options);
  const isProminentHandoff =
    advice.verdict === 'wait_for_drop' || advice.verdict === 'avoid_inflated';
  const safeProductName = cleanText(options.productName, 120);
  const handoffHref = buildExtensionAiDealHuntHref({
    apiBaseUrl: options.apiBaseUrl,
    productName: safeProductName || advice.slug,
    categorySlug: options.categorySlug,
    suggestedTargetPriceVnd: advice.suggestedTargetPriceVnd,
    lowestInStockPriceVnd: advice.signals?.lowestInStockPriceVnd,
    currency: advice.currency,
    locale: uiLocale,
  });
  const compareHref = buildExtensionCompareAlternativesHref({
    apiBaseUrl: options.apiBaseUrl,
    categorySlug: options.categorySlug,
    slug: advice.slug,
  });
  const handoffLabel = isProminentHandoff
    ? handoffCopy.aiDealHuntProminentLabel
    : handoffCopy.aiDealHuntLabel;
  const handoffAria = safeProductName
    ? `${handoffLabel}: ${safeProductName}`
    : handoffLabel;
  const effectiveLivePriceVnd =
    safeFiniteNumber(options.liveBestPriceVnd) ??
    advice.signals?.lowestInStockPriceVnd ??
    null;
  const targetHit = isSmartTargetReached({
    livePriceVnd: effectiveLivePriceVnd,
    pinnedTargetVnd: options.pinnedTargetVnd,
    currency: advice.currency,
  });
  const targetHitPillHtml = targetHit
    ? `<span class="bow-target-hit-pill" data-buy-or-wait-target-hit="true" role="status">${escapeHtml(handoffCopy.targetReachedPill)}</span>`
    : '';

  const signalChips: string[] = [];
  if (advice.insufficientData) {
    const badgeText = advice.signals?.windowTruncated
      ? copy.windowTruncatedBadge
      : copy.insufficientBadge;
    signalChips.push(
      `<span class="bow-chip bow-chip-warn">${escapeHtml(badgeText)}</span>`
    );
  } else if (advice.signals?.isOmnibusCertified) {
    signalChips.push(
      `<span class="bow-chip bow-chip-ok">${escapeHtml(copy.omnibusCertifiedBadge)}</span>`
    );
  }
  if (advice.signals && advice.signals.observedSpanDays > 0) {
    signalChips.push(
      `<span class="bow-chip">${escapeHtml(copy.observedDays(formatSafeNumber(advice.signals.observedSpanDays, { min: 0 }, uiLocale)))}</span>`
    );
  }
  if (
    advice.signals &&
    !advice.signals.windowTruncated &&
    advice.signals.percentile90d !== null
  ) {
    signalChips.push(
      `<span class="bow-chip">${escapeHtml(copy.percentile90d(formatSafeNumber(advice.signals.percentile90d, { min: 0, max: 100 }, uiLocale)))}</span>`
    );
  }
  if (advice.signals && advice.signals.inStockOfferCount > 0) {
    signalChips.push(
      `<span class="bow-chip">${escapeHtml(copy.inStockCount(formatSafeNumber(advice.signals.inStockOfferCount, { min: 0 }, uiLocale)))}</span>`
    );
  }

  const topReason = advice.reasons[0] ?? '';
  const reasonHtml = topReason
    ? `<p class="bow-reason">${contentTextHtml(topReason)}</p>`
    : '';

  const showTarget =
    !advice.insufficientData && advice.suggestedTargetPriceVnd !== null;
  const canPinTarget = showTarget && options.canPinTarget !== false;
  const isPinned = options.isPinned === true;
  const displayPinnedTarget =
    sanitizeValidVndTarget(options.pinnedTargetVnd) ??
    advice.suggestedTargetPriceVnd;
  const formattedTarget =
    showTarget && displayPinnedTarget !== null
      ? formatSafeExtensionVnd(displayPinnedTarget, '', uiLocale)
      : '';
  const pinLabel =
    isPinned && displayPinnedTarget !== null
      ? copy.pinSmartTargetActive(
          formatSafeExtensionVnd(displayPinnedTarget, '', uiLocale)
        )
      : copy.pinSmartTarget;
  const stepperHtml = canPinTarget
    ? `<div class="bow-target-stepper" role="group" aria-label="${escapeHtml(handoffCopy.stepperGroupAria)}">
            <button
              type="button"
              class="bow-step-btn"
              data-buy-or-wait-step-btn="true"
              data-buy-or-wait-step-delta="-${SMART_TARGET_STEP_PCT}"
              aria-label="${escapeHtml(handoffCopy.stepperDownAria)}"
            >${escapeHtml(handoffCopy.stepperDownLabel)}</button>
            <button
              type="button"
              class="bow-step-btn"
              data-buy-or-wait-step-btn="true"
              data-buy-or-wait-step-delta="${SMART_TARGET_STEP_PCT}"
              aria-label="${escapeHtml(handoffCopy.stepperUpAria)}"
            >${escapeHtml(handoffCopy.stepperUpLabel)}</button>
          </div>`
    : '';

  const targetSectionHtml = showTarget
    ? `
      <div class="bow-target-row" data-buy-or-wait-target="true">
        <div>
          <div class="bow-target-label">${escapeHtml(copy.targetPriceLabel)}</div>
          <div class="bow-target-price" data-buy-or-wait-target-price="true">${escapeHtml(formattedTarget)}</div>
        </div>
        ${
          canPinTarget
            ? `<div class="bow-target-controls">
          ${stepperHtml}
          <button
            type="button"
            class="bow-pin-btn${isPinned ? ' active' : ''}"
            data-buy-or-wait-pin-btn="true"
            data-buy-or-wait-slug="${escapeHtml(advice.slug)}"
            data-buy-or-wait-target-vnd="${escapeHtml(String(displayPinnedTarget ?? advice.suggestedTargetPriceVnd))}"
            aria-pressed="${isPinned ? 'true' : 'false'}"
          ><span aria-hidden="true">📌 </span>${escapeHtml(pinLabel)}</button>
        </div>`
            : ''
        }
      </div>
    `
    : advice.insufficientData
      ? `
      <div class="bow-notice" data-buy-or-wait-insufficient="true">
        ${escapeHtml(buildInsufficientNotice(advice, copy))}
      </div>
    `
      : '';

  const compareLinkHtml = compareHref
    ? `<a
          href="${compareHref}"
          target="_blank"
          rel="noopener noreferrer"
          class="bow-compare-link"
          data-buy-or-wait-compare-link="true"
        >${escapeHtml(handoffCopy.compareAlternativesLabel)}</a>`
    : '';

  return `
    <div class="card bow-card" data-buy-or-wait-card="true" data-buy-or-wait-verdict="${escapeHtml(advice.verdict)}">
      <div class="bow-header">
        <div>
          <div class="bow-eyebrow">${escapeHtml(copy.eyebrow)}</div>
          <div class="bow-heading">${escapeHtml(copy.heading)}</div>
        </div>
        <span class="bow-verdict ${escapeHtml(verdictClass)}">${escapeHtml(copy.verdicts[advice.verdict])}</span>
      </div>
      <div data-buy-or-wait-target-hit-slot="true">${targetHitPillHtml}</div>
      <div class="bow-confidence" role="group" aria-label="${escapeHtml(copy.confidenceAria(confidencePctText, bandLabel))}">
        <span class="bow-confidence-label">${escapeHtml(copy.confidenceLabel)}</span>
        <span class="bow-band ${escapeHtml(bandClass)}">${escapeHtml(bandLabel)} (${escapeHtml(confidencePctText)})</span>
        <div class="bow-meter" aria-hidden="true">
          <div class="bow-meter-fill ${escapeHtml(bandClass)}" style="width:${advice.confidence}%;"></div>
        </div>
      </div>
      ${signalChips.length > 0 ? `<div class="bow-chips">${signalChips.join('')}</div>` : ''}
      ${reasonHtml}
      ${targetSectionHtml}
      <div class="bow-footer">
        <a
          href="${handoffHref}"
          target="_blank"
          rel="noopener noreferrer"
          class="bow-handoff-link${isProminentHandoff ? ' prominent' : ''}"
          data-buy-or-wait-handoff-link="true"
          data-buy-or-wait-handoff-prominent="${isProminentHandoff ? 'true' : 'false'}"
          aria-label="${escapeHtml(handoffAria)}"
        >${escapeHtml(handoffLabel)}</a>
        ${compareLinkHtml}
        <a
          href="${openHref}"
          target="_blank"
          rel="noopener noreferrer"
          class="bow-open-link"
          data-buy-or-wait-open-link="true"
        >${escapeHtml(copy.openOnRate)} ↗</a>
      </div>
    </div>
  `;
}
