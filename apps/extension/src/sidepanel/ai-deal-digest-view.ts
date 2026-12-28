/**
 * Live category AI Deal Digest strip for the Rate MV3 extension sidepanel
 * (DOS/Rate#6075).
 *
 * Fetches GET /api/v1/rate/ai-digest?category=<cat>&limit=3&format=json&locale=<vi|en>
 * with strict prototype-safe parsing, bounded timeout/byte guards, redirect
 * blocking, and stale-tab cancellation. Keeps bilingual vi/en copy
 * self-contained using \uXXXX escapes so _locales/<locale>/messages.json
 * remains untouched.
 */
import {
  createBoundedTimeoutSignal,
  readBoundedJsonResponse,
  releaseResponseBody,
} from '../bounded-json.js';
import { contentTextHtml, escapeHtml, getUiLocale } from '../i18n.js';
import {
  DEFAULT_API_BASE_URL,
  formatSafeExtensionVnd,
  formatSafeNumber,
  isNonRetailEntity,
  MAX_VALID_EXTENSION_VND_PRICE,
  normalizeAllowedApiBaseUrl,
  normalizeExtensionPriceCurrency,
} from '../security-guards.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../surrogate-safe.js';
import {
  CANONICAL_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  type CanonicalCategorySlug,
} from '../types.js';

export type AiDealDigestLocale = 'vi' | 'en';
export type AiDealDigestDealVerdict =
  'lowest_current_price' | 'best_market_deal' | 'inflated_fake_sale';
export type AiDealDigestRatingSource =
  'expert' | 'buyer' | 'marketplace' | 'none';

export interface AiDealDigestItem {
  id: string;
  verdict: AiDealDigestDealVerdict;
  productSlug: string;
  productName: string;
  categorySlug: CanonicalCategorySlug;
  canonicalUrl: string;
  platform: string;
  merchantName: string;
  isOfficialMall: boolean;
  currency: 'VND';
  priceCurrent: number;
  priceOriginal: number | null;
  marketMedianPrice: number;
  savingsVsMedianPct: number;
  claimedDiscountPct: number;
  fakeMarkupPct: number;
  ratingSource: AiDealDigestRatingSource;
  ratingStars5: number | null;
  expertRatingStars5: number | null;
}

export interface AiDealDigestPayload {
  schemaVersion: '1.0';
  generatedAt: string | null;
  locale: AiDealDigestLocale;
  category: CanonicalCategorySlug | 'all';
  ratingScale: '5-star';
  canonicalUrl: string;
  genuineDeals: AiDealDigestItem[];
  fakeSaleTraps: AiDealDigestItem[];
}

export interface AiDealDigestCopy {
  readonly eyebrow: string;
  readonly heading: string;
  readonly viewAllLabel: string;
  readonly viewAllAria: string;
  readonly genuineSectionTitle: string;
  readonly trapSectionTitle: string;
  readonly officialBadge: string;
  readonly lowestPriceBadge: string;
  readonly bestDealBadge: string;
  readonly fakeSaleBadge: string;
  readonly expertRatingLabel: (starsText: string) => string;
  readonly buyerRatingLabel: (starsText: string) => string;
  readonly savingsLabel: (pctText: string) => string;
  readonly fakeMarkupLabel: (pctText: string) => string;
}

export const AI_DEAL_DIGEST_TIMEOUT_MS = 8_000;
export const AI_DEAL_DIGEST_MAX_RESPONSE_BYTES = 128 * 1024;
export const AI_DEAL_DIGEST_FETCH_LIMIT = 3;
export const AI_DEAL_DIGEST_MAX_GENUINE_RENDER = 2;
export const AI_DEAL_DIGEST_MAX_TRAPS_RENDER = 1;

const AI_DEAL_DIGEST_CANONICAL_ORIGIN = DEFAULT_API_BASE_URL;
const AI_DEAL_DIGEST_SCHEMA_VERSION = '1.0' as const;
const MAX_ITEMS_PARSED_PER_SECTION = 5;
const MAX_SLUG_LENGTH = 160;
const MAX_TEXT_LENGTH = 200;
const MAX_MERCHANT_NAME_LENGTH = 120;
const MAX_PLATFORM_LENGTH = 48;
const MAX_URL_LENGTH = 500;
const MAX_CATEGORY_SLUG_LENGTH = 64;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i;
const VALID_CATEGORY_SLUG_RE = /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/;
const EM_EN_DASH_RE = /[\u2013\u2014]+/g;
const BIDI_OR_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const BIDI_OR_FORMAT_TEST_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const CONTROL_CHAR_TEST_RE = /\p{Cc}/u;
// Split labeled and unlabeled out-of-ten stripping into linear-time regexes
// without overlapping whitespace quantifiers around an optional separator.
const LABELED_RATING_OUT_OF_10_RE =
  /(?<![\p{L}\p{N}_])(?:rating|score|rated|diem|\u0111i\u1ec3m)(?:\s*[:=-]\s*|\s+)(?:10(?:[.,]0+)?|[0-9](?:[.,]\d+)?)\s*\/\s*10(?:[.,]0+)?(?![\w/])/giu;
const UNLABELED_RATING_OUT_OF_10_RE =
  /(?<![\w/.,-])(?:10(?:[.,]0+)?|[0-9](?:[.,]\d+)?)\s*\/\s*10(?:[.,]0+)?(?![\w/])/gu;
const EMPTY_RATING_PARENS_RE = /\(\s*\)|\[\s*\]/g;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CANONICAL_CATEGORY_SET: ReadonlySet<string> = new Set(
  CANONICAL_CATEGORY_SLUGS
);
const NON_RETAIL_CATEGORY_SET: ReadonlySet<string> = new Set([
  ...ORGANIZATION_CATEGORY_SLUGS,
  ...PLACE_CATEGORY_SLUGS,
  'bank-savings',
]);

const VALID_GENUINE_VERDICTS: ReadonlySet<string> = new Set([
  'lowest_current_price',
  'best_market_deal',
]);
const VALID_RATING_SOURCES: ReadonlySet<AiDealDigestRatingSource> = new Set([
  'expert',
  'buyer',
  'marketplace',
  'none',
]);

const DIGEST_COPY: Readonly<Record<AiDealDigestLocale, AiDealDigestCopy>> = {
  vi: {
    eyebrow: 'B\u1ea3n tin AI',
    heading: 'Deal \u0111\u00e1ng ch\u00fa \u00fd',
    viewAllLabel: 'Xem t\u1ea5t c\u1ea3',
    viewAllAria: 'Xem t\u1ea5t c\u1ea3 deal trong danh m\u1ee5c',
    genuineSectionTitle: 'Deal gi\u1ea3m th\u1eadt',
    trapSectionTitle: 'C\u1ea3nh b\u00e1o gi\u00e1 \u1ea3o',
    officialBadge: 'Ch\u00ednh h\u00e3ng',
    lowestPriceBadge: 'Th\u1ea5p nh\u1ea5t',
    bestDealBadge: 'Gi\u00e1 t\u1ed1t',
    fakeSaleBadge: 'Gi\u1ea3m gi\u00e1 \u1ea3o',
    expertRatingLabel: (starsText) => `Chuy\u00ean gia \u2605 ${starsText}`,
    buyerRatingLabel: (starsText) => `\u2605 ${starsText}`,
    savingsLabel: (pctText) => `-${pctText}% so v\u1edbi trung v\u1ecb`,
    fakeMarkupLabel: (pctText) =>
      `Gi\u00e1 g\u1ed1c \u0111\u1ed9i +${pctText}%`,
  },
  en: {
    eyebrow: 'AI Digest',
    heading: 'Category Deals',
    viewAllLabel: 'View all',
    viewAllAria: 'View all deals in this category',
    genuineSectionTitle: 'Verified Deals',
    trapSectionTitle: 'Fake-Sale Trap',
    officialBadge: 'Official',
    lowestPriceBadge: 'Lowest',
    bestDealBadge: 'Best deal',
    fakeSaleBadge: 'Fake sale',
    expertRatingLabel: (starsText) => `Expert \u2605 ${starsText}`,
    buyerRatingLabel: (starsText) => `\u2605 ${starsText}`,
    savingsLabel: (pctText) => `-${pctText}% vs median`,
    fakeMarkupLabel: (pctText) => `Orig +${pctText}% vs median`,
  },
};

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

function hasUnsafeOwnKey(obj: Record<string, unknown>): boolean {
  try {
    const ownNames = Object.getOwnPropertyNames(obj);
    for (let i = 0; i < ownNames.length; i += 1) {
      if (UNSAFE_KEYS.has(ownNames[i]!)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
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

function safeBoundedNumber(
  value: unknown,
  min: number,
  max: number
): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n < min || n > max) {
    return null;
  }
  return n;
}

function safePositiveVndPrice(value: unknown): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n <= 0 || n > MAX_VALID_EXTENSION_VND_PRICE) {
    return null;
  }
  return n;
}

function safeNonNegativeVndPrice(value: unknown): number | null {
  return safeBoundedNumber(value, 0, MAX_VALID_EXTENSION_VND_PRICE);
}

function safeStarRating5(value: unknown): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n <= 0 || n > 5) {
    return null;
  }
  const rounded = Math.round(n * 10) / 10;
  return rounded > 0 && rounded <= 5 ? rounded : null;
}

function stripOutOfTenRatings(text: string): string {
  let stripped = false;
  const withoutLabeled = text.replace(LABELED_RATING_OUT_OF_10_RE, () => {
    stripped = true;
    return ' ';
  });
  const withoutRatings = withoutLabeled.replace(
    UNLABELED_RATING_OUT_OF_10_RE,
    () => {
      stripped = true;
      return ' ';
    }
  );
  return stripped ? withoutRatings.replace(EMPTY_RATING_PARENS_RE, ' ') : text;
}

function cleanText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripOutOfTenRatings(
    stripLoneSurrogates(raw)
      .replace(BIDI_OR_FORMAT_RE, '')
      .replace(CONTROL_CHAR_RE, ' ')
      .replace(EM_EN_DASH_RE, '-')
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

function sanitizeDigestSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (stripLoneSurrogates(raw) !== raw || /\p{Cc}/u.test(raw)) {
    return '';
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > MAX_SLUG_LENGTH ||
    trimmed.includes('..') ||
    UNSAFE_KEYS.has(trimmed.toLowerCase()) ||
    !VALID_SLUG_RE.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

function sanitizeRetailCategorySlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_CATEGORY_SLUG_LENGTH) return null;
  if (
    stripLoneSurrogates(raw) !== raw ||
    CONTROL_CHAR_TEST_RE.test(raw) ||
    BIDI_OR_FORMAT_TEST_RE.test(raw) ||
    !VALID_CATEGORY_SLUG_RE.test(raw)
  ) {
    return null;
  }
  const normalized = raw.toLowerCase();
  if (UNSAFE_KEYS.has(normalized)) return null;
  if (!CANONICAL_CATEGORY_SET.has(normalized)) return null;
  if (NON_RETAIL_CATEGORY_SET.has(normalized)) return null;
  return normalized as CanonicalCategorySlug;
}

function parseStrictCanonicalRateUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (stripLoneSurrogates(raw) !== raw || /\p{Cc}/u.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) return null;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart !== -1) {
    const rawPathAndRest = afterScheme.slice(pathStart);
    const rawPathOnly = rawPathAndRest.split(/[?#]/, 1)[0] ?? '';
    if (
      rawPathOnly.includes('..') ||
      rawPathOnly.includes('//') ||
      /%(?:2e|5c)/i.test(rawPathOnly)
    ) {
      return null;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password || parsed.port !== '') {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== 'rate.vn') {
    return null;
  }
  if (parsed.hash !== '') {
    return null;
  }
  const pathname = parsed.pathname;
  if (
    !pathname ||
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    pathname.includes('..') ||
    pathname.includes('\\')
  ) {
    return null;
  }
  const canonical = `${AI_DEAL_DIGEST_CANONICAL_ORIGIN}${pathname}${parsed.search}`;
  if (canonical.length > MAX_URL_LENGTH || EM_EN_DASH_RE.test(canonical)) {
    return null;
  }
  return canonical;
}

function extractCanonicalProductCategory(
  canonicalUrl: string
): CanonicalCategorySlug | null {
  const safeUrl = parseStrictCanonicalRateUrl(canonicalUrl);
  if (!safeUrl) return null;
  let pathname: string;
  try {
    pathname = new URL(safeUrl).pathname;
  } catch {
    return null;
  }
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return sanitizeRetailCategorySlug(segments[0]);
}

function envelopeUrlMatchesCategory(
  canonicalUrl: string,
  expectedCategory: CanonicalCategorySlug
): boolean {
  const safeUrl = parseStrictCanonicalRateUrl(canonicalUrl);
  if (!safeUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(safeUrl);
  } catch {
    return false;
  }
  const pathname = parsed.pathname.toLowerCase();
  if (pathname !== '/deals' && pathname !== '/deals/') {
    return false;
  }
  const cats = parsed.searchParams.getAll('cat');
  if (cats.length !== 1) return false;
  return sanitizeRetailCategorySlug(cats[0]) === expectedCategory;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = cleanText(raw, 64);
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function resolveAiDealDigestLocale(
  rawLocale?: unknown
): AiDealDigestLocale {
  if (typeof rawLocale === 'string') {
    const cleaned = cleanText(rawLocale, 32).toLowerCase();
    if (
      cleaned === 'en' ||
      cleaned.startsWith('en-') ||
      cleaned.startsWith('en_')
    ) {
      return 'en';
    }
    if (
      cleaned === 'vi' ||
      cleaned.startsWith('vi-') ||
      cleaned.startsWith('vi_')
    ) {
      return 'vi';
    }
  }
  return getUiLocale() === 'en' ? 'en' : 'vi';
}

export function getAiDealDigestCopy(rawLocale?: unknown): AiDealDigestCopy {
  return DIGEST_COPY[resolveAiDealDigestLocale(rawLocale)];
}

export interface AiDealDigestEligibilityInput {
  entityType?: unknown;
  categorySlug?: unknown;
  currency?: unknown;
}

/**
 * Returns the canonical retail category slug when the sidepanel should fetch
 * the category AI Deal Digest, or null for non-retail entities (organization,
 * place), bank-savings, PCT currencies, or unknown categories.
 */
export function shouldFetchAiDealDigest(
  input: AiDealDigestEligibilityInput | null | undefined
): CanonicalCategorySlug | null {
  if (!isPlainRecord(input) || hasUnsafeOwnKey(input)) return null;
  const rawEntityType = safeGetOwn(input, 'entityType');
  const rawCategorySlug = safeGetOwn(input, 'categorySlug');
  const categorySlug = sanitizeRetailCategorySlug(rawCategorySlug);
  if (!categorySlug) return null;
  if (
    isNonRetailEntity({
      entityType: typeof rawEntityType === 'string' ? rawEntityType : null,
      categorySlug,
    })
  ) {
    return null;
  }
  const rawCurrency = safeGetOwn(input, 'currency');
  if (
    typeof rawCurrency === 'string' &&
    normalizeExtensionPriceCurrency(rawCurrency) === 'PCT'
  ) {
    return null;
  }
  return categorySlug;
}

function parseDealItem(
  raw: unknown,
  section: 'genuine' | 'trap',
  expectedCategory: CanonicalCategorySlug | null
): AiDealDigestItem | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return null;

  const productSlug = sanitizeDigestSlug(safeGetOwn(raw, 'productSlug'));
  if (!productSlug) return null;

  const categorySlug = sanitizeRetailCategorySlug(
    safeGetOwn(raw, 'categorySlug')
  );
  if (!categorySlug) return null;
  if (expectedCategory !== null && categorySlug !== expectedCategory) {
    return null;
  }

  const rawCurrency = safeGetOwn(raw, 'currency');
  if (
    typeof rawCurrency !== 'string' ||
    normalizeExtensionPriceCurrency(rawCurrency) !== 'VND' ||
    rawCurrency.trim().toUpperCase() !== 'VND'
  ) {
    return null;
  }

  const rawVerdict = safeGetOwn(raw, 'verdict');
  if (typeof rawVerdict !== 'string') return null;
  if (section === 'genuine') {
    if (!VALID_GENUINE_VERDICTS.has(rawVerdict)) return null;
  } else if (rawVerdict !== 'inflated_fake_sale') {
    return null;
  }
  const verdict = rawVerdict as AiDealDigestDealVerdict;

  const canonicalUrl = parseStrictCanonicalRateUrl(
    safeGetOwn(raw, 'canonicalUrl')
  );
  if (!canonicalUrl) return null;
  const canonicalCategory = extractCanonicalProductCategory(canonicalUrl);
  if (canonicalCategory !== categorySlug) return null;
  if (expectedCategory !== null && canonicalCategory !== expectedCategory) {
    return null;
  }

  const productName =
    cleanText(safeGetOwn(raw, 'productName'), MAX_TEXT_LENGTH) || productSlug;
  const platform = cleanText(
    safeGetOwn(raw, 'platform'),
    MAX_PLATFORM_LENGTH
  ).toLowerCase();
  const merchantName =
    cleanText(safeGetOwn(raw, 'merchantName'), MAX_MERCHANT_NAME_LENGTH) ||
    platform;
  if (!merchantName) return null;

  const priceCurrent = safePositiveVndPrice(safeGetOwn(raw, 'priceCurrent'));
  if (priceCurrent === null) return null;

  const rawOriginal = safeGetOwn(raw, 'priceOriginal');
  const priceOriginal =
    rawOriginal === null || rawOriginal === undefined
      ? null
      : safePositiveVndPrice(rawOriginal);
  const marketMedianPrice =
    safeNonNegativeVndPrice(safeGetOwn(raw, 'marketMedianPrice')) ?? 0;

  const rawSavingsPct = safeFiniteNumber(safeGetOwn(raw, 'savingsVsMedianPct'));
  const savingsVsMedianPct =
    rawSavingsPct !== null ? Math.max(0, Math.min(100, rawSavingsPct)) : 0;
  const rawClaimedPct = safeFiniteNumber(safeGetOwn(raw, 'claimedDiscountPct'));
  const claimedDiscountPct =
    rawClaimedPct !== null
      ? Math.max(0, Math.min(100, Math.max(0, rawClaimedPct)))
      : 0;
  const rawMarkupPct = safeFiniteNumber(safeGetOwn(raw, 'fakeMarkupPct'));
  const fakeMarkupPct =
    rawMarkupPct !== null
      ? Math.max(0, Math.min(10_000, Math.max(0, rawMarkupPct)))
      : 0;

  const rawRatingSource = safeGetOwn(raw, 'ratingSource');
  const ratingSource: AiDealDigestRatingSource =
    typeof rawRatingSource === 'string' &&
    VALID_RATING_SOURCES.has(rawRatingSource as AiDealDigestRatingSource)
      ? (rawRatingSource as AiDealDigestRatingSource)
      : 'none';
  const expertRatingStars5 =
    ratingSource === 'expert'
      ? safeStarRating5(safeGetOwn(raw, 'expertRatingStars5'))
      : null;
  const ratingStars5 =
    ratingSource === 'none'
      ? null
      : ratingSource === 'expert'
        ? expertRatingStars5
        : safeStarRating5(safeGetOwn(raw, 'ratingStars5'));

  const rawId = cleanText(safeGetOwn(raw, 'id'), MAX_SLUG_LENGTH);
  const id = rawId || `${productSlug}:${platform || 'rate'}:${verdict}`;

  return {
    id,
    verdict,
    productSlug,
    productName,
    categorySlug,
    canonicalUrl,
    platform,
    merchantName,
    isOfficialMall: safeGetOwn(raw, 'isOfficialMall') === true,
    currency: 'VND',
    priceCurrent,
    priceOriginal,
    marketMedianPrice,
    savingsVsMedianPct,
    claimedDiscountPct,
    fakeMarkupPct,
    ratingSource: ratingStars5 === null ? 'none' : ratingSource,
    ratingStars5,
    expertRatingStars5,
  };
}

function parseDealList(
  rawList: unknown,
  section: 'genuine' | 'trap',
  expectedCategory: CanonicalCategorySlug | null
): AiDealDigestItem[] {
  if (!safeIsArray(rawList)) return [];
  let length = 0;
  try {
    length =
      Number.isSafeInteger(rawList.length) && rawList.length >= 0
        ? rawList.length
        : 0;
  } catch {
    return [];
  }
  if (length === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(rawList);
  } catch {
    return [];
  }
  const out: AiDealDigestItem[] = [];
  for (
    let i = 0;
    i < keys.length && out.length < MAX_ITEMS_PARSED_PER_SECTION;
    i += 1
  ) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    try {
      if (!Object.hasOwn(rawList, key)) continue;
      const item = parseDealItem(rawList[index], section, expectedCategory);
      if (item) out.push(item);
    } catch {
      // Skip poisoned array slot getters.
    }
  }
  return out;
}

/**
 * Strictly parses GET /api/v1/rate/ai-digest JSON responses without reading
 * prototype properties. Rejects prototype-injected keys, non-canonical URLs,
 * non-5-star rating scales, error envelopes, category mismatches, and
 * non-retail categories.
 */
export function parseAiDealDigestPayload(
  raw: unknown,
  expectedCategory?: unknown
): AiDealDigestPayload | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return null;
  if (safeGetOwn(raw, 'ok') !== true) return null;

  let requiredCategory: CanonicalCategorySlug | null = null;
  if (expectedCategory !== undefined) {
    requiredCategory = sanitizeRetailCategorySlug(expectedCategory);
    if (!requiredCategory) return null;
  }

  const data = safeGetOwn(raw, 'data');
  if (!isPlainRecord(data) || hasUnsafeOwnKey(data)) return null;

  if (safeGetOwn(data, 'schemaVersion') !== AI_DEAL_DIGEST_SCHEMA_VERSION) {
    return null;
  }
  if (safeGetOwn(data, 'ratingScale') !== '5-star') {
    return null;
  }

  const rawCategory = safeGetOwn(data, 'category');
  let category: CanonicalCategorySlug | 'all';
  if (rawCategory === 'all') {
    if (requiredCategory !== null) return null;
    category = 'all';
  } else {
    const validCat = sanitizeRetailCategorySlug(rawCategory);
    if (!validCat) return null;
    if (requiredCategory !== null && validCat !== requiredCategory) {
      return null;
    }
    category = validCat;
  }

  const canonicalUrl = parseStrictCanonicalRateUrl(
    safeGetOwn(data, 'canonicalUrl')
  );
  if (!canonicalUrl) return null;

  const effectiveCategory =
    requiredCategory ?? (category !== 'all' ? category : null);
  if (
    effectiveCategory !== null &&
    !envelopeUrlMatchesCategory(canonicalUrl, effectiveCategory)
  ) {
    return null;
  }

  const locale = resolveAiDealDigestLocale(safeGetOwn(data, 'locale'));
  const generatedAt = normalizeIsoTimestamp(safeGetOwn(data, 'generatedAt'));
  const genuineDeals = parseDealList(
    safeGetOwn(data, 'genuineDeals'),
    'genuine',
    effectiveCategory
  );
  const fakeSaleTraps = parseDealList(
    safeGetOwn(data, 'fakeSaleTraps'),
    'trap',
    effectiveCategory
  );

  return {
    schemaVersion: AI_DEAL_DIGEST_SCHEMA_VERSION,
    generatedAt,
    locale,
    category,
    ratingScale: '5-star',
    canonicalUrl,
    genuineDeals,
    fakeSaleTraps,
  };
}

export interface AiDealDigestRequestHandle {
  generation: number;
  signal: AbortSignal | undefined;
  isCurrent: () => boolean;
  abort: () => void;
}

export interface AiDealDigestRequestTracker {
  start: () => AiDealDigestRequestHandle;
  cancel: () => void;
  currentGeneration: () => number;
}

/**
 * Tracks active AI Deal Digest fetches and aborts any superseded request when
 * the user switches tabs, selects another product, or triggers a reload.
 */
export function createAiDealDigestRequestTracker(): AiDealDigestRequestTracker {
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

  const start = (): AiDealDigestRequestHandle => {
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

export interface FetchAiDealDigestOptions {
  apiBaseUrl: string | null | undefined;
  category: string;
  locale?: string | null;
  limit?: number;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

/**
 * Fetches GET /api/v1/rate/ai-digest?category=<cat>&limit=3&format=json&locale=<vi|en>
 * with bounded timeout, response byte limit, redirect: 'error', and caller
 * abort support. Fails silently by returning null on any error or abort.
 */
export async function fetchAiDealDigest(
  options: FetchAiDealDigestOptions
): Promise<AiDealDigestPayload | null> {
  if (!isPlainRecord(options) || hasUnsafeOwnKey(options)) return null;
  const cleanCategory = sanitizeRetailCategorySlug(
    safeGetOwn(options, 'category')
  );
  if (!cleanCategory) return null;

  const rawFetchFn = safeGetOwn(options, 'fetchFn');
  const fetchFn =
    typeof rawFetchFn === 'function'
      ? (rawFetchFn as typeof fetch)
      : typeof fetch === 'function'
        ? fetch
        : null;
  if (typeof fetchFn !== 'function') return null;

  const rawExternalSignal = safeGetOwn(options, 'signal');
  const externalSignal =
    rawExternalSignal instanceof AbortSignal ? rawExternalSignal : undefined;
  if (externalSignal?.aborted) return null;

  const rawApiBaseUrl = safeGetOwn(options, 'apiBaseUrl');
  const safeBaseUrl = normalizeAllowedApiBaseUrl(
    typeof rawApiBaseUrl === 'string' ? rawApiBaseUrl : null
  );
  const locale = resolveAiDealDigestLocale(safeGetOwn(options, 'locale'));
  const rawLimit = safeGetOwn(options, 'limit');
  const limit =
    typeof rawLimit === 'number' &&
    Number.isSafeInteger(rawLimit) &&
    rawLimit >= 1 &&
    rawLimit <= 20
      ? rawLimit
      : AI_DEAL_DIGEST_FETCH_LIMIT;
  const rawTimeoutMs = safeGetOwn(options, 'timeoutMs');
  const timeoutMs =
    typeof rawTimeoutMs === 'number' &&
    Number.isSafeInteger(rawTimeoutMs) &&
    rawTimeoutMs > 0
      ? rawTimeoutMs
      : AI_DEAL_DIGEST_TIMEOUT_MS;
  const rawMaxBytes = safeGetOwn(options, 'maxBytes');
  const maxBytes =
    typeof rawMaxBytes === 'number' &&
    Number.isSafeInteger(rawMaxBytes) &&
    rawMaxBytes > 0
      ? rawMaxBytes
      : AI_DEAL_DIGEST_MAX_RESPONSE_BYTES;

  const { signal: timeoutSignal, cleanup: cleanupTimeout } =
    createBoundedTimeoutSignal(timeoutMs);
  const { signal: requestSignal, cleanup: cleanupCombined } =
    combineAbortSignals(externalSignal, timeoutSignal);

  let res: Response | undefined;
  let bodyConsumed = false;
  try {
    const endpoint = `${safeBaseUrl}/api/v1/rate/ai-digest?category=${encodeSurrogateSafeUriComponent(cleanCategory, 64)}&limit=${limit}&format=json&locale=${locale}`;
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
    return parseAiDealDigestPayload(rawJson, cleanCategory);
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

function buildCanonicalDealsCategoryHref(category: string): string {
  const safeCategory = sanitizeRetailCategorySlug(category);
  if (!safeCategory) {
    return `${AI_DEAL_DIGEST_CANONICAL_ORIGIN}/deals`;
  }
  return `${AI_DEAL_DIGEST_CANONICAL_ORIGIN}/deals?cat=${encodeSurrogateSafeUriComponent(safeCategory, 64)}`;
}

function formatStarBadgeHtml(
  item: AiDealDigestItem,
  copy: AiDealDigestCopy,
  uiLocale: AiDealDigestLocale
): string {
  if (item.expertRatingStars5 !== null) {
    const starsText = formatSafeNumber(
      item.expertRatingStars5,
      { min: 0, max: 5, decimals: 1 },
      uiLocale
    );
    return `<span class="aid-stars" data-ai-deal-digest-rating="expert">${escapeHtml(copy.expertRatingLabel(starsText))}</span>`;
  }
  if (item.ratingStars5 !== null) {
    const starsText = formatSafeNumber(
      item.ratingStars5,
      { min: 0, max: 5, decimals: 1 },
      uiLocale
    );
    return `<span class="aid-stars" data-ai-deal-digest-rating="${escapeHtml(item.ratingSource)}">${escapeHtml(copy.buyerRatingLabel(starsText))}</span>`;
  }
  return '';
}

function renderDigestDealRowHtml(
  item: AiDealDigestItem,
  kind: 'genuine' | 'trap',
  copy: AiDealDigestCopy,
  uiLocale: AiDealDigestLocale,
  expectedCategory: CanonicalCategorySlug | null
): string {
  if (!isPlainRecord(item) || hasUnsafeOwnKey(item)) return '';
  const itemCategory = sanitizeRetailCategorySlug(item.categorySlug);
  if (!itemCategory) return '';
  if (expectedCategory !== null && itemCategory !== expectedCategory) {
    return '';
  }

  const safeHref = parseStrictCanonicalRateUrl(item.canonicalUrl);
  if (!safeHref) return '';
  const canonicalCategory = extractCanonicalProductCategory(safeHref);
  if (canonicalCategory !== itemCategory) return '';
  if (expectedCategory !== null && canonicalCategory !== expectedCategory) {
    return '';
  }

  const safeSlug = sanitizeDigestSlug(item.productSlug);
  const productName = cleanText(item.productName, MAX_TEXT_LENGTH) || safeSlug;
  if (!productName) return '';

  const formattedPrice = formatSafeExtensionVnd(
    item.priceCurrent,
    '',
    uiLocale
  );
  const platformText = cleanText(
    item.platform,
    MAX_PLATFORM_LENGTH
  ).toUpperCase();
  const safeMerchantName =
    cleanText(item.merchantName, MAX_MERCHANT_NAME_LENGTH) ||
    cleanText(item.platform, MAX_PLATFORM_LENGTH).toLowerCase();
  const merchantDisplay = platformText
    ? safeMerchantName
      ? `${platformText} - ${safeMerchantName}`
      : platformText
    : safeMerchantName;
  const officialHtml = item.isOfficialMall
    ? `<span class="aid-official">${escapeHtml(copy.officialBadge)}</span>`
    : '';
  const starsHtml = formatStarBadgeHtml(item, copy, uiLocale);

  const statusBadgeText =
    kind === 'trap'
      ? copy.fakeSaleBadge
      : item.verdict === 'lowest_current_price'
        ? copy.lowestPriceBadge
        : copy.bestDealBadge;
  const statusBadgeClass = kind === 'trap' ? 'aid-pill-trap' : 'aid-pill-deal';

  const deltaText =
    kind === 'trap'
      ? copy.fakeMarkupLabel(
          formatSafeNumber(
            item.fakeMarkupPct,
            { min: 0, max: 10_000, decimals: 1 },
            uiLocale
          )
        )
      : copy.savingsLabel(
          formatSafeNumber(
            item.savingsVsMedianPct,
            { min: 0, max: 100, decimals: 1 },
            uiLocale
          )
        );
  const priceClass = kind === 'trap' ? 'aid-price aid-price-trap' : 'aid-price';

  return `
    <div class="aid-row" data-ai-deal-digest-item="${kind}">
      <div class="aid-row-main">
        <div class="aid-row-top">
          <a
            href="${escapeHtml(safeHref)}"
            target="_blank"
            rel="noopener noreferrer"
            class="aid-product-link"
          >${contentTextHtml(productName)}</a>
          <span class="aid-pill ${statusBadgeClass}">${escapeHtml(statusBadgeText)}</span>
        </div>
        <div class="aid-row-meta">
          <span>${contentTextHtml(merchantDisplay)}</span>
          ${officialHtml}
          <span aria-hidden="true">-</span>
          <span>${escapeHtml(deltaText)}</span>
          ${starsHtml}
        </div>
      </div>
      <div class="${priceClass}">${escapeHtml(formattedPrice)}</div>
    </div>
  `;
}

export interface RenderAiDealDigestOptions {
  categorySlug: string;
  locale?: string | null;
}

/**
 * Renders a compact dark-theme AI Deal Digest strip HTML showing up to 2
 * verified genuine deals and 1 fake-sale trap warning with 5-star ratings and
 * canonical https://rate.vn links. Returns empty string when there are no
 * displayable items.
 */
export function renderAiDealDigestStripHtml(
  digest: AiDealDigestPayload | null | undefined,
  options: RenderAiDealDigestOptions
): string {
  if (!isPlainRecord(digest) || hasUnsafeOwnKey(digest)) return '';
  if (!isPlainRecord(options) || hasUnsafeOwnKey(options)) return '';

  const rawRequestedCategory = safeGetOwn(options, 'categorySlug');
  let requestedCategory: CanonicalCategorySlug | null = null;
  if (
    rawRequestedCategory !== undefined &&
    rawRequestedCategory !== null &&
    !(
      typeof rawRequestedCategory === 'string' &&
      rawRequestedCategory.trim() === ''
    )
  ) {
    requestedCategory = sanitizeRetailCategorySlug(rawRequestedCategory);
    if (!requestedCategory) return '';
  }

  const rawDigestCategory = safeGetOwn(digest, 'category');
  let digestCategory: CanonicalCategorySlug | 'all' | null = null;
  if (rawDigestCategory === 'all') {
    digestCategory = 'all';
  } else {
    digestCategory = sanitizeRetailCategorySlug(rawDigestCategory);
  }
  if (!digestCategory) return '';

  if (requestedCategory !== null) {
    if (digestCategory !== requestedCategory) return '';
  }
  const effectiveCategory =
    requestedCategory ?? (digestCategory !== 'all' ? digestCategory : null);
  if (effectiveCategory !== null) {
    const rawDigestUrl = safeGetOwn(digest, 'canonicalUrl');
    if (
      typeof rawDigestUrl !== 'string' ||
      !envelopeUrlMatchesCategory(rawDigestUrl, effectiveCategory)
    ) {
      return '';
    }
  }

  const uiLocale = resolveAiDealDigestLocale(
    safeGetOwn(options, 'locale') ?? safeGetOwn(digest, 'locale')
  );
  const copy = getAiDealDigestCopy(uiLocale);

  const rawGenuine = safeGetOwn(digest, 'genuineDeals');
  const rawTraps = safeGetOwn(digest, 'fakeSaleTraps');
  const genuineRows: string[] = [];
  if (safeIsArray(rawGenuine)) {
    for (
      let i = 0;
      i < rawGenuine.length &&
      genuineRows.length < AI_DEAL_DIGEST_MAX_GENUINE_RENDER;
      i += 1
    ) {
      const row = renderDigestDealRowHtml(
        rawGenuine[i] as AiDealDigestItem,
        'genuine',
        copy,
        uiLocale,
        effectiveCategory
      );
      if (row) genuineRows.push(row);
    }
  }
  const trapRows: string[] = [];
  if (safeIsArray(rawTraps)) {
    for (
      let i = 0;
      i < rawTraps.length && trapRows.length < AI_DEAL_DIGEST_MAX_TRAPS_RENDER;
      i += 1
    ) {
      const row = renderDigestDealRowHtml(
        rawTraps[i] as AiDealDigestItem,
        'trap',
        copy,
        uiLocale,
        effectiveCategory
      );
      if (row) trapRows.push(row);
    }
  }

  const genuineRowsHtml = genuineRows.join('');
  const trapRowsHtml = trapRows.join('');

  if (!genuineRowsHtml && !trapRowsHtml) {
    return '';
  }

  const dealsHref = buildCanonicalDealsCategoryHref(effectiveCategory ?? '');

  return `
    <div class="card aid-card" data-ai-deal-digest-card="true">
      <div class="aid-header">
        <div>
          <div class="aid-eyebrow">${escapeHtml(copy.eyebrow)}</div>
          <div class="aid-heading">${escapeHtml(copy.heading)}</div>
        </div>
        <a
          href="${escapeHtml(dealsHref)}"
          target="_blank"
          rel="noopener noreferrer"
          class="aid-view-all"
          data-ai-deal-digest-deals-link="true"
          aria-label="${escapeHtml(copy.viewAllAria)}"
        >${escapeHtml(copy.viewAllLabel)} \u2197</a>
      </div>
      ${
        genuineRowsHtml
          ? `<div class="aid-section" data-ai-deal-digest-section="genuine">
              <div class="aid-section-title aid-section-deal">${escapeHtml(copy.genuineSectionTitle)}</div>
              ${genuineRowsHtml}
            </div>`
          : ''
      }
      ${
        trapRowsHtml
          ? `<div class="aid-section${genuineRowsHtml ? ' aid-section-divided' : ''}" data-ai-deal-digest-section="trap">
              <div class="aid-section-title aid-section-trap">${escapeHtml(copy.trapSectionTitle)}</div>
              ${trapRowsHtml}
            </div>`
          : ''
      }
    </div>
  `;
}
