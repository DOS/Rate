import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/canonical-category-slugs';
import {
  MAX_VALID_VND_PRICE,
  isOrganizationCategorySlug,
} from '@/lib/category-entity-slugs';
import {
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { isPlaceCategorySlug } from '@/lib/place-category-slugs';

/**
 * Pure, shell-safe bridge that turns Product Detail or Compare context into a
 * pre-filled `/watchlist?intent=...&edited=1&...#shopping-intent` handoff URL
 * compatible with `parseWatchlistIntentHandoffParams`.
 *
 * Strictly zero `server/*`, `rate-domain-shell`, or storage imports so PDP,
 * its lazy size panels, and Compare stay lightweight.
 */

export type AiDealHuntLocale = 'vi' | 'en';

export const MAX_AI_DEAL_HUNT_QUERY_LEN = 300;
export const AI_DEAL_HUNT_MIN_TARGET_PRICE_VND = 1_000;
export const AI_DEAL_HUNT_DEFAULT_DISCOUNT_PCT = 5;
export const AI_DEAL_HUNT_WATCHLIST_HASH = '#shopping-intent';

const MAX_ENTITY_NAME_LEN = 80;
const MAX_COMPARE_NAMES = 4;
const MAX_BRAND_LEN = 40;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const EM_EN_DASH_RE = /[\u2013\u2014]+/g;
const RATING_OUT_OF_10_RE = /\/\s?10(?![\d])/g;

export interface AiDealHuntCopy {
  readonly buttonLabel: string;
  readonly buttonShortLabel: string;
  readonly buttonAriaPrefix: string;
  readonly defaultProductLabel: string;
  readonly formatSingleQuery: (name: string, maxPriceHint: string) => string;
  readonly formatCompareQuery: (names: string, maxPriceHint: string) => string;
  readonly formatPriceHint: (maxPriceText: string) => string;
  readonly listSeparator: string;
  readonly listOverflow: (extra: number) => string;
}

const AI_DEAL_HUNT_COPY: Readonly<Record<AiDealHuntLocale, AiDealHuntCopy>> = {
  vi: {
    buttonLabel: 'Nhờ AI săn deal tương tự',
    buttonShortLabel: 'AI săn deal',
    buttonAriaPrefix: 'Nhờ AI săn deal tương tự',
    defaultProductLabel: 'sản phẩm này',
    formatSingleQuery: (name, maxPriceHint) =>
      `Săn deal thật tương tự ${name}${maxPriceHint} từ gian hàng uy tín`,
    formatCompareQuery: (names, maxPriceHint) =>
      `Săn deal thật tương tự ${names}${maxPriceHint} từ gian hàng uy tín`,
    formatPriceHint: (maxPriceText) => ` dưới ${maxPriceText}`,
    listSeparator: ', ',
    listOverflow: (extra) => ` (+${extra})`,
  },
  en: {
    buttonLabel: 'AI Hunt Similar Deals',
    buttonShortLabel: 'AI Deal Hunt',
    buttonAriaPrefix: 'AI Hunt Similar Deals',
    defaultProductLabel: 'this product',
    formatSingleQuery: (name, maxPriceHint) =>
      `Hunt genuine deals similar to ${name}${maxPriceHint} from verified stores`,
    formatCompareQuery: (names, maxPriceHint) =>
      `Hunt genuine deals similar to ${names}${maxPriceHint} from verified stores`,
    formatPriceHint: (maxPriceText) => ` under ${maxPriceText}`,
    listSeparator: ', ',
    listOverflow: (extra) => ` (+${extra})`,
  },
};

export interface AiDealHuntBridgeInput {
  readonly query?: unknown;
  readonly productName?: unknown;
  readonly compareNames?: readonly unknown[];
  readonly brand?: unknown;
  readonly categorySlug?: unknown;
  readonly lowestVerifiedPrice?: unknown;
  readonly maxPriceVnd?: unknown;
  readonly currency?: unknown;
  readonly discountPct?: unknown;
  readonly trustedMerchantsOnly?: boolean;
  readonly genuineDealsOnly?: boolean;
  readonly locale?: unknown;
}

export function resolveAiDealHuntLocale(raw?: unknown): AiDealHuntLocale {
  if (typeof raw === 'string') {
    const clean = sanitizeInlineText(raw, 16, false).toLowerCase();
    if (clean === 'en' || clean.startsWith('en-') || clean.startsWith('en_')) {
      return 'en';
    }
  }
  return 'vi';
}

export function getAiDealHuntCopy(locale?: unknown): AiDealHuntCopy {
  return AI_DEAL_HUNT_COPY[resolveAiDealHuntLocale(locale)];
}

export function isAiDealHuntCurrencySupported(currency: unknown): boolean {
  if (currency === undefined || currency === null || currency === '') {
    return true;
  }
  if (typeof currency !== 'string') return false;
  const clean = sanitizeInlineText(currency, 16, false).toUpperCase();
  return clean === 'VND';
}

export function sanitizeAiDealHuntCategorySlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string') return null;
  const clean = sanitizeInlineText(raw, 64, false).toLowerCase();
  if (!clean || !isCanonicalCategorySlug(clean)) return null;
  if (isPlaceCategorySlug(clean) || isOrganizationCategorySlug(clean)) {
    return null;
  }
  return clean;
}

export function isAiDealHuntCategorySupported(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw !== 'string') return false;
  const clean = sanitizeInlineText(raw, 64, false).toLowerCase();
  if (!clean) return true;
  if (isPlaceCategorySlug(clean) || isOrganizationCategorySlug(clean)) {
    return false;
  }
  return true;
}

function parseStrictPositiveNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  if (/[\p{Cc}\uD800-\uDFFF]/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32 || !STRICT_DECIMAL_RE.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function pickVndRoundingStep(value: number): number {
  if (value >= 1_000_000) return 100_000;
  if (value >= 500_000) return 50_000;
  if (value >= 100_000) return 10_000;
  return 1_000;
}

function validateExplicitMaxPriceVnd(
  raw: unknown,
  currency: unknown
): number | null {
  if (!isAiDealHuntCurrencySupported(currency)) return null;
  const parsed = parseStrictPositiveNumber(raw);
  if (parsed === null || !Number.isSafeInteger(parsed)) return null;
  if (
    parsed < AI_DEAL_HUNT_MIN_TARGET_PRICE_VND ||
    parsed > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return parsed;
}

/**
 * Computes a clean suggested target price roughly `discountPct` (default 5%)
 * below the lowest verified VND price. Returns `null` when currency is non-VND
 * (e.g. `PCT`) or no valid positive price exists.
 */
export function computeAiDealHuntMaxPriceVnd(
  lowestVerifiedPrice: unknown,
  options?: {
    readonly currency?: unknown;
    readonly discountPct?: unknown;
  }
): number | null {
  if (!isAiDealHuntCurrencySupported(options?.currency)) {
    return null;
  }
  const price = parseStrictPositiveNumber(lowestVerifiedPrice);
  if (
    price === null ||
    price < AI_DEAL_HUNT_MIN_TARGET_PRICE_VND ||
    price > MAX_VALID_VND_PRICE
  ) {
    return null;
  }

  let discountPct = AI_DEAL_HUNT_DEFAULT_DISCOUNT_PCT;
  if (options?.discountPct !== undefined) {
    const rawPct = parseStrictPositiveNumber(options.discountPct);
    if (rawPct !== null && rawPct <= 50) {
      discountPct = rawPct;
    }
  }

  const discounted = price * (1 - discountPct / 100);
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
    rounded < AI_DEAL_HUNT_MIN_TARGET_PRICE_VND ||
    rounded > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return rounded;
}

function cleanTextFragment(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInlineText(
    stripLoneSurrogates(raw)
      .replace(EM_EN_DASH_RE, '-')
      .replace(RATING_OUT_OF_10_RE, ''),
    maxLen,
    true
  );
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, maxLen).trim();
}

export function sanitizeAiDealHuntQuery(raw: unknown): string {
  return cleanTextFragment(raw, MAX_AI_DEAL_HUNT_QUERY_LEN);
}

function sanitizeAiDealHuntBrand(raw: unknown): string {
  const cleaned = cleanTextFragment(raw, MAX_BRAND_LEN)
    .replace(/,+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_BRAND_LEN).trim();
}

function formatCompactVndPrice(
  value: number,
  locale: AiDealHuntLocale
): string {
  if (value >= 1_000_000) {
    const millions = Math.round((value / 1_000_000) * 10) / 10;
    const isWhole = Number.isInteger(millions);
    const formatted = isWhole
      ? String(millions)
      : locale === 'vi'
        ? millions.toFixed(1).replace('.', ',')
        : millions.toFixed(1);
    return locale === 'vi' ? `${formatted} triệu` : `${formatted}M VND`;
  }
  const thousands = Math.round(value / 1_000);
  return locale === 'vi' ? `${thousands}k` : `${thousands}k VND`;
}

function collectCompareNames(rawNames: unknown): string[] {
  if (!Array.isArray(rawNames)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawNames.length; i += 1) {
    if (!Object.hasOwn(rawNames, i)) continue;
    const cleaned = cleanTextFragment(rawNames[i], MAX_ENTITY_NAME_LEN);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_COMPARE_NAMES) break;
  }
  return out;
}

export function buildAiDealHuntQuery(
  input: AiDealHuntBridgeInput,
  resolvedMaxPriceVnd?: number | null
): string {
  const locale = resolveAiDealHuntLocale(input.locale);
  const copy = getAiDealHuntCopy(locale);

  const explicitQuery = sanitizeAiDealHuntQuery(input.query);
  if (explicitQuery) {
    return explicitQuery;
  }

  const maxPriceHint =
    typeof resolvedMaxPriceVnd === 'number' &&
    Number.isSafeInteger(resolvedMaxPriceVnd) &&
    resolvedMaxPriceVnd >= AI_DEAL_HUNT_MIN_TARGET_PRICE_VND
      ? copy.formatPriceHint(formatCompactVndPrice(resolvedMaxPriceVnd, locale))
      : '';

  const compareNames = collectCompareNames(input.compareNames);
  if (compareNames.length >= 2) {
    const shown = compareNames.slice(0, 2);
    const extra = compareNames.length - shown.length;
    const joined =
      extra > 0
        ? `${shown.join(copy.listSeparator)}${copy.listOverflow(extra)}`
        : shown.join(copy.listSeparator);
    return sanitizeAiDealHuntQuery(
      copy.formatCompareQuery(joined, maxPriceHint)
    );
  }

  const singleName =
    compareNames[0] ||
    cleanTextFragment(input.productName, MAX_ENTITY_NAME_LEN) ||
    copy.defaultProductLabel;

  return sanitizeAiDealHuntQuery(
    copy.formatSingleQuery(singleName, maxPriceHint)
  );
}

/**
 * Builds a relative `/watchlist?intent=...&edited=1&...#shopping-intent` URL
 * that round-trips cleanly through `parseWatchlistIntentHandoffParams`.
 */
export function buildAiDealHuntBridgeHref(
  input: AiDealHuntBridgeInput
): string {
  const categorySlug = sanitizeAiDealHuntCategorySlug(input.categorySlug);
  const maxPriceVnd =
    input.maxPriceVnd !== undefined && input.maxPriceVnd !== null
      ? validateExplicitMaxPriceVnd(input.maxPriceVnd, input.currency)
      : computeAiDealHuntMaxPriceVnd(input.lowestVerifiedPrice, {
          currency: input.currency,
          discountPct: input.discountPct,
        });

  const query = buildAiDealHuntQuery(input, maxPriceVnd);
  if (!query) {
    return `/watchlist${AI_DEAL_HUNT_WATCHLIST_HASH}`;
  }

  const trustedMerchantsOnly = input.trustedMerchantsOnly !== false;
  const genuineDealsOnly = input.genuineDealsOnly !== false;
  const brand = sanitizeAiDealHuntBrand(input.brand);

  const params = new URLSearchParams();
  params.set('intent', query);
  params.set('edited', '1');
  if (categorySlug !== null) {
    params.set('cat', categorySlug);
  }
  if (maxPriceVnd !== null) {
    params.set('maxPrice', String(maxPriceVnd));
  }
  if (brand) {
    params.set('brands', brand);
  }
  params.set('trusted', trustedMerchantsOnly ? '1' : '0');
  params.set('genuine', genuineDealsOnly ? '1' : '0');

  return `/watchlist?${params.toString()}${AI_DEAL_HUNT_WATCHLIST_HASH}`;
}
