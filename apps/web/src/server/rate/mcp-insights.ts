import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  IMPLAUSIBLY_LOW_RATIO,
  MIN_OFFERS_FOR_OUTLIER,
  applyCategorySpecTemplate,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  MAX_VALID_VND_PRICE,
  RateDataUnavailableError,
  computeJReviewsWeight,
  fetchAllRows,
  getMasterProductCategorySlug,
  getMasterProductHref,
  getMasterProductOffers,
  getRateClient,
  resolveIncludeInRating,
  type CanonicalCategorySlug,
  type MasterProduct,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type PriceHistoryPoint,
  type RateSchemaClient,
  type ReviewAnalysisSummary,
  type ReviewFlagCategory,
  type ReviewItem,
} from '@/lib/rate-api';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  parseMillimeterScopePin,
  scopeOffersByMillimeterPin,
  slugCarriesMillimeterSize,
  slugHasMillimeterPinConnectivityConflict,
  slugSatisfiesMillimeterPin,
  type MillimeterScopePin,
} from '@/lib/alphanumeric-search';
import {
  parseMcpSpecScopePin,
  scopeOffersByMcpSpecPin,
  shouldPreferDirectBaseVariantForSpecPin,
  slugMatchesStorageFallbackForSpecPin,
  slugSatisfiesMcpSpecPin,
  type McpSpecScopePin,
} from './mcp-search-scoring';
import { isOfferCurrent, isOfferNonNew } from '@/lib/product-market-stats';
import {
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  formatProductDisplayTitle,
  type ProductDisplayTitleInput,
} from '@/lib/product-display-title';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  productRatingScore5,
  resolveCompareExpertRating5Shown,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import {
  displayedScore5,
  expertScore10ToStars5,
  roundScore,
} from '@/lib/rating-display';
import {
  extractWriterReviewPoints,
  resolveReviewWrittenAt,
  sanitizeReviewTimestamp,
} from '@/lib/review-display';
import {
  evaluateReviewTrustAssessment,
  toSafeNonNegativeVoteCount,
  type ReviewTrustAssessment,
} from '@/lib/review-scoring';
import {
  selectProductPoints,
  type StoredProductPointRow,
} from '@/lib/product-points-display';
import {
  DATA_FRESHNESS_UNKNOWN,
  parseValidIsoTimestampMs,
  resolveNewestFreshnessIso,
} from './agent-telemetry';
import {
  RATE_CACHE_TAGS,
  masterReviewsCacheTag,
  productCacheTag,
  withRateDataCache,
} from './cache-tags';
import type { MasterProductPointsData } from './product-points';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';

const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
const AUTOMATED_BENCHMARK_METHODOLOGY_URL =
  'https://rate.vn/methodology#automated-benchmark';
const MAX_MCP_HIGHLIGHT_ITEMS = 10;
const DEFAULT_MCP_HIGHLIGHT_ITEMS = 5;
const DAY_MS = 86_400_000;
const HIGH_TRUST_AUTHENTICITY_THRESHOLD = 0.7;
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EMAIL_PII_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const VN_PHONE_SUBSCRIBER_FIRST_RE = /^[235789]/;
const THOUSAND_DOT_GROUPS_RE = /\.000\.000$/;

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

const DISALLOWED_IDENTIFIER_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

export type PriceHistorySignal =
  | '30d_floor'
  | '90d_floor'
  | 'near_floor'
  | 'typical'
  | 'elevated'
  | 'insufficient_data';

export type ReviewHighlightSelectionTier =
  'high_trust_verified' | 'verified_fallback' | 'none';

export interface McpInsightsToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

export interface McpInsightsResolvedCompareTarget {
  variantSlug: string | null;
  itemId: string | null;
}

export interface MasterProductPriceHistoryWindowResult extends MasterProductPriceHistorySummary {
  readonly windowTruncated?: boolean;
}

export interface McpInsightsDataReaders {
  getCachedMasterProductBySlug: (slug: string) => Promise<MasterProduct | null>;
  getCachedMasterProductOffers: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  getCachedMasterProductReviews: (
    masterProductId: string
  ) => Promise<ReviewItem[]>;
  getCachedMasterProductReviewSummary: (
    masterProductId: string,
    existingReviews?: ReviewItem[]
  ) => Promise<ReviewAnalysisSummary>;
  getCachedMasterProductPriceHistory: (
    masterProductId: string,
    existingOffers?: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary>;
  getMasterProductPriceHistoryWindow?: (
    masterProductId: string,
    existingOffers: MerchantOffer[],
    windowStartIso: string,
    windowEndIso: string
  ) => Promise<MasterProductPriceHistoryWindowResult>;
  getMasterProductReviewHighlights?: (
    masterProductId: string,
    itemId?: string | null,
    options?: { readonly productSlug?: string | null }
  ) => Promise<SelectVerifiedReviewHighlightsResult>;
  getCachedMasterProductPoints?: (
    masterProductId: string,
    productSlug?: string | null,
    categorySlug?: string | null,
    itemId?: string | null
  ) => Promise<MasterProductPointsData>;
  resolveCompareTokenTarget?: (
    rawToken: string
  ) => Promise<McpInsightsResolvedCompareTarget>;
  nowIso?: () => string;
}

function isUnsafeObjectKey(key: string): boolean {
  return typeof key !== 'string' || UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || isUnsafeObjectKey(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeFiniteNumber(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function toWellFormedString(raw: string): string {
  const maybe = (raw as unknown as { toWellFormed?: () => string })
    .toWellFormed;
  if (typeof maybe === 'function') {
    return maybe.call(raw);
  }
  return raw.replace(LONE_SURROGATE_RE, '\uFFFD');
}

function stripLoneSurrogates(raw: string): string {
  return raw.replace(LONE_SURROGATE_RE, '');
}

function sliceUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function replaceTypographicDashes(value: string): string {
  return value.replace(/\s*[\u2013\u2014]+\s*/g, ' - ');
}

function sanitizePublicText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 3, 512));
  const cleaned = replaceTypographicDashes(stripLoneSurrogates(bounded))
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isPhoneSepCode(code: number): boolean {
  return code === 32 || code === 46 || code === 45 || code === 160;
}

function isValidVnPhoneCandidate(
  digits: string,
  isCountry84: boolean,
  hasPlusOrParens: boolean,
  rawSlice: string
): boolean {
  if (isCountry84) {
    const sub = digits.slice(2);
    if (sub.startsWith('0')) {
      const local = sub.slice(1);
      if (!VN_PHONE_SUBSCRIBER_FIRST_RE.test(local)) return false;
      return local.startsWith('2')
        ? local.length >= 9 && local.length <= 10
        : local.length === 9;
    }
    if (!hasPlusOrParens) {
      if (THOUSAND_DOT_GROUPS_RE.test(rawSlice)) return false;
      if (!VN_PHONE_SUBSCRIBER_FIRST_RE.test(sub)) return false;
    } else if (!/^[1-9]/.test(sub)) {
      return false;
    }
    return sub.startsWith('2')
      ? sub.length >= 9 && sub.length <= 10
      : sub.length >= 8 && sub.length <= 10;
  }
  if (!digits.startsWith('0')) return false;
  const sub = digits.slice(1);
  if (!/^[1-9]/.test(sub)) return false;
  if (sub.startsWith('2')) {
    return digits.length >= 10 && digits.length <= 11;
  }
  if (/^[35789]/.test(sub)) {
    return digits.length === 10;
  }
  return digits.length >= 9 && digits.length <= 11;
}

function maxTargetPhoneDigits(digits: string, isCountry84: boolean): number {
  if (isCountry84) {
    const sub = digits.slice(2);
    if (sub.startsWith('0')) {
      return sub.length >= 2 && sub[1] === '2' ? 13 : 12;
    }
    return sub.startsWith('2') ? 12 : 11;
  }
  if (digits.length >= 2 && digits[1] === '2') return 11;
  if (digits.length >= 2 && /^[35789]/.test(digits[1]!)) return 10;
  return 11;
}

function isPhoneRightBoundary(text: string, endPos: number): boolean {
  if (endPos >= text.length) return true;
  return !isAsciiDigitCode(text.charCodeAt(endPos));
}

function matchVietnamesePhoneAt(text: string, start: number): number {
  const len = text.length;
  const firstCode = text.charCodeAt(start);
  if (start > 0) {
    const prev = text.charCodeAt(start - 1);
    if (isAsciiDigitCode(prev)) return -1;
    // Reject bare "84..." glued to an ASCII identifier (e.g. "sku84912345678"),
    // while still redacting glued domestic/international prefixes like "sdt0912345678"
    // or "zalo+84912345678".
    if (firstCode === 56 && isAsciiAlphaCode(prev)) return -1;
    if (
      (prev === 46 || prev === 44) &&
      start >= 2 &&
      isAsciiDigitCode(text.charCodeAt(start - 2))
    ) {
      return -1;
    }
  }

  const maxEnd = Math.min(len, start + 30);
  let pos = start;
  let isCountry84 = false;
  let hasPlusOrParens = false;
  let digits = '';

  if (firstCode === 40) {
    // '(' prefix: (+84), (84), (0912), (028), etc.
    let p = start + 1;
    if (p < maxEnd && text.charCodeAt(p) === 32) p += 1;
    let sawPlus = false;
    if (p < maxEnd && text.charCodeAt(p) === 43) {
      sawPlus = true;
      p += 1;
    }
    let innerDigits = '';
    while (p < maxEnd && innerDigits.length <= 4) {
      const c = text.charCodeAt(p);
      if (isAsciiDigitCode(c)) {
        innerDigits += text[p]!;
        p += 1;
      } else {
        break;
      }
    }
    if (p < maxEnd && text.charCodeAt(p) === 32) p += 1;
    if (p >= maxEnd || text.charCodeAt(p) !== 41) return -1;
    if (innerDigits === '84') {
      isCountry84 = true;
      hasPlusOrParens = true;
      digits = '84';
      pos = p + 1;
    } else if (
      !sawPlus &&
      innerDigits.startsWith('0') &&
      innerDigits.length >= 2 &&
      innerDigits.length <= 4
    ) {
      hasPlusOrParens = true;
      digits = innerDigits;
      pos = p + 1;
    } else {
      return -1;
    }
  } else if (firstCode === 43) {
    // '+84'
    if (
      start + 2 >= maxEnd ||
      text.charCodeAt(start + 1) !== 56 ||
      text.charCodeAt(start + 2) !== 52
    ) {
      return -1;
    }
    isCountry84 = true;
    hasPlusOrParens = true;
    digits = '84';
    pos = start + 3;
  } else if (
    firstCode === 56 &&
    start + 1 < maxEnd &&
    text.charCodeAt(start + 1) === 52
  ) {
    // Bare '84'
    isCountry84 = true;
    digits = '84';
    pos = start + 2;
  } else if (firstCode === 48) {
    // Domestic '0'
    digits = '0';
    pos = start + 1;
    if (pos < maxEnd) {
      const nextCode = text.charCodeAt(pos);
      if (nextCode === 44) return -1; // decimal comma (0,5)
      if (nextCode === 46) {
        // Allow dotted phone numbers like 0.912.345.678 (2-3 digits then '.')
        // while rejecting decimals like "0.5 0912 345 678" or "0.95 0912...".
        let dEnd = pos + 1;
        while (dEnd < maxEnd && isAsciiDigitCode(text.charCodeAt(dEnd))) {
          dEnd += 1;
        }
        const runLen = dEnd - (pos + 1);
        if (
          runLen < 2 ||
          runLen > 3 ||
          dEnd >= maxEnd ||
          text.charCodeAt(dEnd) !== 46
        ) {
          return -1;
        }
      }
    }
  } else {
    return -1;
  }

  let bestEnd = -1;
  while (pos < maxEnd) {
    const cap = maxTargetPhoneDigits(digits, isCountry84);
    if (digits.length >= cap) {
      break;
    }

    // Read 0..3 phone separators between digit groups.
    let sepPos = pos;
    let sepCount = 0;
    let sawSpace = false;
    let sawHyphen = false;
    while (
      sepPos < maxEnd &&
      sepCount < 3 &&
      isPhoneSepCode(text.charCodeAt(sepPos))
    ) {
      const c = text.charCodeAt(sepPos);
      if (c === 32 || c === 160) sawSpace = true;
      if (c === 45) sawHyphen = true;
      sepPos += 1;
      sepCount += 1;
    }
    if (bestEnd !== -1 && sawSpace && sawHyphen) {
      // Do not cross " - " after an already-valid phone number.
      break;
    }
    if (sepPos >= maxEnd) break;

    const nextCode = text.charCodeAt(sepPos);
    if (nextCode === 40) {
      // Optional parenthesized trunk/area/operator group near the start
      // (e.g. "+84 (912)", "(+84) (0) 912", "0 (912)"). Never consume a
      // trailing parenthesized annotation after a valid phone.
      if (bestEnd !== -1 || digits.length >= 6) break;
      let p = sepPos + 1;
      if (p < maxEnd && text.charCodeAt(p) === 32) p += 1;
      let groupDigits = '';
      while (p < maxEnd && groupDigits.length <= 4) {
        const c = text.charCodeAt(p);
        if (isAsciiDigitCode(c)) {
          groupDigits += text[p]!;
          p += 1;
        } else {
          break;
        }
      }
      if (p < maxEnd && text.charCodeAt(p) === 32) p += 1;
      if (
        groupDigits.length === 0 ||
        groupDigits.length > 4 ||
        p >= maxEnd ||
        text.charCodeAt(p) !== 41
      ) {
        break;
      }
      digits += groupDigits;
      hasPlusOrParens = true;
      pos = p + 1;
      if (
        isPhoneRightBoundary(text, pos) &&
        isValidVnPhoneCandidate(
          digits,
          isCountry84,
          hasPlusOrParens,
          text.slice(start, pos)
        )
      ) {
        bestEnd = pos;
      }
      continue;
    }

    if (!isAsciiDigitCode(nextCode)) {
      break;
    }

    // Consume the entire contiguous digit run so we never split a longer
    // contiguous integer (e.g. a 12-digit order ID).
    let dEnd = sepPos;
    while (dEnd < maxEnd && isAsciiDigitCode(text.charCodeAt(dEnd))) {
      dEnd += 1;
    }
    const runDigits = text.slice(sepPos, dEnd);
    const nextTotal = digits.length + runDigits.length;
    const nextCap = maxTargetPhoneDigits(digits + runDigits, isCountry84);
    if (nextTotal > nextCap) {
      break;
    }
    // Avoid extending an already-valid phone across whitespace into a trailing
    // slash fraction like "24/7".
    if (bestEnd !== -1 && dEnd < len && text.charCodeAt(dEnd) === 47) {
      break;
    }

    digits += runDigits;
    pos = dEnd;
    if (
      isPhoneRightBoundary(text, pos) &&
      isValidVnPhoneCandidate(
        digits,
        isCountry84,
        hasPlusOrParens,
        text.slice(start, pos)
      )
    ) {
      bestEnd = pos;
    }
  }

  return bestEnd;
}

function redactPhonePii(text: string): string {
  const len = text.length;
  let out = '';
  let cursor = 0;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (
      code === 48 ||
      code === 43 ||
      code === 40 ||
      (code === 56 && i + 1 < len && text.charCodeAt(i + 1) === 52)
    ) {
      const endPos = matchVietnamesePhoneAt(text, i);
      if (endPos > i) {
        out += text.slice(cursor, i);
        out += '[redacted]';
        cursor = endPos;
        i = endPos;
        continue;
      }
    }
    i += 1;
  }
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

export function sanitizeReviewHighlightText(
  raw: unknown,
  maxLen = 320
): string {
  const base = sanitizePublicText(raw, maxLen * 2);
  if (!base) return '';
  const redacted = redactPhonePii(base.replace(EMAIL_PII_RE, '[redacted]'))
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted.length <= maxLen) return redacted;
  const truncated = sliceUtf16Safe(redacted, Math.max(1, maxLen - 3)).trimEnd();
  return `${truncated}...`;
}

function denseArrayElements<T>(raw: unknown, maxItems = 5_000): T[] {
  if (!safeIsArray(raw)) return [];
  let len: number;
  try {
    len = raw.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(len) || len <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      indices.push(idx);
    }
  }
  indices.sort((a, b) => a - b);
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.floor(maxItems)
      : indices.length;
  const out: T[] = [];
  for (let i = 0; i < indices.length && out.length < cap; i += 1) {
    const idx = indices[i]!;
    const key = String(idx);
    try {
      if (!Object.hasOwn(raw, key)) continue;
      out.push(raw[idx] as T);
    } catch {
      // Ignore throwing getters on sparse or hostile arrays.
    }
  }
  return out;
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
      ? normalizeFiniteNumber(value)
      : null) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (safeIsArray(value)) {
    const dense = denseArrayElements<unknown>(value);
    return dense.map((item) =>
      deepSanitizeWellFormed(item, depth + 1)
    ) as unknown as T;
  }
  if (!isPlainRecord(value)) {
    return {} as unknown as T;
  }
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out as unknown as T;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    const rawVal = safeGetOwn(value, key);
    if (rawVal === undefined) continue;
    setSafeOwnProperty(
      out,
      toWellFormedString(key),
      deepSanitizeWellFormed(rawVal, depth + 1)
    );
  }
  return out as unknown as T;
}

function buildInsightsToolResult(
  payload: Record<string, unknown>,
  isError = false
): McpInsightsToolCallResult {
  const sanitized = deepSanitizeWellFormed(payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitized) }],
    structuredContent: sanitized,
    ...(isError ? { isError: true } : {}),
  };
}

function resolveValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = parseValidIsoTimestampMs(trimmed);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function safeNowIso(readers?: McpInsightsDataReaders | null): string {
  try {
    if (typeof readers?.nowIso === 'function') {
      const candidate = resolveValidIsoTimestamp(readers.nowIso());
      if (candidate) return candidate;
    }
  } catch {
    // Fall back to system wall clock.
  }
  return new Date().toISOString();
}

function safeStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function safeStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function safeBoolean(value: unknown): boolean {
  return Boolean(value);
}

function parseFiniteDecimalInput(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeFiniteNumber(raw) : Number.NaN;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return Number.NaN;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeFiniteNumber(parsed) : Number.NaN;
  }
  return Number.NaN;
}

function toSafeFiniteNumberOrNull(raw: unknown): number | null {
  const parsed = parseFiniteDecimalInput(raw);
  return Number.isFinite(parsed) ? normalizeFiniteNumber(parsed) : null;
}

function toSafeNonNegativeInt(raw: unknown, fallback = 0): number {
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return normalizeFiniteNumber(
    Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed))
  );
}

function safeMinNumber(values: readonly number[]): number | null {
  let min: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const norm = normalizeFiniteNumber(v);
    if (min === null || norm < min) min = norm;
  }
  return min;
}

function safeMaxNumber(values: readonly number[]): number | null {
  let max: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const norm = normalizeFiniteNumber(v);
    if (max === null || norm > max) max = norm;
  }
  return max;
}

function computeMedianPrice(
  prices: readonly number[],
  currency?: string | null
): number | null {
  const dense = denseArrayElements<unknown>(prices, 500_000);
  const valid: number[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const v = dense[i];
    if (
      typeof v === 'number' &&
      Number.isFinite(v) &&
      v > 0 &&
      v <= MAX_VALID_VND_PRICE
    ) {
      valid.push(normalizeFiniteNumber(v));
    }
  }
  valid.sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) {
    const val = sanitizeCurrencyPriceValue(valid[mid]!, currency);
    return val > 0 ? normalizeFiniteNumber(val) : null;
  }
  const avg = (valid[mid - 1]! + valid[mid]!) / 2;
  if (normalizePriceCurrency(currency) === 'PCT') {
    const roundedPct = Math.round(avg * 100) / 100;
    return roundedPct > 0 ? normalizeFiniteNumber(roundedPct) : null;
  }
  const rounded = Math.round(avg);
  return rounded > 0 ? normalizeFiniteNumber(rounded) : null;
}

function isValidSlugToken(raw: string, maxLength = 120): boolean {
  if (typeof raw !== 'string') return false;
  const lower = raw.toLowerCase();
  return (
    raw.length >= 1 &&
    raw.length <= maxLength &&
    /^[a-zA-Z0-9._-]+$/.test(raw) &&
    /[a-zA-Z0-9]/.test(raw) &&
    !/^0+$/.test(raw) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, raw) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, lower) &&
    !DISALLOWED_IDENTIFIER_TOKENS.has(lower) &&
    !raw.startsWith('.') &&
    !raw.endsWith('.') &&
    !raw.includes('..')
  );
}

function isValidCatalogSlugOrPin(token: string): boolean {
  if (typeof token !== 'string') return false;
  const atIdx = token.indexOf('@');
  if (atIdx === -1) {
    return isValidSlugToken(token, 120);
  }
  if (token.indexOf('@', atIdx + 1) !== -1) return false;
  const slugPart = token.slice(0, atIdx);
  const variantPart = token.slice(atIdx + 1);
  return (
    isValidSlugToken(slugPart, 120) &&
    variantPart.length >= 1 &&
    variantPart.length <= 64 &&
    /^[a-zA-Z0-9_-]+$/.test(variantPart) &&
    /[a-zA-Z0-9]/.test(variantPart) &&
    !DISALLOWED_IDENTIFIER_TOKENS.has(variantPart.toLowerCase())
  );
}

const MCP_INSIGHTS_LOCALE_FIELD = z
  .string()
  .trim()
  .max(32)
  .optional()
  .describe(
    'Optional display language code ("vi" or "en"; defaults to "vi") controlling the additive localized display_name field while preserving raw name.'
  );

export const GetPriceHistorySummaryInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(185)
    .transform((v) => v.toLowerCase())
    .refine(isValidCatalogSlugOrPin, 'Invalid product slug')
    .describe(
      'Canonical Rate product, Item, or @variant-pinned slug (1 to 185 chars; for example "apple-iphone-16-pro-max-256gb" or "apple-iphone-16-pro-max@256gb").'
    ),
  days: z
    .union([z.literal(30), z.literal(90)])
    .default(30)
    .describe(
      'Rolling historical lookback window in days: accepts only 30 or 90 (defaults to 30).'
    ),
  locale: MCP_INSIGHTS_LOCALE_FIELD,
});

export const GetItemReviewHighlightsInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(185)
    .transform((v) => v.toLowerCase())
    .refine(isValidCatalogSlugOrPin, 'Invalid item slug')
    .describe(
      'Canonical Rate product, service, place, organization, or @variant-pinned slug (1 to 185 chars; for example "apple-iphone-16-pro-max-256gb").'
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_MCP_HIGHLIGHT_ITEMS)
    .default(DEFAULT_MCP_HIGHLIGHT_ITEMS)
    .describe(
      'Maximum number of high-trust verified review excerpts to return (integer 1 to 10; defaults to 5).'
    ),
  locale: MCP_INSIGHTS_LOCALE_FIELD,
});

function buildCanonicalRateUrl(pathname: string): string {
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  if (cleanPath.includes('..') || cleanPath.includes('//')) {
    return CANONICAL_RATE_ORIGIN;
  }
  return `${CANONICAL_RATE_ORIGIN}${cleanPath}`;
}

function sanitizeMcpDisplayName(
  product: unknown,
  locale: SupportedRateLocale,
  categoryOverride?: CanonicalCategorySlug | null
): string {
  const rec = isPlainRecord(product) ? product : null;
  if (!rec) return '';
  const fallbackName = sanitizePublicText(safeGetOwn(rec, 'name'), 240);
  const titleInput: ProductDisplayTitleInput = {
    slug: safeStringOrNull(safeGetOwn(rec, 'slug')),
    name: safeStringOrNull(safeGetOwn(rec, 'name')),
    brand: safeStringOrNull(safeGetOwn(rec, 'brand')),
    model: safeStringOrNull(safeGetOwn(rec, 'model')),
    storage_gb: toSafeFiniteNumberOrNull(safeGetOwn(rec, 'storage_gb')),
    category_slug: categoryOverride ?? null,
    specifications: isPlainRecord(safeGetOwn(rec, 'specifications'))
      ? (safeGetOwn(rec, 'specifications') as Record<string, unknown>)
      : null,
    metadata: isPlainRecord(safeGetOwn(rec, 'metadata'))
      ? (safeGetOwn(rec, 'metadata') as Record<string, unknown>)
      : null,
  };
  const formatted = sanitizePublicText(
    formatProductDisplayTitle(titleInput, locale),
    240
  );
  return formatted || fallbackName;
}

function readExpertScoreOrigin(
  product: unknown
): 'external_expert' | 'automated_benchmark' | 'mixed' | null {
  const rec = isPlainRecord(product) ? product : null;
  const raw = rec ? safeGetOwn(rec, 'expert_score_origin') : null;
  if (
    raw === 'external_expert' ||
    raw === 'automated_benchmark' ||
    raw === 'mixed'
  ) {
    return raw;
  }
  return null;
}

function resolveFiveStarDisplayValue(rawRating5: unknown): number | null {
  const n = toSafeFiniteNumberOrNull(rawRating5);
  if (n === null || n <= 0) return null;
  const shown = displayedScore5(Math.min(5, n));
  return shown > 0 ? normalizeFiniteNumber(shown) : null;
}

export function formatStars5Badge(rating5: number | null): string | null {
  if (
    typeof rating5 !== 'number' ||
    !Number.isFinite(rating5) ||
    rating5 <= 0
  ) {
    return null;
  }
  const shown = displayedScore5(Math.min(5, rating5));
  if (shown <= 0) return null;
  return `★ ${shown.toFixed(1)}/5`;
}

async function resolveCatalogSlugTarget(
  rawSlug: string,
  readers: McpInsightsDataReaders
): Promise<{
  resolvedSlug: string;
  resolvedItemId: string | null;
  mmPin: MillimeterScopePin | null;
  specPin: McpSpecScopePin | null;
  unresolvedVariantPin: boolean;
}> {
  const parsedPin = rawSlug.includes('@')
    ? parseMillimeterScopePin(rawSlug)
    : null;

  if (parsedPin) {
    if (readers.resolveCompareTokenTarget) {
      if (
        slugCarriesMillimeterSize(parsedPin.baseSlug, parsedPin.mmSize) &&
        !slugHasMillimeterPinConnectivityConflict(parsedPin.baseSlug, parsedPin)
      ) {
        const baseFirstResolved = await readers
          .resolveCompareTokenTarget(parsedPin.baseSlug)
          .catch(() => ({ variantSlug: null, itemId: null }));
        const baseFirstVariant = safeStringOrNull(
          safeGetOwn(baseFirstResolved, 'variantSlug')
        );
        const baseFirstItemId = safeStringOrNull(
          safeGetOwn(baseFirstResolved, 'itemId')
        );
        if (
          baseFirstVariant &&
          !baseFirstVariant.includes('@') &&
          (baseFirstVariant.toLowerCase() ===
            parsedPin.baseSlug.toLowerCase() ||
            (slugCarriesMillimeterSize(baseFirstVariant, parsedPin.mmSize) &&
              !slugHasMillimeterPinConnectivityConflict(
                baseFirstVariant,
                parsedPin
              )))
        ) {
          return {
            resolvedSlug: baseFirstVariant,
            resolvedItemId: baseFirstItemId,
            mmPin: parsedPin,
            specPin: null,
            unresolvedVariantPin: false,
          };
        }
      }
      const directResolved = await readers
        .resolveCompareTokenTarget(rawSlug)
        .catch(() => ({ variantSlug: null, itemId: null }));
      const directVariant = safeStringOrNull(
        safeGetOwn(directResolved, 'variantSlug')
      );
      const directItemId = safeStringOrNull(
        safeGetOwn(directResolved, 'itemId')
      );
      if (
        directVariant &&
        !directVariant.includes('@') &&
        slugCarriesMillimeterSize(directVariant, parsedPin.mmSize) &&
        !slugHasMillimeterPinConnectivityConflict(directVariant, parsedPin)
      ) {
        return {
          resolvedSlug: directVariant,
          resolvedItemId: directItemId,
          mmPin: parsedPin,
          specPin: null,
          unresolvedVariantPin: false,
        };
      }
      const baseResolved = await readers
        .resolveCompareTokenTarget(parsedPin.baseSlug)
        .catch(() => ({ variantSlug: null, itemId: null }));
      const baseVariant = safeStringOrNull(
        safeGetOwn(baseResolved, 'variantSlug')
      );
      const baseItemId = safeStringOrNull(safeGetOwn(baseResolved, 'itemId'));
      return {
        resolvedSlug:
          baseVariant && !baseVariant.includes('@')
            ? baseVariant
            : parsedPin.baseSlug,
        resolvedItemId: baseItemId ?? directItemId,
        mmPin: parsedPin,
        specPin: null,
        unresolvedVariantPin: false,
      };
    }
    return {
      resolvedSlug: parsedPin.baseSlug,
      resolvedItemId: null,
      mmPin: parsedPin,
      specPin: null,
      unresolvedVariantPin: false,
    };
  }

  const parsedSpecPin = rawSlug.includes('@')
    ? parseMcpSpecScopePin(rawSlug)
    : null;

  if (parsedSpecPin) {
    if (readers.resolveCompareTokenTarget) {
      const baseResolved = await readers
        .resolveCompareTokenTarget(parsedSpecPin.baseSlug)
        .catch(() => ({ variantSlug: null, itemId: null }));
      const baseVariant = safeStringOrNull(
        safeGetOwn(baseResolved, 'variantSlug')
      );
      const baseItemId = safeStringOrNull(safeGetOwn(baseResolved, 'itemId'));
      if (
        baseVariant &&
        shouldPreferDirectBaseVariantForSpecPin(
          parsedSpecPin.baseSlug,
          baseVariant,
          parsedSpecPin
        )
      ) {
        return {
          resolvedSlug: baseVariant,
          resolvedItemId: baseItemId,
          mmPin: null,
          specPin: parsedSpecPin,
          unresolvedVariantPin: false,
        };
      }
      const directResolved = await readers
        .resolveCompareTokenTarget(rawSlug)
        .catch(() => ({ variantSlug: null, itemId: null }));
      const directVariant = safeStringOrNull(
        safeGetOwn(directResolved, 'variantSlug')
      );
      const directItemId = safeStringOrNull(
        safeGetOwn(directResolved, 'itemId')
      );
      if (
        directVariant &&
        !directVariant.includes('@') &&
        slugSatisfiesMcpSpecPin(directVariant, parsedSpecPin)
      ) {
        return {
          resolvedSlug: directVariant,
          resolvedItemId: directItemId ?? baseItemId,
          mmPin: null,
          specPin: parsedSpecPin,
          unresolvedVariantPin: false,
        };
      }
      if (parsedSpecPin.storageGb !== null) {
        const storageKey =
          parsedSpecPin.storageGb >= 1024 &&
          parsedSpecPin.storageGb % 1024 === 0
            ? `${parsedSpecPin.storageGb / 1024}tb`
            : `${parsedSpecPin.storageGb}gb`;
        const storageResolved = await readers
          .resolveCompareTokenTarget(`${parsedSpecPin.baseSlug}@${storageKey}`)
          .catch(() => ({ variantSlug: null, itemId: null }));
        const storageVariant = safeStringOrNull(
          safeGetOwn(storageResolved, 'variantSlug')
        );
        const storageItemId = safeStringOrNull(
          safeGetOwn(storageResolved, 'itemId')
        );
        if (
          storageVariant &&
          slugMatchesStorageFallbackForSpecPin(
            storageVariant,
            storageKey,
            parsedSpecPin
          )
        ) {
          return {
            resolvedSlug: storageVariant,
            resolvedItemId: storageItemId ?? baseItemId,
            mmPin: null,
            specPin: parsedSpecPin,
            unresolvedVariantPin: false,
          };
        }
      }
      if (parsedSpecPin.mmSize !== null) {
        const mmKey = `${parsedSpecPin.mmSize}mm`;
        const mmResolved = await readers
          .resolveCompareTokenTarget(`${parsedSpecPin.baseSlug}@${mmKey}`)
          .catch(() => ({ variantSlug: null, itemId: null }));
        const mmVariant = safeStringOrNull(
          safeGetOwn(mmResolved, 'variantSlug')
        );
        const mmItemId = safeStringOrNull(safeGetOwn(mmResolved, 'itemId'));
        if (
          mmVariant &&
          slugMatchesStorageFallbackForSpecPin(mmVariant, mmKey, parsedSpecPin)
        ) {
          return {
            resolvedSlug: mmVariant,
            resolvedItemId: mmItemId ?? baseItemId,
            mmPin: null,
            specPin: parsedSpecPin,
            unresolvedVariantPin: false,
          };
        }
      }
      return {
        resolvedSlug:
          baseVariant && !baseVariant.includes('@')
            ? baseVariant
            : parsedSpecPin.baseSlug,
        resolvedItemId: baseItemId ?? directItemId,
        mmPin: null,
        specPin: parsedSpecPin,
        unresolvedVariantPin: false,
      };
    }
    return {
      resolvedSlug: parsedSpecPin.baseSlug,
      resolvedItemId: null,
      mmPin: null,
      specPin: parsedSpecPin,
      unresolvedVariantPin: false,
    };
  }

  if (readers.resolveCompareTokenTarget) {
    const resolved = await readers
      .resolveCompareTokenTarget(rawSlug)
      .catch(() => ({ variantSlug: null, itemId: null }));
    const variantSlug = safeStringOrNull(safeGetOwn(resolved, 'variantSlug'));
    const itemId = safeStringOrNull(safeGetOwn(resolved, 'itemId'));
    if (variantSlug && !variantSlug.includes('@')) {
      return {
        resolvedSlug: variantSlug,
        resolvedItemId: itemId,
        mmPin: null,
        specPin: null,
        unresolvedVariantPin: false,
      };
    }
    if (rawSlug.includes('@')) {
      return {
        resolvedSlug: rawSlug,
        resolvedItemId: itemId,
        mmPin: null,
        specPin: null,
        unresolvedVariantPin: true,
      };
    }
    return {
      resolvedSlug: rawSlug,
      resolvedItemId: itemId,
      mmPin: null,
      specPin: null,
      unresolvedVariantPin: false,
    };
  }

  if (rawSlug.includes('@')) {
    return {
      resolvedSlug: rawSlug,
      resolvedItemId: null,
      mmPin: null,
      specPin: null,
      unresolvedVariantPin: true,
    };
  }

  return {
    resolvedSlug: rawSlug,
    resolvedItemId: null,
    mmPin: null,
    specPin: null,
    unresolvedVariantPin: false,
  };
}

function resolveProductObservedAt(
  product: MasterProduct,
  fallbackIso: string
): {
  observedAt: string;
  freshnessSource: 'product_updated_at' | 'cache_snapshot';
} {
  const fromProduct = resolveValidIsoTimestamp(
    safeGetOwn(product, 'updated_at')
  );
  if (fromProduct) {
    return { observedAt: fromProduct, freshnessSource: 'product_updated_at' };
  }
  return { observedAt: fallbackIso, freshnessSource: 'cache_snapshot' };
}

function resolveOfferCrawlObservedAt(rawOffer: unknown): string | null {
  const record = isPlainRecord(rawOffer) ? rawOffer : null;
  if (!record) return null;
  const newest = resolveNewestFreshnessIso([
    safeGetOwn(record, 'price_observed_at'),
    safeGetOwn(record, 'observed_at'),
    safeGetOwn(record, 'last_crawled_at'),
  ]);
  if (newest !== DATA_FRESHNESS_UNKNOWN) return newest;
  return (
    safeStringOrNull(safeGetOwn(record, 'observed_at')) ??
    safeStringOrNull(safeGetOwn(record, 'price_observed_at')) ??
    safeStringOrNull(safeGetOwn(record, 'last_crawled_at'))
  );
}

function resolveOfferVerificationObservedAt(
  rawOffer: unknown,
  historyPointIso?: string | null
): string | null {
  const record = isPlainRecord(rawOffer) ? rawOffer : null;
  const explicitObservation = resolveNewestFreshnessIso([
    historyPointIso,
    record ? safeGetOwn(record, 'price_observed_at') : undefined,
    record ? safeGetOwn(record, 'observed_at') : undefined,
    record ? safeGetOwn(record, 'last_crawled_at') : undefined,
  ]);
  if (explicitObservation !== DATA_FRESHNESS_UNKNOWN) {
    return explicitObservation;
  }
  const fallbackUpdated = resolveNewestFreshnessIso([
    record ? safeGetOwn(record, 'updated_at') : undefined,
  ]);
  return fallbackUpdated !== DATA_FRESHNESS_UNKNOWN ? fallbackUpdated : null;
}

function partitionMerchantOffers(
  offers: readonly MerchantOffer[],
  nowMs?: number
): {
  safeOffers: MerchantOffer[];
  inStockOffers: MerchantOffer[];
  plausibleInStockOffers: MerchantOffer[];
  excludedUnavailableCount: number;
  excludedBaitCount: number;
  baitOfferIds: Set<string>;
  inStockBaitIds: Set<string>;
} {
  const referenceNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const dense = denseArrayElements<unknown>(offers);
  const safeOffers: MerchantOffer[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const item = dense[i];
    if (isPlainRecord(item)) {
      safeOffers.push(item as unknown as MerchantOffer);
    }
  }
  const inStockOffers: MerchantOffer[] = [];
  for (let i = 0; i < safeOffers.length; i += 1) {
    const o = safeOffers[i]!;
    try {
      const crawlObservedAt = resolveOfferCrawlObservedAt(o);
      if (
        !isOfferCurrent(
          {
            availability: safeGetOwn(
              o,
              'availability'
            ) as MerchantOffer['availability'],
            platform: safeStringOrNull(safeGetOwn(o, 'platform')),
            observed_at: crawlObservedAt,
          },
          referenceNowMs
        ) ||
        isOfferNonNew(o)
      ) {
        continue;
      }
      const price = parseFiniteDecimalInput(safeGetOwn(o, 'price_current'));
      if (Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE) {
        inStockOffers.push(o);
      }
    } catch {
      continue;
    }
  }

  let plausibleInStockOffers: MerchantOffer[];
  try {
    plausibleInStockOffers = plausibleOffers(inStockOffers);
  } catch {
    plausibleInStockOffers = [];
  }

  const plausibleSet = new Set<MerchantOffer>(plausibleInStockOffers);
  const baitOfferIds = new Set<string>();
  const registerOfferId = (target: Set<string>, rawId: string): void => {
    if (!rawId) return;
    target.add(rawId);
    const norm = normalizeOfferId(rawId);
    if (norm) target.add(norm);
  };

  let inStockBaitIds: Set<string>;
  try {
    inStockBaitIds = implausiblyLowOfferIds(inStockOffers);
  } catch {
    inStockBaitIds = new Set<string>();
  }

  for (let i = 0; i < inStockOffers.length; i += 1) {
    const off = inStockOffers[i]!;
    if (!plausibleSet.has(off)) {
      registerOfferId(baitOfferIds, safeStringOrEmpty(safeGetOwn(off, 'id')));
    }
  }
  for (let i = 0; i < safeOffers.length; i += 1) {
    const off = safeOffers[i]!;
    if (isOfferNonNew(off)) {
      registerOfferId(baitOfferIds, safeStringOrEmpty(safeGetOwn(off, 'id')));
      continue;
    }
    const merchant = safeGetOwn(off, 'merchant');
    if (safeBoolean(safeGetOwn(merchant, 'bait_price_warning'))) {
      registerOfferId(baitOfferIds, safeStringOrEmpty(safeGetOwn(off, 'id')));
      continue;
    }
    if (inStockOffers.length > 0) {
      let isImplausiblyLow = false;
      try {
        isImplausiblyLow = isOfferImplausiblyLowAgainstInStock(
          off,
          inStockOffers,
          inStockBaitIds
        );
      } catch {
        isImplausiblyLow = false;
      }
      if (isImplausiblyLow) {
        registerOfferId(baitOfferIds, safeStringOrEmpty(safeGetOwn(off, 'id')));
      }
    }
  }
  if (inStockOffers.length === 0 && safeOffers.length > 0) {
    let plausibleAllSet: Set<MerchantOffer>;
    try {
      plausibleAllSet = new Set(plausibleOffers(safeOffers));
    } catch {
      plausibleAllSet = new Set<MerchantOffer>();
    }
    for (let i = 0; i < safeOffers.length; i += 1) {
      const off = safeOffers[i]!;
      if (!plausibleAllSet.has(off)) {
        registerOfferId(baitOfferIds, safeStringOrEmpty(safeGetOwn(off, 'id')));
      }
    }
  }

  return {
    safeOffers,
    inStockOffers,
    plausibleInStockOffers,
    excludedUnavailableCount: Math.max(
      0,
      safeOffers.length - inStockOffers.length
    ),
    excludedBaitCount: Math.max(
      0,
      inStockOffers.length - plausibleInStockOffers.length
    ),
    baitOfferIds,
    inStockBaitIds,
  };
}

export interface PriceHistoryWindowComputationInput {
  readonly days: 30 | 90;
  readonly snapshotIso: string;
  readonly currency: 'VND' | 'PCT';
  readonly historyPoints: unknown;
  readonly plausibleInStockOffers: readonly MerchantOffer[];
  readonly baitOfferIds?: ReadonlySet<string>;
  readonly allowedScopedOfferIds?: ReadonlySet<string> | null;
  readonly windowTruncated?: boolean;
}

export interface PriceHistoryWindowComputationResult {
  readonly windowDays: 30 | 90;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly windowTruncated: boolean;
  readonly currentLowestPrice: number | null;
  readonly minPrice: number | null;
  readonly medianPrice: number | null;
  readonly maxPrice: number | null;
  readonly currentPricePercentile: number | null;
  readonly priceSignal: PriceHistorySignal;
  readonly storeCount: number;
  readonly platformCount: number;
  readonly activeOfferCount: number;
  readonly historyPointCount: number;
  readonly sampleCount: number;
  readonly minPriceDateIso: string | null;
  readonly latestPriceObservedIso: string | null;
  readonly latestHistoryIso: string | null;
  readonly latestOfferCrawlIso: string | null;
}

export function computePriceHistoryWindowSummary(
  input: PriceHistoryWindowComputationInput
): PriceHistoryWindowComputationResult {
  const days: 30 | 90 = input.days === 90 ? 90 : 30;
  const snapshotMs = parseValidIsoTimestampMs(input.snapshotIso) ?? Date.now();
  const cutoffMs = snapshotMs - days * DAY_MS;
  const windowStartIso = new Date(cutoffMs).toISOString();
  const windowEndIso = new Date(snapshotMs).toISOString();
  const currency = normalizePriceCurrency(input.currency);

  const distinctStores = new Set<string>();
  const distinctPlatforms = new Set<string>();
  const livePrices: number[] = [];
  const liveOriginalPrices: number[] = [];
  const liveOfferEntries: Array<{
    offerId: string;
    normId: string;
    price: number;
  }> = [];

  let latestOfferCrawlIso: string | null = null;
  const offers = denseArrayElements<MerchantOffer>(
    input.plausibleInStockOffers
  );
  for (let i = 0; i < offers.length; i += 1) {
    const off = offers[i];
    if (!isPlainRecord(off)) continue;
    const offCur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency')) ?? currency
    );
    const sanitizedPrice = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_current')),
      offCur
    );
    const validPrice =
      Number.isFinite(sanitizedPrice) &&
      sanitizedPrice > 0 &&
      sanitizedPrice <= MAX_VALID_VND_PRICE
        ? normalizeFiniteNumber(sanitizedPrice)
        : null;
    if (validPrice === null) continue;

    livePrices.push(validPrice);
    const sanitizedOriginal = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_original')),
      offCur
    );
    if (
      Number.isFinite(sanitizedOriginal) &&
      sanitizedOriginal > validPrice &&
      sanitizedOriginal <= MAX_VALID_VND_PRICE
    ) {
      liveOriginalPrices.push(normalizeFiniteNumber(sanitizedOriginal));
    }
    const offerId = safeStringOrEmpty(safeGetOwn(off, 'id'));
    const normId = normalizeOfferId(offerId);
    liveOfferEntries.push({ offerId, normId, price: validPrice });

    const merchant = safeGetOwn(off, 'merchant');
    const platformRaw =
      safeStringOrEmpty(safeGetOwn(merchant, 'platform')) ||
      safeStringOrEmpty(safeGetOwn(off, 'platform'));
    const platformKey = sanitizePublicText(platformRaw, 32).toLowerCase();
    if (platformKey) {
      distinctPlatforms.add(platformKey);
    }
    const merchantId = sanitizePublicText(
      safeGetOwn(merchant, 'id'),
      128
    ).toLowerCase();
    const merchantName = sanitizePublicText(
      safeGetOwn(merchant, 'name'),
      160
    ).toLowerCase();
    const storeKey =
      merchantId ||
      (platformKey && merchantName ? `${platformKey}:${merchantName}` : '') ||
      offerId ||
      `offer_${i}`;
    distinctStores.add(storeKey);

    const crawlIso = resolveOfferVerificationObservedAt(off, null);
    if (crawlIso && (!latestOfferCrawlIso || crawlIso > latestOfferCrawlIso)) {
      latestOfferCrawlIso = crawlIso;
    }
  }

  const currentLowestPrice = safeMinNumber(livePrices);

  const rawPoints = denseArrayElements<unknown>(input.historyPoints, 500_000);
  const parsedCandidateEntries: Array<{
    recordedIso: string;
    recordedMs: number;
    price: number;
    rawOfferId: string;
    normOfferId: string;
    inWindow: boolean;
  }> = [];

  for (let i = 0; i < rawPoints.length; i += 1) {
    const pt = rawPoints[i];
    if (!isPlainRecord(pt)) continue;
    const ptSource = safeGetOwn(pt, 'source');
    const ptPlatform = safeGetOwn(pt, 'platform');
    const ptId = safeGetOwn(pt, 'id');
    if (
      ptSource === 'live_listing' ||
      ptPlatform === 'live_listing' ||
      (typeof ptId === 'number' && ptId < 0)
    ) {
      continue;
    }
    const rawOfferId =
      safeStringOrEmpty(safeGetOwn(pt, 'product_id')) ||
      safeStringOrEmpty(safeGetOwn(pt, 'offer_id'));
    const normOfferId = normalizeOfferId(rawOfferId);
    if (
      input.baitOfferIds &&
      ((rawOfferId && input.baitOfferIds.has(rawOfferId)) ||
        (normOfferId && input.baitOfferIds.has(normOfferId)))
    ) {
      continue;
    }
    if (input.allowedScopedOfferIds) {
      const matchesAllowed =
        (rawOfferId && input.allowedScopedOfferIds.has(rawOfferId)) ||
        (normOfferId && input.allowedScopedOfferIds.has(normOfferId));
      if (!matchesAllowed) continue;
    }

    const recordedIso = resolveValidIsoTimestamp(safeGetOwn(pt, 'recorded_at'));
    if (!recordedIso) continue;
    const recordedMs = parseValidIsoTimestampMs(recordedIso);
    if (recordedMs === null) continue;

    const ptCurrency = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(pt, 'currency')) ?? currency
    );
    const ptPrice = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(pt, 'price')),
      ptCurrency
    );
    if (
      !Number.isFinite(ptPrice) ||
      ptPrice <= 0 ||
      ptPrice > MAX_VALID_VND_PRICE
    ) {
      continue;
    }
    const cleanPrice = normalizeFiniteNumber(ptPrice);
    parsedCandidateEntries.push({
      recordedIso,
      recordedMs,
      price: cleanPrice,
      rawOfferId,
      normOfferId,
      inWindow: recordedMs >= cutoffMs && recordedMs <= snapshotMs,
    });
  }

  const historyBounds = resolvePriceHistoryPlausibilityBounds({
    anchorPrices: livePrices,
    fallbackPrices: parsedCandidateEntries.map((entry) => entry.price),
    maxReferencePrices: liveOriginalPrices,
  });

  const parsedWindowEntries: Array<{
    recordedIso: string;
    recordedMs: number;
    price: number;
    rawOfferId: string;
    normOfferId: string;
  }> = [];
  let latestHistoryIso: string | null = null;
  for (let i = 0; i < parsedCandidateEntries.length; i += 1) {
    const entry = parsedCandidateEntries[i]!;
    if (!isPlausibleHistoryPrice(entry.price, historyBounds)) {
      continue;
    }
    if (!latestHistoryIso || entry.recordedIso > latestHistoryIso) {
      latestHistoryIso = entry.recordedIso;
    }
    if (entry.inWindow) {
      parsedWindowEntries.push({
        recordedIso: entry.recordedIso,
        recordedMs: entry.recordedMs,
        price: entry.price,
        rawOfferId: entry.rawOfferId,
        normOfferId: entry.normOfferId,
      });
    }
  }

  let windowTruncated = Boolean(input.windowTruncated);
  let activeWindowEntries = parsedWindowEntries;
  if (parsedWindowEntries.length > MAX_COMPUTE_WINDOW_SAMPLES) {
    windowTruncated = true;
    activeWindowEntries = [...parsedWindowEntries]
      .sort((a, b) => a.recordedMs - b.recordedMs)
      .slice(-MAX_COMPUTE_WINDOW_SAMPLES);
  }

  const windowHistoryPrices: number[] = [];
  const latestWindowPointByOffer = new Map<
    string,
    { recordedMs: number; price: number }
  >();
  for (let i = 0; i < activeWindowEntries.length; i += 1) {
    const entry = activeWindowEntries[i]!;
    windowHistoryPrices.push(entry.price);
    const trackLatest = (key: string): void => {
      if (!key) return;
      const prev = latestWindowPointByOffer.get(key);
      if (!prev || entry.recordedMs >= prev.recordedMs) {
        latestWindowPointByOffer.set(key, {
          recordedMs: entry.recordedMs,
          price: entry.price,
        });
      }
    };
    trackLatest(entry.rawOfferId);
    if (entry.normOfferId && entry.normOfferId !== entry.rawOfferId) {
      trackLatest(entry.normOfferId);
    }
  }

  // Combine recorded window history points with each current plausible offer price
  // (when not already equal to that offer's latest recorded window point, matching
  // `getMasterProductPriceHistory` in `rate-api.ts`) so the window band always
  // bounds `currentLowestPrice`.
  const windowSamples = [...windowHistoryPrices];
  for (let i = 0; i < liveOfferEntries.length; i += 1) {
    const entry = liveOfferEntries[i]!;
    const latestForOffer =
      (entry.offerId
        ? latestWindowPointByOffer.get(entry.offerId)
        : undefined) ??
      (entry.normId ? latestWindowPointByOffer.get(entry.normId) : undefined);
    if (!latestForOffer || latestForOffer.price !== entry.price) {
      windowSamples.push(entry.price);
    }
  }

  const minPrice = safeMinNumber(windowSamples);
  const maxPrice = safeMaxNumber(windowSamples);
  const medianPrice = computeMedianPrice(windowSamples, currency);
  let minPriceDateIso: string | null = null;
  if (minPrice !== null) {
    for (let i = 0; i < activeWindowEntries.length; i += 1) {
      const entry = activeWindowEntries[i]!;
      if (
        entry.price === minPrice &&
        (minPriceDateIso === null || entry.recordedIso < minPriceDateIso)
      ) {
        minPriceDateIso = entry.recordedIso;
      }
    }
  }

  let currentPricePercentile: number | null = null;
  let priceSignal: PriceHistorySignal = 'insufficient_data';

  if (
    !windowTruncated &&
    currentLowestPrice !== null &&
    windowHistoryPrices.length >= 1 &&
    windowSamples.length >= 2 &&
    minPrice !== null &&
    maxPrice !== null &&
    medianPrice !== null
  ) {
    if (minPrice === maxPrice) {
      currentPricePercentile = 50;
      priceSignal = 'typical';
    } else {
      if (currentLowestPrice <= minPrice) {
        currentPricePercentile = 0;
      } else if (currentLowestPrice >= maxPrice) {
        currentPricePercentile = 100;
      } else {
        let belowCount = 0;
        let equalCount = 0;
        for (let i = 0; i < windowSamples.length; i += 1) {
          const sample = windowSamples[i]!;
          if (sample < currentLowestPrice) {
            belowCount += 1;
          } else if (sample === currentLowestPrice) {
            equalCount += 1;
          }
        }
        const rawPct =
          ((belowCount + 0.5 * equalCount) / windowSamples.length) * 100;
        currentPricePercentile = normalizeFiniteNumber(
          Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10))
        );
      }

      if (currentLowestPrice <= minPrice) {
        priceSignal = days === 90 ? '90d_floor' : '30d_floor';
      } else if (
        currentLowestPrice < medianPrice &&
        (currentPricePercentile <= 25 || currentLowestPrice <= minPrice * 1.03)
      ) {
        priceSignal = 'near_floor';
      } else if (
        currentLowestPrice > medianPrice &&
        (currentPricePercentile >= 75 ||
          currentLowestPrice >= medianPrice * 1.05)
      ) {
        priceSignal = 'elevated';
      } else {
        priceSignal = 'typical';
      }
    }
  }

  const newestPriceRaw = resolveNewestFreshnessIso([
    latestHistoryIso,
    latestOfferCrawlIso,
  ]);
  const latestPriceObservedIso =
    newestPriceRaw !== DATA_FRESHNESS_UNKNOWN ? newestPriceRaw : null;

  return {
    windowDays: days,
    windowStartIso,
    windowEndIso,
    windowTruncated,
    currentLowestPrice,
    minPrice,
    medianPrice,
    maxPrice,
    currentPricePercentile,
    priceSignal,
    storeCount: distinctStores.size,
    platformCount: distinctPlatforms.size,
    activeOfferCount: liveOfferEntries.length,
    historyPointCount: windowHistoryPrices.length,
    sampleCount: windowSamples.length,
    minPriceDateIso,
    latestPriceObservedIso,
    latestHistoryIso,
    latestOfferCrawlIso,
  };
}

function buildPublicProductHeader(
  product: MasterProduct,
  category: CanonicalCategorySlug,
  locale: SupportedRateLocale,
  productCitationUrl: string,
  activePin?: string | null
): Record<string, unknown> {
  const buyerRating5 = resolveFiveStarDisplayValue(
    productRatingScore5(product)
  );
  const expertRating5 = resolveFiveStarDisplayValue(
    resolveCompareExpertRating5Shown(product)
  );
  const expertScoreOrigin = readExpertScoreOrigin(product);
  const baseSlug = sanitizePublicText(safeGetOwn(product, 'slug'), 120);
  const emittedSlug =
    activePin && baseSlug && !baseSlug.includes('@')
      ? sanitizePublicText(`${baseSlug}@${activePin}`, 185)
      : baseSlug;

  return {
    slug: emittedSlug,
    name: sanitizePublicText(safeGetOwn(product, 'name'), 240),
    display_name: sanitizeMcpDisplayName(product, locale, category),
    brand: sanitizePublicText(safeGetOwn(product, 'brand'), 80),
    category,
    buyer_rating_5: buyerRating5,
    buyer_rating_display: formatStars5Badge(buyerRating5),
    expert_rating_5: expertRating5,
    expert_rating_display: formatStars5Badge(expertRating5),
    expert_score_origin: expertScoreOrigin,
    ...(expertScoreOrigin === 'automated_benchmark'
      ? {
          expert_methodology_url: AUTOMATED_BENCHMARK_METHODOLOGY_URL,
        }
      : {}),
    authentic_review_count: toSafeNonNegativeInt(
      safeGetOwn(product, 'authentic_review_count'),
      0
    ),
    canonical_citation_url: productCitationUrl,
  };
}

const PRICE_HISTORY_IN_CHUNK_SIZE = 150;
const MAX_PRICE_HISTORY_OFFER_CHUNKS = 4;
const MAX_PRICE_HISTORY_WINDOW_ROWS = 5_000;
const MAX_PRICE_HISTORY_WINDOW_OFFERS = 1_000;
const MAX_COMPUTE_WINDOW_SAMPLES = 20_000;
const LEGACY_PRICE_HISTORY_ROW_CAP = 1_000;
const PRICE_HISTORY_WINDOW_CACHE_BUCKET_MS = 300_000;
const PRICE_HISTORY_WINDOW_CACHE_TTL_MS = 300_000;
const MAX_PRICE_HISTORY_WINDOW_MEMORY_CACHE_ENTRIES = 256;
const PRICE_HISTORY_ANOMALY_LOW_RATIO = IMPLAUSIBLY_LOW_RATIO;
const PRICE_HISTORY_ANOMALY_HIGH_MULTIPLIER = 4.5;
const PRICE_HISTORY_ORIGINAL_REF_MAX_MULTIPLIER = 6;
const PRICE_HISTORY_ORIGINAL_REF_HEADROOM = 1.1;
const MIN_HISTORY_SAMPLES_FOR_SELF_ANCHOR = MIN_OFFERS_FOR_OUTLIER;
const PRICE_HISTORY_EXTREME_CANDIDATE_LIMIT = 10;
const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;

export interface PriceHistoryPlausibilityBounds {
  readonly minPlausible: number | null;
  readonly maxPlausible: number | null;
}

function extractValidHistoryPrices(
  rawPrices: readonly number[] | undefined
): number[] {
  if (!safeIsArray(rawPrices)) return [];
  const valid: number[] = [];
  for (
    let i = 0;
    i < rawPrices.length && i < MAX_COMPUTE_WINDOW_SAMPLES;
    i += 1
  ) {
    const val = rawPrices[i];
    if (
      typeof val === 'number' &&
      Number.isFinite(val) &&
      val > 0 &&
      val <= MAX_VALID_VND_PRICE
    ) {
      valid.push(normalizeFiniteNumber(val));
    }
  }
  return valid;
}

/**
 * Derives conservative `[minPlausible, maxPlausible]` bounds for historical
 * `price_history` observations so single crawl-spike outliers (for example a
 * corrupted 100k VND floor tick or a 10x-50x parsing spike) cannot corrupt
 * `lowest_ever_price`, `highest_ever_price`, or window percentiles.
 *
 * - Anchors on live plausible in-stock offer prices when available (`>= 1`).
 * - Falls back to self-anchoring on history points only when at least
 *   `MIN_HISTORY_SAMPLES_FOR_SELF_ANCHOR` (3) valid points exist, leaving
 *   sparse 1-2 point histories untouched.
 * - Uses `0.4x` lower median (matching `IMPLAUSIBLY_LOW_RATIO`) and `4.5x`
 *   upper median (expanded by plausible `price_original` list prices up to 6x
 *   median) so legitimate 40-50% promos and steep clearance launch MSRPs stay
 *   intact while extreme crawl spikes are excluded.
 */
export function resolvePriceHistoryPlausibilityBounds(params: {
  readonly anchorPrices?: readonly number[];
  readonly fallbackPrices?: readonly number[];
  readonly maxReferencePrices?: readonly number[];
}): PriceHistoryPlausibilityBounds {
  const validAnchors = extractValidHistoryPrices(params.anchorPrices);
  const reference =
    validAnchors.length > 0
      ? validAnchors
      : (() => {
          const validFallback = extractValidHistoryPrices(
            params.fallbackPrices
          );
          return validFallback.length >= MIN_HISTORY_SAMPLES_FOR_SELF_ANCHOR
            ? validFallback
            : [];
        })();

  if (reference.length === 0) {
    return { minPlausible: null, maxPlausible: null };
  }

  const sorted = [...reference].sort((a, b) => a - b);
  const lowerMedian = sorted[Math.floor((sorted.length - 1) / 2)]!;
  const upperMedian = sorted[Math.floor(sorted.length / 2)]!;
  const minPlausible = normalizeFiniteNumber(
    lowerMedian * PRICE_HISTORY_ANOMALY_LOW_RATIO
  );
  let upperCap = upperMedian * PRICE_HISTORY_ANOMALY_HIGH_MULTIPLIER;
  const maxRefCap = upperMedian * PRICE_HISTORY_ORIGINAL_REF_MAX_MULTIPLIER;
  const validMaxRefs = extractValidHistoryPrices(params.maxReferencePrices);
  for (let i = 0; i < validMaxRefs.length; i += 1) {
    const refPrice = validMaxRefs[i]!;
    if (refPrice > upperMedian && refPrice <= maxRefCap) {
      upperCap = Math.max(
        upperCap,
        refPrice * PRICE_HISTORY_ORIGINAL_REF_HEADROOM
      );
    }
  }
  const maxPlausible = normalizeFiniteNumber(
    Math.min(MAX_VALID_VND_PRICE, upperCap)
  );
  return {
    minPlausible:
      Number.isFinite(minPlausible) && minPlausible > 0 ? minPlausible : null,
    maxPlausible:
      Number.isFinite(maxPlausible) && maxPlausible > 0 ? maxPlausible : null,
  };
}

function buildSqlExtremePriceBounds(
  bounds: PriceHistoryPlausibilityBounds,
  singleCurrency: string | null
): { readonly minExclusive: number; readonly maxInclusive: number } {
  const minExclusive =
    bounds.minPlausible !== null
      ? singleCurrency === 'VND'
        ? Math.max(0, Math.floor(bounds.minPlausible) - 1)
        : Math.max(0, Number((bounds.minPlausible - 0.01).toFixed(2)))
      : 0;
  const maxInclusive =
    bounds.maxPlausible !== null
      ? singleCurrency === 'VND'
        ? Math.min(MAX_VALID_VND_PRICE, Math.ceil(bounds.maxPlausible))
        : Math.min(
            MAX_VALID_VND_PRICE,
            Number((bounds.maxPlausible + 0.01).toFixed(2))
          )
      : MAX_VALID_VND_PRICE;
  return { minExclusive, maxInclusive };
}

export function isPlausibleHistoryPrice(
  price: number,
  bounds: PriceHistoryPlausibilityBounds
): boolean {
  if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) {
    return false;
  }
  if (bounds.minPlausible !== null && price < bounds.minPlausible) {
    return false;
  }
  if (bounds.maxPlausible !== null && price > bounds.maxPlausible) {
    return false;
  }
  return true;
}

interface RawPriceHistoryWindowRow {
  id: number | string;
  product_id: string;
  price: number | string | null;
  price_original: number | string | null;
  recorded_at: string;
  source: string | null;
}

const EMPTY_PRICE_HISTORY_WINDOW_SUMMARY: MasterProductPriceHistoryWindowResult =
  {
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

/**
 * Adapts a legacy `getCachedMasterProductPriceHistory` result (which caps at
 * the newest 1,000 rows without a date range) to `[windowStartIso, windowEndIso]`
 * and flags `windowTruncated: true` whenever the 1,000-row ceiling may have
 * cut off earlier observations inside the requested window.
 */
export function adaptLegacyPriceHistoryToWindow(
  rawLegacy: unknown,
  windowStartIso: string,
  windowEndIso: string
): MasterProductPriceHistoryWindowResult {
  if (!isPlainRecord(rawLegacy)) {
    return EMPTY_PRICE_HISTORY_WINDOW_SUMMARY;
  }
  const base = rawLegacy as unknown as MasterProductPriceHistorySummary;
  const startMs = parseValidIsoTimestampMs(windowStartIso);
  const endMs = parseValidIsoTimestampMs(windowEndIso);
  const rawPoints = denseArrayElements<PriceHistoryPoint>(
    safeGetOwn(rawLegacy, 'points'),
    500_000
  );
  let earliestMs: number | null = null;
  const boundedPoints: PriceHistoryPoint[] = [];
  for (let i = 0; i < rawPoints.length; i += 1) {
    const pt = rawPoints[i];
    if (!isPlainRecord(pt)) continue;
    const recordedIso = resolveValidIsoTimestamp(safeGetOwn(pt, 'recorded_at'));
    const recordedMs = parseValidIsoTimestampMs(recordedIso);
    if (recordedMs === null) continue;
    if (earliestMs === null || recordedMs < earliestMs) {
      earliestMs = recordedMs;
    }
    if (
      (startMs === null || recordedMs >= startMs) &&
      (endMs === null || recordedMs <= endMs)
    ) {
      boundedPoints.push(pt);
    }
  }
  const legacyHitCapInsideWindow =
    rawPoints.length >= LEGACY_PRICE_HISTORY_ROW_CAP &&
    startMs !== null &&
    (earliestMs === null || earliestMs > startMs);
  const explicitTruncated = safeBoolean(
    safeGetOwn(rawLegacy, 'windowTruncated')
  );
  return {
    ...base,
    points: boundedPoints,
    windowTruncated: explicitTruncated || legacyHitCapInsideWindow,
  };
}

function sanitizeWindowEntityId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return SAFE_ENTITY_ID_RE.test(trimmed) ? trimmed : '';
}

function resolveOfferMerchantName(off: MerchantOffer): string {
  const merchant = safeGetOwn(off, 'merchant');
  if (isPlainRecord(merchant)) {
    const nested = sanitizePublicText(safeGetOwn(merchant, 'name'), 160);
    if (nested) return nested;
  }
  return (
    sanitizePublicText(safeGetOwn(off, 'merchant_name'), 160) ||
    sanitizePublicText(safeGetOwn(off, 'platform'), 64) ||
    'Unknown'
  );
}

function resolveOfferMerchantOfficial(off: MerchantOffer): boolean {
  const merchant = safeGetOwn(off, 'merchant');
  if (isPlainRecord(merchant)) {
    return safeBoolean(safeGetOwn(merchant, 'is_official'));
  }
  return safeBoolean(safeGetOwn(off, 'merchant_is_official'));
}

/**
 * Date-bounded, PostgREST-paginated reader for `rate.price_history` over
 * `[windowStartIso, windowEndIso]`. Unlike the 1,000-row UI chart reader
 * (`getMasterProductPriceHistory`), this pages through all observations in the
 * requested 30-day or 90-day window via `fetchAllRows` so products with >1,000
 * window rows never silently truncate earlier observations.
 */
export async function queryMasterProductPriceHistoryWindow(
  masterProductId: string,
  existingOffers?: MerchantOffer[],
  windowStartIso?: string,
  windowEndIso?: string,
  clientOverride?: Pick<RateSchemaClient, 'from'>,
  maxWindowRowsOverride?: number
): Promise<MasterProductPriceHistoryWindowResult> {
  const cleanMasterId = sanitizeWindowEntityId(masterProductId);
  const rawOffers = safeIsArray(existingOffers)
    ? denseArrayElements<MerchantOffer>(existingOffers)
    : cleanMasterId
      ? await getMasterProductOffers(cleanMasterId)
      : [];

  const safeEndMs = parseValidIsoTimestampMs(windowEndIso) ?? Date.now();

  const {
    safeOffers,
    inStockOffers,
    plausibleInStockOffers,
    baitOfferIds,
    inStockBaitIds,
  } = partitionMerchantOffers(rawOffers, safeEndMs);

  const nonBaitOffers =
    inStockOffers.length > 0
      ? safeOffers.filter((off) => {
          const id = safeStringOrEmpty(safeGetOwn(off, 'id'));
          const normId = id ? normalizeOfferId(id) : '';
          if (baitOfferIds.has(id) || (normId && baitOfferIds.has(normId))) {
            return false;
          }
          try {
            return !isOfferImplausiblyLowAgainstInStock(
              off,
              inStockOffers,
              inStockBaitIds
            );
          } catch {
            return false;
          }
        })
      : plausibleOffers(safeOffers).filter((off) => {
          const id = safeStringOrEmpty(safeGetOwn(off, 'id'));
          const normId = id ? normalizeOfferId(id) : '';
          return (
            !baitOfferIds.has(id) && (!normId || !baitOfferIds.has(normId))
          );
        });

  if (nonBaitOffers.length === 0) {
    return EMPTY_PRICE_HISTORY_WINDOW_SUMMARY;
  }

  const plausibleIds = new Set<string>();
  for (let i = 0; i < plausibleInStockOffers.length; i += 1) {
    const rawId = safeStringOrEmpty(
      safeGetOwn(plausibleInStockOffers[i], 'id')
    );
    if (!rawId) continue;
    plausibleIds.add(rawId);
    const norm = normalizeOfferId(rawId);
    if (norm) plausibleIds.add(norm);
  }

  // Prioritize active in-stock plausible offers first so chunk 0 always covers
  // live buyable listings before historical/out-of-stock offer IDs.
  const orderedOffers = [...nonBaitOffers].sort((a, b) => {
    const idA = safeStringOrEmpty(safeGetOwn(a, 'id'));
    const idB = safeStringOrEmpty(safeGetOwn(b, 'id'));
    const activeA =
      plausibleIds.has(idA) ||
      (Boolean(idA) && plausibleIds.has(normalizeOfferId(idA)));
    const activeB =
      plausibleIds.has(idB) ||
      (Boolean(idB) && plausibleIds.has(normalizeOfferId(idB)));
    if (activeA === activeB) return 0;
    return activeA ? -1 : 1;
  });

  const offerMap = new Map<string, MerchantOffer>();
  const productIdSet = new Set<string>();
  for (let i = 0; i < orderedOffers.length; i += 1) {
    const off = orderedOffers[i]!;
    const rawId = safeStringOrEmpty(safeGetOwn(off, 'id'));
    if (!rawId) continue;
    offerMap.set(rawId, off);
    const canonicalId = normalizeOfferId(rawId);
    if (canonicalId && !offerMap.has(canonicalId)) {
      offerMap.set(canonicalId, off);
    }
    const queryId = canonicalId || sanitizeWindowEntityId(rawId);
    if (queryId) {
      productIdSet.add(queryId);
    }
  }

  const productIds = Array.from(productIdSet);
  if (productIds.length === 0) {
    return EMPTY_PRICE_HISTORY_WINDOW_SUMMARY;
  }

  const safeStartMs =
    parseValidIsoTimestampMs(windowStartIso) ?? safeEndMs - 30 * DAY_MS;
  const boundedStartIso = new Date(
    Math.min(safeStartMs, safeEndMs)
  ).toISOString();
  const boundedEndIso = new Date(safeEndMs).toISOString();

  const supabase = clientOverride ?? getRateClient();
  const allChunks: string[][] = [];
  for (
    let offset = 0;
    offset < productIds.length;
    offset += PRICE_HISTORY_IN_CHUNK_SIZE
  ) {
    allChunks.push(
      productIds.slice(offset, offset + PRICE_HISTORY_IN_CHUNK_SIZE)
    );
  }

  const maxRowsCap =
    typeof maxWindowRowsOverride === 'number' &&
    Number.isFinite(maxWindowRowsOverride) &&
    maxWindowRowsOverride >= 1
      ? Math.min(
          MAX_PRICE_HISTORY_WINDOW_ROWS,
          Math.floor(maxWindowRowsOverride)
        )
      : MAX_PRICE_HISTORY_WINDOW_ROWS;
  let windowTruncated = allChunks.length > MAX_PRICE_HISTORY_OFFER_CHUNKS;
  const activeChunks = allChunks.slice(0, MAX_PRICE_HISTORY_OFFER_CHUNKS);

  // Anchor SQL/JS plausibility ONLY on live plausible in-stock offers so a
  // stale or out-of-stock listing with a corrupted price_current can never
  // invert the filter. When no live in-stock offer exists, self-anchor from
  // the window history first and then run bounded extreme queries (2-phase).
  const offerAnchorPrices: number[] = [];
  const offerOriginalPrices: number[] = [];
  const offerAnchorCurrencies = new Set<string>();
  for (let i = 0; i < plausibleInStockOffers.length; i += 1) {
    const off = plausibleInStockOffers[i]!;
    const offerCur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency'))
    );
    const price = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_current')),
      offerCur
    );
    if (Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE) {
      const cleanPrice = normalizeFiniteNumber(price);
      offerAnchorPrices.push(cleanPrice);
      offerAnchorCurrencies.add(offerCur);
      const rawOrig = sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(safeGetOwn(off, 'price_original')),
        offerCur
      );
      if (
        Number.isFinite(rawOrig) &&
        rawOrig > cleanPrice &&
        rawOrig <= MAX_VALID_VND_PRICE
      ) {
        offerOriginalPrices.push(normalizeFiniteNumber(rawOrig));
      }
    }
  }
  const singleAnchorCurrency =
    offerAnchorCurrencies.size === 1
      ? Array.from(offerAnchorCurrencies)[0]!
      : null;
  const offerPlausibilityBounds =
    singleAnchorCurrency !== null
      ? resolvePriceHistoryPlausibilityBounds({
          anchorPrices: offerAnchorPrices,
          maxReferencePrices: offerOriginalPrices,
        })
      : { minPlausible: null, maxPlausible: null };
  const hasOfferPlausibilityBounds =
    offerPlausibilityBounds.minPlausible !== null ||
    offerPlausibilityBounds.maxPlausible !== null;

  const assertValidPriceHistoryEnvelope = (
    rawRes: unknown,
    label: string,
    options?: { readonly allowPgrst103?: boolean }
  ): {
    readonly data: unknown;
    readonly count: number | null;
    readonly endOfRange: boolean;
  } => {
    if (!isPlainRecord(rawRes)) {
      throw new RateDataUnavailableError(label, {
        message: 'Malformed database response envelope',
      });
    }
    const errorProp = safeReadOwnEnvelopeProp(rawRes, 'error');
    const dataProp = safeReadOwnEnvelopeProp(rawRes, 'data');
    const countProp = safeReadOwnEnvelopeProp(rawRes, 'count');
    const statusState = readOwnHttpStatusState(rawRes);
    if (!errorProp.ok || !dataProp.ok || !countProp.ok) {
      throw new RateDataUnavailableError(label, {
        message: 'Unreadable database response envelope',
      });
    }
    if (!dataProp.present && !errorProp.present) {
      throw new RateDataUnavailableError(label, {
        message: 'Empty database response envelope',
      });
    }
    const rawError = errorProp.present ? errorProp.value : null;
    const hasExplicitError = rawError !== null && rawError !== undefined;

    if (!statusState.ok) {
      if (hasExplicitError && isRateDataUnavailableError(rawError)) {
        throw rawError;
      }
      throw new RateDataUnavailableError(label, {
        message:
          statusState.raw === 0
            ? 'HTTP 0'
            : 'Invalid database response HTTP status',
      });
    }

    const status = statusState.status;
    if (hasExplicitError) {
      if (isRateDataUnavailableError(rawError)) {
        throw rawError;
      }
      const errStatusState = readOwnHttpStatusState(rawError);
      const canTreatAsPgrst103EndOfRange =
        Boolean(options?.allowPgrst103) &&
        errStatusState.ok &&
        isAllowedPgrst103HttpStatus(status) &&
        isAllowedPgrst103HttpStatus(errStatusState.status);
      const errCodeProp = safeReadOwnEnvelopeProp(rawError, 'code');
      const errCode =
        errCodeProp.ok && typeof errCodeProp.value === 'string'
          ? errCodeProp.value.trim().toUpperCase()
          : '';
      if (canTreatAsPgrst103EndOfRange && errCode === 'PGRST103') {
        return { data: [], count: null, endOfRange: true };
      }
      const errMsgProp = safeReadOwnEnvelopeProp(rawError, 'message');
      let errMsg: unknown = errMsgProp.ok ? errMsgProp.value : null;
      if (typeof errMsg !== 'string' && isErrorInstance(rawError)) {
        try {
          errMsg = rawError.message;
        } catch {
          errMsg = null;
        }
      }
      throw new RateDataUnavailableError(label, {
        message:
          typeof errMsg === 'string' && errMsg.trim()
            ? errMsg
            : `${label} failed`,
      });
    }

    if (isErrorlessEnvelopeHttpFailureStatus(status)) {
      throw new RateDataUnavailableError(label, {
        message: `HTTP ${status}`,
      });
    }
    if (!dataProp.present || !safeIsArray(dataProp.value)) {
      throw new RateDataUnavailableError(label, {
        message: 'Malformed database response data',
      });
    }
    const rawCount = countProp.present ? countProp.value : undefined;
    const count =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : null;
    return {
      data: dataProp.value,
      count,
      endOfRange: false,
    };
  };

  const queryExtremeForChunk = async (
    chunk: readonly string[],
    ascending: boolean,
    sqlBounds: { readonly minExclusive: number; readonly maxInclusive: number }
  ): Promise<RawPriceHistoryWindowRow[]> => {
    const rawExtremeRes = await supabase
      .from('price_history')
      .select('id, product_id, price, price_original, recorded_at, source')
      .in('product_id', [...chunk])
      .gt('price', sqlBounds.minExclusive)
      .lte('price', sqlBounds.maxInclusive)
      .order('price', { ascending })
      .order('recorded_at', { ascending: true })
      .limit(PRICE_HISTORY_EXTREME_CANDIDATE_LIMIT);
    const { data } = assertValidPriceHistoryEnvelope(
      rawExtremeRes,
      'price history extremes query'
    );
    return denseArrayElements<RawPriceHistoryWindowRow>(data);
  };

  // Enforce `maxRowsCap` globally across all offer chunks sequentially so a
  // product with >150 offers never multiplies row reads across concurrent chunks.
  const fetchBoundedWindowAcrossChunks = async (): Promise<
    RawPriceHistoryWindowRow[][]
  > => {
    const lists: RawPriceHistoryWindowRow[][] = [];
    let remainingGlobalRows = maxRowsCap;
    for (let c = 0; c < activeChunks.length; c += 1) {
      const chunk = activeChunks[c]!;
      if (remainingGlobalRows <= 0) {
        if (windowTruncated) {
          break;
        }
        const peekRes = await supabase
          .from('price_history')
          .select('id, product_id, price, price_original, recorded_at, source')
          .in('product_id', chunk)
          .gte('recorded_at', boundedStartIso)
          .lte('recorded_at', boundedEndIso)
          .gt('price', 0)
          .lte('price', MAX_VALID_VND_PRICE)
          .order('recorded_at', { ascending: false })
          .order('id', { ascending: false })
          .range(0, 0);
        const { data: peekData } = assertValidPriceHistoryEnvelope(
          peekRes,
          'mcp price history window peek'
        );
        const peekRows =
          denseArrayElements<unknown>(peekData).filter(isPlainRecord);
        if (peekRows.length > 0) {
          windowTruncated = true;
          break;
        }
        continue;
      }

      const chunkCap = remainingGlobalRows;
      let chunkExactCount: number | null = null;
      const chunkRows = await fetchAllRows<RawPriceHistoryWindowRow>(
        'mcp price history window',
        async (from, to) => {
          if (from >= chunkCap) {
            if (chunkExactCount !== null) {
              if (chunkExactCount > chunkCap) {
                windowTruncated = true;
              }
              return { data: [], error: null };
            }
            const overflowRes = await supabase
              .from('price_history')
              .select(
                'id, product_id, price, price_original, recorded_at, source'
              )
              .in('product_id', chunk)
              .gte('recorded_at', boundedStartIso)
              .lte('recorded_at', boundedEndIso)
              .gt('price', 0)
              .lte('price', MAX_VALID_VND_PRICE)
              .order('recorded_at', { ascending: false })
              .order('id', { ascending: false })
              .range(chunkCap, chunkCap);
            const { data: overflowData, endOfRange: overflowEnded } =
              assertValidPriceHistoryEnvelope(
                overflowRes,
                'mcp price history window overflow',
                { allowPgrst103: true }
              );
            if (
              !overflowEnded &&
              denseArrayElements<unknown>(overflowData).filter(isPlainRecord)
                .length > 0
            ) {
              windowTruncated = true;
            }
            return { data: [], error: null };
          }
          const cappedTo = Math.min(to, chunkCap - 1);
          // Order descending so that if a window ever exceeds `maxRowsCap`,
          // the newest observations (latestHistoryIso & latestWindowPointByOffer)
          // are always retained rather than dropped.
          const pageRes = await supabase
            .from('price_history')
            .select(
              'id, product_id, price, price_original, recorded_at, source',
              { count: 'exact' }
            )
            .in('product_id', chunk)
            .gte('recorded_at', boundedStartIso)
            .lte('recorded_at', boundedEndIso)
            .gt('price', 0)
            .lte('price', MAX_VALID_VND_PRICE)
            .order('recorded_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, cappedTo);
          const {
            data: pageData,
            count: pageCount,
            endOfRange: pageEnded,
          } = assertValidPriceHistoryEnvelope(
            pageRes,
            'mcp price history window',
            { allowPgrst103: from > 0 }
          );
          if (pageEnded) {
            return { data: [], error: null };
          }
          if (pageCount !== null) {
            chunkExactCount = pageCount;
            if (pageCount > chunkCap) {
              windowTruncated = true;
            }
          }
          return {
            data: denseArrayElements<RawPriceHistoryWindowRow>(pageData),
            error: null,
            count: pageCount,
          };
        }
      );
      const boundedChunkRows =
        chunkRows.length > chunkCap
          ? ((windowTruncated = true), chunkRows.slice(0, chunkCap))
          : chunkRows;
      lists.push(boundedChunkRows);
      remainingGlobalRows = Math.max(
        0,
        remainingGlobalRows - boundedChunkRows.length
      );
    }
    return lists;
  };

  let chunkWindowLists: RawPriceHistoryWindowRow[][];
  let chunkLowLists: RawPriceHistoryWindowRow[][];
  let chunkHighLists: RawPriceHistoryWindowRow[][];

  if (hasOfferPlausibilityBounds) {
    const offerSqlBounds = buildSqlExtremePriceBounds(
      offerPlausibilityBounds,
      singleAnchorCurrency
    );
    [chunkWindowLists, chunkLowLists, chunkHighLists] = await Promise.all([
      fetchBoundedWindowAcrossChunks(),
      Promise.all(
        activeChunks.map((chunk) =>
          queryExtremeForChunk(chunk, true, offerSqlBounds)
        )
      ),
      Promise.all(
        activeChunks.map((chunk) =>
          queryExtremeForChunk(chunk, false, offerSqlBounds)
        )
      ),
    ]);
  } else {
    chunkWindowLists = await fetchBoundedWindowAcrossChunks();
    chunkLowLists = [];
    chunkHighLists = [];
  }

  const points: PriceHistoryPoint[] = [];
  const windowPointCurrencies = new Set<string>();
  for (let c = 0; c < chunkWindowLists.length; c += 1) {
    const rows = chunkWindowLists[c]!;
    for (let r = 0; r < rows.length; r += 1) {
      const row = rows[r];
      if (!isPlainRecord(row)) continue;
      const prodId = safeStringOrEmpty(safeGetOwn(row, 'product_id'));
      const off =
        offerMap.get(prodId) ??
        (prodId ? offerMap.get(normalizeOfferId(prodId)) : undefined);
      if (!off) continue;
      const offerCur = normalizePriceCurrency(
        safeStringOrNull(safeGetOwn(off, 'currency'))
      );
      const price = sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(safeGetOwn(row, 'price')),
        offerCur
      );
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        price > MAX_VALID_VND_PRICE
      ) {
        continue;
      }
      const rawOrig = sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(safeGetOwn(row, 'price_original')),
        offerCur
      );
      const priceOriginal =
        Number.isFinite(rawOrig) &&
        rawOrig > price &&
        rawOrig <= MAX_VALID_VND_PRICE
          ? normalizeFiniteNumber(rawOrig)
          : null;
      const recordedIso = resolveValidIsoTimestamp(
        safeGetOwn(row, 'recorded_at')
      );
      if (!recordedIso) continue;
      const rawIdNum = Number(safeGetOwn(row, 'id'));
      windowPointCurrencies.add(offerCur);
      points.push({
        id: Number.isFinite(rawIdNum) ? rawIdNum : points.length + 1,
        product_id: safeStringOrEmpty(safeGetOwn(off, 'id')) || prodId,
        merchant_name: resolveOfferMerchantName(off),
        platform: sanitizePublicText(safeGetOwn(off, 'platform'), 64),
        is_official: resolveOfferMerchantOfficial(off),
        price: normalizeFiniteNumber(price),
        price_original: priceOriginal,
        currency: offerCur,
        recorded_at: recordedIso,
        source: safeStringOrNull(safeGetOwn(row, 'source')),
      });
    }
  }

  const singleWindowCurrency =
    windowPointCurrencies.size === 1
      ? Array.from(windowPointCurrencies)[0]!
      : null;
  const effectiveBounds = hasOfferPlausibilityBounds
    ? offerPlausibilityBounds
    : singleWindowCurrency !== null
      ? resolvePriceHistoryPlausibilityBounds({
          fallbackPrices: points.map((pt) => pt.price),
        })
      : { minPlausible: null, maxPlausible: null };

  if (!hasOfferPlausibilityBounds) {
    const derivedSqlBounds = buildSqlExtremePriceBounds(
      effectiveBounds,
      singleWindowCurrency
    );
    [chunkLowLists, chunkHighLists] = await Promise.all([
      Promise.all(
        activeChunks.map((chunk) =>
          queryExtremeForChunk(chunk, true, derivedSqlBounds)
        )
      ),
      Promise.all(
        activeChunks.map((chunk) =>
          queryExtremeForChunk(chunk, false, derivedSqlBounds)
        )
      ),
    ]);
  }

  const plausiblePoints = points.filter((pt) =>
    isPlausibleHistoryPrice(pt.price, effectiveBounds)
  );
  plausiblePoints.sort(
    (a, b) =>
      (parseValidIsoTimestampMs(a.recorded_at) ?? 0) -
      (parseValidIsoTimestampMs(b.recorded_at) ?? 0)
  );
  if (plausiblePoints.length > maxRowsCap) {
    windowTruncated = true;
    plausiblePoints.splice(0, plausiblePoints.length - maxRowsCap);
  }

  let lowestEverPrice: number | null = null;
  let lowestEverDate: string | null = null;
  let lowestEverMerchant: string | null = null;
  let highestEverPrice: number | null = null;

  const inspectCandidate = (
    price: number,
    recordedIso: string | null,
    merchantName: string | null,
    bypassPlausibilityBounds = false
  ): void => {
    if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) {
      return;
    }
    if (
      !bypassPlausibilityBounds &&
      !isPlausibleHistoryPrice(price, effectiveBounds)
    ) {
      return;
    }
    const cleanPrice = normalizeFiniteNumber(price);
    if (
      lowestEverPrice === null ||
      cleanPrice < lowestEverPrice ||
      (cleanPrice === lowestEverPrice &&
        recordedIso !== null &&
        (lowestEverDate === null || recordedIso < lowestEverDate))
    ) {
      lowestEverPrice = cleanPrice;
      lowestEverDate = recordedIso;
      lowestEverMerchant = merchantName;
    }
    if (highestEverPrice === null || cleanPrice > highestEverPrice) {
      highestEverPrice = cleanPrice;
    }
  };

  for (let i = 0; i < plausiblePoints.length; i += 1) {
    const pt = plausiblePoints[i]!;
    inspectCandidate(pt.price, pt.recorded_at, pt.merchant_name);
  }

  const extremeRows = [...chunkLowLists.flat(), ...chunkHighLists.flat()];
  for (let i = 0; i < extremeRows.length; i += 1) {
    const row = extremeRows[i];
    if (!isPlainRecord(row)) continue;
    const prodId = safeStringOrEmpty(safeGetOwn(row, 'product_id'));
    const off =
      offerMap.get(prodId) ??
      (prodId ? offerMap.get(normalizeOfferId(prodId)) : undefined);
    if (!off) continue;
    const offerCur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency'))
    );
    const price = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(row, 'price')),
      offerCur
    );
    inspectCandidate(
      price,
      resolveValidIsoTimestamp(safeGetOwn(row, 'recorded_at')),
      resolveOfferMerchantName(off)
    );
  }

  let currentMinPrice: number | null = null;
  for (let i = 0; i < plausibleInStockOffers.length; i += 1) {
    const off = plausibleInStockOffers[i]!;
    const offerCur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency'))
    );
    const price = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_current')),
      offerCur
    );
    if (Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE) {
      const normPrice = normalizeFiniteNumber(price);
      if (currentMinPrice === null || normPrice < currentMinPrice) {
        currentMinPrice = normPrice;
      }
      inspectCandidate(
        normPrice,
        resolveOfferVerificationObservedAt(off, null),
        resolveOfferMerchantName(off),
        true
      );
    }
  }

  return {
    points: plausiblePoints,
    byOffer: {},
    lowestEverPrice,
    lowestEverDate,
    lowestEverMerchant,
    highestEverPrice,
    currentMinPrice,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
    windowTruncated,
  };
}

interface PriceHistoryWindowMemoryCacheEntry {
  expiresAtMs: number;
  value?: MasterProductPriceHistoryWindowResult;
  inFlight?: Promise<MasterProductPriceHistoryWindowResult>;
}

const priceHistoryWindowMemoryCache = new Map<
  string,
  PriceHistoryWindowMemoryCacheEntry
>();

export function buildOffersWindowCacheFingerprint(
  offers: readonly MerchantOffer[]
): string {
  if (offers.length === 0) return 'offers:0';
  const parts: string[] = [];
  for (
    let i = 0;
    i < offers.length && i < MAX_PRICE_HISTORY_WINDOW_OFFERS;
    i += 1
  ) {
    const off = offers[i];
    if (!isPlainRecord(off)) continue;
    const id = sanitizeWindowEntityId(safeGetOwn(off, 'id'));
    const cur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency'))
    );
    const price = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_current')),
      cur
    );
    const parsedOrig = parseFiniteDecimalInput(
      safeGetOwn(off, 'price_original')
    );
    const sanitizedOrig =
      Number.isFinite(parsedOrig) && parsedOrig > 0
        ? sanitizeCurrencyPriceValue(parsedOrig, cur)
        : 0;
    const origPrice = sanitizedOrig > 0 ? sanitizedOrig : '';
    const avail = safeStringOrEmpty(safeGetOwn(off, 'availability'));
    const obs =
      safeStringOrEmpty(safeGetOwn(off, 'price_observed_at')) ||
      safeStringOrEmpty(safeGetOwn(off, 'observed_at')) ||
      safeStringOrEmpty(safeGetOwn(off, 'last_crawled_at'));
    const nonNew = isOfferNonNew(off) ? '1' : '0';
    const merchant = safeGetOwn(off, 'merchant');
    const baitWarning = safeBoolean(safeGetOwn(merchant, 'bait_price_warning'))
      ? '1'
      : '0';
    parts.push(
      `${id}:${cur}:${Number.isFinite(price) ? price : 0}:${origPrice}:${avail}:${obs}:${nonNew}:${baitWarning}`
    );
  }
  const digest = createHash('sha256')
    .update(parts.join('|'), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `offers:${offers.length}:${digest}`;
}

function prunePriceHistoryWindowMemoryCache(nowMs: number): void {
  for (const [k, entry] of priceHistoryWindowMemoryCache) {
    if (!entry.inFlight && entry.expiresAtMs <= nowMs) {
      priceHistoryWindowMemoryCache.delete(k);
    }
  }
  while (
    priceHistoryWindowMemoryCache.size >=
    MAX_PRICE_HISTORY_WINDOW_MEMORY_CACHE_ENTRIES
  ) {
    const oldestKey = priceHistoryWindowMemoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    priceHistoryWindowMemoryCache.delete(oldestKey);
  }
}

/**
 * Dual-layer cached wrapper for `queryMasterProductPriceHistoryWindow`:
 * buckets `[windowStartIso, windowEndIso]` to 5-minute UTC boundaries (returning a
 * superset that `computePriceHistoryWindowSummary` filters to exact `[cutoffMs, snapshotMs]`),
 * deduplicating concurrent/repeated unauthenticated MCP calls via both a bounded
 * 5-minute in-memory TTL cache and Next.js `withRateDataCache` (`rate:price-history`).
 */
export async function getCachedMasterProductPriceHistoryWindow(
  masterProductId: string,
  existingOffers: MerchantOffer[],
  windowStartIso: string,
  windowEndIso: string
): Promise<MasterProductPriceHistoryWindowResult> {
  const cleanMasterId = sanitizeWindowEntityId(masterProductId);
  if (!cleanMasterId) {
    return EMPTY_PRICE_HISTORY_WINDOW_SUMMARY;
  }
  const safeOffers = safeIsArray(existingOffers)
    ? denseArrayElements<MerchantOffer>(
        existingOffers,
        MAX_PRICE_HISTORY_WINDOW_OFFERS
      ).filter((o): o is MerchantOffer => isPlainRecord(o))
    : [];
  const safeEndMs = parseValidIsoTimestampMs(windowEndIso) ?? Date.now();
  const safeStartMs = Math.min(
    safeEndMs,
    parseValidIsoTimestampMs(windowStartIso) ?? safeEndMs - 30 * DAY_MS
  );
  const bucketedStartIso = new Date(
    Math.floor(safeStartMs / PRICE_HISTORY_WINDOW_CACHE_BUCKET_MS) *
      PRICE_HISTORY_WINDOW_CACHE_BUCKET_MS
  ).toISOString();
  const bucketedEndIso = new Date(
    Math.ceil(safeEndMs / PRICE_HISTORY_WINDOW_CACHE_BUCKET_MS) *
      PRICE_HISTORY_WINDOW_CACHE_BUCKET_MS
  ).toISOString();
  const offersFingerprint = buildOffersWindowCacheFingerprint(safeOffers);
  const memoryKey = `${cleanMasterId}|${offersFingerprint}|${bucketedStartIso}|${bucketedEndIso}`;
  const nowMs = Date.now();

  const existing = priceHistoryWindowMemoryCache.get(memoryKey);
  if (existing) {
    if (existing.value && existing.expiresAtMs > nowMs) {
      priceHistoryWindowMemoryCache.delete(memoryKey);
      priceHistoryWindowMemoryCache.set(memoryKey, existing);
      return existing.value;
    }
    if (existing.inFlight) {
      return existing.inFlight;
    }
    priceHistoryWindowMemoryCache.delete(memoryKey);
  }

  const runCachedQuery = withRateDataCache(
    async () =>
      queryMasterProductPriceHistoryWindow(
        cleanMasterId,
        safeOffers,
        bucketedStartIso,
        bucketedEndIso
      ),
    [
      // v2: include non-new, bait_price_warning, and price_original in offers fingerprint (DOS/Rate#4842).
      'rate-mcp-price-history-window-v2',
      cleanMasterId,
      offersFingerprint,
      bucketedStartIso,
      bucketedEndIso,
    ],
    {
      revalidate: 300,
      tags: [RATE_CACHE_TAGS.PRICE_HISTORY, RATE_CACHE_TAGS.OFFERS],
    }
  );

  const inFlight = runCachedQuery()
    .then((result) => {
      prunePriceHistoryWindowMemoryCache(Date.now());
      priceHistoryWindowMemoryCache.set(memoryKey, {
        expiresAtMs: Date.now() + PRICE_HISTORY_WINDOW_CACHE_TTL_MS,
        value: result,
      });
      return result;
    })
    .catch((err) => {
      priceHistoryWindowMemoryCache.delete(memoryKey);
      throw err;
    });

  prunePriceHistoryWindowMemoryCache(nowMs);
  priceHistoryWindowMemoryCache.set(memoryKey, {
    expiresAtMs: nowMs + PRICE_HISTORY_WINDOW_CACHE_TTL_MS,
    inFlight,
  });

  return inFlight;
}

export async function executeGetPriceHistorySummary(
  rawArgs: z.infer<typeof GetPriceHistorySummaryInputSchema>,
  readers: McpInsightsDataReaders
): Promise<McpInsightsToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = safeNowIso(readers);
  const days: 30 | 90 = rawArgs.days === 90 ? 90 : 30;

  const { resolvedSlug, mmPin, specPin, unresolvedVariantPin } =
    await resolveCatalogSlugTarget(rawArgs.slug, readers);

  const rawStoredProduct = unresolvedVariantPin
    ? null
    : await readers.getCachedMasterProductBySlug(resolvedSlug);
  const storedProduct = isPlainRecord(rawStoredProduct)
    ? (rawStoredProduct as unknown as MasterProduct)
    : null;
  if (!storedProduct) {
    return buildInsightsToolResult(
      {
        ok: false,
        tool: 'get_price_history_summary',
        code: 'NOT_FOUND',
        error: 'Product not found in Rate verified catalog',
        requested_slug: rawArgs.slug,
        canonical_citation_url: CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  const category = getMasterProductCategorySlug(storedProduct);
  const product = applyCategorySpecTemplate(category, storedProduct);
  const productId = safeStringOrEmpty(safeGetOwn(product, 'id'));

  const fetchedOffers = await readers.getCachedMasterProductOffers(productId);
  const unscopedRawOffers = denseArrayElements<unknown>(fetchedOffers).filter(
    (o): o is MerchantOffer => isPlainRecord(o)
  );

  let rawOffers = unscopedRawOffers;
  let allowedScopedOfferIds: Set<string> | null = null;
  if (mmPin) {
    const mmScoped = scopeOffersByMillimeterPin({
      product,
      offers: unscopedRawOffers,
      pin: mmPin,
    });
    if (!mmScoped.matches) {
      return buildInsightsToolResult(
        {
          ok: false,
          tool: 'get_price_history_summary',
          code: 'NOT_FOUND',
          error: 'Product not found in Rate verified catalog',
          requested_slug: rawArgs.slug,
          canonical_citation_url: CANONICAL_RATE_ORIGIN,
          observed_at: snapshotAt,
          freshness_source: 'cache_snapshot',
        },
        true
      );
    }
    rawOffers = mmScoped.scopedOffers;
    allowedScopedOfferIds = new Set<string>();
    for (let i = 0; i < rawOffers.length; i += 1) {
      const id = safeStringOrEmpty(safeGetOwn(rawOffers[i], 'id'));
      if (id) {
        allowedScopedOfferIds.add(id);
        const norm = normalizeOfferId(id);
        if (norm) allowedScopedOfferIds.add(norm);
      }
    }
  } else if (specPin) {
    const specScoped = scopeOffersByMcpSpecPin({
      product,
      offers: unscopedRawOffers,
      pin: specPin,
    });
    if (!specScoped.matches) {
      return buildInsightsToolResult(
        {
          ok: false,
          tool: 'get_price_history_summary',
          code: 'NOT_FOUND',
          error: 'Product not found in Rate verified catalog',
          requested_slug: rawArgs.slug,
          canonical_citation_url: CANONICAL_RATE_ORIGIN,
          observed_at: snapshotAt,
          freshness_source: 'cache_snapshot',
        },
        true
      );
    }
    rawOffers = specScoped.scopedOffers;
    allowedScopedOfferIds = new Set<string>();
    for (let i = 0; i < rawOffers.length; i += 1) {
      const id = safeStringOrEmpty(safeGetOwn(rawOffers[i], 'id'));
      if (id) {
        allowedScopedOfferIds.add(id);
        const norm = normalizeOfferId(id);
        if (norm) allowedScopedOfferIds.add(norm);
      }
    }
  }

  const snapshotMs = parseValidIsoTimestampMs(snapshotAt) ?? Date.now();
  const windowStartIso = new Date(snapshotMs - days * DAY_MS).toISOString();
  const windowEndIso = new Date(snapshotMs).toISOString();

  const rawPriceHistory =
    typeof readers.getMasterProductPriceHistoryWindow === 'function'
      ? await readers.getMasterProductPriceHistoryWindow(
          productId,
          rawOffers,
          windowStartIso,
          windowEndIso
        )
      : adaptLegacyPriceHistoryToWindow(
          await readers.getCachedMasterProductPriceHistory(
            productId,
            rawOffers
          ),
          windowStartIso,
          windowEndIso
        );
  const priceHistory = isPlainRecord(rawPriceHistory)
    ? (rawPriceHistory as unknown as MasterProductPriceHistoryWindowResult)
    : null;

  const {
    plausibleInStockOffers,
    excludedUnavailableCount,
    excludedBaitCount,
    baitOfferIds,
  } = partitionMerchantOffers(rawOffers, snapshotMs);

  const productCurrency = resolveListingPriceCurrency({
    categorySlug: category,
    master: product,
    offers: plausibleInStockOffers,
  });

  const summary = computePriceHistoryWindowSummary({
    days,
    snapshotIso: snapshotAt,
    currency: productCurrency,
    historyPoints: safeGetOwn(priceHistory, 'points'),
    plausibleInStockOffers,
    baitOfferIds,
    allowedScopedOfferIds,
    windowTruncated: safeBoolean(safeGetOwn(priceHistory, 'windowTruncated')),
  });

  const { observedAt: productObservedAt, freshnessSource } =
    resolveProductObservedAt(product, snapshotAt);
  const effectiveFreshnessSource =
    summary.latestPriceObservedIso !== null
      ? summary.latestOfferCrawlIso &&
        (!summary.latestHistoryIso ||
          summary.latestOfferCrawlIso > summary.latestHistoryIso)
        ? 'offer_verification'
        : 'price_history'
      : freshnessSource;
  const effectiveObservedAt =
    resolveNewestFreshnessIso([
      summary.latestPriceObservedIso,
      freshnessSource !== 'cache_snapshot' ? productObservedAt : null,
    ]) !== DATA_FRESHNESS_UNKNOWN
      ? resolveNewestFreshnessIso([
          summary.latestPriceObservedIso,
          freshnessSource !== 'cache_snapshot' ? productObservedAt : null,
        ])
      : productObservedAt;

  const productHref = getMasterProductHref(product);
  const productCitationUrl = buildCanonicalRateUrl(productHref);

  const liveAnchorPrices: number[] = [];
  const liveAnchorOriginalPrices: number[] = [];
  for (let i = 0; i < plausibleInStockOffers.length; i += 1) {
    const off = plausibleInStockOffers[i]!;
    const offCur = normalizePriceCurrency(
      safeStringOrNull(safeGetOwn(off, 'currency')) ?? productCurrency
    );
    const offPrice = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(safeGetOwn(off, 'price_current')),
      offCur
    );
    if (
      Number.isFinite(offPrice) &&
      offPrice > 0 &&
      offPrice <= MAX_VALID_VND_PRICE
    ) {
      const cleanOffPrice = normalizeFiniteNumber(offPrice);
      liveAnchorPrices.push(cleanOffPrice);
      const offOrig = sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(safeGetOwn(off, 'price_original')),
        offCur
      );
      if (
        Number.isFinite(offOrig) &&
        offOrig > cleanOffPrice &&
        offOrig <= MAX_VALID_VND_PRICE
      ) {
        liveAnchorOriginalPrices.push(normalizeFiniteNumber(offOrig));
      }
    }
  }
  const fallbackPointPrices: number[] = [];
  if (liveAnchorPrices.length === 0) {
    const rawHistoryPts = denseArrayElements<unknown>(
      safeGetOwn(priceHistory, 'points'),
      MAX_COMPUTE_WINDOW_SAMPLES
    );
    for (let i = 0; i < rawHistoryPts.length; i += 1) {
      const pt = rawHistoryPts[i];
      if (!isPlainRecord(pt)) continue;
      const rawPtOfferId =
        safeStringOrEmpty(safeGetOwn(pt, 'product_id')) ||
        safeStringOrEmpty(safeGetOwn(pt, 'offer_id'));
      const normPtOfferId = normalizeOfferId(rawPtOfferId);
      if (
        (rawPtOfferId && baitOfferIds.has(rawPtOfferId)) ||
        (normPtOfferId && baitOfferIds.has(normPtOfferId))
      ) {
        continue;
      }
      if (allowedScopedOfferIds) {
        const matchesAllowed =
          (rawPtOfferId && allowedScopedOfferIds.has(rawPtOfferId)) ||
          (normPtOfferId && allowedScopedOfferIds.has(normPtOfferId));
        if (!matchesAllowed) continue;
      }
      const ptCur = normalizePriceCurrency(
        safeStringOrNull(safeGetOwn(pt, 'currency')) ?? productCurrency
      );
      const ptPrice = sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(safeGetOwn(pt, 'price')),
        ptCur
      );
      if (
        Number.isFinite(ptPrice) &&
        ptPrice > 0 &&
        ptPrice <= MAX_VALID_VND_PRICE
      ) {
        fallbackPointPrices.push(normalizeFiniteNumber(ptPrice));
      }
    }
  }
  const summaryBounds = resolvePriceHistoryPlausibilityBounds({
    anchorPrices: liveAnchorPrices,
    fallbackPrices: fallbackPointPrices,
    maxReferencePrices: liveAnchorOriginalPrices,
  });

  const rawLowestEver = toSafeFiniteNumberOrNull(
    safeGetOwn(priceHistory, 'lowestEverPrice')
  );
  const sanitizedRawLowest =
    rawLowestEver !== null &&
    rawLowestEver > 0 &&
    rawLowestEver <= MAX_VALID_VND_PRICE
      ? normalizeFiniteNumber(
          sanitizeCurrencyPriceValue(rawLowestEver, productCurrency)
        )
      : null;
  const acceptedRawLowest =
    sanitizedRawLowest !== null &&
    isPlausibleHistoryPrice(sanitizedRawLowest, summaryBounds);
  const lowestEverPrice = acceptedRawLowest
    ? summary.minPrice !== null
      ? Math.min(sanitizedRawLowest, summary.minPrice)
      : sanitizedRawLowest
    : summary.minPrice;
  const rawLowestEverDate = resolveValidIsoTimestamp(
    safeGetOwn(priceHistory, 'lowestEverDate')
  );
  const lowestEverDate =
    acceptedRawLowest &&
    (summary.minPrice === null || sanitizedRawLowest < summary.minPrice)
      ? rawLowestEverDate
      : acceptedRawLowest &&
          summary.minPrice !== null &&
          sanitizedRawLowest === summary.minPrice
        ? (rawLowestEverDate ?? summary.minPriceDateIso)
        : summary.minPriceDateIso;

  const rawHighestEver = toSafeFiniteNumberOrNull(
    safeGetOwn(priceHistory, 'highestEverPrice')
  );
  const sanitizedRawHighest =
    rawHighestEver !== null &&
    rawHighestEver > 0 &&
    rawHighestEver <= MAX_VALID_VND_PRICE
      ? normalizeFiniteNumber(
          sanitizeCurrencyPriceValue(rawHighestEver, productCurrency)
        )
      : null;
  const acceptedRawHighest =
    sanitizedRawHighest !== null &&
    isPlausibleHistoryPrice(sanitizedRawHighest, summaryBounds);
  const highestEverPrice = acceptedRawHighest
    ? summary.maxPrice !== null
      ? Math.max(sanitizedRawHighest, summary.maxPrice)
      : sanitizedRawHighest
    : summary.maxPrice;

  const isVndCurrency = productCurrency === 'VND';

  return buildInsightsToolResult({
    ok: true,
    tool: 'get_price_history_summary',
    canonical_citation_url: productCitationUrl,
    observed_at: effectiveObservedAt,
    price_observed_at: summary.latestPriceObservedIso,
    freshness_source: effectiveFreshnessSource,
    product: buildPublicProductHeader(
      product,
      category,
      locale,
      productCitationUrl,
      mmPin?.pin ?? specPin?.pin ?? null
    ),
    price_summary: {
      window_days: summary.windowDays,
      currency: productCurrency,
      current_lowest_price: summary.currentLowestPrice,
      min_price: summary.minPrice,
      median_price: summary.medianPrice,
      max_price: summary.maxPrice,
      lowest_ever_price: lowestEverPrice,
      highest_ever_price: highestEverPrice,
      current_lowest_price_vnd: isVndCurrency
        ? summary.currentLowestPrice
        : null,
      min_price_vnd: isVndCurrency ? summary.minPrice : null,
      median_price_vnd: isVndCurrency ? summary.medianPrice : null,
      max_price_vnd: isVndCurrency ? summary.maxPrice : null,
      current_price_percentile: summary.currentPricePercentile,
      price_signal: summary.priceSignal,
      store_count: summary.storeCount,
      platform_count: summary.platformCount,
      active_offer_count: summary.activeOfferCount,
      history_point_count: summary.historyPointCount,
      sample_count: summary.sampleCount,
      window_truncated: summary.windowTruncated,
      lowest_ever_price_vnd: isVndCurrency ? lowestEverPrice : null,
      lowest_ever_date: lowestEverDate,
      highest_ever_price_vnd: isVndCurrency ? highestEverPrice : null,
      excluded_unavailable_offer_count: excludedUnavailableCount,
      excluded_bait_offer_count: excludedBaitCount,
      window_start_at: summary.windowStartIso,
      window_end_at: summary.windowEndIso,
      price_observed_at: summary.latestPriceObservedIso,
      observed_at: effectiveObservedAt,
    },
  });
}

function normalizeUnitScore(raw: unknown): number | null {
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (parsed <= 1) return normalizeFiniteNumber(parsed);
  if (parsed <= 100) return normalizeFiniteNumber(parsed / 100);
  return null;
}

export function computeReviewAuthenticityScore(
  review: unknown,
  trust: ReviewTrustAssessment
): number {
  const rec = isPlainRecord(review) ? review : null;
  const breakdownAuth =
    typeof trust?.breakdown?.authenticity === 'number' &&
    Number.isFinite(trust.breakdown.authenticity)
      ? Math.max(0, Math.min(1, trust.breakdown.authenticity))
      : 0;
  const breakdownIndep =
    typeof trust?.breakdown?.independence === 'number' &&
    Number.isFinite(trust.breakdown.independence)
      ? Math.max(0, Math.min(1, trust.breakdown.independence))
      : 1;
  if (trust?.breakdown?.gate === 0 || breakdownAuth <= 0) {
    return 0;
  }

  const signals = rec ? safeGetOwn(rec, 'signals') : null;
  const explicitAuth =
    normalizeUnitScore(rec ? safeGetOwn(rec, 'authenticity_score') : null) ??
    normalizeUnitScore(
      isPlainRecord(signals) ? safeGetOwn(signals, 'authenticity_score') : null
    );
  if (explicitAuth !== null) {
    return normalizeFiniteNumber(
      Math.round(Math.min(explicitAuth, breakdownAuth) * 1000) / 1000
    );
  }

  const fakeProb =
    normalizeUnitScore(rec ? safeGetOwn(rec, 'fake_probability') : null) ??
    normalizeUnitScore(
      isPlainRecord(signals) ? safeGetOwn(signals, 'fake_probability') : null
    );
  if (fakeProb !== null) {
    const fromFakeProb = Math.max(0, 1 - fakeProb);
    return normalizeFiniteNumber(
      Math.round(Math.min(fromFakeProb, breakdownAuth) * 1000) / 1000
    );
  }

  return normalizeFiniteNumber(
    Math.round(breakdownAuth * breakdownIndep * 1000) / 1000
  );
}

function resolveReviewFiveStarRating(
  review: Record<string, unknown>
): number | null {
  const rawExact = toSafeFiniteNumberOrNull(safeGetOwn(review, 'rating_exact'));
  const rawStar = toSafeFiniteNumberOrNull(safeGetOwn(review, 'rating_star'));
  const candidate = rawExact !== null && rawExact > 0 ? rawExact : rawStar;
  if (candidate === null || candidate <= 0) return null;
  if (candidate > 5 && candidate <= 10) {
    return expertScore10ToStars5(candidate);
  }
  if (candidate > 10 && candidate <= 100) {
    return expertScore10ToStars5(candidate / 10);
  }
  const shown = displayedScore5(Math.min(5, candidate));
  return shown > 0 ? normalizeFiniteNumber(shown) : null;
}

function isExplicitlyVerifiedReview(review: Record<string, unknown>): boolean {
  if (safeGetOwn(review, 'reviewer_type') === 'expert') return true;
  const topVerifiedBuyer = safeGetOwn(review, 'is_verified_buyer');
  if (topVerifiedBuyer === false) return false;
  const topVerifiedPurchase = safeGetOwn(review, 'verified_purchase');
  if (topVerifiedPurchase === false) return false;
  const signals = safeGetOwn(review, 'signals');
  if (isPlainRecord(signals)) {
    if (
      safeGetOwn(signals, 'verified_purchase') === false ||
      safeGetOwn(signals, 'is_verified') === false ||
      safeGetOwn(signals, 'order_verified') === false ||
      safeGetOwn(signals, 'is_verified_buyer') === false
    ) {
      return false;
    }
  }
  const reviewOrigin =
    safeGetOwn(review, 'origin') ?? safeGetOwn(review, 'review_origin');
  // Legacy community reviews inherited the DB `is_verified_buyer = true`
  // default without an actual purchase (see importer review-values.ts), so
  // only treat `is_verified_buyer === true` as marketplace proof when the
  // review is not a community submission.
  if (
    topVerifiedPurchase === true ||
    (topVerifiedBuyer === true && reviewOrigin !== 'community')
  ) {
    return true;
  }
  if (isPlainRecord(signals)) {
    if (
      safeBoolean(safeGetOwn(signals, 'verified_purchase')) ||
      safeBoolean(safeGetOwn(signals, 'is_verified')) ||
      safeBoolean(safeGetOwn(signals, 'order_verified')) ||
      safeBoolean(safeGetOwn(signals, 'is_verified_buyer'))
    ) {
      return true;
    }
  }
  return safeGetOwn(review, 'verdict') === 'authentic';
}

export interface FormattedReviewHighlight {
  readonly id: string;
  readonly reviewer_type: 'user' | 'expert';
  readonly origin: 'crawl' | 'community' | null;
  readonly rating_5: number;
  readonly rating_display: string;
  readonly authenticity_score: number;
  readonly verified: boolean;
  readonly verdict: 'authentic' | 'suspicious' | 'unanalyzed';
  readonly trust_tier: 'high' | 'standard' | 'low';
  readonly helpful_upvotes: number;
  readonly excerpt: string;
  readonly writer_pros: string[];
  readonly writer_cons: string[];
  readonly variation: string | null;
  readonly created_at: string | null;
  readonly canonical_citation_url: string;
}

export interface SelectVerifiedReviewHighlightsResult {
  readonly selectionTier: ReviewHighlightSelectionTier;
  readonly eligibleVerifiedCount: number;
  readonly highTrustVerifiedCount: number;
  readonly latestReviewIso: string | null;
  readonly highlights: FormattedReviewHighlight[];
}

interface CandidateReviewHighlight {
  readonly formatted: FormattedReviewHighlight;
  readonly verifiedRank: number;
  readonly nonSuspiciousRank: number;
  readonly authenticityScore: number;
  readonly trustWeight: number;
  readonly upvotes: number;
  readonly createdMs: number;
}

export function selectVerifiedReviewHighlights(
  rawReviewsInput: unknown,
  options: {
    readonly limit: number;
    readonly citationUrl: string;
  }
): SelectVerifiedReviewHighlightsResult {
  const boundedLimit = Math.max(
    1,
    Math.min(MAX_MCP_HIGHLIGHT_ITEMS, Math.floor(options.limit || 5))
  );
  const reviewAnchorUrl = `${options.citationUrl}#jreviews-section`;
  const rawList = denseArrayElements<unknown>(rawReviewsInput, 50_000);
  const candidates: CandidateReviewHighlight[] = [];
  let latestReviewIso: string | null = null;

  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!isPlainRecord(entry)) continue;
    if (safeGetOwn(entry, 'include_in_rating') === false) continue;
    const rawVerdict =
      safeGetOwn(entry, 'verdict') ?? safeGetOwn(entry, 'ai_verdict');
    if (rawVerdict === 'fake') continue;

    const rating5 = resolveReviewFiveStarRating(entry);
    const ratingDisplay = formatStars5Badge(rating5);
    if (rating5 === null || !ratingDisplay) continue;

    const writerPros = denseArrayElements<unknown>(
      safeGetOwn(entry, 'writer_pros'),
      6
    )
      .map((p) => sanitizeReviewHighlightText(p, 140))
      .filter(Boolean);
    const writerCons = denseArrayElements<unknown>(
      safeGetOwn(entry, 'writer_cons'),
      6
    )
      .map((c) => sanitizeReviewHighlightText(c, 140))
      .filter(Boolean);
    const writerVerdict = sanitizeReviewHighlightText(
      safeGetOwn(entry, 'writer_verdict'),
      200
    );
    const commentText = sanitizeReviewHighlightText(
      safeGetOwn(entry, 'comment'),
      320
    );
    const excerpt =
      commentText ||
      writerVerdict ||
      [...writerPros, ...writerCons].slice(0, 2).join('; ');
    if (!excerpt) continue;

    const existingTrust = safeGetOwn(entry, 'trust_assessment');
    let trust: ReviewTrustAssessment;
    if (
      isPlainRecord(existingTrust) &&
      isPlainRecord(safeGetOwn(existingTrust, 'breakdown'))
    ) {
      trust = existingTrust as unknown as ReviewTrustAssessment;
    } else {
      trust = evaluateReviewTrustAssessment(entry as unknown as ReviewItem, {
        verdict: safeGetOwn(entry, 'writer_verdict'),
        points: [...writerPros, ...writerCons],
      });
    }

    if (
      trust.breakdown.gate !== 1 ||
      !(trust.breakdown.weight > 0) ||
      !(trust.breakdown.authenticity > 0)
    ) {
      continue;
    }

    const authenticityScore = computeReviewAuthenticityScore(entry, trust);
    if (!(authenticityScore > 0)) continue;

    const explicitlyVerified = isExplicitlyVerifiedReview(entry);
    const normalizedVerdict: 'authentic' | 'suspicious' | 'unanalyzed' =
      rawVerdict === 'suspicious'
        ? 'suspicious'
        : rawVerdict === 'authentic'
          ? 'authentic'
          : trust.authenticity === 'doubtful'
            ? 'suspicious'
            : 'unanalyzed';
    const reviewerType: 'user' | 'expert' =
      safeGetOwn(entry, 'reviewer_type') === 'expert' ? 'expert' : 'user';
    const rawOrigin = safeGetOwn(entry, 'origin');
    const origin: 'crawl' | 'community' | null =
      rawOrigin === 'crawl' || rawOrigin === 'community' ? rawOrigin : null;
    const upvotes = toSafeNonNegativeVoteCount(safeGetOwn(entry, 'upvotes'));
    const createdIso = resolveValidIsoTimestamp(
      safeGetOwn(entry, 'created_at')
    );
    const editedIso = resolveValidIsoTimestamp(safeGetOwn(entry, 'edited_at'));
    const freshestReviewIso =
      resolveNewestFreshnessIso([editedIso, createdIso]) !==
      DATA_FRESHNESS_UNKNOWN
        ? resolveNewestFreshnessIso([editedIso, createdIso])
        : null;
    if (
      freshestReviewIso &&
      (!latestReviewIso || freshestReviewIso > latestReviewIso)
    ) {
      latestReviewIso = freshestReviewIso;
    }
    const writtenIso = resolveValidIsoTimestamp(resolveReviewWrittenAt(entry));
    const createdMs = writtenIso
      ? (parseValidIsoTimestampMs(writtenIso) ?? 0)
      : 0;
    const storedWeight = toSafeFiniteNumberOrNull(
      safeGetOwn(entry, 'helpfulness_weight')
    );
    if (storedWeight !== null && storedWeight <= 0) continue;
    const trustWeight =
      storedWeight !== null && storedWeight > 0
        ? storedWeight
        : trust.breakdown.weight;
    const rawVariation = sanitizeReviewHighlightText(
      safeGetOwn(entry, 'variation'),
      120
    );
    const trustTier: 'high' | 'standard' | 'low' =
      authenticityScore >= HIGH_TRUST_AUTHENTICITY_THRESHOLD &&
      trustWeight >= 0.6
        ? 'high'
        : trustWeight >= 0.3
          ? 'standard'
          : 'low';

    candidates.push({
      formatted: {
        id:
          sanitizePublicText(safeGetOwn(entry, 'id'), 80) ||
          `review_${candidates.length + 1}`,
        reviewer_type: reviewerType,
        origin,
        rating_5: rating5,
        rating_display: ratingDisplay,
        authenticity_score: authenticityScore,
        verified: explicitlyVerified,
        verdict: normalizedVerdict,
        trust_tier: trustTier,
        helpful_upvotes: upvotes,
        excerpt,
        writer_pros: writerPros,
        writer_cons: writerCons,
        variation: rawVariation || null,
        created_at: writtenIso,
        canonical_citation_url: reviewAnchorUrl,
      },
      verifiedRank: explicitlyVerified ? 1 : 0,
      nonSuspiciousRank: normalizedVerdict === 'suspicious' ? 0 : 1,
      authenticityScore,
      trustWeight,
      upvotes,
      createdMs,
    });
  }

  const compareCandidates = (
    a: CandidateReviewHighlight,
    b: CandidateReviewHighlight
  ): number => {
    if (b.nonSuspiciousRank !== a.nonSuspiciousRank) {
      return b.nonSuspiciousRank - a.nonSuspiciousRank;
    }
    if (b.verifiedRank !== a.verifiedRank) {
      return b.verifiedRank - a.verifiedRank;
    }
    if (b.authenticityScore !== a.authenticityScore) {
      return b.authenticityScore - a.authenticityScore;
    }
    if (b.trustWeight !== a.trustWeight) {
      return b.trustWeight - a.trustWeight;
    }
    if (b.upvotes !== a.upvotes) {
      return b.upvotes - a.upvotes;
    }
    return b.createdMs - a.createdMs;
  };

  candidates.sort(compareCandidates);

  const verifiedNonSuspicious = candidates.filter(
    (c) => c.verifiedRank === 1 && c.nonSuspiciousRank === 1
  );
  const highTrustVerified = verifiedNonSuspicious.filter(
    (c) => c.authenticityScore >= HIGH_TRUST_AUTHENTICITY_THRESHOLD
  );
  if (highTrustVerified.length > 0) {
    return {
      selectionTier: 'high_trust_verified',
      eligibleVerifiedCount: verifiedNonSuspicious.length,
      highTrustVerifiedCount: highTrustVerified.length,
      latestReviewIso,
      highlights: highTrustVerified
        .slice(0, boundedLimit)
        .map((c) => c.formatted),
    };
  }

  if (verifiedNonSuspicious.length > 0) {
    return {
      selectionTier: 'verified_fallback',
      eligibleVerifiedCount: verifiedNonSuspicious.length,
      highTrustVerifiedCount: 0,
      latestReviewIso,
      highlights: verifiedNonSuspicious
        .slice(0, boundedLimit)
        .map((c) => c.formatted),
    };
  }

  return {
    selectionTier: 'none',
    eligibleVerifiedCount: 0,
    highTrustVerifiedCount: 0,
    latestReviewIso,
    highlights: [],
  };
}

const MAX_HIGHLIGHT_REVIEW_SCAN_ROWS = 5_000;
const MAX_REVIEW_HIGHLIGHTS_INFLIGHT_ENTRIES = 256;
const REVIEW_HIGHLIGHTS_REVALIDATE_SEC = 1800;
const HIGHLIGHT_ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HIGHLIGHT_MISSING_SCHEMA_CODES = new Set([
  '42883',
  '42P01',
  '42703',
  'PGRST200',
  'PGRST202',
  'PGRST204',
  'PGRST205',
]);
const VALID_HIGHLIGHT_FLAG_CATEGORIES = new Set<ReviewFlagCategory>([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

const HIGHLIGHT_LISTING_ANALYZED_REVIEW_SELECT =
  'id, rating_star, rating_exact, comment, variation, created_at, platform_created_at, edited_at, origin, reviewer_type, is_verified_buyer, upvotes, downvotes, report_count, helpfulness_weight, verdict, products!inner(cluster_id), review_flags!inner(verdict, fake_probability, flag_category, include_in_rating, signals), review_points(kind, criterion_key, body, method)';
const HIGHLIGHT_LISTING_EXPERT_REVIEW_SELECT =
  'id, rating_star, rating_exact, comment, variation, created_at, platform_created_at, edited_at, origin, reviewer_type, is_verified_buyer, upvotes, downvotes, report_count, helpfulness_weight, verdict, products!inner(cluster_id), review_flags(verdict, fake_probability, flag_category, include_in_rating, signals), review_points(kind, criterion_key, body, method)';
const HIGHLIGHT_ITEM_DIRECT_ANALYZED_REVIEW_SELECT =
  'id, rating_star, rating_exact, comment, variation, created_at, platform_created_at, edited_at, origin, reviewer_type, is_verified_buyer, upvotes, downvotes, report_count, helpfulness_weight, verdict, review_flags!inner(verdict, fake_probability, flag_category, include_in_rating, signals), review_points(kind, criterion_key, body, method)';
const HIGHLIGHT_ITEM_DIRECT_EXPERT_REVIEW_SELECT =
  'id, rating_star, rating_exact, comment, variation, created_at, platform_created_at, edited_at, origin, reviewer_type, is_verified_buyer, upvotes, downvotes, report_count, helpfulness_weight, verdict, review_flags(verdict, fake_probability, flag_category, include_in_rating, signals), review_points(kind, criterion_key, body, method)';

const EMPTY_REVIEW_HIGHLIGHTS_RESULT: SelectVerifiedReviewHighlightsResult =
  Object.freeze({
    selectionTier: 'none',
    eligibleVerifiedCount: 0,
    highTrustVerifiedCount: 0,
    latestReviewIso: null,
    highlights: [],
  });

function sanitizeOptionalHighlightItemUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (
    !HIGHLIGHT_ITEM_UUID_RE.test(cleaned) ||
    /^0+$/.test(cleaned.replace(/-/g, ''))
  ) {
    return null;
  }
  return cleaned;
}

function isErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isErrorlessEnvelopeHttpFailureStatus(
  status: number | undefined
): status is number {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function isNonActionableErrorHttpStatus(
  status: number | undefined
): status is number {
  return (
    status !== undefined &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 401 ||
      status === 403 ||
      status === 429 ||
      status >= 500)
  );
}

function isAllowedPgrst103HttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 416 || status === 400;
}

function safeReadOwnEnvelopeProp(
  record: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isUnsafeObjectKey(key)) {
    return { ok: false };
  }
  if (
    record === null ||
    (typeof record !== 'object' && typeof record !== 'function')
  ) {
    return { ok: true, present: false, value: undefined };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? (record as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | undefined;
} {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: undefined };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

function readOwnHttpStatusState(record: unknown): {
  readonly ok: boolean;
  readonly present: boolean;
  readonly raw: unknown;
  readonly status: number | undefined;
} {
  const prop = safeReadOwnEnvelopeProp(record, 'status');
  if (!prop.ok) {
    return { ok: false, present: true, raw: undefined, status: undefined };
  }
  if (prop.present) {
    const parsed = parseEnvelopeHttpStatus(prop.value);
    return {
      ok: parsed.ok,
      present: true,
      raw: prop.value,
      status: parsed.status,
    };
  }
  if (
    record !== null &&
    (typeof record === 'object' || typeof record === 'function')
  ) {
    try {
      let proto: object | null = Object.getPrototypeOf(record);
      let depth = 0;
      while (
        depth < 8 &&
        proto !== null &&
        proto !== Object.prototype &&
        proto !== Error.prototype &&
        proto !== Array.prototype &&
        proto !== Function.prototype
      ) {
        if (Object.hasOwn(proto, 'status')) {
          const desc = Object.getOwnPropertyDescriptor(proto, 'status');
          if (!desc) {
            return {
              ok: false,
              present: true,
              raw: undefined,
              status: undefined,
            };
          }
          const rawVal =
            'value' in desc
              ? desc.value
              : typeof desc.get === 'function'
                ? desc.get.call(record)
                : undefined;
          const parsed = parseEnvelopeHttpStatus(rawVal);
          return {
            ok: parsed.ok,
            present: true,
            raw: rawVal,
            status: parsed.status,
          };
        }
        proto = Object.getPrototypeOf(proto);
        depth += 1;
      }
      if (
        depth >= 8 &&
        proto !== null &&
        proto !== Object.prototype &&
        proto !== Error.prototype &&
        proto !== Array.prototype &&
        proto !== Function.prototype
      ) {
        return { ok: false, present: true, raw: undefined, status: undefined };
      }
    } catch {
      return { ok: false, present: true, raw: undefined, status: undefined };
    }
  }
  return { ok: true, present: false, raw: undefined, status: undefined };
}

export function isMissingHighlightReviewSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (!isPlainRecord(error)) return false;
  try {
    if (Object.prototype.hasOwnProperty.call(error, '__proto__')) {
      return false;
    }
  } catch {
    return false;
  }
  const errStatusState = readOwnHttpStatusState(error);
  const resStatusState = parseEnvelopeHttpStatus(responseStatus);
  if (!errStatusState.ok || !resStatusState.ok) {
    return false;
  }
  if (
    isNonActionableErrorHttpStatus(errStatusState.status) ||
    isNonActionableErrorHttpStatus(resStatusState.status)
  ) {
    return false;
  }
  const codeProp = safeReadOwnEnvelopeProp(error, 'code');
  return (
    codeProp.ok &&
    typeof codeProp.value === 'string' &&
    HIGHLIGHT_MISSING_SCHEMA_CODES.has(codeProp.value.trim().toUpperCase())
  );
}

export function normalizeHighlightPagedDbResponse(
  raw: unknown,
  options: { readonly ignoreMissingSchema?: boolean } = {}
): {
  data: Record<string, unknown>[] | null;
  error: { message: string; code?: string } | null;
  count?: number | null;
} {
  if (!isPlainRecord(raw)) {
    return {
      data: null,
      error: { message: 'Malformed highlight reviews database response' },
      count: null,
    };
  }
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  const statusState = readOwnHttpStatusState(raw);
  if (!errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      data: null,
      error: { message: 'Unreadable highlight reviews database response' },
      count: null,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      error: { message: 'Empty highlight reviews database response' },
      count: null,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const hasExplicitError = rawError !== null && rawError !== undefined;

  if (!statusState.ok) {
    const isZero = statusState.raw === 0;
    return {
      data: null,
      error: {
        message: isZero
          ? 'mcp highlight reviews query failed with HTTP 0'
          : 'mcp highlight reviews query failed with invalid HTTP status',
        code: isZero ? 'HTTP_0' : 'INVALID_HTTP_STATUS',
      },
      count: null,
    };
  }

  const responseStatus = statusState.status;
  if (hasExplicitError) {
    if (
      options.ignoreMissingSchema &&
      isMissingHighlightReviewSchemaError(rawError, responseStatus)
    ) {
      return { data: [], error: null, count: 0 };
    }
    const errMsgProp = safeReadOwnEnvelopeProp(rawError, 'message');
    let rawMsg: unknown = errMsgProp.ok ? errMsgProp.value : undefined;
    if (typeof rawMsg !== 'string' && isErrorInstance(rawError)) {
      try {
        rawMsg = rawError.message;
      } catch {
        rawMsg = undefined;
      }
    }
    const errCodeProp = safeReadOwnEnvelopeProp(rawError, 'code');
    const rawCode = errCodeProp.ok ? errCodeProp.value : undefined;
    const normalizedRawCode =
      typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const errStatusState = readOwnHttpStatusState(rawError);
    const nonActionableStatus = isNonActionableErrorHttpStatus(responseStatus)
      ? responseStatus
      : isNonActionableErrorHttpStatus(errStatusState.status)
        ? errStatusState.status
        : undefined;
    const nonPgrst103Status =
      normalizedRawCode === 'PGRST103'
        ? !isAllowedPgrst103HttpStatus(responseStatus)
          ? responseStatus
          : !isAllowedPgrst103HttpStatus(errStatusState.status)
            ? errStatusState.status
            : undefined
        : undefined;
    // Never forward PGRST103 on non-416/400 statuses (1xx, 2xx, 3xx, 401, 403,
    // 404, 429, 5xx), status 0, invalid HTTP status, or RateDataUnavailableError,
    // which would otherwise short-circuit fetchAllRows pagination on from > 0
    // as a clean end-of-range.
    const safeCode = !errStatusState.ok
      ? errStatusState.raw === 0
        ? 'HTTP_0'
        : 'INVALID_HTTP_STATUS'
      : nonActionableStatus !== undefined
        ? `HTTP_${Math.trunc(nonActionableStatus)}`
        : nonPgrst103Status !== undefined
          ? `HTTP_${Math.trunc(nonPgrst103Status)}`
          : isRateDataUnavailableError(rawError) &&
              normalizedRawCode === 'PGRST103'
            ? 'RATE_DATA_UNAVAILABLE'
            : typeof rawCode === 'string'
              ? rawCode
              : undefined;
    return {
      data: null,
      error: {
        message:
          typeof rawMsg === 'string' && rawMsg.trim()
            ? rawMsg
            : 'mcp highlight reviews query failed',
        ...(safeCode ? { code: safeCode } : {}),
      },
      count: null,
    };
  }
  if (isErrorlessEnvelopeHttpFailureStatus(responseStatus)) {
    return {
      data: null,
      error: {
        message: `mcp highlight reviews query failed with HTTP ${responseStatus}`,
        code: `HTTP_${Math.trunc(responseStatus)}`,
      },
      count: null,
    };
  }
  if (!dataProp.present || !safeIsArray(dataProp.value)) {
    return {
      data: null,
      error: { message: 'Malformed highlight reviews database response data' },
      count: null,
    };
  }
  const rawCount = countProp.present ? countProp.value : undefined;
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? Math.floor(rawCount)
      : null;
  const rows = denseArrayElements<unknown>(dataProp.value).filter(
    (entry): entry is Record<string, unknown> => isPlainRecord(entry)
  );
  return { data: rows, error: null, count };
}

function mapRawHighlightReviewRowToItem(
  rawRow: Record<string, unknown>
): ReviewItem | null {
  const id = safeStringOrEmpty(safeGetOwn(rawRow, 'id'));
  if (!id) return null;

  const rawFlags = safeGetOwn(rawRow, 'review_flags');
  let vf: Record<string, unknown> | null = null;
  if (safeIsArray(rawFlags)) {
    for (const entry of denseArrayElements<unknown>(rawFlags, 8)) {
      if (isPlainRecord(entry)) {
        vf = entry;
        break;
      }
    }
  } else if (isPlainRecord(rawFlags)) {
    vf = rawFlags;
  }

  const rawVerdictVal = vf ? safeGetOwn(vf, 'verdict') : null;
  const verdict: 'authentic' | 'suspicious' | 'fake' | 'unanalyzed' | null =
    rawVerdictVal === 'authentic' ||
    rawVerdictVal === 'suspicious' ||
    rawVerdictVal === 'fake' ||
    rawVerdictVal === 'unanalyzed'
      ? rawVerdictVal
      : null;
  const rawFlagCat = vf ? safeGetOwn(vf, 'flag_category') : null;
  const flagCategory: ReviewFlagCategory =
    typeof rawFlagCat === 'string' &&
    VALID_HIGHLIGHT_FLAG_CATEGORIES.has(rawFlagCat as ReviewFlagCategory)
      ? (rawFlagCat as ReviewFlagCategory)
      : verdict === 'fake'
        ? 'seeding_fake'
        : verdict === 'suspicious'
          ? 'low_value_coin_spam'
          : 'authentic';
  const includeInRating = resolveIncludeInRating(
    vf ? safeGetOwn(vf, 'include_in_rating') : undefined,
    flagCategory,
    verdict
  );
  if (!includeInRating || verdict === 'fake') {
    return null;
  }

  const upvotes = toSafeNonNegativeVoteCount(safeGetOwn(rawRow, 'upvotes'));
  const downvotes = toSafeNonNegativeVoteCount(safeGetOwn(rawRow, 'downvotes'));
  const reports = toSafeNonNegativeVoteCount(
    safeGetOwn(rawRow, 'report_count')
  );
  const rawStoredWeight = toSafeFiniteNumberOrNull(
    safeGetOwn(rawRow, 'helpfulness_weight')
  );
  const computedWeight =
    rawStoredWeight !== null
      ? rawStoredWeight
      : computeJReviewsWeight({
          upvotes,
          downvotes,
          reports,
          flagCategory,
          verdict,
          includeInRating,
        });
  const helpfulnessWeight = includeInRating ? computedWeight : 0;
  if (!(helpfulnessWeight > 0)) {
    return null;
  }

  const rawPoints = safeGetOwn(rawRow, 'review_points');
  const writerPoints = extractWriterReviewPoints(
    safeIsArray(rawPoints) ? (rawPoints as never) : null
  );
  const rawRatingStar = toSafeFiniteNumberOrNull(
    safeGetOwn(rawRow, 'rating_star')
  );
  const ratingStar =
    rawRatingStar !== null && rawRatingStar > 0 ? rawRatingStar : 5;
  const rawExact = toSafeFiniteNumberOrNull(safeGetOwn(rawRow, 'rating_exact'));
  const ratingExact =
    rawExact !== null && rawExact >= 1 && rawExact <= 5 ? rawExact : null;
  const rawFakeProb = vf
    ? toSafeFiniteNumberOrNull(safeGetOwn(vf, 'fake_probability'))
    : null;
  const rawSignals = vf ? safeGetOwn(vf, 'signals') : null;
  const rawWriterVerdict = safeGetOwn(rawRow, 'verdict');
  const writerVerdict =
    typeof rawWriterVerdict === 'string' && rawWriterVerdict.trim()
      ? rawWriterVerdict.trim()
      : undefined;
  const rawOrigin = safeGetOwn(rawRow, 'origin');
  const origin: 'community' | 'crawl' | null =
    rawOrigin === 'community' || rawOrigin === 'crawl' ? rawOrigin : null;
  const reviewerType: 'expert' | 'user' =
    safeGetOwn(rawRow, 'reviewer_type') === 'expert' ? 'expert' : 'user';
  const rawIsVerifiedBuyer = safeGetOwn(rawRow, 'is_verified_buyer');
  const isVerifiedBuyer: boolean | undefined =
    typeof rawIsVerifiedBuyer === 'boolean' ? rawIsVerifiedBuyer : undefined;
  const rawComment = safeGetOwn(rawRow, 'comment');
  const comment = typeof rawComment === 'string' ? rawComment : '';
  const rawVariation = safeGetOwn(rawRow, 'variation');
  const variation =
    typeof rawVariation === 'string' && rawVariation ? rawVariation : null;
  const rawCreatedAt = safeGetOwn(rawRow, 'created_at');
  const createdAt = typeof rawCreatedAt === 'string' ? rawCreatedAt : '';
  const rawEditedAt = safeGetOwn(rawRow, 'edited_at');
  const editedAt =
    typeof rawEditedAt === 'string' && rawEditedAt ? rawEditedAt : null;

  const item: ReviewItem = {
    id,
    author_name: 'Reviewer',
    rating_star: ratingStar,
    rating_exact: ratingExact,
    comment,
    variation,
    created_at: createdAt,
    platform_created_at:
      sanitizeReviewTimestamp(safeGetOwn(rawRow, 'platform_created_at')) ??
      undefined,
    edited_at: editedAt,
    seller_reply: null,
    seller_reply_at: null,
    origin,
    reviewer_type: reviewerType,
    ...(isVerifiedBuyer !== undefined
      ? { is_verified_buyer: isVerifiedBuyer }
      : {}),
    upvotes,
    downvotes,
    report_count: reports,
    helpfulness_weight: helpfulnessWeight,
    include_in_rating: includeInRating,
    criteria_ratings: {},
    criteria_version: null,
    verdict,
    fake_probability: rawFakeProb,
    flag_category: flagCategory,
    reason: null,
    signals: isPlainRecord(rawSignals) ? rawSignals : null,
    images: [],
    value_tier: null,
    ...(writerVerdict ? { writer_verdict: writerVerdict } : {}),
    ...(writerPoints.pros.length > 0 ? { writer_pros: writerPoints.pros } : {}),
    ...(writerPoints.cons.length > 0 ? { writer_cons: writerPoints.cons } : {}),
  };
  item.trust_assessment = evaluateReviewTrustAssessment(item, {
    verdict: rawWriterVerdict,
    points: safeIsArray(rawPoints) ? rawPoints : null,
  });
  return item;
}

/**
 * Eligibility-filtered, PostgREST-paginated reader for `get_item_review_highlights`.
 * Unlike `getCachedMasterProductReviews` (which returns only the newest 50 reviews
 * for the initial UI listing page), this pages through all eligible reviews across
 * clustered listings and item-direct community/expert reviews via `fetchAllRows`,
 * filtering out excluded/fake/unanalyzed rows (`include_in_rating = false` or
 * `helpfulness_weight <= 0`) at the database level so older high-trust verified
 * reviews are always considered.
 */
export async function queryMasterProductReviewHighlights(
  masterProductId: string,
  itemId?: string | null,
  clientOverride?: Pick<RateSchemaClient, 'from'> | null,
  maxScanRowsOverride?: number
): Promise<SelectVerifiedReviewHighlightsResult> {
  const cleanMasterId = sanitizeWindowEntityId(masterProductId);
  if (!cleanMasterId) {
    return EMPTY_REVIEW_HIGHLIGHTS_RESULT;
  }

  const maxScanCap =
    typeof maxScanRowsOverride === 'number' &&
    Number.isFinite(maxScanRowsOverride) &&
    maxScanRowsOverride >= 1
      ? Math.min(
          MAX_HIGHLIGHT_REVIEW_SCAN_ROWS,
          Math.floor(maxScanRowsOverride)
        )
      : MAX_HIGHLIGHT_REVIEW_SCAN_ROWS;

  const supabase = (clientOverride ?? getRateClient()) as unknown as {
    from: (table: string) => Record<string, unknown>;
  };

  let parentItemId = sanitizeOptionalHighlightItemUuid(itemId);
  if (!parentItemId) {
    const masterTable = supabase.from('master_products') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string
        ) => {
          maybeSingle: () => PromiseLike<unknown>;
        };
      };
    };
    const rawMasterRes = await masterTable
      .select('item_id')
      .eq('id', cleanMasterId)
      .maybeSingle();
    if (!isPlainRecord(rawMasterRes)) {
      throw new RateDataUnavailableError(
        'mcp highlight reviews master item lookup',
        { message: 'Malformed database response envelope' }
      );
    }
    const masterErrorProp = safeReadOwnEnvelopeProp(rawMasterRes, 'error');
    const masterDataProp = safeReadOwnEnvelopeProp(rawMasterRes, 'data');
    const masterStatusState = readOwnHttpStatusState(rawMasterRes);
    if (!masterErrorProp.ok || !masterDataProp.ok) {
      throw new RateDataUnavailableError(
        'mcp highlight reviews master item lookup',
        { message: 'Unreadable database response envelope' }
      );
    }
    if (!masterDataProp.present && !masterErrorProp.present) {
      throw new RateDataUnavailableError(
        'mcp highlight reviews master item lookup',
        { message: 'Empty database response envelope' }
      );
    }
    const err = masterErrorProp.present ? masterErrorProp.value : null;
    const hasExplicitError = err !== null && err !== undefined;
    if (!masterStatusState.ok) {
      if (hasExplicitError && isRateDataUnavailableError(err)) {
        throw err;
      }
      throw new RateDataUnavailableError(
        'mcp highlight reviews master item lookup',
        {
          message:
            masterStatusState.raw === 0
              ? 'HTTP 0'
              : 'Invalid database response HTTP status',
        }
      );
    }
    const masterStatus = masterStatusState.status;
    if (hasExplicitError) {
      if (!isMissingHighlightReviewSchemaError(err, masterStatus)) {
        if (isRateDataUnavailableError(err)) {
          throw err;
        }
        const msgProp = safeReadOwnEnvelopeProp(err, 'message');
        let msg: unknown = msgProp.ok ? msgProp.value : null;
        if (typeof msg !== 'string' && isErrorInstance(err)) {
          try {
            msg = err.message;
          } catch {
            msg = null;
          }
        }
        throw new RateDataUnavailableError(
          'mcp highlight reviews master item lookup',
          {
            message:
              typeof msg === 'string' && msg.trim()
                ? msg
                : 'mcp highlight reviews master item lookup failed',
          }
        );
      }
    } else if (isErrorlessEnvelopeHttpFailureStatus(masterStatus)) {
      throw new RateDataUnavailableError(
        'mcp highlight reviews master item lookup',
        { message: `HTTP ${masterStatus}` }
      );
    } else {
      if (!masterDataProp.present) {
        throw new RateDataUnavailableError(
          'mcp highlight reviews master item lookup',
          { message: 'Malformed database response envelope' }
        );
      }
      const masterRow = masterDataProp.value;
      if (masterRow !== null && !isPlainRecord(masterRow)) {
        throw new RateDataUnavailableError(
          'mcp highlight reviews master item lookup',
          { message: 'Malformed database response data' }
        );
      }
      if (isPlainRecord(masterRow)) {
        parentItemId = sanitizeOptionalHighlightItemUuid(
          safeGetOwn(masterRow, 'item_id')
        );
      }
    }
  }

  type ChainableReviewQuery = {
    select: (cols: string, opts?: { count?: 'exact' }) => ChainableReviewQuery;
    eq: (col: string, val: unknown) => ChainableReviewQuery;
    not: (col: string, op: string, val: unknown) => ChainableReviewQuery;
    is: (col: string, val: null) => ChainableReviewQuery;
    filter: (col: string, op: string, val: unknown) => ChainableReviewQuery;
    or: (filters: string) => ChainableReviewQuery;
    order: (
      col: string,
      opts?: { ascending?: boolean; nullsFirst?: boolean }
    ) => ChainableReviewQuery;
    range: (from: number, to: number) => PromiseLike<unknown>;
  };

  const fetchBoundedEligibleRows = async (
    label: string,
    cap: number,
    ignoreMissingSchema: boolean,
    buildQuery: () => ChainableReviewQuery
  ): Promise<Record<string, unknown>[]> => {
    const fetched = await fetchAllRows<Record<string, unknown>>(
      label,
      async (from, to) => {
        if (from >= cap) {
          return { data: [], error: null };
        }
        const cappedTo = Math.min(to, cap - 1);
        const rawRes = await buildQuery()
          .or('helpfulness_weight.gt.0,helpfulness_weight.is.null')
          .order('helpfulness_weight', { ascending: false, nullsFirst: false })
          .order('upvotes', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, cappedTo);
        return normalizeHighlightPagedDbResponse(rawRes, {
          ignoreMissingSchema,
        });
      }
    );
    return fetched.length > cap ? fetched.slice(0, cap) : fetched;
  };

  const reviewsTable = () =>
    supabase.from('reviews') as unknown as ChainableReviewQuery;

  // Enforce `maxScanCap` as a single global row budget across expert, listing,
  // and item-direct review scans so one request never multiplies row reads.
  let remainingGlobalRows = maxScanCap;
  const expertBudget = Math.min(200, Math.ceil(remainingGlobalRows / 4));
  const [listingExpertRows, itemDirectExpertRows] = await Promise.all([
    expertBudget > 0
      ? fetchBoundedEligibleRows(
          'mcp listing expert review highlights',
          expertBudget,
          false,
          () =>
            reviewsTable()
              .select(HIGHLIGHT_LISTING_EXPERT_REVIEW_SELECT, {
                count: 'exact',
              })
              .eq('products.cluster_id', cleanMasterId)
              .eq('reviewer_type', 'expert')
        )
      : Promise.resolve([] as Record<string, unknown>[]),
    parentItemId && expertBudget > 0
      ? fetchBoundedEligibleRows(
          'mcp item-direct expert review highlights',
          expertBudget,
          true,
          () =>
            reviewsTable()
              .select(HIGHLIGHT_ITEM_DIRECT_EXPERT_REVIEW_SELECT, {
                count: 'exact',
              })
              .is('product_id', null)
              .filter('item_id', 'eq', parentItemId)
              .eq('reviewer_type', 'expert')
        )
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);
  remainingGlobalRows = Math.max(
    0,
    remainingGlobalRows - listingExpertRows.length - itemDirectExpertRows.length
  );

  const listingAnalyzedRows =
    remainingGlobalRows > 0
      ? await fetchBoundedEligibleRows(
          'mcp listing review highlights',
          remainingGlobalRows,
          false,
          () =>
            reviewsTable()
              .select(HIGHLIGHT_LISTING_ANALYZED_REVIEW_SELECT, {
                count: 'exact',
              })
              .eq('products.cluster_id', cleanMasterId)
              .not('review_flags.include_in_rating', 'is', false)
        )
      : [];
  remainingGlobalRows = Math.max(
    0,
    remainingGlobalRows - listingAnalyzedRows.length
  );

  const itemDirectAnalyzedRows =
    parentItemId && remainingGlobalRows > 0
      ? await fetchBoundedEligibleRows(
          'mcp item-direct review highlights',
          remainingGlobalRows,
          true,
          () =>
            reviewsTable()
              .select(HIGHLIGHT_ITEM_DIRECT_ANALYZED_REVIEW_SELECT, {
                count: 'exact',
              })
              .is('product_id', null)
              .filter('item_id', 'eq', parentItemId)
              .not('review_flags.include_in_rating', 'is', false)
        )
      : [];

  const seenIds = new Set<string>();
  const normalizedReviews: ReviewItem[] = [];
  const allBatches = [
    listingAnalyzedRows,
    itemDirectAnalyzedRows,
    listingExpertRows,
    itemDirectExpertRows,
  ];
  for (let b = 0; b < allBatches.length; b += 1) {
    const batch = allBatches[b]!;
    for (let i = 0; i < batch.length; i += 1) {
      const row = batch[i];
      if (!isPlainRecord(row)) continue;
      const rowId = safeStringOrEmpty(safeGetOwn(row, 'id'));
      if (!rowId || seenIds.has(rowId)) continue;
      seenIds.add(rowId);
      const mapped = mapRawHighlightReviewRowToItem(row);
      if (mapped) {
        normalizedReviews.push(mapped);
      }
    }
  }

  return selectVerifiedReviewHighlights(normalizedReviews, {
    limit: MAX_MCP_HIGHLIGHT_ITEMS,
    citationUrl: CANONICAL_RATE_ORIGIN,
  });
}

const reviewHighlightsInFlight = new Map<
  string,
  Promise<SelectVerifiedReviewHighlightsResult>
>();

export interface GetCachedReviewHighlightsOptions {
  readonly productSlug?: string | null;
  readonly cacheWrapper?: typeof withRateDataCache;
  readonly queryFn?: (
    masterProductId: string,
    itemId: string | null
  ) => Promise<SelectVerifiedReviewHighlightsResult>;
  readonly inFlightMap?: Map<
    string,
    Promise<SelectVerifiedReviewHighlightsResult>
  >;
}

export function buildReviewHighlightsCacheTags(
  masterProductId: string,
  productSlug?: string | null
): string[] {
  const cleanMasterId = sanitizeWindowEntityId(masterProductId);
  const tags: string[] = [RATE_CACHE_TAGS.REVIEWS];
  if (cleanMasterId) {
    tags.push(masterReviewsCacheTag(cleanMasterId));
  }
  const cleanSlug =
    typeof productSlug === 'string'
      ? productSlug
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  if (cleanSlug && /^[a-z0-9._-]{1,120}$/.test(cleanSlug)) {
    tags.push(productCacheTag(cleanSlug));
  }
  return tags;
}

/**
 * Tag-revalidated cached wrapper for `queryMasterProductReviewHighlights`.
 * Caches only the compact top-10 formatted highlight snapshot + full-history
 * counts (`< 10 KB` JSON, well within Next.js's 2 MB Data Cache entry limit)
 * via `withRateDataCache` (`rate:reviews` + `masterReviewsCacheTag(id)`), and
 * coalesces concurrent in-flight misses on the same warm instance without
 * holding settled entries in a module-level TTL map so `revalidateTag(...)`
 * refreshes warm instances immediately.
 */
export async function getCachedMasterProductReviewHighlights(
  masterProductId: string,
  itemId?: string | null,
  options?: GetCachedReviewHighlightsOptions
): Promise<SelectVerifiedReviewHighlightsResult> {
  const cleanMasterId = sanitizeWindowEntityId(masterProductId);
  if (!cleanMasterId) {
    return EMPTY_REVIEW_HIGHLIGHTS_RESULT;
  }
  const cleanItemId = sanitizeOptionalHighlightItemUuid(itemId) ?? '';
  const cleanSlug =
    typeof options?.productSlug === 'string'
      ? options.productSlug
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  const inFlightKey = `${cleanMasterId}|${cleanItemId || 'auto'}|${cleanSlug}`;
  const useDefaultInFlight = !options?.cacheWrapper && !options?.queryFn;
  const activeInFlightMap =
    options?.inFlightMap ??
    (useDefaultInFlight ? reviewHighlightsInFlight : null);

  if (activeInFlightMap) {
    const existingInFlight = activeInFlightMap.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight;
    }
  }

  const cacheWrapper = options?.cacheWrapper ?? withRateDataCache;
  const queryFn = options?.queryFn ?? queryMasterProductReviewHighlights;
  const tags = buildReviewHighlightsCacheTags(cleanMasterId, cleanSlug || null);

  const runCachedQuery = cacheWrapper(
    async () => queryFn(cleanMasterId, cleanItemId || null),
    [
      'rate-mcp-review-highlights',
      cleanMasterId,
      cleanItemId || 'auto',
      cleanSlug || 'no-slug',
    ],
    {
      revalidate: REVIEW_HIGHLIGHTS_REVALIDATE_SEC,
      tags,
    }
  );

  if (!activeInFlightMap) {
    return runCachedQuery();
  }

  const inFlight = runCachedQuery().finally(() => {
    if (activeInFlightMap.get(inFlightKey) === inFlight) {
      activeInFlightMap.delete(inFlightKey);
    }
  });

  if (activeInFlightMap.size >= MAX_REVIEW_HIGHLIGHTS_INFLIGHT_ENTRIES) {
    const oldestKey = activeInFlightMap.keys().next().value;
    if (oldestKey !== undefined) {
      activeInFlightMap.delete(oldestKey);
    }
  }
  activeInFlightMap.set(inFlightKey, inFlight);

  return inFlight;
}

function materializeReviewHighlightsSnapshot(
  snapshot: unknown,
  options: {
    readonly limit: number;
    readonly citationUrl: string;
    readonly fallbackLatestReviewIso: string | null;
  }
): SelectVerifiedReviewHighlightsResult | null {
  if (!isPlainRecord(snapshot)) return null;
  const rawHighlights = safeGetOwn(snapshot, 'highlights');
  if (!safeIsArray(rawHighlights)) return null;

  const boundedLimit = Math.max(
    1,
    Math.min(MAX_MCP_HIGHLIGHT_ITEMS, Math.floor(options.limit || 5))
  );
  const reviewAnchorUrl = `${options.citationUrl}#jreviews-section`;
  const rawItems = denseArrayElements<unknown>(
    rawHighlights,
    MAX_MCP_HIGHLIGHT_ITEMS
  ).filter((item): item is FormattedReviewHighlight => isPlainRecord(item));
  const highlights: FormattedReviewHighlight[] = rawItems
    .slice(0, boundedLimit)
    .map((item) => ({
      ...item,
      canonical_citation_url: reviewAnchorUrl,
    }));

  const rawTier = safeGetOwn(snapshot, 'selectionTier');
  const selectionTier: ReviewHighlightSelectionTier =
    rawTier === 'high_trust_verified' ||
    rawTier === 'verified_fallback' ||
    rawTier === 'none'
      ? rawTier
      : highlights.length > 0
        ? 'verified_fallback'
        : 'none';
  const eligibleVerifiedCount = toSafeNonNegativeInt(
    safeGetOwn(snapshot, 'eligibleVerifiedCount'),
    rawItems.length
  );
  const highTrustVerifiedCount = toSafeNonNegativeInt(
    safeGetOwn(snapshot, 'highTrustVerifiedCount'),
    selectionTier === 'high_trust_verified' ? rawItems.length : 0
  );
  const snapshotLatestIso = resolveValidIsoTimestamp(
    safeGetOwn(snapshot, 'latestReviewIso')
  );
  const mergedLatest = resolveNewestFreshnessIso([
    snapshotLatestIso,
    options.fallbackLatestReviewIso,
  ]);
  return {
    selectionTier,
    eligibleVerifiedCount,
    highTrustVerifiedCount,
    latestReviewIso:
      mergedLatest !== DATA_FRESHNESS_UNKNOWN ? mergedLatest : null,
    highlights,
  };
}

export async function executeGetItemReviewHighlights(
  rawArgs: z.infer<typeof GetItemReviewHighlightsInputSchema>,
  readers: McpInsightsDataReaders
): Promise<McpInsightsToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = safeNowIso(readers);
  const limit = Math.max(1, Math.min(MAX_MCP_HIGHLIGHT_ITEMS, rawArgs.limit));

  const { resolvedSlug, resolvedItemId, mmPin, specPin, unresolvedVariantPin } =
    await resolveCatalogSlugTarget(rawArgs.slug, readers);

  const rawStoredProduct = unresolvedVariantPin
    ? null
    : await readers.getCachedMasterProductBySlug(resolvedSlug);
  const storedProduct = isPlainRecord(rawStoredProduct)
    ? (rawStoredProduct as unknown as MasterProduct)
    : null;
  if (!storedProduct) {
    return buildInsightsToolResult(
      {
        ok: false,
        tool: 'get_item_review_highlights',
        code: 'NOT_FOUND',
        error: 'Item not found in Rate verified catalog',
        requested_slug: rawArgs.slug,
        canonical_citation_url: CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  const category = getMasterProductCategorySlug(storedProduct);
  const product = applyCategorySpecTemplate(category, storedProduct);
  const productId = safeStringOrEmpty(safeGetOwn(product, 'id'));
  const productSlug = safeStringOrEmpty(safeGetOwn(product, 'slug'));
  if (
    typeof readers.getCachedMasterProductOffers === 'function' &&
    ((mmPin !== null && !slugSatisfiesMillimeterPin(productSlug, mmPin)) ||
      (specPin !== null && !slugSatisfiesMcpSpecPin(productSlug, specPin)))
  ) {
    const fetchedPinOffers =
      await readers.getCachedMasterProductOffers(productId);
    const unscopedPinOffers = denseArrayElements<unknown>(
      fetchedPinOffers
    ).filter((o): o is MerchantOffer => isPlainRecord(o));
    const pinMatches =
      mmPin !== null
        ? scopeOffersByMillimeterPin({
            product,
            offers: unscopedPinOffers,
            pin: mmPin,
          }).matches
        : specPin !== null
          ? scopeOffersByMcpSpecPin({
              product,
              offers: unscopedPinOffers,
              pin: specPin,
            }).matches
          : true;
    if (!pinMatches) {
      return buildInsightsToolResult(
        {
          ok: false,
          tool: 'get_item_review_highlights',
          code: 'NOT_FOUND',
          error: 'Item not found in Rate verified catalog',
          requested_slug: rawArgs.slug,
          canonical_citation_url: CANONICAL_RATE_ORIGIN,
          observed_at: snapshotAt,
          freshness_source: 'cache_snapshot',
        },
        true
      );
    }
  }
  const itemId =
    resolvedItemId ?? safeStringOrNull(safeGetOwn(product, 'item_id'));

  const productHref = getMasterProductHref(product);
  const productCitationUrl = buildCanonicalRateUrl(productHref);
  const reviewsCitationUrl = `${productCitationUrl}#jreviews-section`;

  const readPoints = readers.getCachedMasterProductPoints;
  const readHighlights = readers.getMasterProductReviewHighlights;
  const [fetchedReviews, rawHighlightSnapshot, rawPointsData] =
    await Promise.all([
      readers.getCachedMasterProductReviews(productId),
      typeof readHighlights === 'function'
        ? readHighlights(productId, itemId, { productSlug })
        : Promise.resolve(null),
      typeof readPoints === 'function'
        ? readPoints(productId, productSlug, category, itemId)
        : Promise.resolve({ rows: [], reviewCount: 0 }),
    ]);

  const rawReviews = denseArrayElements<unknown>(fetchedReviews).filter(
    (r): r is ReviewItem => isPlainRecord(r)
  );
  const rawReviewSummary = await readers.getCachedMasterProductReviewSummary(
    productId,
    rawReviews
  );
  const reviewSummary = isPlainRecord(rawReviewSummary)
    ? (rawReviewSummary as unknown as ReviewAnalysisSummary)
    : null;

  const pointsRec = isPlainRecord(rawPointsData) ? rawPointsData : null;
  const storedPointRows = denseArrayElements<StoredProductPointRow>(
    pointsRec ? safeGetOwn(pointsRec, 'rows') : []
  );
  const storedPointReviewCount = toSafeNonNegativeInt(
    pointsRec ? safeGetOwn(pointsRec, 'reviewCount') : 0,
    0
  );

  const pointsSelection = selectProductPoints(storedPointRows, {
    categorySlug: category,
    pointsReviewCount: storedPointReviewCount,
  });

  let pointsSource: 'product_points' | 'review_summary_fallback' | 'none' =
    'none';
  let pointsMethod: 'ai' | 'code' | 'review_summary' | null = null;
  let pointsUpdatedAt: string | null = null;
  let pointsBackingReviewCount = 0;
  let pros: Array<Record<string, unknown>> = [];
  let cons: Array<Record<string, unknown>> = [];

  if (
    pointsSelection &&
    (pointsSelection.pros.length > 0 || pointsSelection.cons.length > 0)
  ) {
    pointsSource = 'product_points';
    pointsMethod = pointsSelection.method;
    pointsUpdatedAt = resolveValidIsoTimestamp(pointsSelection.updatedAt);
    pointsBackingReviewCount = toSafeNonNegativeInt(
      pointsSelection.reviewCount,
      0
    );
    pros = pointsSelection.pros.map((pt) => ({
      id: sanitizePublicText(pt.id, 80),
      label: sanitizeReviewHighlightText(pt.label, 200),
      criterion_key: pt.criterionKey
        ? sanitizePublicText(pt.criterionKey, 64)
        : null,
      reviewer_count: toSafeNonNegativeInt(pt.reviewerCount, 1),
      support_weight: normalizeFiniteNumber(roundScore(pt.support, 2)),
      has_expert: Boolean(pt.hasExpert),
      method: pt.method,
      canonical_citation_url: reviewsCitationUrl,
    }));
    cons = pointsSelection.cons.map((pt) => ({
      id: sanitizePublicText(pt.id, 80),
      label: sanitizeReviewHighlightText(pt.label, 200),
      criterion_key: pt.criterionKey
        ? sanitizePublicText(pt.criterionKey, 64)
        : null,
      reviewer_count: toSafeNonNegativeInt(pt.reviewerCount, 1),
      support_weight: normalizeFiniteNumber(roundScore(pt.support, 2)),
      has_expert: Boolean(pt.hasExpert),
      method: pt.method,
      canonical_citation_url: reviewsCitationUrl,
    }));
  } else {
    const fallbackPros = denseArrayElements<unknown>(
      safeGetOwn(reviewSummary, 'pros'),
      6
    )
      .map((s) => sanitizeReviewHighlightText(s, 200))
      .filter(Boolean);
    const fallbackCons = denseArrayElements<unknown>(
      safeGetOwn(reviewSummary, 'cons'),
      6
    )
      .map((s) => sanitizeReviewHighlightText(s, 200))
      .filter(Boolean);
    if (fallbackPros.length > 0 || fallbackCons.length > 0) {
      pointsSource = 'review_summary_fallback';
      pointsMethod = 'review_summary';
      pointsBackingReviewCount = toSafeNonNegativeInt(
        safeGetOwn(reviewSummary, 'total_analyzed'),
        0
      );
      pros = fallbackPros.map((label, idx) => ({
        id: `summary_pro_${idx + 1}`,
        label,
        criterion_key: null,
        reviewer_count: null,
        support_weight: null,
        has_expert: false,
        method: 'review_summary',
        canonical_citation_url: reviewsCitationUrl,
      }));
      cons = fallbackCons.map((label, idx) => ({
        id: `summary_con_${idx + 1}`,
        label,
        criterion_key: null,
        reviewer_count: null,
        support_weight: null,
        has_expert: false,
        method: 'review_summary',
        canonical_citation_url: reviewsCitationUrl,
      }));
    }
  }

  const firstPageReviewsSelection = selectVerifiedReviewHighlights(rawReviews, {
    limit,
    citationUrl: productCitationUrl,
  });
  const selectedReviews =
    materializeReviewHighlightsSnapshot(rawHighlightSnapshot, {
      limit,
      citationUrl: productCitationUrl,
      fallbackLatestReviewIso: firstPageReviewsSelection.latestReviewIso,
    }) ?? firstPageReviewsSelection;

  const { observedAt: productObservedAt, freshnessSource: baseFreshness } =
    resolveProductObservedAt(product, snapshotAt);
  const newestEvidenceRaw = resolveNewestFreshnessIso([
    pointsUpdatedAt,
    selectedReviews.latestReviewIso,
    baseFreshness !== 'cache_snapshot' ? productObservedAt : null,
  ]);
  const hasRealFreshness = newestEvidenceRaw !== DATA_FRESHNESS_UNKNOWN;
  const effectiveObservedAt = hasRealFreshness
    ? newestEvidenceRaw
    : productObservedAt;
  const effectiveFreshnessSource =
    pointsUpdatedAt && pointsUpdatedAt === newestEvidenceRaw
      ? 'product_points'
      : selectedReviews.latestReviewIso &&
          selectedReviews.latestReviewIso === newestEvidenceRaw
        ? 'reviews'
        : baseFreshness;

  const rawAiSummary = safeGetOwn(reviewSummary, 'ai_summary');

  return buildInsightsToolResult({
    ok: true,
    tool: 'get_item_review_highlights',
    canonical_citation_url: productCitationUrl,
    observed_at: effectiveObservedAt,
    freshness_source: effectiveFreshnessSource,
    item: buildPublicProductHeader(
      product,
      category,
      locale,
      productCitationUrl,
      mmPin?.pin ?? specPin?.pin ?? null
    ),
    clustered_points: {
      source: pointsSource,
      method: pointsMethod,
      backing_review_count: pointsBackingReviewCount,
      available_criteria: pointsSelection
        ? pointsSelection.availableCriteria
        : [],
      updated_at: pointsUpdatedAt,
      pros,
      cons,
      canonical_citation_url: reviewsCitationUrl,
    },
    trust_summary: {
      trust_model: 'review_trust_v2_6_axis',
      authenticity_threshold: HIGH_TRUST_AUTHENTICITY_THRESHOLD,
      total_analyzed: toSafeNonNegativeInt(
        safeGetOwn(reviewSummary, 'total_analyzed'),
        rawReviews.length
      ),
      authentic_pct:
        toSafeFiniteNumberOrNull(safeGetOwn(reviewSummary, 'authentic_pct')) ??
        0,
      suspicious_pct:
        toSafeFiniteNumberOrNull(safeGetOwn(reviewSummary, 'suspicious_pct')) ??
        0,
      fake_pct:
        toSafeFiniteNumberOrNull(safeGetOwn(reviewSummary, 'fake_pct')) ?? 0,
      ai_summary: rawAiSummary
        ? sanitizeReviewHighlightText(rawAiSummary, 500)
        : null,
    },
    review_highlights: {
      selection_tier: selectedReviews.selectionTier,
      eligible_verified_count: selectedReviews.eligibleVerifiedCount,
      high_trust_verified_count: selectedReviews.highTrustVerifiedCount,
      returned_count: selectedReviews.highlights.length,
      max_limit: limit,
      items: selectedReviews.highlights,
      canonical_citation_url: reviewsCitationUrl,
    },
  });
}
