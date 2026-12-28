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
import { expertScore10ToStars5, formatExpertStarsText } from './rating-display';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
  DealRadarVerdict,
} from '@/server/rate/deals';

export const AI_DIGEST_CANONICAL_ORIGIN = 'https://rate.vn';
export const AI_DIGEST_SCHEMA_VERSION = '1.0';
export const AI_DIGEST_MIN_LIMIT = 1;
export const AI_DIGEST_MAX_LIMIT = 20;
export const AI_DIGEST_DEFAULT_LIMIT = 10;

export const AI_DIGEST_FORMATS = ['json', 'markdown'] as const;
export type AiDigestFormat = (typeof AI_DIGEST_FORMATS)[number];

export const AI_DIGEST_LOCALES = ['vi', 'en'] as const;
export type AiDigestLocale = (typeof AI_DIGEST_LOCALES)[number];

const FORMAT_SET: ReadonlySet<string> = new Set(AI_DIGEST_FORMATS);
const LOCALE_SET: ReadonlySet<string> = new Set(AI_DIGEST_LOCALES);
const POSITIVE_INT_RE = /^[1-9]\d{0,2}$/;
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
  verdict: DealRadarVerdict;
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
  generatedAt: string;
  locale: AiDigestLocale;
  category: CanonicalCategorySlug | 'all';
  limit: number;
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

/** Strict parser for `format=json|markdown` (defaults to `json`). */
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

function buildDealSummary(
  item: {
    verdict: DealRadarVerdict;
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
      return `Canh bao: ${item.merchantName} (${item.platform}) ban ${priceText}, ghi giam ${claimedPct} tu gia goc ${originalText} (cao hon ${markupPct} so voi trung vi ${medianText}, ${item.marketOfferCount} tin ban).`;
    }
    if (locale === 'en') {
      return `Warning: ${item.merchantName} (${item.platform}) lists ${priceText} with claimed -${claimedPct} off; original price inflated +${markupPct} above median ${medianText} (${item.marketOfferCount} offers).`;
    }
    return `Canh bao: ${item.merchantName} (${item.platform}) ban ${priceText}, ghi giam ${claimedPct}; gia goc cao hon ${markupPct} so voi trung vi ${medianText} (${item.marketOfferCount} tin ban).`;
  }
  if (item.verdict === 'genuine_all_time_low') {
    if (locale === 'en') {
      return `Lowest current price across ${item.marketOfferCount} offers: ${priceText} on ${item.merchantName} (${item.platform}), -${savingsPct} vs median ${medianText}.`;
    }
    return `Gia thap nhat hien tai trong ${item.marketOfferCount} tin ban: ${priceText} tai ${item.merchantName} (${item.platform}), giam ${savingsPct} so voi trung vi ${medianText}.`;
  }
  if (locale === 'en') {
    return `Strong price on ${item.merchantName} (${item.platform}): ${priceText}, -${savingsPct} vs median ${medianText} (${item.marketOfferCount} offers).`;
  }
  return `Gia tot tai ${item.merchantName} (${item.platform}): ${priceText}, giam ${savingsPct} so voi trung vi ${medianText} (${item.marketOfferCount} tin ban).`;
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
  return `Chenh lech ${spreadPct} qua ${item.platformCount} san (${item.offerCount} tin ban): ${minText} tai ${item.cheapestPlatform} so voi ${maxText} tai ${item.priciestPlatform}.`;
}

function safeDealVerdict(raw: unknown): DealRadarVerdict {
  return typeof raw === 'string' && VALID_VERDICTS.has(raw as DealRadarVerdict)
    ? (raw as DealRadarVerdict)
    : 'best_market_deal';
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
  const verdict = safeDealVerdict(item.verdict);
  const expertRatingStars5 = expertScore10ToStars5(item.jreviewsScore10);
  const expertRatingStarsText = formatExpertStarsText(
    item.jreviewsScore10,
    locale
  );
  const id =
    sanitizeAiDigestText(item.id, 160) ||
    `${productSlug}:${platform}:${verdict}`;

  const out: AiDigestDealItem = {
    id,
    verdict,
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
    expertRatingStars5,
    expertRatingStarsText,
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

/**
 * Transforms a Deal Radar snapshot into a compact, deterministic, 5-star-only,
 * ASCII-hyphen-only payload suitable for RAG pipelines and AI agents.
 */
export function buildAiDigestPayload(
  radar: CrossPlatformDealRadarResponse,
  options: BuildAiDigestOptions = {}
): AiDigestPayload {
  const locale: AiDigestLocale = options.locale === 'en' ? 'en' : 'vi';
  const limit = clampLimit(options.limit);
  const category: CanonicalCategorySlug | 'all' =
    options.category && isCanonicalCategorySlug(options.category)
      ? options.category
      : isCanonicalCategorySlug(radar?.categoryFilter)
        ? radar.categoryFilter
        : 'all';

  const genuineDeals = collectBoundedList(radar?.genuineDeals, limit, (entry) =>
    normalizeDealItem(entry, locale)
  );
  const fakeSaleTraps = collectBoundedList(
    radar?.fakeSaleTraps,
    limit,
    (entry) => normalizeDealItem(entry, locale)
  );
  const priceSpreadLeaders = collectBoundedList(
    radar?.priceSpreadLeaders,
    limit,
    (entry) => normalizeSpreadItem(entry, locale)
  );
  const categoryCounts = buildCategoryCounts(
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders
  );

  const generatedAt =
    normalizeIsoTimestamp(radar?.generatedAt) ?? new Date(0).toISOString();
  const canonicalUrl =
    category === 'all'
      ? `${AI_DIGEST_CANONICAL_ORIGIN}/deals`
      : `${AI_DIGEST_CANONICAL_ORIGIN}/deals?cat=${encodeURIComponent(category)}`;

  const payload = Object.create(null) as AiDigestPayload;
  setOwnProperty(payload, 'schemaVersion', AI_DIGEST_SCHEMA_VERSION);
  setOwnProperty(payload, 'generatedAt', generatedAt);
  setOwnProperty(payload, 'locale', locale);
  setOwnProperty(payload, 'category', category);
  setOwnProperty(payload, 'limit', limit);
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
  verdict: DealRadarVerdict,
  locale: AiDigestLocale
): string {
  if (verdict === 'genuine_all_time_low') {
    return locale === 'en' ? 'Lowest current price' : 'Gia thap nhat hien tai';
  }
  if (verdict === 'inflated_fake_sale') {
    return locale === 'en' ? 'Fake sale' : 'Giam gia ao';
  }
  return locale === 'en' ? 'Best deal' : 'Deal tot';
}

/**
 * Renders an `AiDigestPayload` as compact, RAG-friendly Markdown with
 * canonical https://rate.vn links, 5-star ratings only, and ASCII hyphens.
 */
export function formatAiDigestMarkdown(payload: AiDigestPayload): string {
  const locale: AiDigestLocale = payload.locale === 'en' ? 'en' : 'vi';
  const isEn = locale === 'en';
  const lines: string[] = [];

  lines.push(isEn ? '# Rate AI Deal Digest' : '# Ban tin Deal Rate cho AI');
  lines.push('');
  lines.push(
    `- ${isEn ? 'Generated at' : 'Cap nhat luc'}: ${payload.generatedAt}`
  );
  lines.push(
    `- ${isEn ? 'Canonical URL' : 'URL chinh thuc'}: ${payload.canonicalUrl}`
  );
  lines.push(`- ${isEn ? 'Category' : 'Danh muc'}: ${payload.category}`);
  lines.push(
    `- ${isEn ? 'Clusters analyzed' : 'Cum san pham da phan tich'}: ${payload.summary.totalClustersAnalyzed}`
  );
  lines.push(
    `- ${isEn ? 'Offers analyzed' : 'Tin ban da phan tich'}: ${payload.summary.totalOffersAnalyzed}`
  );
  lines.push(
    `- ${isEn ? 'Merchants analyzed' : 'Cua hang da phan tich'}: ${payload.summary.totalMerchantsAnalyzed}`
  );
  lines.push(
    `- ${
      isEn
        ? 'Rating scale: all ratings use a 5-star scale.'
        : 'Thang danh gia: tat ca diem deu dung thang 5 sao.'
    }`
  );
  lines.push('');

  lines.push(
    isEn ? '## Verified Genuine Deals' : '## Deal giam that da kiem chung'
  );
  lines.push('');
  if (payload.genuineDeals.length === 0) {
    lines.push(
      isEn
        ? '- No verified genuine deals match this filter.'
        : '- Khong co deal giam that phu hop voi bo loc nay.'
    );
  } else {
    lines.push(
      isEn
        ? '| Product | Merchant | Price | vs Median | Expert Rating | Verdict |'
        : '| San pham | Cua hang | Gia | So voi trung vi | Chuyen gia | Ket luan |'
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
      lines.push(
        `| [${name}](${deal.canonicalUrl}) | ${merchant} | ${price} | ${vsMedian} | ${rating} | ${verdict} |`
      );
    }
  }
  lines.push('');

  lines.push(isEn ? '## Fake-Sale Traps' : '## Canh bao giam gia ao');
  lines.push('');
  if (payload.fakeSaleTraps.length === 0) {
    lines.push(
      isEn
        ? '- No fake-sale traps detected for this filter.'
        : '- Khong phat hien canh bao giam gia ao voi bo loc nay.'
    );
  } else {
    lines.push(
      isEn
        ? '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |'
        : '| San pham | Cua hang | Gia ban | Gia goc | Ghi giam | Gia goc so voi trung vi | Chuyen gia |'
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
      lines.push(
        `| [${name}](${trap.canonicalUrl}) | ${merchant} | ${price} | ${original} | ${claimed} | ${markup} | ${rating} |`
      );
    }
  }
  lines.push('');

  lines.push(
    isEn ? '## Cross-Platform Price Spreads' : '## Chenh lech gia giua cac san'
  );
  lines.push('');
  if (payload.priceSpreadLeaders.length === 0) {
    lines.push(
      isEn
        ? '- No cross-platform price spread leaders for this filter.'
        : '- Khong co du lieu chenh lech gia voi bo loc nay.'
    );
  } else {
    lines.push(
      isEn
        ? '| Product | Lowest | Highest | Spread | Platforms |'
        : '| San pham | Thap nhat | Cao nhat | Chenh lech | So san |'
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
      lines.push(
        `| [${name}](${spread.canonicalUrl}) | ${low} | ${high} | ${pct} | ${spread.platformCount} |`
      );
    }
  }
  lines.push('');

  lines.push(isEn ? '## Category Counts' : '## So luong theo danh muc');
  lines.push('');
  if (payload.categoryCounts.length === 0) {
    lines.push(
      isEn ? '- No categories in this digest.' : '- Khong co danh muc nao.'
    );
  } else {
    for (const entry of payload.categoryCounts) {
      lines.push(
        `- ${entry.categorySlug}: ${entry.count} (${isEn ? 'genuine' : 'deal that'}: ${entry.genuineDeals}, ${isEn ? 'traps' : 'gia ao'}: ${entry.fakeSaleTraps}, ${isEn ? 'spreads' : 'chenh lech'}: ${entry.priceSpreadLeaders})`
      );
    }
  }
  lines.push('');

  return lines.join('\n').replace(EM_EN_DASH_RE, '-');
}
