import 'server-only';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  evaluateBuyOrWait,
  type BuyOrWaitLocale,
  type BuyOrWaitResult,
} from '@/lib/buy-or-wait';
import {
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  RateDataUnavailableError,
  resolveListingPriceCurrency,
  type MasterProduct,
  type MerchantOffer,
  type ReviewAnalysisSummary,
} from '@/lib/rate-api';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '@/lib/rate-domain';
import {
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductReviewSummary,
  sanitizeCachedProductSlug,
} from '@/server/rate';
import {
  getCachedMasterProductPriceHistoryWindow,
  type MasterProductPriceHistoryWindowResult,
} from '@/server/rate/mcp-insights';

const DAY_MS = 86_400_000;
const CYCLE_WINDOW_DAYS = 90;
const MAX_SLUG_LEN = 120;
const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_ERROR_CODE_LEN = 64;
const MAX_ERROR_NAME_LEN = 64;
const MAX_ERROR_MSG_LEN = 1_024;
const PRODUCT_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);

const TRANSIENT_OUTAGE_ERROR_CODES = new Set<string>([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '57014',
  '08001',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_ERROR_NAMES = new Set<string>(['AbortError', 'TimeoutError']);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed|PGRST00[0-3])\b/i;

export interface BuyOrWaitDataReaders {
  readonly getCachedMasterProductBySlug: (
    slug: string
  ) => Promise<MasterProduct | null>;
  readonly getCachedMasterProductOffers: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  readonly getCachedMasterProductPriceHistoryWindow: (
    masterProductId: string,
    existingOffers: MerchantOffer[],
    windowStartIso: string,
    windowEndIso: string
  ) => Promise<MasterProductPriceHistoryWindowResult>;
  readonly getCachedMasterProductReviewSummary: (
    masterProductId: string
  ) => Promise<ReviewAnalysisSummary>;
  readonly now: () => number;
}

export type BuyOrWaitServiceResult =
  | {
      readonly ok: true;
      readonly data: BuyOrWaitResult;
      readonly degraded: boolean;
      readonly freshnessSource?: 'cache_snapshot';
    }
  | {
      readonly ok: false;
      readonly code: 'NOT_FOUND' | 'INVALID_QUERY';
      readonly error: string;
    };

const DEFAULT_READERS: BuyOrWaitDataReaders = {
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistoryWindow,
  getCachedMasterProductReviewSummary,
  now: () => Date.now(),
};

function safeReadOwnProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj) || isUnsafeKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeReadErrorProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj) || isUnsafeKey(key)) {
    return undefined;
  }
  try {
    if (Object.hasOwn(obj, key)) {
      return (obj as Record<string, unknown>)[key];
    }
    let cur = Object.getPrototypeOf(obj) as object | null;
    let depth = 0;
    while (cur !== null && cur !== Object.prototype && depth < 8) {
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc) {
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') {
          return Reflect.get(obj, key, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
      depth += 1;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseHttpStatus(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.trunc(raw) : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = sanitizeLoneSurrogates(raw)
      .replace(CONTROL_CHAR_RE, '')
      .trim();
    if (/^\d{3}$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
  }
  return 0;
}

/**
 * Detects transient upstream outages (PostgREST PGRST000-PGRST003, Postgres
 * shutdown/timeout SQLSTATEs, gateway 502/503/504, and network timeouts) across
 * bounded `cause` chains without trusting throwing getters or revoked proxies.
 */
export function isBuyOrWaitTransientOutageError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<object>();
  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined) return false;
    if (isRateDataUnavailableError(current)) return true;
    if (typeof current === 'string') {
      const text = sanitizeLoneSurrogates(current).slice(0, MAX_ERROR_MSG_LEN);
      return TRANSIENT_NETWORK_MESSAGE_RE.test(text);
    }
    if (typeof current !== 'object' || safeIsArray(current)) return false;
    if (seen.has(current)) return false;
    seen.add(current);

    const status = parseHttpStatus(
      safeReadErrorProp(current, 'status') ??
        safeReadErrorProp(current, 'statusCode')
    );
    if (TRANSIENT_GATEWAY_HTTP_STATUSES.has(status)) {
      return true;
    }

    const rawCode = safeReadErrorProp(current, 'code');
    if (typeof rawCode === 'string') {
      const code = sanitizeLoneSurrogates(rawCode)
        .replace(CONTROL_CHAR_RE, '')
        .trim()
        .toUpperCase()
        .slice(0, MAX_ERROR_CODE_LEN);
      if (TRANSIENT_OUTAGE_ERROR_CODES.has(code)) {
        return true;
      }
    }

    const rawName = safeReadErrorProp(current, 'name');
    if (typeof rawName === 'string') {
      const name = sanitizeLoneSurrogates(rawName)
        .replace(CONTROL_CHAR_RE, '')
        .trim()
        .slice(0, MAX_ERROR_NAME_LEN);
      if (TRANSIENT_ERROR_NAMES.has(name)) {
        return true;
      }
    }

    const rawMsg = safeReadErrorProp(current, 'message');
    if (typeof rawMsg === 'string') {
      const msg = sanitizeLoneSurrogates(rawMsg)
        .replace(CONTROL_CHAR_RE, ' ')
        .slice(0, MAX_ERROR_MSG_LEN);
      if (TRANSIENT_NETWORK_MESSAGE_RE.test(msg)) {
        return true;
      }
    }

    current = safeReadErrorProp(current, 'cause');
  }
  return false;
}

function wrapIfTransient(operation: string, error: unknown): never {
  if (isRateDataUnavailableError(error)) {
    throw error;
  }
  if (isBuyOrWaitTransientOutageError(error)) {
    const rawMsg = safeReadErrorProp(error, 'message');
    const cause =
      typeof rawMsg === 'string'
        ? {
            message: sanitizeLoneSurrogates(rawMsg).slice(0, MAX_ERROR_MSG_LEN),
          }
        : typeof error === 'string'
          ? {
              message: sanitizeLoneSurrogates(error).slice(
                0,
                MAX_ERROR_MSG_LEN
              ),
            }
          : null;
    throw new RateDataUnavailableError(`buy-or-wait ${operation}`, cause);
  }
  throw error;
}

export function parseBuyOrWaitSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, '')
    .trim();
  if (
    !cleaned ||
    cleaned.length > MAX_SLUG_LEN ||
    cleaned.includes('..') ||
    !PRODUCT_SLUG_RE.test(cleaned)
  ) {
    return null;
  }
  const sanitized = sanitizeCachedProductSlug(cleaned);
  return sanitized && sanitized === cleaned.toLowerCase() ? sanitized : null;
}

export function parseBuyOrWaitLocaleStrict(
  raw: unknown
): BuyOrWaitLocale | null {
  if (raw === undefined || raw === null) return 'vi';
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
  if (!cleaned || cleaned === 'vi') return 'vi';
  if (cleaned === 'en') return 'en';
  return null;
}

function resolveFreshTimestampIso(
  product: MasterProduct,
  offers: readonly MerchantOffer[],
  historyPoints: readonly unknown[],
  fallbackIso: string
): {
  readonly observedAt: string;
  readonly freshnessSource?: 'cache_snapshot';
} {
  let latestMs: number | null = null;
  const consider = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0 && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  };

  for (let i = 0; i < offers.length; i += 1) {
    const off = offers[i];
    if (!isPlainRecord(off)) continue;
    consider(safeReadOwnProp(off, 'price_observed_at'));
    consider(safeReadOwnProp(off, 'observed_at'));
    consider(safeReadOwnProp(off, 'last_crawled_at'));
  }
  for (let i = 0; i < historyPoints.length; i += 1) {
    const pt = historyPoints[i];
    if (!isPlainRecord(pt)) continue;
    consider(safeReadOwnProp(pt, 'recorded_at'));
  }
  if (latestMs !== null) {
    return { observedAt: new Date(latestMs).toISOString() };
  }
  consider(safeReadOwnProp(product, 'updated_at'));
  return latestMs !== null
    ? { observedAt: new Date(latestMs).toISOString() }
    : { observedAt: fallbackIso, freshnessSource: 'cache_snapshot' };
}

export async function executeBuyOrWaitAdvice(
  params: { readonly slug: string; readonly locale?: BuyOrWaitLocale },
  readersOverride?: Partial<BuyOrWaitDataReaders>
): Promise<BuyOrWaitServiceResult> {
  const cleanSlug = parseBuyOrWaitSlug(params.slug);
  if (!cleanSlug) {
    return {
      ok: false,
      code: 'INVALID_QUERY',
      error: 'Invalid product slug',
    };
  }
  const locale: BuyOrWaitLocale = params.locale === 'en' ? 'en' : 'vi';

  const readers: BuyOrWaitDataReaders = {
    getCachedMasterProductBySlug:
      readersOverride?.getCachedMasterProductBySlug ??
      DEFAULT_READERS.getCachedMasterProductBySlug,
    getCachedMasterProductOffers:
      readersOverride?.getCachedMasterProductOffers ??
      DEFAULT_READERS.getCachedMasterProductOffers,
    getCachedMasterProductPriceHistoryWindow:
      readersOverride?.getCachedMasterProductPriceHistoryWindow ??
      DEFAULT_READERS.getCachedMasterProductPriceHistoryWindow,
    getCachedMasterProductReviewSummary:
      readersOverride?.getCachedMasterProductReviewSummary ??
      DEFAULT_READERS.getCachedMasterProductReviewSummary,
    now: readersOverride?.now ?? DEFAULT_READERS.now,
  };

  let rawProduct: MasterProduct | null;
  try {
    rawProduct = await readers.getCachedMasterProductBySlug(cleanSlug);
  } catch (error) {
    wrapIfTransient('product lookup', error);
  }

  if (!isPlainRecord(rawProduct)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Product not found',
    };
  }

  const product = rawProduct as unknown as MasterProduct;
  const rawProductId = safeReadOwnProp(product, 'id');
  const productId = typeof rawProductId === 'string' ? rawProductId.trim() : '';
  if (!productId) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Product not found',
    };
  }

  const categorySlug = getMasterProductCategorySlug(product);
  const canonicalPath = getMasterProductHref(product);
  const nowMs = readers.now();
  const windowEndMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0
      ? nowMs
      : Date.now();
  const windowEndIso = new Date(windowEndMs).toISOString();
  const windowStartIso = new Date(
    windowEndMs - CYCLE_WINDOW_DAYS * DAY_MS
  ).toISOString();

  let offers: MerchantOffer[];
  let reviewSummary: ReviewAnalysisSummary;
  try {
    const [rawOffers, rawReviewSummary] = await Promise.all([
      readers.getCachedMasterProductOffers(productId),
      readers.getCachedMasterProductReviewSummary(productId),
    ]);
    offers = safeIsArray(rawOffers)
      ? (rawOffers.filter((o) => isPlainRecord(o)) as MerchantOffer[])
      : [];
    reviewSummary = isPlainRecord(rawReviewSummary)
      ? (rawReviewSummary as unknown as ReviewAnalysisSummary)
      : {
          total_analyzed: 0,
          authentic_pct: 100,
          suspicious_pct: 0,
          fake_pct: 0,
          pros: [],
          cons: [],
          ai_summary: null,
        };
  } catch (error) {
    wrapIfTransient('offers/reviews lookup', error);
  }

  let historyWindow: MasterProductPriceHistoryWindowResult;
  try {
    const rawWindow = await readers.getCachedMasterProductPriceHistoryWindow(
      productId,
      offers,
      windowStartIso,
      windowEndIso
    );
    historyWindow = isPlainRecord(rawWindow)
      ? (rawWindow as unknown as MasterProductPriceHistoryWindowResult)
      : {
          points: [],
          byOffer: {},
          lowestEverPrice: null,
          lowestEverDate: null,
          lowestEverMerchant: null,
          highestEverPrice: null,
          currentMinPrice: null,
          fakeDiscountCount: 0,
          genuineDealCount: 0,
          windowTruncated: false,
        };
  } catch (error) {
    wrapIfTransient('price history lookup', error);
  }

  const currency = resolveListingPriceCurrency({
    categorySlug,
    master: product,
    offers,
  });
  const rawEntityType = safeReadOwnProp(product, 'entity_type');
  const entityType =
    rawEntityType === 'product' ||
    rawEntityType === 'service' ||
    rawEntityType === 'place' ||
    rawEntityType === 'organization'
      ? rawEntityType
      : null;
  const productTexts: string[] = [];
  for (const field of ['name', 'model', 'slug'] as const) {
    const val = safeReadOwnProp(product, field);
    if (typeof val === 'string' && val.trim().length > 0) {
      productTexts.push(val);
    }
  }
  const minValidPriceVnd = minimumListingPriceVnd(productTexts, {
    categorySlug,
    entityType,
    currency,
  });
  const historyPoints = safeIsArray(safeReadOwnProp(historyWindow, 'points'))
    ? (safeReadOwnProp(historyWindow, 'points') as unknown[])
    : [];
  const windowTruncated =
    safeReadOwnProp(historyWindow, 'windowTruncated') === true;
  const { observedAt, freshnessSource } = resolveFreshTimestampIso(
    product,
    offers,
    historyPoints,
    windowEndIso
  );

  const data = evaluateBuyOrWait({
    slug:
      typeof safeReadOwnProp(product, 'slug') === 'string'
        ? (safeReadOwnProp(product, 'slug') as string)
        : cleanSlug,
    canonicalPath,
    locale,
    currency,
    minValidPriceVnd,
    offers: offers as unknown as Parameters<
      typeof evaluateBuyOrWait
    >[0]['offers'],
    historyPoints: historyPoints as Parameters<
      typeof evaluateBuyOrWait
    >[0]['historyPoints'],
    reviewSummary,
    windowTruncated,
    referenceTimestampMs: windowEndMs,
    observedAt,
  });

  return {
    ok: true,
    data,
    degraded: windowTruncated,
    ...(freshnessSource ? { freshnessSource } : {}),
  };
}
