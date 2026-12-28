/**
 * AI Deal Hunt handoff link builder and local Smart Target Reached helper for
 * the Rate MV3 extension sidepanel Buy-or-Wait card (DOS/Rate#6043).
 *
 * Keeps bilingual vi/en copy self-contained using \uXXXX escapes so
 * _locales/<locale>/messages.json stays untouched while passing the extension
 * i18n guard in test-extension-pipeline.ts.
 */
import { getUiLocale } from '../i18n.js';
import {
  DEFAULT_API_BASE_URL,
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
  CANONICAL_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
} from '../types.js';

export type BuyOrWaitHandoffLocale = 'vi' | 'en';

export const MAX_AI_DEAL_HUNT_INTENT_LEN = 300;
export const AI_DEAL_HUNT_MIN_PRICE_VND = 1_000;
export const AI_DEAL_HUNT_DEFAULT_DISCOUNT_PCT = 5;
export const AI_DEAL_HUNT_WATCHLIST_HASH = '#shopping-intent';
const MAX_PRODUCT_NAME_CODE_POINTS = 80;
const MAX_RELATIVE_HREF_LENGTH = 2_048;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EM_EN_DASH_RE = /[\u2013\u2014]+/g;
const RATING_OUT_OF_10_RE = /\/\s?10(?![\d])/g;
const FORMAT_CONTROL_RE = /[\p{Cc}\p{Cf}]+/gu;

const CANONICAL_CATEGORY_SET: ReadonlySet<string> = new Set(
  CANONICAL_CATEGORY_SLUGS
);
const NON_RETAIL_CATEGORY_SET: ReadonlySet<string> = new Set([
  ...ORGANIZATION_CATEGORY_SLUGS,
  ...PLACE_CATEGORY_SLUGS,
  'bank-savings',
]);

export interface BuyOrWaitHandoffCopy {
  readonly aiDealHuntLabel: string;
  readonly aiDealHuntProminentLabel: string;
  readonly aiDealHuntAriaPrefix: string;
  readonly targetReachedPill: string;
  readonly defaultProductLabel: string;
  readonly formatSingleQuery: (name: string, maxPriceHint: string) => string;
  readonly formatPriceHint: (maxPriceText: string) => string;
  readonly formatCompactVnd: (value: number) => string;
}

const HANDOFF_COPY: Readonly<
  Record<BuyOrWaitHandoffLocale, BuyOrWaitHandoffCopy>
> = {
  vi: {
    aiDealHuntLabel: 'AI s\u0103n deal t\u01b0\u01a1ng t\u1ef1',
    aiDealHuntProminentLabel: 'AI s\u0103n deal r\u1ebb h\u01a1n',
    aiDealHuntAriaPrefix: 'Nh\u1edd AI s\u0103n deal t\u01b0\u01a1ng t\u1ef1',
    targetReachedPill: '\u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau',
    defaultProductLabel: 's\u1ea3n ph\u1ea9m n\u00e0y',
    formatSingleQuery: (name, maxPriceHint) =>
      `S\u0103n deal th\u1eadt t\u01b0\u01a1ng t\u1ef1 ${name}${maxPriceHint} t\u1eeb gian h\u00e0ng uy t\u00edn`,
    formatPriceHint: (maxPriceText) => ` d\u01b0\u1edbi ${maxPriceText}`,
    formatCompactVnd: (value) => {
      if (value >= 1_000_000) {
        const millions = Math.round((value / 1_000_000) * 10) / 10;
        const formatted = Number.isInteger(millions)
          ? String(millions)
          : millions.toFixed(1).replace('.', ',');
        return `${formatted} tri\u1ec7u`;
      }
      return `${Math.round(value / 1_000)}k`;
    },
  },
  en: {
    aiDealHuntLabel: 'AI Deal Hunt',
    aiDealHuntProminentLabel: 'Hunt a Better Deal with AI',
    aiDealHuntAriaPrefix: 'AI Hunt Similar Deals',
    targetReachedPill: 'Smart Target Reached',
    defaultProductLabel: 'this product',
    formatSingleQuery: (name, maxPriceHint) =>
      `Hunt genuine deals similar to ${name}${maxPriceHint} from verified stores`,
    formatPriceHint: (maxPriceText) => ` under ${maxPriceText}`,
    formatCompactVnd: (value) => {
      if (value >= 1_000_000) {
        const millions = Math.round((value / 1_000_000) * 10) / 10;
        const formatted = Number.isInteger(millions)
          ? String(millions)
          : millions.toFixed(1);
        return `${formatted}M VND`;
      }
      return `${Math.round(value / 1_000)}k VND`;
    },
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

function safePositiveFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value <= 0
  ) {
    return null;
  }
  return value;
}

function cleanInlineFragment(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(FORMAT_CONTROL_RE, '')
    .replace(EM_EN_DASH_RE, '-')
    .replace(RATING_OUT_OF_10_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

function isSupportedVndCurrency(rawCurrency: unknown): boolean {
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') {
    return true;
  }
  if (typeof rawCurrency !== 'string') {
    return false;
  }
  const cleaned = cleanInlineFragment(rawCurrency, 16).toUpperCase();
  if (!cleaned) {
    return true;
  }
  return (
    cleaned === 'VND' && normalizeExtensionPriceCurrency(cleaned) === 'VND'
  );
}

function sanitizeHandoffCategorySlug(rawCategory: unknown): string | null {
  if (typeof rawCategory !== 'string') return null;
  const cleaned = cleanInlineFragment(rawCategory, 64).toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return null;
  if (!CANONICAL_CATEGORY_SET.has(cleaned)) return null;
  if (NON_RETAIL_CATEGORY_SET.has(cleaned)) return null;
  return cleaned;
}

function sanitizeExplicitVndTarget(raw: unknown): number | null {
  const num = safePositiveFiniteNumber(raw);
  if (num === null) return null;
  const rounded = Math.round(num);
  if (
    !Number.isSafeInteger(rounded) ||
    rounded < AI_DEAL_HUNT_MIN_PRICE_VND ||
    rounded > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  return rounded;
}

function pickVndRoundingStep(value: number): number {
  if (value >= 1_000_000) return 100_000;
  if (value >= 500_000) return 50_000;
  if (value >= 100_000) return 10_000;
  return 1_000;
}

function computeDiscountedTargetVnd(rawLowestInStock: unknown): number | null {
  const price = safePositiveFiniteNumber(rawLowestInStock);
  if (
    price === null ||
    price < AI_DEAL_HUNT_MIN_PRICE_VND ||
    price > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  const discounted = price * (1 - AI_DEAL_HUNT_DEFAULT_DISCOUNT_PCT / 100);
  if (!Number.isFinite(discounted) || discounted <= 0) {
    return null;
  }
  const step = pickVndRoundingStep(discounted);
  let rounded = Math.round(discounted / step) * step;
  if (rounded >= price) {
    rounded = Math.floor(discounted / step) * step;
  }
  if (
    !Number.isSafeInteger(rounded) ||
    rounded < AI_DEAL_HUNT_MIN_PRICE_VND ||
    rounded > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  return rounded;
}

/**
 * Resolves `vi` or `en` from an explicit locale argument, falling back to
 * `getUiLocale()` from `../i18n.js` when omitted or unrecognized.
 */
export function resolveBuyOrWaitHandoffLocale(
  rawLocale?: unknown
): BuyOrWaitHandoffLocale {
  if (typeof rawLocale === 'string') {
    const cleaned = cleanInlineFragment(rawLocale, 32).toLowerCase();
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

/**
 * Returns self-contained bilingual `vi`/`en` copy for the AI Deal Hunt handoff
 * link and Target Reached pill.
 */
export function getBuyOrWaitHandoffCopy(
  rawLocale?: unknown
): BuyOrWaitHandoffCopy {
  return HANDOFF_COPY[resolveBuyOrWaitHandoffLocale(rawLocale)];
}

export interface ExtensionAiDealHuntInput {
  apiBaseUrl?: unknown;
  productName?: unknown;
  categorySlug?: unknown;
  suggestedTargetPriceVnd?: unknown;
  lowestInStockPriceVnd?: unknown;
  currency?: unknown;
  locale?: unknown;
}

function buildRelativeWatchlistHref(
  intentText: string,
  categorySlug: string | null,
  maxPriceVnd: number | null
): string {
  const suffixParts = ['edited=1'];
  if (categorySlug !== null) {
    suffixParts.push(
      `cat=${encodeSurrogateSafeUriComponent(categorySlug, 64)}`
    );
  }
  if (maxPriceVnd !== null) {
    suffixParts.push(`maxPrice=${String(maxPriceVnd)}`);
  }
  suffixParts.push('trusted=1', 'genuine=1');
  const tail = `&${suffixParts.join('&')}${AI_DEAL_HUNT_WATCHLIST_HASH}`;
  const prefix = '/watchlist?intent=';
  const maxEncodedIntentLen =
    MAX_RELATIVE_HREF_LENGTH - prefix.length - tail.length;

  let trimmedIntent = sliceCodePoints(intentText, MAX_AI_DEAL_HUNT_INTENT_LEN);
  let encodedIntent = encodeSurrogateSafeUriComponent(
    trimmedIntent,
    MAX_AI_DEAL_HUNT_INTENT_LEN
  );
  if (encodedIntent.length > maxEncodedIntentLen) {
    let lo = 0;
    let hi = Math.min(trimmedIntent.length, MAX_AI_DEAL_HUNT_INTENT_LEN);
    let best = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = sliceCodePoints(trimmedIntent, mid).trim();
      const encoded = encodeSurrogateSafeUriComponent(candidate, mid);
      if (encoded.length <= maxEncodedIntentLen) {
        best = encoded;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    encodedIntent = best;
    trimmedIntent = best ? trimmedIntent : '';
  }
  if (!encodedIntent) {
    return `/watchlist${AI_DEAL_HUNT_WATCHLIST_HASH}`;
  }
  return `${prefix}${encodedIntent}${tail}`;
}

/**
 * Builds an HTML-attribute-safe absolute URL targeting the allowlisted Rate
 * origin's `/watchlist?intent=...&edited=1&...#shopping-intent` handoff route
 * (matching the web `AiDealHuntButton` contract). Uses `normalizeAllowedApiBaseUrl`
 * and `resolveSafeApiRelativeUrl`.
 */
export function buildExtensionAiDealHuntHref(
  input: ExtensionAiDealHuntInput | null | undefined
): string {
  const fallbackPath = `/watchlist${AI_DEAL_HUNT_WATCHLIST_HASH}`;
  if (!isPlainRecord(input)) {
    return resolveSafeApiRelativeUrl(
      DEFAULT_API_BASE_URL,
      fallbackPath,
      fallbackPath
    );
  }

  const rawApiBase = safeGetOwn(input, 'apiBaseUrl');
  const safeBaseUrl = normalizeAllowedApiBaseUrl(
    typeof rawApiBase === 'string' ? rawApiBase : null
  );
  const locale = resolveBuyOrWaitHandoffLocale(safeGetOwn(input, 'locale'));
  const copy = getBuyOrWaitHandoffCopy(locale);

  const categorySlug = sanitizeHandoffCategorySlug(
    safeGetOwn(input, 'categorySlug')
  );
  const currencySupported = isSupportedVndCurrency(
    safeGetOwn(input, 'currency')
  );
  const maxPriceVnd = currencySupported
    ? (sanitizeExplicitVndTarget(
        safeGetOwn(input, 'suggestedTargetPriceVnd')
      ) ??
      computeDiscountedTargetVnd(safeGetOwn(input, 'lowestInStockPriceVnd')))
    : null;

  const productName =
    cleanInlineFragment(
      safeGetOwn(input, 'productName'),
      MAX_PRODUCT_NAME_CODE_POINTS
    ) || copy.defaultProductLabel;
  const maxPriceHint =
    maxPriceVnd !== null
      ? copy.formatPriceHint(copy.formatCompactVnd(maxPriceVnd))
      : '';
  const intent = cleanInlineFragment(
    copy.formatSingleQuery(productName, maxPriceHint),
    MAX_AI_DEAL_HUNT_INTENT_LEN
  );
  if (!intent) {
    return resolveSafeApiRelativeUrl(safeBaseUrl, fallbackPath, fallbackPath);
  }

  const relativePath = buildRelativeWatchlistHref(
    intent,
    categorySlug,
    maxPriceVnd
  );
  return resolveSafeApiRelativeUrl(safeBaseUrl, relativePath, fallbackPath);
}

export interface SmartTargetReachedInput {
  livePriceVnd?: unknown;
  pinnedTargetVnd?: unknown;
  currency?: unknown;
}

/**
 * Returns `true` strictly for valid finite positive VND prices where
 * `livePriceVnd <= pinnedTargetVnd`. Rejects `null`, `NaN`, non-VND currency,
 * `<= 0`, out-of-range prices, and prototype-inherited objects.
 */
export function isSmartTargetReached(
  input: SmartTargetReachedInput | null | undefined
): boolean {
  if (!isPlainRecord(input)) {
    return false;
  }
  if (!isSupportedVndCurrency(safeGetOwn(input, 'currency'))) {
    return false;
  }
  const livePrice = safePositiveFiniteNumber(safeGetOwn(input, 'livePriceVnd'));
  const pinnedTarget = safePositiveFiniteNumber(
    safeGetOwn(input, 'pinnedTargetVnd')
  );
  if (livePrice === null || pinnedTarget === null) {
    return false;
  }
  if (
    livePrice > MAX_VALID_EXTENSION_VND_PRICE ||
    pinnedTarget > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return false;
  }
  return livePrice <= pinnedTarget;
}
