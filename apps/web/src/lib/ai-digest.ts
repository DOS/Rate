import {
  EXTENSION_MARKETPLACES,
  type ExtensionMarketplace,
} from '@repo/shared-data/rules';
import {
  HAS_CONTROL_CHAR_RE,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from './client-guards';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from './canonical-category-slugs';
import {
  formatListingPrice,
  formatPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from './locale-format';
import { localizedDealProductName } from './product-display-title';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatStarsText,
} from './rating-display';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
  DealRadarRatingSource,
  DealRadarVerdict,
} from '@/server/rate/deals';

export const AI_DIGEST_CANONICAL_ORIGIN = 'https://rate.vn';
export const AI_DIGEST_SCHEMA_VERSION = '1.0';
export const AI_DIGEST_MIN_LIMIT = 1;
export const AI_DIGEST_MAX_LIMIT = 20;
export const AI_DIGEST_DEFAULT_LIMIT = 10;
export const AI_DIGEST_MIN_TRUST = 0;
export const AI_DIGEST_MAX_TRUST = 100;
export const AI_DIGEST_DEFAULT_OFFICIAL_ONLY = false;
export const AI_DIGEST_DEFAULT_PLATFORM = 'all' as const;
export const AI_DIGEST_DEFAULT_MIN_TRUST = 0;

export const AI_DIGEST_PLATFORMS = EXTENSION_MARKETPLACES;
export type AiDigestPlatform = ExtensionMarketplace | 'all';

export const AI_DIGEST_FORMATS = ['json', 'markdown', 'shorts'] as const;
export type AiDigestFormat = (typeof AI_DIGEST_FORMATS)[number];

export const AI_DIGEST_LOCALES = ['vi', 'en'] as const;
export type AiDigestLocale = (typeof AI_DIGEST_LOCALES)[number];

export const AI_DIGEST_VERDICTS = [
  'lowest_current_price',
  'best_market_deal',
  'inflated_fake_sale',
] as const;
export type AiDigestDealVerdict = (typeof AI_DIGEST_VERDICTS)[number];

export const AI_DIGEST_COMPARISON_SCOPE = 'current_market_offers' as const;
export type AiDigestComparisonScope = typeof AI_DIGEST_COMPARISON_SCOPE;

const VALID_RATING_SOURCES: ReadonlySet<DealRadarRatingSource> =
  new Set<DealRadarRatingSource>(['expert', 'buyer', 'marketplace', 'none']);

const FORMAT_SET: ReadonlySet<string> = new Set(AI_DIGEST_FORMATS);
const LOCALE_SET: ReadonlySet<string> = new Set(AI_DIGEST_LOCALES);
const PLATFORM_SET: ReadonlySet<string> = new Set<string>(AI_DIGEST_PLATFORMS);
const POSITIVE_INT_RE = /^[1-9]\d{0,2}$/;
const TRUST_NUMBER_RE = /^(?:0|[1-9]\d{0,2})(?:\.\d)?$/;
const RISK_SCALE_FACTOR = 1_000_000;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const BIDI_OR_FORMAT_CHAR_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const MARKDOWN_ESCAPE_RE = /[\\[\]()*_`#|<>]/g;
const MAX_URL_LENGTH = 500;
const MAX_PARAM_LENGTH = 64;
const MAX_CANONICAL_HREF_LENGTH = 300;
const MAX_ITEM_SCAN = 250;

const VALID_VERDICTS: ReadonlySet<DealRadarVerdict> = new Set<DealRadarVerdict>(
  ['genuine_all_time_low', 'best_market_deal', 'inflated_fake_sale']
);

export interface AiDigestDealItem {
  id: string;
  verdict: AiDigestDealVerdict;
  comparisonScope: AiDigestComparisonScope;
  productSlug: string;
  productName: string;
  brand: string;
  categorySlug: CanonicalCategorySlug;
  canonicalUrl: string;
  platform: string;
  merchantName: string;
  isOfficialMall: boolean;
  merchantRiskScore: number | null;
  offerUrl: string | null;
  currency: 'VND' | 'PCT';
  priceCurrent: number;
  priceOriginal: number | null;
  marketMedianPrice: number;
  savingsVsMedianVnd: number;
  savingsVsMedianPct: number;
  marketOfferCount: number;
  claimedDiscountPct: number;
  fakeMarkupPct: number;
  ratingSource: DealRadarRatingSource;
  ratingStars5: number | null;
  ratingStarsText: string | null;
  expertRatingStars5: number | null;
  expertRatingStarsText: string | null;
  summary: string;
  observedAt: string | null;
}

export interface AiDigestSpreadItem {
  id: string;
  productSlug: string;
  productName: string;
  brand: string;
  categorySlug: CanonicalCategorySlug;
  canonicalUrl: string;
  currency: 'VND' | 'PCT';
  platformCount: number;
  offerCount: number;
  minPrice: number;
  maxPrice: number;
  medianPrice: number;
  spreadVnd: number;
  spreadPct: number;
  cheapestPlatform: string;
  cheapestMerchantName: string;
  cheapestOfferUrl: string | null;
  priciestPlatform: string;
  priciestMerchantName: string;
  summary: string;
  observedAt: string | null;
}

export interface AiDigestCategoryCount {
  categorySlug: CanonicalCategorySlug;
  count: number;
  genuineDeals: number;
  fakeSaleTraps: number;
  priceSpreadLeaders: number;
}

export interface AiDigestSummary {
  totalClustersAnalyzed: number;
  totalOffersAnalyzed: number;
  totalMerchantsAnalyzed: number;
  genuineDealCount: number;
  fakeSaleTrapCount: number;
  priceSpreadCount: number;
  categoryCount: number;
}

export interface AiDigestPayload {
  schemaVersion: typeof AI_DIGEST_SCHEMA_VERSION;
  generatedAt: string | null;
  comparisonScope: AiDigestComparisonScope;
  locale: AiDigestLocale;
  category: CanonicalCategorySlug | 'all';
  limit: number;
  officialOnly: boolean;
  platform: AiDigestPlatform;
  minTrust: number;
  ratingScale: '5-star';
  canonicalUrl: string;
  summary: AiDigestSummary;
  categoryCounts: AiDigestCategoryCount[];
  genuineDeals: AiDigestDealItem[];
  fakeSaleTraps: AiDigestDealItem[];
  priceSpreadLeaders: AiDigestSpreadItem[];
}

export interface BuildAiDigestOptions {
  locale?: AiDigestLocale;
  category?: CanonicalCategorySlug | 'all';
  limit?: number;
  officialOnly?: boolean;
  platform?: AiDigestPlatform;
  minTrust?: number;
}

function readFiniteNumber(raw: unknown, fallback = 0): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return normalizeZero(raw);
}

function readOptionalFiniteNumber(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  return normalizeZero(raw);
}

function readNonNegativeInt(raw: unknown): number {
  const n = readFiniteNumber(raw, 0);
  if (n <= 0) return 0;
  return normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n)));
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeAiDigestText(raw, 64);
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * Sanitizes untrusted text for JSON and Markdown digest outputs: strips
 * control/bidi chars and lone UTF-16 surrogates, converts Unicode em/en-dashes
 * to ASCII hyphens, collapses whitespace, and enforces a UTF-16-safe bound.
 */
export function sanitizeAiDigestText(raw: unknown, maxLen = 240): string {
  if (raw === null || raw === undefined) return '';
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    text = String(raw);
  } else {
    return '';
  }
  const bound =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.trunc(maxLen)
      : 240;
  const preBounded =
    text.length > bound * 4 ? sliceUtf16Safe(text, bound * 4) : text;
  const cleaned = sanitizeLoneSurrogates(preBounded)
    .replace(BIDI_OR_FORMAT_CHAR_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(EM_EN_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, bound).trim();
}

/**
 * Escapes Markdown syntax in sanitized catalog strings so untrusted names
 * cannot break tables or inject arbitrary links/HTML.
 */
export function sanitizeAiDigestMarkdownCell(
  raw: unknown,
  maxLen = 240
): string {
  const clean = sanitizeAiDigestText(raw, maxLen);
  if (!clean) return '';
  return clean.replace(MARKDOWN_ESCAPE_RE, '\\$&');
}

/**
 * Normalizes a Rate product/page href into a canonical https://rate.vn URL.
 * Rejects non-HTTP(S) schemes, foreign origins, credentials, and fragments.
 */
export function toCanonicalRateUrl(
  rawHref: unknown,
  fallbackPath = '/deals'
): string {
  const fallback = `${AI_DIGEST_CANONICAL_ORIGIN}${
    fallbackPath.startsWith('/') ? fallbackPath : `/${fallbackPath}`
  }`;
  if (typeof rawHref !== 'string') return fallback;
  const cleaned = sanitizeLoneSurrogates(rawHref).trim();
  if (
    !cleaned ||
    cleaned.length > MAX_CANONICAL_HREF_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(cleaned) ||
    cleaned.startsWith('//')
  ) {
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = cleaned.startsWith('/')
      ? new URL(cleaned, AI_DIGEST_CANONICAL_ORIGIN)
      : new URL(cleaned);
  } catch {
    return fallback;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return fallback;
  }
  if (parsed.username || parsed.password) {
    return fallback;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== 'rate.vn' && hostname !== 'www.rate.vn') {
    return fallback;
  }
  const pathname = parsed.pathname.startsWith('/')
    ? parsed.pathname
    : `/${parsed.pathname}`;
  const out = new URL(pathname, AI_DIGEST_CANONICAL_ORIGIN);
  out.search = parsed.search;
  out.hash = '';
  return out.toString().replace(EM_EN_DASH_RE, '-');
}

/**
 * Sanitizes an external merchant offer URL, allowing only http(s) URLs
 * without credentials, control characters, or lone surrogates.
 */
export function sanitizeExternalOfferUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(rawUrl).trim();
  if (
    !cleaned ||
    cleaned.length > MAX_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(cleaned)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const out = parsed.toString();
  if (out.length > MAX_URL_LENGTH || EM_EN_DASH_RE.test(out)) {
    return null;
  }
  return out;
}

/** Strict parser for `format=json|markdown|shorts` (defaults to `json`). */
export function parseAiDigestFormatStrict(
  raw: string | undefined
): AiDigestFormat | null {
  if (raw === undefined) return 'json';
  if (
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!FORMAT_SET.has(normalized)) return null;
  return normalized as AiDigestFormat;
}

/** Strict parser for `locale=vi|en` (defaults to `vi`). */
export function parseAiDigestLocaleStrict(
  raw: string | undefined
): AiDigestLocale | null {
  if (raw === undefined) return 'vi';
  if (
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!LOCALE_SET.has(normalized)) return null;
  return normalized as AiDigestLocale;
}

/** Strict parser for optional `category=<canonical slug>` (defaults to `'all'`). */
export function parseAiDigestCategoryStrict(
  raw: string | undefined
):
  | { readonly ok: true; readonly value: CanonicalCategorySlug | 'all' }
  | { readonly ok: false } {
  if (raw === undefined) return { ok: true, value: 'all' };
  if (
    raw.length === 0 ||
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return { ok: false };
  }
  const normalized = raw.trim().toLowerCase();
  if (!isCanonicalCategorySlug(normalized)) {
    return { ok: false };
  }
  return { ok: true, value: normalized };
}

/** Strict parser for `limit=1..20` (defaults to `10`). */
export function parseAiDigestLimitStrict(
  raw: string | undefined
): number | null {
  if (raw === undefined) return AI_DIGEST_DEFAULT_LIMIT;
  if (
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < AI_DIGEST_MIN_LIMIT ||
    parsed > AI_DIGEST_MAX_LIMIT
  ) {
    return null;
  }
  return normalizeZero(parsed);
}

/** Strict parser for `officialOnly=true|false` (defaults to `false`). */
export function parseAiDigestOfficialOnlyStrict(
  raw: string | undefined
): boolean | null {
  if (raw === undefined) return AI_DIGEST_DEFAULT_OFFICIAL_ONLY;
  if (
    raw.length === 0 ||
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return null;
}

/**
 * Strict parser for optional `platform=<allowlisted slug|all>` (case-insensitive,
 * defaults to `'all'`).
 */
export function parseAiDigestPlatformStrict(
  raw: string | undefined
): AiDigestPlatform | null {
  if (raw === undefined) return AI_DIGEST_DEFAULT_PLATFORM;
  if (
    raw.length === 0 ||
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'all') return 'all';
  if (!PLATFORM_SET.has(normalized)) return null;
  return normalized as ExtensionMarketplace;
}

/**
 * Strict parser for `minTrust=0..100` (finite number with at most 1 decimal
 * place, step `0.1`, defaults to `0`). Bounds cache-key cardinality and maps
 * to `merchantRiskScore <= 100 - minTrust`, failing closed on null/unknown
 * merchant risk when `minTrust > 0`.
 */
export function parseAiDigestMinTrustStrict(
  raw: string | undefined
): number | null {
  if (raw === undefined) return AI_DIGEST_DEFAULT_MIN_TRUST;
  if (
    raw.length === 0 ||
    raw.length > MAX_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    sanitizeLoneSurrogates(raw) !== raw
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (!TRUST_NUMBER_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed < AI_DIGEST_MIN_TRUST ||
    parsed > AI_DIGEST_MAX_TRUST
  ) {
    return null;
  }
  return normalizeZero(parsed);
}

function clampLimit(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return AI_DIGEST_DEFAULT_LIMIT;
  }
  return normalizeZero(
    Math.min(
      AI_DIGEST_MAX_LIMIT,
      Math.max(AI_DIGEST_MIN_LIMIT, Math.trunc(raw))
    )
  );
}

function safeFormatMoneyOrPct(
  value: number,
  currency: 'VND' | 'PCT',
  locale: AiDigestLocale,
  categorySlug?: CanonicalCategorySlug
): string {
  const safeVal = sanitizeCurrencyPriceValue(value, currency);
  if (safeVal === null) {
    return currency === 'PCT' ? '0%' : '0';
  }
  return sanitizeAiDigestText(
    formatListingPrice(safeVal, currency, locale, { categorySlug }),
    64
  );
}

function encodeMarkdownLinkUrl(rawUrl: string): string {
  return rawUrl.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function buildDealSummary(
  item: {
    verdict: AiDigestDealVerdict;
    categorySlug: CanonicalCategorySlug;
    currency: 'VND' | 'PCT';
    priceCurrent: number;
    priceOriginal: number | null;
    marketMedianPrice: number;
    savingsVsMedianPct: number;
    fakeMarkupPct: number;
    claimedDiscountPct: number;
    marketOfferCount: number;
    platform: string;
    merchantName: string;
  },
  locale: AiDigestLocale
): string {
  const priceText = safeFormatMoneyOrPct(
    item.priceCurrent,
    item.currency,
    locale,
    item.categorySlug
  );
  const medianText = safeFormatMoneyOrPct(
    item.marketMedianPrice,
    item.currency,
    locale,
    item.categorySlug
  );
  const savingsPct = formatPercent(
    Math.max(0, item.savingsVsMedianPct),
    locale
  );
  const markupPct = formatPercent(Math.max(0, item.fakeMarkupPct), locale);
  const claimedPct = formatPercent(
    Math.max(0, item.claimedDiscountPct),
    locale
  );

  if (item.verdict === 'inflated_fake_sale') {
    if (item.priceOriginal !== null) {
      const originalText = safeFormatMoneyOrPct(
        item.priceOriginal,
        item.currency,
        locale,
        item.categorySlug
      );
      if (locale === 'en') {
        return `Warning: ${item.merchantName} (${item.platform}) lists ${priceText} with claimed -${claimedPct} off from original ${originalText} (+${markupPct} above median ${medianText}, ${item.marketOfferCount} offers).`;
      }
      return `Cảnh báo: ${item.merchantName} (${item.platform}) bán ${priceText}, ghi giảm ${claimedPct} từ giá gốc ${originalText} (cao hơn ${markupPct} so với trung vị ${medianText}, ${item.marketOfferCount} tin bán).`;
    }
    if (locale === 'en') {
      return `Warning: ${item.merchantName} (${item.platform}) lists ${priceText} with claimed -${claimedPct} off; original price inflated +${markupPct} above median ${medianText} (${item.marketOfferCount} offers).`;
    }
    return `Cảnh báo: ${item.merchantName} (${item.platform}) bán ${priceText}, ghi giảm ${claimedPct}; giá gốc cao hơn ${markupPct} so với trung vị ${medianText} (${item.marketOfferCount} tin bán).`;
  }
  if (item.verdict === 'lowest_current_price') {
    if (locale === 'en') {
      return `Lowest current price across ${item.marketOfferCount} offers: ${priceText} on ${item.merchantName} (${item.platform}), -${savingsPct} vs median ${medianText}.`;
    }
    return `Giá thấp nhất hiện tại trong ${item.marketOfferCount} tin bán: ${priceText} tại ${item.merchantName} (${item.platform}), giảm ${savingsPct} so với trung vị ${medianText}.`;
  }
  if (locale === 'en') {
    return `Strong price on ${item.merchantName} (${item.platform}): ${priceText}, -${savingsPct} vs median ${medianText} (${item.marketOfferCount} offers).`;
  }
  return `Giá tốt tại ${item.merchantName} (${item.platform}): ${priceText}, giảm ${savingsPct} so với trung vị ${medianText} (${item.marketOfferCount} tin bán).`;
}

function buildSpreadSummary(
  item: {
    categorySlug: CanonicalCategorySlug;
    currency: 'VND' | 'PCT';
    minPrice: number;
    maxPrice: number;
    spreadPct: number;
    platformCount: number;
    offerCount: number;
    cheapestPlatform: string;
    priciestPlatform: string;
  },
  locale: AiDigestLocale
): string {
  const minText = safeFormatMoneyOrPct(
    item.minPrice,
    item.currency,
    locale,
    item.categorySlug
  );
  const maxText = safeFormatMoneyOrPct(
    item.maxPrice,
    item.currency,
    locale,
    item.categorySlug
  );
  const spreadPct = formatPercent(Math.max(0, item.spreadPct), locale);
  if (locale === 'en') {
    return `${spreadPct} spread across ${item.platformCount} platforms (${item.offerCount} offers): ${minText} on ${item.cheapestPlatform} vs ${maxText} on ${item.priciestPlatform}.`;
  }
  return `Chênh lệch ${spreadPct} qua ${item.platformCount} sàn (${item.offerCount} tin bán): ${minText} tại ${item.cheapestPlatform} so với ${maxText} tại ${item.priciestPlatform}.`;
}

function safeDealVerdict(raw: unknown): DealRadarVerdict {
  return typeof raw === 'string' && VALID_VERDICTS.has(raw as DealRadarVerdict)
    ? (raw as DealRadarVerdict)
    : 'best_market_deal';
}

function mapDigestDealVerdict(raw: unknown): AiDigestDealVerdict {
  const internal = safeDealVerdict(raw);
  if (internal === 'genuine_all_time_low') {
    return 'lowest_current_price';
  }
  return internal;
}

function resolveDealRatingStars5(
  rawRating5: unknown,
  jreviewsScore10: unknown
): number | null {
  if (
    typeof rawRating5 === 'number' &&
    Number.isFinite(rawRating5) &&
    rawRating5 > 0
  ) {
    const stars = displayedScore5(Math.min(5, rawRating5));
    if (stars > 0) return stars;
  }
  return expertScore10ToStars5(jreviewsScore10);
}

function resolveItemRatingProvenance(
  item: CrossPlatformDealRadarItem,
  locale: AiDigestLocale
): {
  ratingSource: DealRadarRatingSource;
  ratingStars5: number | null;
  ratingStarsText: string | null;
  expertRatingStars5: number | null;
  expertRatingStarsText: string | null;
} {
  const rawSource = item.ratingSource;
  const declaredSource: DealRadarRatingSource =
    typeof rawSource === 'string' &&
    VALID_RATING_SOURCES.has(rawSource as DealRadarRatingSource)
      ? (rawSource as DealRadarRatingSource)
      : 'none';
  if (declaredSource === 'none') {
    return {
      ratingSource: 'none',
      ratingStars5: null,
      ratingStarsText: null,
      expertRatingStars5: null,
      expertRatingStarsText: null,
    };
  }
  const rawRating5 = Object.hasOwn(item, 'rawRating5')
    ? item.rawRating5
    : undefined;
  const stars5 = resolveDealRatingStars5(rawRating5, item.jreviewsScore10);
  if (stars5 === null) {
    return {
      ratingSource: 'none',
      ratingStars5: null,
      ratingStarsText: null,
      expertRatingStars5: null,
      expertRatingStarsText: null,
    };
  }
  const starsText = formatStarsText(stars5, locale, 1);
  if (declaredSource === 'expert') {
    return {
      ratingSource: 'expert',
      ratingStars5: stars5,
      ratingStarsText: starsText,
      expertRatingStars5: stars5,
      expertRatingStarsText: starsText,
    };
  }
  return {
    ratingSource: declaredSource,
    ratingStars5: stars5,
    ratingStarsText: starsText,
    expertRatingStars5: null,
    expertRatingStarsText: null,
  };
}

function normalizeDealItem(
  raw: unknown,
  locale: AiDigestLocale
): AiDigestDealItem | null {
  if (!isPlainRecord(raw)) return null;
  const item = raw as unknown as CrossPlatformDealRadarItem;
  if (!isCanonicalCategorySlug(item.categorySlug)) return null;
  const productSlug = sanitizeAiDigestText(item.productSlug, 160);
  if (!productSlug) return null;

  let displayName = '';
  try {
    displayName = localizedDealProductName(item, locale);
  } catch {
    displayName = typeof item.productName === 'string' ? item.productName : '';
  }
  const productName = sanitizeAiDigestText(displayName || productSlug, 200);
  const brand = sanitizeAiDigestText(item.brand, 80);
  const platform = sanitizeAiDigestText(item.platform, 48).toLowerCase();
  const merchantName = sanitizeAiDigestText(item.merchantName, 120) || platform;
  const currency = normalizePriceCurrency(item.currency);
  const priceCurrent = readFiniteNumber(item.priceCurrent, 0);
  const priceOriginal = readOptionalFiniteNumber(item.priceOriginal);
  const marketMedianPrice = readFiniteNumber(item.marketMedianPrice, 0);
  const savingsVsMedianVnd = readFiniteNumber(item.savingsVsMedianVnd, 0);
  const savingsVsMedianPct = readFiniteNumber(item.savingsVsMedianPct, 0);
  const marketOfferCount = readNonNegativeInt(item.marketOfferCount);
  const claimedDiscountPct = readFiniteNumber(item.claimedDiscountPct, 0);
  const fakeMarkupPct = readFiniteNumber(item.fakeMarkupPct, 0);
  const verdict = mapDigestDealVerdict(item.verdict);
  const ratingProvenance = resolveItemRatingProvenance(item, locale);
  const id =
    sanitizeAiDigestText(item.id, 160) ||
    `${productSlug}:${platform}:${verdict}`;

  const out: AiDigestDealItem = {
    id,
    verdict,
    comparisonScope: AI_DIGEST_COMPARISON_SCOPE,
    productSlug,
    productName,
    brand,
    categorySlug: item.categorySlug,
    canonicalUrl: toCanonicalRateUrl(
      item.productHref,
      `/${item.categorySlug}/${productSlug}`
    ),
    platform,
    merchantName,
    isOfficialMall: item.isOfficialMall === true,
    merchantRiskScore: readOptionalFiniteNumber(item.merchantRiskScore),
    offerUrl: sanitizeExternalOfferUrl(item.offerUrl),
    currency,
    priceCurrent,
    priceOriginal,
    marketMedianPrice,
    savingsVsMedianVnd,
    savingsVsMedianPct,
    marketOfferCount,
    claimedDiscountPct,
    fakeMarkupPct,
    ratingSource: ratingProvenance.ratingSource,
    ratingStars5: ratingProvenance.ratingStars5,
    ratingStarsText: ratingProvenance.ratingStarsText,
    expertRatingStars5: ratingProvenance.expertRatingStars5,
    expertRatingStarsText: ratingProvenance.expertRatingStarsText,
    summary: sanitizeAiDigestText(
      buildDealSummary(
        {
          verdict,
          categorySlug: item.categorySlug,
          currency,
          priceCurrent,
          priceOriginal,
          marketMedianPrice,
          savingsVsMedianPct,
          fakeMarkupPct,
          claimedDiscountPct,
          marketOfferCount,
          platform,
          merchantName,
        },
        locale
      ),
      320
    ),
    observedAt: normalizeIsoTimestamp(item.observed_at),
  };
  return out;
}

function normalizeSpreadItem(
  raw: unknown,
  locale: AiDigestLocale
): AiDigestSpreadItem | null {
  if (!isPlainRecord(raw)) return null;
  const item = raw as unknown as CrossPlatformPriceSpreadItem;
  if (!isCanonicalCategorySlug(item.categorySlug)) return null;
  const productSlug = sanitizeAiDigestText(item.productSlug, 160);
  if (!productSlug) return null;

  let displayName = '';
  try {
    displayName = localizedDealProductName(item, locale);
  } catch {
    displayName = typeof item.productName === 'string' ? item.productName : '';
  }
  const productName = sanitizeAiDigestText(displayName || productSlug, 200);
  const brand = sanitizeAiDigestText(item.brand, 80);
  const currency = normalizePriceCurrency(item.currency);
  const platformCount = readNonNegativeInt(item.platformCount);
  const offerCount = readNonNegativeInt(item.offerCount);
  const minPrice = readFiniteNumber(item.minPrice, 0);
  const maxPrice = readFiniteNumber(item.maxPrice, 0);
  const medianPrice = readFiniteNumber(item.medianPrice, 0);
  const spreadVnd = readFiniteNumber(item.spreadVnd, 0);
  const spreadPct = readFiniteNumber(item.spreadPct, 0);
  const cheapestPlatform = sanitizeAiDigestText(
    item.cheapestPlatform,
    48
  ).toLowerCase();
  const cheapestMerchantName =
    sanitizeAiDigestText(item.cheapestMerchantName, 120) || cheapestPlatform;
  const priciestPlatform = sanitizeAiDigestText(
    item.priciestPlatform,
    48
  ).toLowerCase();
  const priciestMerchantName =
    sanitizeAiDigestText(item.priciestMerchantName, 120) || priciestPlatform;
  const id = sanitizeAiDigestText(item.id, 160) || `${productSlug}:spread`;

  return {
    id,
    productSlug,
    productName,
    brand,
    categorySlug: item.categorySlug,
    canonicalUrl: toCanonicalRateUrl(
      item.productHref,
      `/${item.categorySlug}/${productSlug}`
    ),
    currency,
    platformCount,
    offerCount,
    minPrice,
    maxPrice,
    medianPrice,
    spreadVnd,
    spreadPct,
    cheapestPlatform,
    cheapestMerchantName,
    cheapestOfferUrl: sanitizeExternalOfferUrl(item.cheapestOfferUrl),
    priciestPlatform,
    priciestMerchantName,
    summary: sanitizeAiDigestText(
      buildSpreadSummary(
        {
          categorySlug: item.categorySlug,
          currency,
          minPrice,
          maxPrice,
          spreadPct,
          platformCount,
          offerCount,
          cheapestPlatform,
          priciestPlatform,
        },
        locale
      ),
      320
    ),
    observedAt: normalizeIsoTimestamp(item.observed_at),
  };
}

function collectBoundedList<T>(
  rawList: unknown,
  limit: number,
  mapper: (entry: unknown) => T | null
): T[] {
  if (!safeIsArray(rawList)) return [];
  const out: T[] = [];
  const maxScan = Math.min(rawList.length, MAX_ITEM_SCAN);
  for (let i = 0; i < maxScan && out.length < limit; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawList, i)) continue;
    const mapped = mapper(rawList[i]);
    if (mapped !== null) {
      out.push(mapped);
    }
  }
  return out;
}

function buildCategoryCounts(
  genuineDeals: readonly AiDigestDealItem[],
  fakeSaleTraps: readonly AiDigestDealItem[],
  priceSpreadLeaders: readonly AiDigestSpreadItem[]
): AiDigestCategoryCount[] {
  const countsMap = new Map<
    CanonicalCategorySlug,
    {
      genuineDeals: number;
      fakeSaleTraps: number;
      priceSpreadLeaders: number;
      uniqueProducts: Set<string>;
    }
  >();

  const ensureEntry = (slug: CanonicalCategorySlug) => {
    let entry = countsMap.get(slug);
    if (!entry) {
      entry = {
        genuineDeals: 0,
        fakeSaleTraps: 0,
        priceSpreadLeaders: 0,
        uniqueProducts: new Set<string>(),
      };
      countsMap.set(slug, entry);
    }
    return entry;
  };

  for (const deal of genuineDeals) {
    const entry = ensureEntry(deal.categorySlug);
    entry.genuineDeals += 1;
    entry.uniqueProducts.add(deal.productSlug);
  }
  for (const trap of fakeSaleTraps) {
    const entry = ensureEntry(trap.categorySlug);
    entry.fakeSaleTraps += 1;
    entry.uniqueProducts.add(trap.productSlug);
  }
  for (const spread of priceSpreadLeaders) {
    const entry = ensureEntry(spread.categorySlug);
    entry.priceSpreadLeaders += 1;
    entry.uniqueProducts.add(spread.productSlug);
  }

  const out: AiDigestCategoryCount[] = [];
  for (const [categorySlug, entry] of countsMap.entries()) {
    out.push({
      categorySlug,
      count: entry.uniqueProducts.size,
      genuineDeals: entry.genuineDeals,
      fakeSaleTraps: entry.fakeSaleTraps,
      priceSpreadLeaders: entry.priceSpreadLeaders,
    });
  }
  out.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.categorySlug < b.categorySlug
      ? -1
      : a.categorySlug > b.categorySlug
        ? 1
        : 0;
  });
  return out;
}

function clampMinTrust(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return AI_DIGEST_DEFAULT_MIN_TRUST;
  }
  const clamped = Math.min(
    AI_DIGEST_MAX_TRUST,
    Math.max(AI_DIGEST_MIN_TRUST, raw)
  );
  return normalizeZero(Math.round(clamped * 10) / 10);
}

function normalizePlatformFilter(raw: unknown): AiDigestPlatform {
  if (typeof raw !== 'string') return AI_DIGEST_DEFAULT_PLATFORM;
  const normalized = sanitizeAiDigestText(raw, MAX_PARAM_LENGTH).toLowerCase();
  if (!normalized || normalized === 'all') return AI_DIGEST_DEFAULT_PLATFORM;
  if (!PLATFORM_SET.has(normalized)) return AI_DIGEST_DEFAULT_PLATFORM;
  return normalized as ExtensionMarketplace;
}

function formatMaxRiskScore(minTrust: number): number {
  return normalizeZero(Number((AI_DIGEST_MAX_TRUST - minTrust).toFixed(6)));
}

function matchesDealFilters(
  item: AiDigestDealItem,
  officialOnly: boolean,
  platform: AiDigestPlatform,
  minTrust: number
): boolean {
  if (officialOnly && item.isOfficialMall !== true) {
    return false;
  }
  if (platform !== 'all' && item.platform !== platform) {
    return false;
  }
  if (minTrust > 0) {
    if (
      typeof item.merchantRiskScore !== 'number' ||
      !Number.isFinite(item.merchantRiskScore)
    ) {
      return false;
    }
    const maxRiskScaled = Math.round(
      (AI_DIGEST_MAX_TRUST - minTrust) * RISK_SCALE_FACTOR
    );
    const itemRiskScaled = Math.round(
      item.merchantRiskScore * RISK_SCALE_FACTOR
    );
    if (itemRiskScaled > maxRiskScaled) {
      return false;
    }
  }
  return true;
}

function readSafeOption(
  options: Record<string, unknown> | null,
  key: string
): unknown {
  if (!options || !Object.hasOwn(options, key)) return undefined;
  return options[key];
}

/**
 * Transforms a Deal Radar snapshot into a compact, deterministic, 5-star-only,
 * ASCII-hyphen-only payload suitable for RAG pipelines and AI agents.
 *
 * When `officialOnly=true` or `minTrust > 0`, `genuineDeals` and
 * `fakeSaleTraps` are filtered accordingly (with `minTrust` mapped to
 * `merchantRiskScore <= 100 - minTrust`, failing closed on unknown risk).
 * `priceSpreadLeaders` is omitted under those two filters because spread
 * entries do not carry per-merchant official/trust metadata.
 */
export function buildAiDigestPayload(
  radar: CrossPlatformDealRadarResponse,
  options: BuildAiDigestOptions = {}
): AiDigestPayload {
  const safeOptions = isPlainRecord(options)
    ? (options as Record<string, unknown>)
    : null;
  const rawLocale = readSafeOption(safeOptions, 'locale');
  const locale: AiDigestLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawLimit = readSafeOption(safeOptions, 'limit');
  const limit = clampLimit(typeof rawLimit === 'number' ? rawLimit : undefined);
  const rawCategory = readSafeOption(safeOptions, 'category');
  const category: CanonicalCategorySlug | 'all' =
    typeof rawCategory === 'string' && isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : isCanonicalCategorySlug(radar?.categoryFilter)
        ? radar.categoryFilter
        : 'all';
  const officialOnly = readSafeOption(safeOptions, 'officialOnly') === true;
  const platform = normalizePlatformFilter(
    readSafeOption(safeOptions, 'platform')
  );
  const minTrust = clampMinTrust(readSafeOption(safeOptions, 'minTrust'));

  const genuineDeals = collectBoundedList(
    radar?.genuineDeals,
    limit,
    (entry) => {
      const item = normalizeDealItem(entry, locale);
      if (!item) return null;
      return matchesDealFilters(item, officialOnly, platform, minTrust)
        ? item
        : null;
    }
  );
  const fakeSaleTraps = collectBoundedList(
    radar?.fakeSaleTraps,
    limit,
    (entry) => {
      const item = normalizeDealItem(entry, locale);
      if (!item) return null;
      return matchesDealFilters(item, officialOnly, platform, minTrust)
        ? item
        : null;
    }
  );
  const omitSpreadsForTrustOrOfficial = officialOnly || minTrust > 0;
  const priceSpreadLeaders = omitSpreadsForTrustOrOfficial
    ? []
    : collectBoundedList(radar?.priceSpreadLeaders, limit, (entry) => {
        const item = normalizeSpreadItem(entry, locale);
        if (!item) return null;
        if (
          platform !== 'all' &&
          item.cheapestPlatform !== platform &&
          item.priciestPlatform !== platform
        ) {
          return null;
        }
        return item;
      });
  const categoryCounts = buildCategoryCounts(
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders
  );

  const generatedAt = normalizeIsoTimestamp(radar?.generatedAt);
  // Intentionally preserved (DOS/Rate#7093): no /deals/<category> route exists,
  // and public API + MCP contract tests mandate /deals?cat=<category>.
  const canonicalUrl =
    category === 'all'
      ? `${AI_DIGEST_CANONICAL_ORIGIN}/deals`
      : `${AI_DIGEST_CANONICAL_ORIGIN}/deals?cat=${encodeURIComponent(category)}`;

  const payload = Object.create(null) as AiDigestPayload;
  setOwnProperty(payload, 'schemaVersion', AI_DIGEST_SCHEMA_VERSION);
  setOwnProperty(payload, 'generatedAt', generatedAt);
  setOwnProperty(payload, 'comparisonScope', AI_DIGEST_COMPARISON_SCOPE);
  setOwnProperty(payload, 'locale', locale);
  setOwnProperty(payload, 'category', category);
  setOwnProperty(payload, 'limit', limit);
  setOwnProperty(payload, 'officialOnly', officialOnly);
  setOwnProperty(payload, 'platform', platform);
  setOwnProperty(payload, 'minTrust', minTrust);
  setOwnProperty(payload, 'ratingScale', '5-star');
  setOwnProperty(payload, 'canonicalUrl', canonicalUrl);
  setOwnProperty(payload, 'summary', {
    totalClustersAnalyzed: readNonNegativeInt(radar?.totalClustersAnalyzed),
    totalOffersAnalyzed: readNonNegativeInt(radar?.totalOffersAnalyzed),
    totalMerchantsAnalyzed: readNonNegativeInt(radar?.totalMerchantsAnalyzed),
    genuineDealCount: genuineDeals.length,
    fakeSaleTrapCount: fakeSaleTraps.length,
    priceSpreadCount: priceSpreadLeaders.length,
    categoryCount: categoryCounts.length,
  });
  setOwnProperty(payload, 'categoryCounts', categoryCounts);
  setOwnProperty(payload, 'genuineDeals', genuineDeals);
  setOwnProperty(payload, 'fakeSaleTraps', fakeSaleTraps);
  setOwnProperty(payload, 'priceSpreadLeaders', priceSpreadLeaders);
  return payload;
}

function formatVerdictLabel(
  verdict: AiDigestDealVerdict,
  locale: AiDigestLocale
): string {
  if (verdict === 'lowest_current_price') {
    return locale === 'en' ? 'Lowest current price' : 'Giá thấp nhất hiện tại';
  }
  if (verdict === 'inflated_fake_sale') {
    return locale === 'en' ? 'Fake sale' : 'Giảm giá ảo';
  }
  return locale === 'en' ? 'Best deal' : 'Deal tốt';
}

/**
 * Renders an `AiDigestPayload` as compact, RAG-friendly Markdown with
 * canonical https://rate.vn links, 5-star ratings only, and ASCII hyphens.
 */
export function formatAiDigestMarkdown(payload: AiDigestPayload): string {
  const locale: AiDigestLocale = payload.locale === 'en' ? 'en' : 'vi';
  const isEn = locale === 'en';
  const lines: string[] = [];

  lines.push(isEn ? '# Rate AI Deal Digest' : '# Bản tin Deal Rate cho AI');
  lines.push('');
  lines.push(
    `- ${isEn ? 'Generated at' : 'Cập nhật lúc'}: ${
      payload.generatedAt ?? (isEn ? 'Unknown' : 'Không rõ')
    }`
  );
  lines.push(
    `- ${isEn ? 'Canonical URL' : 'URL chính thức'}: ${payload.canonicalUrl}`
  );
  lines.push(`- ${isEn ? 'Category' : 'Danh mục'}: ${payload.category}`);
  const platform = normalizePlatformFilter(payload.platform);
  const officialOnly = payload.officialOnly === true;
  const minTrust = clampMinTrust(payload.minTrust);
  lines.push(`- ${isEn ? 'Platform' : 'Sàn'}: ${platform}`);
  lines.push(
    `- ${isEn ? 'Official Mall only' : 'Chỉ Official Mall'}: ${
      officialOnly ? (isEn ? 'yes' : 'có') : isEn ? 'no' : 'không'
    }`
  );
  lines.push(
    minTrust > 0
      ? `- ${isEn ? 'Minimum trust' : 'Độ tin cậy tối thiểu'}: ${minTrust}/100 (merchantRiskScore <= ${formatMaxRiskScore(minTrust)})`
      : `- ${isEn ? 'Minimum trust' : 'Độ tin cậy tối thiểu'}: 0/100`
  );
  lines.push(
    `- ${isEn ? 'Clusters analyzed' : 'Cụm sản phẩm đã phân tích'}: ${payload.summary.totalClustersAnalyzed}`
  );
  lines.push(
    `- ${isEn ? 'Offers analyzed' : 'Tin bán đã phân tích'}: ${payload.summary.totalOffersAnalyzed}`
  );
  lines.push(
    `- ${isEn ? 'Merchants analyzed' : 'Cửa hàng đã phân tích'}: ${payload.summary.totalMerchantsAnalyzed}`
  );
  lines.push(
    `- ${
      isEn
        ? 'Comparison scope: current market offers (current_market_offers).'
        : 'Phạm vi so sánh: giá thị trường hiện tại (current_market_offers).'
    }`
  );
  lines.push(
    `- ${
      isEn
        ? 'Rating scale: all ratings use a 5-star scale.'
        : 'Thang đánh giá: tất cả điểm đều dùng thang 5 sao.'
    }`
  );
  lines.push('');

  lines.push(
    isEn ? '## Verified Genuine Deals' : '## Deal giảm thật đã kiểm chứng'
  );
  lines.push('');
  if (payload.genuineDeals.length === 0) {
    lines.push(
      isEn
        ? '- No verified genuine deals match this filter.'
        : '- Không có deal giảm thật phù hợp với bộ lọc này.'
    );
  } else {
    lines.push(
      isEn
        ? '| Product | Merchant | Price | vs Median | Expert Rating | Verdict |'
        : '| Sản phẩm | Cửa hàng | Giá | So với trung vị | Chuyên gia | Kết luận |'
    );
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const deal of payload.genuineDeals) {
      const name = sanitizeAiDigestMarkdownCell(deal.productName, 120);
      const merchant = sanitizeAiDigestMarkdownCell(
        `${deal.merchantName} (${deal.platform})`,
        80
      );
      const price = sanitizeAiDigestMarkdownCell(
        safeFormatMoneyOrPct(
          deal.priceCurrent,
          deal.currency,
          locale,
          deal.categorySlug
        ),
        48
      );
      const vsMedian = `-${formatPercent(Math.max(0, deal.savingsVsMedianPct), locale)}`;
      const rating = deal.expertRatingStarsText
        ? sanitizeAiDigestMarkdownCell(deal.expertRatingStarsText, 24)
        : '-';
      const verdict = sanitizeAiDigestMarkdownCell(
        formatVerdictLabel(deal.verdict, locale),
        40
      );
      const href = encodeMarkdownLinkUrl(toCanonicalRateUrl(deal.canonicalUrl));
      lines.push(
        `| [${name}](${href}) | ${merchant} | ${price} | ${vsMedian} | ${rating} | ${verdict} |`
      );
    }
  }
  lines.push('');

  lines.push(isEn ? '## Fake-Sale Traps' : '## Cảnh báo giảm giá ảo');
  lines.push('');
  if (payload.fakeSaleTraps.length === 0) {
    lines.push(
      isEn
        ? '- No fake-sale traps detected for this filter.'
        : '- Không phát hiện cảnh báo giảm giá ảo với bộ lọc này.'
    );
  } else {
    lines.push(
      isEn
        ? '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |'
        : '| Sản phẩm | Cửa hàng | Giá bán | Giá gốc | Ghi giảm | Giá gốc so với trung vị | Chuyên gia |'
    );
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const trap of payload.fakeSaleTraps) {
      const name = sanitizeAiDigestMarkdownCell(trap.productName, 120);
      const merchant = sanitizeAiDigestMarkdownCell(
        `${trap.merchantName} (${trap.platform})`,
        80
      );
      const price = sanitizeAiDigestMarkdownCell(
        safeFormatMoneyOrPct(
          trap.priceCurrent,
          trap.currency,
          locale,
          trap.categorySlug
        ),
        48
      );
      const original =
        trap.priceOriginal !== null
          ? sanitizeAiDigestMarkdownCell(
              safeFormatMoneyOrPct(
                trap.priceOriginal,
                trap.currency,
                locale,
                trap.categorySlug
              ),
              48
            )
          : '-';
      const claimed = `-${formatPercent(Math.max(0, trap.claimedDiscountPct), locale)}`;
      const markup = `+${formatPercent(Math.max(0, trap.fakeMarkupPct), locale)}`;
      const rating = trap.expertRatingStarsText
        ? sanitizeAiDigestMarkdownCell(trap.expertRatingStarsText, 24)
        : '-';
      const href = encodeMarkdownLinkUrl(toCanonicalRateUrl(trap.canonicalUrl));
      lines.push(
        `| [${name}](${href}) | ${merchant} | ${price} | ${original} | ${claimed} | ${markup} | ${rating} |`
      );
    }
  }
  lines.push('');

  lines.push(
    isEn ? '## Cross-Platform Price Spreads' : '## Chênh lệch giá giữa các sàn'
  );
  lines.push('');
  if (payload.priceSpreadLeaders.length === 0) {
    if (officialOnly || minTrust > 0) {
      lines.push(
        isEn
          ? '- Omitted when officialOnly=true or minTrust > 0 because spread entries lack per-merchant official/trust metadata.'
          : '- Bỏ qua khi officialOnly=true hoặc minTrust > 0 vì mục chênh lệch giá không có dữ liệu Official Mall/độ tin cậy theo cửa hàng.'
      );
    } else {
      lines.push(
        isEn
          ? '- No cross-platform price spread leaders for this filter.'
          : '- Không có dữ liệu chênh lệch giá với bộ lọc này.'
      );
    }
  } else {
    lines.push(
      isEn
        ? '| Product | Lowest | Highest | Spread | Platforms |'
        : '| Sản phẩm | Thấp nhất | Cao nhất | Chênh lệch | Số sàn |'
    );
    lines.push('| --- | --- | --- | --- | --- |');
    for (const spread of payload.priceSpreadLeaders) {
      const name = sanitizeAiDigestMarkdownCell(spread.productName, 120);
      const low = sanitizeAiDigestMarkdownCell(
        `${safeFormatMoneyOrPct(spread.minPrice, spread.currency, locale, spread.categorySlug)} (${spread.cheapestPlatform})`,
        72
      );
      const high = sanitizeAiDigestMarkdownCell(
        `${safeFormatMoneyOrPct(spread.maxPrice, spread.currency, locale, spread.categorySlug)} (${spread.priciestPlatform})`,
        72
      );
      const pct = formatPercent(Math.max(0, spread.spreadPct), locale);
      const href = encodeMarkdownLinkUrl(
        toCanonicalRateUrl(spread.canonicalUrl)
      );
      lines.push(
        `| [${name}](${href}) | ${low} | ${high} | ${pct} | ${spread.platformCount} |`
      );
    }
  }
  lines.push('');

  lines.push(isEn ? '## Category Counts' : '## Số lượng theo danh mục');
  lines.push('');
  if (payload.categoryCounts.length === 0) {
    lines.push(
      isEn ? '- No categories in this digest.' : '- Không có danh mục nào.'
    );
  } else {
    for (const entry of payload.categoryCounts) {
      lines.push(
        `- ${entry.categorySlug}: ${entry.count} (${isEn ? 'genuine' : 'deal thật'}: ${entry.genuineDeals}, ${isEn ? 'traps' : 'giá ảo'}: ${entry.fakeSaleTraps}, ${isEn ? 'spreads' : 'chênh lệch'}: ${entry.priceSpreadLeaders})`
      );
    }
  }
  lines.push('');

  return lines.join('\n').replace(EM_EN_DASH_RE, '-');
}
