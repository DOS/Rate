import { MAX_VALID_VND_PRICE } from './rate-domain-shell';
import type { BayesianRatingSummary } from './rate-api';
import type { RadarSignal } from './deal-radar';
import { formatNumber, formatPlainPercent } from './locale-format';

// rate-api and the deal radar build `tierLabelVi` / `explanationVi` in
// Vietnamese only. The product page rebuilds them from the structured fields
// next to those strings, so each locale gets its own copy (DOS/Rate#574).

export type BayesianTierKey =
  | 'bayesianTierHigh'
  | 'bayesianTierMedium'
  | 'bayesianTierLow'
  | 'bayesianTierSmoothed'
  | 'bayesianTierPrior';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHITESPACE_CONTROL_CHAR_RE = /[\t\n\v\f\r\u0085]/g;
const COPY_CONTROL_CHAR_RE = /\p{Cc}/gu;
const WHITESPACE_RUN_GLOBAL_RE = /\s+/g;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

const GENERIC_VARIANT_NAME_RE = /^(?:standard|default|tiêu chuẩn|mặc định)$/i;
const MAX_VARIANT_NAME_RAW_LEN = 512;
const MAX_LOCALE_INPUT_LEN = 128;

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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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

function safeLocaleInput(locale: unknown): string | undefined {
  if (typeof locale !== 'string') return undefined;
  const bounded =
    locale.length > MAX_LOCALE_INPUT_LEN
      ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
      : locale;
  return sanitizeLoneSurrogates(bounded);
}

/**
 * Returns a meaningful single-variant label, or null when the stored
 * variant_name is empty or a generic placeholder like "Standard" / "Default" /
 * "Tiêu chuẩn" / "Mặc định" (DESIGN.md section 4.1, DOS/Rate#1986).
 */
export function resolveDisplayVariantName(
  variantName: string | null | undefined
): string | null {
  if (typeof variantName !== 'string') return null;
  const bounded =
    variantName.length > MAX_VARIANT_NAME_RAW_LEN
      ? variantName.slice(0, MAX_VARIANT_NAME_RAW_LEN)
      : variantName;
  const trimmed = sanitizeLoneSurrogates(bounded)
    .normalize('NFC')
    .replace(WHITESPACE_CONTROL_CHAR_RE, ' ')
    .replace(COPY_CONTROL_CHAR_RE, '')
    .replace(WHITESPACE_RUN_GLOBAL_RE, ' ')
    .trim();
  if (!trimmed || GENERIC_VARIANT_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

function parseDecimalDetailNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : Number.NaN;
  }
  if (typeof value === 'string') {
    const cleaned = sanitizeLoneSurrogates(value)
      .replace(COPY_CONTROL_CHAR_RE, '')
      .trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : Number.NaN;
  }
  return Number.NaN;
}

/** Mirrors the tiers `computeBayesianRatingSummary` labels. */
export function bayesianTierKey(
  summary: Pick<BayesianRatingSummary, 'confidenceTier' | 'effectiveWeightSum'>
): BayesianTierKey {
  if (!isPlainRecord(summary)) return 'bayesianTierPrior';
  const tier = ownProp(summary, 'confidenceTier');
  switch (tier) {
    case 'high':
      return 'bayesianTierHigh';
    case 'medium':
      return 'bayesianTierMedium';
    case 'low':
      return 'bayesianTierLow';
    default: {
      const weightSum = parseDecimalDetailNumber(
        ownProp(summary, 'effectiveWeightSum')
      );
      return Number.isFinite(weightSum) && weightSum > 0
        ? 'bayesianTierSmoothed'
        : 'bayesianTierPrior';
    }
  }
}

export type RadarExplanation =
  | {
      key: 'radarExplanationGenuineDeal';
      values: {
        savings: string;
        pct: string;
        merchant: string;
        platform: string;
        /** Offers behind the median, never a fixed "10 platforms" (#1145). */
        count: string;
      };
    }
  | {
      key: 'radarExplanationFakeSale';
      values: {
        original: string;
        markupPct: string;
        claimedPct: string;
        aboveFloor: string;
      };
    };

function vnd(value: unknown, locale?: string): string {
  const num = parseDecimalDetailNumber(value);
  const safe =
    Number.isFinite(num) && num > 0
      ? normalizeZero(Math.min(Math.round(num), MAX_VALID_VND_PRICE))
      : 0;
  return formatNumber(safe, locale);
}

function safePctString(value: unknown, locale?: string, max = 10_000): string {
  const num = parseDecimalDetailNumber(value);
  if (!Number.isFinite(num) || num <= 0) return '0';
  return formatPlainPercent(Math.min(num, max), locale);
}

function offerCountString(value: unknown): string | null {
  const num = parseDecimalDetailNumber(value);
  // A median needs at least two offers; deals.ts never makes one from fewer.
  return Number.isFinite(num) && num >= 2
    ? String(Math.min(Math.floor(num), 10_000))
    : null;
}

function safeLabelText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const rawLimit = maxLen * 4;
  const bounded = value.length > rawLimit ? value.slice(0, rawLimit) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(COPY_CONTROL_CHAR_RE, '')
    .trim();
  const sliced = cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
  return sanitizeLoneSurrogates(sliced);
}

/**
 * Message key and values for the radar note under the product header. Values
 * are preformatted strings, matching the Vietnamese text `deals.ts` builds.
 */
export function radarExplanation(
  signal: Pick<RadarSignal, 'verdict' | 'genuineDeal' | 'fakeSaleTrap'>,
  locale?: string | null
): RadarExplanation | null {
  if (!isPlainRecord(signal)) return null;
  const safeLocale = safeLocaleInput(locale);
  const verdict = ownProp(signal, 'verdict');

  if (verdict === 'genuine_deal') {
    const deal = ownProp(signal, 'genuineDeal');
    if (!isPlainRecord(deal)) return null;
    // No offer count, no sentence: never print a number we do not know.
    const count = offerCountString(ownProp(deal, 'marketOfferCount'));
    if (count == null) return null;
    return {
      key: 'radarExplanationGenuineDeal',
      values: {
        savings: vnd(ownProp(deal, 'savingsVsMedianVnd'), safeLocale),
        pct: safePctString(ownProp(deal, 'savingsVsMedianPct'), safeLocale),
        merchant: safeLabelText(ownProp(deal, 'merchantName'), 200),
        platform: safeLabelText(ownProp(deal, 'platform'), 64).toUpperCase(),
        count,
      },
    };
  }

  if (verdict === 'fake_sale_trap') {
    const trap = ownProp(signal, 'fakeSaleTrap');
    if (!isPlainRecord(trap)) return null;
    const priceOriginal = ownProp(trap, 'priceOriginal');
    if (priceOriginal == null) return null;
    const current = parseDecimalDetailNumber(ownProp(trap, 'priceCurrent'));
    const floor = parseDecimalDetailNumber(ownProp(trap, 'marketMinPrice'));
    const rawDiff = current - floor;
    return {
      key: 'radarExplanationFakeSale',
      values: {
        original: vnd(priceOriginal, safeLocale),
        markupPct: safePctString(ownProp(trap, 'fakeMarkupPct'), safeLocale),
        claimedPct: safePctString(
          ownProp(trap, 'claimedDiscountPct'),
          safeLocale
        ),
        aboveFloor: vnd(
          Number.isFinite(rawDiff) && rawDiff > 0 ? rawDiff : 0,
          safeLocale
        ),
      },
    };
  }

  return null;
}
