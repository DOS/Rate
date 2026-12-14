import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import type { OfferDiscountAnalysis } from '@/lib/rate-api';
import {
  formatListingPrice,
  formatPlainPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';

// rate-api builds `badge_label` / `explanation` in Vietnamese only. The UI
// rebuilds both from the structured fields so they follow the active locale
// (DOS/Rate#559). The branches mirror the verdict rules in rate-api.ts.

type VerdictCopyKey =
  | 'labelFake'
  | 'labelSuspicious'
  | 'labelGenuine'
  | 'labelHistoricLow'
  | 'labelNormal'
  | 'explainFake'
  | 'explainSuspicious'
  | 'explainGenuine'
  | 'explainHistoricLow'
  | 'explainNormal';

export type VerdictTranslator = (
  key: VerdictCopyKey,
  values?: Record<string, string | number>
) => string;

export interface DiscountVerdictCopy {
  label: string;
  explanation: string;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_DECIMAL_RAW_LEN = 64;
const MAX_LOCALE_INPUT_LEN = 128;
const MAX_CURRENCY_INPUT_LEN = 32;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeBoundedString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
  return sanitizeLoneSurrogates(bounded).replace(CONTROL_CHARS_GLOBAL_RE, '');
}

function parseDecimalVerdictNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : Number.NaN;
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_DECIMAL_RAW_LEN) return Number.NaN;
    const cleaned = sanitizeLoneSurrogates(raw)
      .replace(CONTROL_CHARS_GLOBAL_RE, '')
      .trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : Number.NaN;
  }
  return Number.NaN;
}

const vnd = (
  price: unknown,
  locale?: string | null,
  currency?: string | null
) => {
  const num = parseDecimalVerdictNumber(price);
  const resolvedCurrency = normalizePriceCurrency(currency);
  const safe =
    Number.isFinite(num) && num > 0 && num <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(num, resolvedCurrency)
      : 0;
  return formatListingPrice(safe, resolvedCurrency, locale);
};

const toSafePct = (pct: unknown) => {
  const num = parseDecimalVerdictNumber(pct);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return normalizeZero(Math.min(100, Math.round(num * 10) / 10));
};

// Percent arguments get the locale's decimal separator: a comma on vi and cs,
// a dot on en (DOS/Rate#1369, DOS/Rate#2413).
const pctArg = (pct: number, locale?: string | null): string =>
  formatPlainPercent(pct, locale);

export function discountVerdictCopy(
  t: VerdictTranslator,
  a: OfferDiscountAnalysis,
  locale?: string | null
): DiscountVerdictCopy {
  if (typeof t !== 'function') {
    return { label: '', explanation: '' };
  }
  const safeLocale = safeBoundedString(locale, MAX_LOCALE_INPUT_LEN);
  const safeAnalysis: Record<string, unknown> = isPlainRecord(a) ? a : {};
  const rawCurrency = ownProp(safeAnalysis, 'currency');
  const currency = safeBoundedString(rawCurrency, MAX_CURRENCY_INPUT_LEN);
  const median = vnd(
    ownProp(safeAnalysis, 'historical_median_price'),
    safeLocale,
    currency
  );
  const safeClaimedPct = toSafePct(
    ownProp(safeAnalysis, 'claimed_discount_pct')
  );
  const safeRealPct = toSafePct(
    ownProp(safeAnalysis, 'real_discount_vs_median_pct')
  );
  const priceOriginal = ownProp(safeAnalysis, 'price_original');
  // rate-api only judges a claimed discount when the store shows a
  // strikethrough price at least 5% above the current one.
  const claimsDiscount = priceOriginal != null && safeClaimedPct >= 5;

  switch (ownProp(safeAnalysis, 'verdict')) {
    case 'fake_discount':
      return {
        label: t('labelFake'),
        explanation: t('explainFake', {
          original: vnd(priceOriginal, safeLocale, currency),
          claimed: pctArg(safeClaimedPct, safeLocale),
          max: vnd(
            ownProp(safeAnalysis, 'historical_max_price'),
            safeLocale,
            currency
          ),
          median,
        }),
      };
    case 'suspicious_discount':
      return {
        label: t('labelSuspicious'),
        explanation: t('explainSuspicious', {
          claimed: pctArg(safeClaimedPct, safeLocale),
          real: pctArg(safeRealPct, safeLocale),
          median,
        }),
      };
    case 'genuine_deal':
      return claimsDiscount
        ? {
            label: t('labelGenuine'),
            explanation: t('explainGenuine', {
              pct: pctArg(Math.max(safeRealPct, safeClaimedPct), safeLocale),
              median,
            }),
          }
        : {
            label: t('labelHistoricLow'),
            explanation: t('explainHistoricLow', {
              current: vnd(
                ownProp(safeAnalysis, 'price_current'),
                safeLocale,
                currency
              ),
              max: vnd(
                ownProp(safeAnalysis, 'historical_max_price'),
                safeLocale,
                currency
              ),
            }),
          };
    default:
      return {
        label: t('labelNormal'),
        explanation: t('explainNormal', {
          current: vnd(
            ownProp(safeAnalysis, 'price_current'),
            safeLocale,
            currency
          ),
          median,
        }),
      };
  }
}
