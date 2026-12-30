import 'server-only';
import { z } from 'zod';
import type {
  BuyOrWaitDataStatus,
  BuyOrWaitResult,
  BuyOrWaitSignals,
  BuyOrWaitVerdict,
} from '@/lib/buy-or-wait';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { formatListingPrice, formatPercent } from '@/lib/locale-format';
import { MCP_CANONICAL_RATE_ORIGIN } from '@/lib/mcp-registry-constants';
import type {
  MasterProduct,
  MerchantOffer,
  ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { parseValidIsoTimestampMs } from './agent-telemetry';
import { PublicApiError } from './api-handler';
import {
  executeBuyOrWaitAdvice,
  isBuyOrWaitTransientOutageError,
  type BuyOrWaitDataReaders,
} from './buy-or-wait';
import type { MasterProductPriceHistoryWindowResult } from './mcp-insights';
import { toCanonicalRateCitationUrl } from './mcp-shopping-intent';

const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_BUY_OR_WAIT_SLUG_CHARS = 120;
const BUY_OR_WAIT_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_SUMMARY_MARKDOWN_CHARS = 4_000;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
]);

export interface McpBuyOrWaitToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

export interface McpBuyOrWaitDataReaders {
  readonly getCachedMasterProductBySlug?: (
    slug: string
  ) => Promise<MasterProduct | null>;
  readonly getCachedMasterProductOffers?: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  readonly getMasterProductPriceHistoryWindow?: (
    masterProductId: string,
    existingOffers: MerchantOffer[],
    windowStartIso: string,
    windowEndIso: string
  ) => Promise<MasterProductPriceHistoryWindowResult>;
  readonly getCachedMasterProductPriceHistoryWindow?: (
    masterProductId: string,
    existingOffers: MerchantOffer[],
    windowStartIso: string,
    windowEndIso: string
  ) => Promise<MasterProductPriceHistoryWindowResult>;
  readonly getCachedMasterProductReviewSummary?: (
    masterProductId: string
  ) => Promise<ReviewAnalysisSummary>;
  readonly nowIso?: () => string;
  readonly now?: () => number;
}

export const AdviseBuyOrWaitInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(MAX_BUY_OR_WAIT_SLUG_CHARS)
    .refine(
      (value) =>
        !HAS_CONTROL_CHAR_RE.test(value) &&
        !HAS_LONE_SURROGATE_RE.test(value) &&
        !value.includes('..') &&
        BUY_OR_WAIT_SLUG_RE.test(value) &&
        !UNSAFE_OBJECT_KEYS.has(value.toLowerCase()),
      {
        message:
          'Slug must be a valid Rate product slug (letters, digits, dot, underscore, hyphen; no "..", control characters, or reserved keys).',
      }
    )
    .describe(
      'Canonical Rate product slug (for example "apple-iphone-16-pro-max-256gb").'
    ),
  locale: z
    .enum(['vi', 'en'])
    .default('vi')
    .describe(
      'Output language for reasons and markdown summary ("vi" or "en"; defaults to "vi").'
    ),
});

export type AdviseBuyOrWaitInput = z.infer<typeof AdviseBuyOrWaitInputSchema>;

function stripTypographicDashes(value: string): string {
  return value.replace(/\s*[\u2013\u2014]+\s*/g, ' - ');
}

function toWellFormedString(raw: string): string {
  const maybe = (raw as unknown as { toWellFormed?: () => string })
    .toWellFormed;
  if (typeof maybe === 'function') {
    return maybe.call(raw);
  }
  return raw.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD');
}

function sanitizeOutputText(raw: unknown, maxLen = 320): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripTypographicDashes(toWellFormedString(raw))
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return sliceUtf16Safe(cleaned, maxLen).trimEnd();
}

function resolveValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = parseValidIsoTimestampMs(trimmed);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function safeNowMs(readers?: McpBuyOrWaitDataReaders | null): number {
  try {
    if (typeof readers?.now === 'function') {
      const value = readers.now();
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
      }
    }
    if (typeof readers?.nowIso === 'function') {
      const parsedMs = parseValidIsoTimestampMs(readers.nowIso());
      if (parsedMs !== null) {
        return parsedMs;
      }
    }
  } catch {
    // Fall back to current wall clock.
  }
  return Date.now();
}

function deepSanitizeWellFormed<T>(value: T, depth = 0): T {
  if (depth > 20 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return toWellFormedString(value) as unknown as T;
  }
  if (typeof value === 'number') {
    return (Number.isFinite(value)
      ? Object.is(value, -0)
        ? 0
        : value
      : null) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (safeIsArray(value)) {
    return value.map((item) =>
      deepSanitizeWellFormed(item, depth + 1)
    ) as unknown as T;
  }
  if (!isPlainRecord(value)) {
    return {} as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) continue;
    const rawVal = Object.hasOwn(value, key) ? value[key] : undefined;
    if (rawVal === undefined) continue;
    setSafeOwnProperty(
      out,
      toWellFormedString(key),
      deepSanitizeWellFormed(rawVal, depth + 1)
    );
  }
  return out as unknown as T;
}

function buildToolResult(
  payload: Record<string, unknown>,
  isError = false
): McpBuyOrWaitToolCallResult {
  const sanitized = deepSanitizeWellFormed(payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitized) }],
    structuredContent: sanitized,
    ...(isError ? { isError: true } : {}),
  };
}

function formatVerdictLabel(
  verdict: BuyOrWaitVerdict,
  locale: 'vi' | 'en'
): string {
  switch (verdict) {
    case 'buy_now':
      return locale === 'vi' ? 'Nên mua ngay' : 'Buy now';
    case 'good_price':
      return locale === 'vi' ? 'Giá tốt' : 'Good price';
    case 'avoid_inflated':
      return locale === 'vi'
        ? 'Tránh giá bị đẩy cao'
        : 'Avoid inflated pricing';
    default:
      return locale === 'vi' ? 'Nên chờ giảm giá' : 'Wait for drop';
  }
}

function formatConfidenceBandLabel(
  band: BuyOrWaitResult['confidenceBand'],
  locale: 'vi' | 'en'
): string {
  switch (band) {
    case 'high':
      return locale === 'vi' ? 'cao' : 'high';
    case 'medium':
      return locale === 'vi' ? 'trung bình' : 'medium';
    default:
      return locale === 'vi' ? 'thấp' : 'low';
  }
}

function encodeMarkdownLinkUrl(url: string): string {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function formatOmnibusStatusLabel(
  signals: Pick<
    BuyOrWaitSignals,
    'omnibusStatus' | 'isOmnibusCertified' | 'windowTruncated'
  >,
  locale: 'vi' | 'en'
): string {
  if (signals.windowTruncated) {
    return locale === 'vi'
      ? 'Chưa xác minh (dữ liệu lịch sử bị giới hạn)'
      : 'Unverified (truncated history window)';
  }
  if (
    signals.omnibusStatus === 'omnibus_30d_certified' &&
    signals.isOmnibusCertified
  ) {
    return locale === 'vi'
      ? 'Đã chứng nhận EU Omnibus 30 ngày'
      : 'EU Omnibus 30-day certified';
  }
  switch (signals.omnibusStatus) {
    case 'omnibus_30d_certified':
      return locale === 'vi'
        ? 'Chưa được chứng nhận EU Omnibus 30 ngày'
        : 'EU Omnibus 30-day certification withheld';
    case 'partial_window':
      return locale === 'vi'
        ? 'Chưa đủ 30 ngày quan sát'
        : 'Partial observation window (<30d)';
    case 'blackout_gap':
      return locale === 'vi'
        ? 'Có khoảng trống dữ liệu trong 30 ngày'
        : 'Tracking gap inside 30-day window';
    default:
      return locale === 'vi'
        ? 'Chưa đủ dữ liệu giá'
        : 'Insufficient price data';
  }
}

function shapeSignals(signals: BuyOrWaitSignals): Record<string, unknown> {
  return {
    omnibusStatus: signals.omnibusStatus,
    omnibusVerdict: signals.omnibusVerdict,
    isOmnibusCertified: Boolean(signals.isOmnibusCertified),
    observedSpanDays: signals.observedSpanDays,
    validObservationCount: signals.validObservationCount,
    percentile90d: signals.percentile90d,
    cycle90dSignal: signals.cycle90dSignal,
    lowestInStockPriceVnd: signals.lowestInStockPriceVnd,
    claimedOriginalPriceVnd: signals.claimedOriginalPriceVnd,
    priorFloorPriceVnd: signals.priorFloorPriceVnd,
    low90dVnd: signals.low90dVnd,
    high90dVnd: signals.high90dVnd,
    median90dVnd: signals.median90dVnd,
    deltaVsPriorFloorPct: signals.deltaVsPriorFloorPct,
    claimedVsPriorFloorMarkupPct: signals.claimedVsPriorFloorMarkupPct,
    trustedOfferCount: signals.trustedOfferCount,
    inStockOfferCount: signals.inStockOfferCount,
    outOfStockOfferCount: signals.outOfStockOfferCount,
    reviewTrustStatus: signals.reviewTrustStatus,
    reviewAuthenticPct: signals.reviewAuthenticPct,
    reviewTotalAnalyzed: signals.reviewTotalAnalyzed,
    stockCount: signals.stockCount,
    windowTruncated: Boolean(signals.windowTruncated),
  };
}

export function formatBuyOrWaitMarkdown(
  result: BuyOrWaitResult,
  options?: { readonly freshnessSource?: 'cache_snapshot' }
): string {
  const locale = result.locale;
  const safeSlug = sanitizeOutputText(result.slug, MAX_BUY_OR_WAIT_SLUG_CHARS);
  const canonicalUrl = encodeMarkdownLinkUrl(
    toCanonicalRateCitationUrl(result.canonicalUrl)
  );
  const verdictLabel = formatVerdictLabel(result.verdict, locale);
  const confidenceLabel = formatConfidenceBandLabel(
    result.confidenceBand,
    locale
  );
  const lines: string[] = [];

  lines.push(
    locale === 'vi'
      ? `### Tư vấn mua ngay hay chờ: ${safeSlug}`
      : `### Buy or wait advice: ${safeSlug}`
  );
  lines.push(
    locale === 'vi'
      ? `- Kết luận: **${verdictLabel}** (\`${result.verdict}\`) - Độ tin cậy: ${result.confidence}% (${confidenceLabel})`
      : `- Verdict: **${verdictLabel}** (\`${result.verdict}\`) - Confidence: ${result.confidence}% (${confidenceLabel})`
  );

  if (result.signals.lowestInStockPriceVnd !== null) {
    lines.push(
      locale === 'vi'
        ? `- Giá còn hàng thấp nhất: ${formatListingPrice(result.signals.lowestInStockPriceVnd, result.currency, locale)}`
        : `- Lowest in-stock price: ${formatListingPrice(result.signals.lowestInStockPriceVnd, result.currency, locale)}`
    );
  }

  if (result.suggestedTargetPriceVnd !== null) {
    lines.push(
      locale === 'vi'
        ? `- Giá mục tiêu gợi ý: ${formatListingPrice(result.suggestedTargetPriceVnd, result.currency, locale)}`
        : `- Suggested target price: ${formatListingPrice(result.suggestedTargetPriceVnd, result.currency, locale)}`
    );
  }

  lines.push(
    locale === 'vi'
      ? `- Trạng thái Omnibus: ${formatOmnibusStatusLabel(result.signals, locale)} (${result.signals.observedSpanDays} ngày)`
      : `- Omnibus status: ${formatOmnibusStatusLabel(result.signals, locale)} (${result.signals.observedSpanDays} day(s))`
  );

  if (
    result.signals.reviewTotalAnalyzed > 0 &&
    result.signals.reviewAuthenticPct !== null
  ) {
    const authText = formatPercent(result.signals.reviewAuthenticPct, locale);
    lines.push(
      locale === 'vi'
        ? `- Độ tin cậy đánh giá: ${authText} tự nhiên (${result.signals.reviewTotalAnalyzed} đánh giá phân tích)`
        : `- Review trust: ${authText} authentic (${result.signals.reviewTotalAnalyzed} analyzed)`
    );
  }

  if (result.insufficientData) {
    lines.push(
      locale === 'vi'
        ? '- Lưu ý dữ liệu: Chưa đủ cơ sở lịch sử giá 30 ngày EU Omnibus hoặc thiếu tin còn hàng.'
        : '- Data note: Insufficient 30-day EU Omnibus history or in-stock coverage.'
    );
  }

  const safeReasons = result.reasons
    .slice(0, 4)
    .map((reason) => sanitizeOutputText(reason, 280))
    .filter(Boolean);
  if (safeReasons.length > 0) {
    lines.push('');
    lines.push(locale === 'vi' ? 'Lý do chính:' : 'Key reasons:');
    for (const reason of safeReasons) {
      lines.push(`- ${reason}`);
    }
  }

  const updatedLabel =
    options?.freshnessSource === 'cache_snapshot'
      ? 'unknown'
      : sanitizeOutputText(result.observedAt, 64);
  lines.push('');
  lines.push(
    locale === 'vi'
      ? `Nguồn: [rate.vn](${canonicalUrl}) | Cập nhật: ${updatedLabel}`
      : `Source: [rate.vn](${canonicalUrl}) | Updated: ${updatedLabel}`
  );

  const joined = stripTypographicDashes(lines.join('\n'));
  if (joined.length <= MAX_SUMMARY_MARKDOWN_CHARS) return joined;
  return `${sliceUtf16Safe(joined, MAX_SUMMARY_MARKDOWN_CHARS - 3).trimEnd()}...`;
}

function buildBuyOrWaitReadersOverride(
  readers?: McpBuyOrWaitDataReaders | null
): Partial<BuyOrWaitDataReaders> {
  const override: {
    getCachedMasterProductBySlug?: BuyOrWaitDataReaders['getCachedMasterProductBySlug'];
    getCachedMasterProductOffers?: BuyOrWaitDataReaders['getCachedMasterProductOffers'];
    getCachedMasterProductPriceHistoryWindow?: BuyOrWaitDataReaders['getCachedMasterProductPriceHistoryWindow'];
    getCachedMasterProductReviewSummary?: BuyOrWaitDataReaders['getCachedMasterProductReviewSummary'];
    now?: BuyOrWaitDataReaders['now'];
  } = {};

  if (typeof readers?.getCachedMasterProductBySlug === 'function') {
    override.getCachedMasterProductBySlug =
      readers.getCachedMasterProductBySlug;
  }
  if (typeof readers?.getCachedMasterProductOffers === 'function') {
    override.getCachedMasterProductOffers =
      readers.getCachedMasterProductOffers;
  }
  if (typeof readers?.getCachedMasterProductPriceHistoryWindow === 'function') {
    override.getCachedMasterProductPriceHistoryWindow =
      readers.getCachedMasterProductPriceHistoryWindow;
  } else if (
    typeof readers?.getMasterProductPriceHistoryWindow === 'function'
  ) {
    override.getCachedMasterProductPriceHistoryWindow =
      readers.getMasterProductPriceHistoryWindow;
  }
  if (typeof readers?.getCachedMasterProductReviewSummary === 'function') {
    override.getCachedMasterProductReviewSummary =
      readers.getCachedMasterProductReviewSummary;
  }
  if (
    typeof readers?.now === 'function' ||
    typeof readers?.nowIso === 'function'
  ) {
    override.now = () => safeNowMs(readers);
  }

  return override;
}

export async function executeAdviseBuyOrWait(
  input: AdviseBuyOrWaitInput,
  readers?: McpBuyOrWaitDataReaders | null
): Promise<McpBuyOrWaitToolCallResult> {
  const snapshotAt = new Date(safeNowMs(readers)).toISOString();
  const locale = input.locale;

  let serviceResult: Awaited<ReturnType<typeof executeBuyOrWaitAdvice>>;
  try {
    serviceResult = await executeBuyOrWaitAdvice(
      {
        slug: input.slug,
        locale,
      },
      buildBuyOrWaitReadersOverride(readers)
    );
  } catch (err) {
    const isUnavailable =
      isRateDataUnavailableError(err) || isBuyOrWaitTransientOutageError(err);
    const code = isUnavailable
      ? 'INTERNAL_ERROR'
      : err instanceof PublicApiError
        ? 'INVALID_ARGUMENT'
        : 'INTERNAL_ERROR';
    const message = isUnavailable
      ? 'Buy-or-wait advisor is temporarily unavailable. Please retry shortly.'
      : err instanceof PublicApiError
        ? sanitizeOutputText(err.message, 280)
        : 'Temporary service error while computing buy-or-wait advice.';
    return buildToolResult(
      {
        ok: false,
        tool: 'advise_buy_or_wait',
        code,
        error: message,
        canonical_citation_url: MCP_CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  if (!serviceResult.ok) {
    const message =
      serviceResult.code === 'NOT_FOUND'
        ? 'Product not found.'
        : sanitizeOutputText(serviceResult.error, 280) ||
          'Invalid product slug.';
    return buildToolResult(
      {
        ok: false,
        tool: 'advise_buy_or_wait',
        code: serviceResult.code,
        error: message,
        canonical_citation_url: MCP_CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  const data = serviceResult.data;
  const canonicalUrl = toCanonicalRateCitationUrl(data.canonicalUrl);
  const dbObservedAt = resolveValidIsoTimestamp(data.observedAt);
  const usedCacheSnapshot =
    serviceResult.freshnessSource === 'cache_snapshot' || dbObservedAt === null;
  const observedAt = dbObservedAt ?? snapshotAt;
  const sanitizedReasons = data.reasons
    .slice(0, 4)
    .map((reason) => sanitizeOutputText(reason, 280));
  const dataStatus: BuyOrWaitDataStatus = data.dataStatus;

  const normalizedResult: BuyOrWaitResult = {
    ...data,
    slug: sanitizeOutputText(data.slug, MAX_BUY_OR_WAIT_SLUG_CHARS),
    reasons: sanitizedReasons,
    observedAt,
    canonicalUrl,
  };

  return buildToolResult({
    ok: true,
    tool: 'advise_buy_or_wait',
    slug: normalizedResult.slug,
    locale: normalizedResult.locale,
    currency: normalizedResult.currency,
    verdict: normalizedResult.verdict,
    dataStatus,
    insufficientData: Boolean(normalizedResult.insufficientData),
    confidence: normalizedResult.confidence,
    confidenceBand: normalizedResult.confidenceBand,
    suggestedTargetPriceVnd: normalizedResult.suggestedTargetPriceVnd,
    reasons: sanitizedReasons,
    signals: shapeSignals(normalizedResult.signals),
    degraded: Boolean(serviceResult.degraded),
    summary_markdown: formatBuyOrWaitMarkdown(
      normalizedResult,
      usedCacheSnapshot ? { freshnessSource: 'cache_snapshot' } : undefined
    ),
    canonical_citation_url: canonicalUrl,
    observed_at: observedAt,
    ...(usedCacheSnapshot ? { freshness_source: 'cache_snapshot' } : {}),
  });
}
