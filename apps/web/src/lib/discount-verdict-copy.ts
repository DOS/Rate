import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-core';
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function parseDecimalVerdictNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.NaN;
    }
    return Number(cleaned);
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
  return Number.isFinite(num) && num > 0
    ? Math.min(100, Math.round(num * 10) / 10)
    : 0;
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
  const safeAnalysis: Record<string, unknown> = isPlainRecord(a) ? a : {};
  const rawCurrency = ownProp(safeAnalysis, 'currency');
  const currency = typeof rawCurrency === 'string' ? rawCurrency : null;
  const median = vnd(
    ownProp(safeAnalysis, 'historical_median_price'),
    locale,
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
          original: vnd(priceOriginal, locale, currency),
          claimed: pctArg(safeClaimedPct, locale),
          max: vnd(
            ownProp(safeAnalysis, 'historical_max_price'),
            locale,
            currency
          ),
          median,
        }),
      };
    case 'suspicious_discount':
      return {
        label: t('labelSuspicious'),
        explanation: t('explainSuspicious', {
          claimed: pctArg(safeClaimedPct, locale),
          real: pctArg(safeRealPct, locale),
          median,
        }),
      };
    case 'genuine_deal':
      return claimsDiscount
        ? {
            label: t('labelGenuine'),
            explanation: t('explainGenuine', {
              pct: pctArg(Math.max(safeRealPct, safeClaimedPct), locale),
              median,
            }),
          }
        : {
            label: t('labelHistoricLow'),
            explanation: t('explainHistoricLow', {
              current: vnd(
                ownProp(safeAnalysis, 'price_current'),
                locale,
                currency
              ),
              max: vnd(
                ownProp(safeAnalysis, 'historical_max_price'),
                locale,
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
            locale,
            currency
          ),
          median,
        }),
      };
  }
}
