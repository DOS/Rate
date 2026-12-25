import { t, type MessageKey } from './i18n.js';
import {
  formatSafeExtensionPrice,
  isValidExtensionPrice,
  normalizeExtensionPriceCurrency,
} from './security-guards.js';
import { sliceCodePoints, stripLoneSurrogates } from './surrogate-safe.js';
import type { ExtensionLookupData, ExtensionPriceAssessment } from './types.js';

type VerdictParamKind = 'price' | 'pct' | 'text';

const VERDICT_PARAM_KINDS: Record<string, VerdictParamKind> = {
  observedPrice: 'price',
  minimumPrice: 'price',
  originalPrice: 'price',
  effectivePrice: 'price',
  marketMedianPrice: 'price',
  histMax: 'price',
  claimedDiscountPct: 'pct',
  vsMarketMedianPct: 'pct',
  keyword: 'text',
};

interface VerdictMessageSpec {
  label: MessageKey;
  labelParams: readonly string[];
  explanation: MessageKey;
  /** In the order of the message's $1, $2, ... placeholders. */
  explanationParams: readonly string[];
}

/**
 * The server's `messageKey` values and the catalogue messages that render
 * them (DOS/Rate#1326). Parameter order follows each message's
 * placeholders.
 */
export const VERDICT_MESSAGES: Readonly<Record<string, VerdictMessageSpec>> = {
  accessory: {
    label: 'verdictLabel_accessory',
    labelParams: [],
    explanation: 'verdictExplanation_accessory',
    explanationParams: [],
  },
  accessory_keyword: {
    label: 'verdictLabel_accessory',
    labelParams: [],
    explanation: 'verdictExplanation_accessory_keyword',
    explanationParams: ['keyword'],
  },
  accessory_price_floor: {
    label: 'verdictLabel_accessory',
    labelParams: [],
    explanation: 'verdictExplanation_accessory_price_floor',
    explanationParams: ['observedPrice', 'minimumPrice'],
  },
  ambiguous_variant: {
    label: 'verdictLabel_ambiguous_variant',
    labelParams: [],
    explanation: 'verdictExplanation_ambiguous_variant',
    explanationParams: [],
  },
  implausibly_low: {
    label: 'verdictLabel_implausibly_low',
    labelParams: [],
    explanation: 'verdictExplanation_implausibly_low',
    explanationParams: ['observedPrice', 'marketMedianPrice'],
  },
  non_new_listing: {
    label: 'verdictLabel_non_new_listing',
    labelParams: [],
    explanation: 'verdictExplanation_non_new_listing',
    explanationParams: ['effectivePrice', 'marketMedianPrice'],
  },
  non_new_listing_no_market: {
    label: 'verdictLabel_non_new_listing',
    labelParams: [],
    explanation: 'verdictExplanation_non_new_listing_no_market',
    explanationParams: [],
  },
  insufficient_history: {
    label: 'verdictLabel_insufficient_history',
    labelParams: [],
    explanation: 'verdictExplanation_insufficient_history',
    explanationParams: [],
  },
  fake_discount: {
    label: 'verdictLabel_fake_discount',
    labelParams: [],
    explanation: 'verdictExplanation_fake_discount',
    explanationParams: [
      'originalPrice',
      'claimedDiscountPct',
      'effectivePrice',
      'marketMedianPrice',
      'histMax',
    ],
  },
  genuine_deal: {
    label: 'verdictLabel_genuine_deal',
    labelParams: [],
    explanation: 'verdictExplanation_genuine_deal',
    explanationParams: ['effectivePrice', 'marketMedianPrice'],
  },
  above_market: {
    label: 'verdictLabel_above_market',
    labelParams: ['vsMarketMedianPct'],
    explanation: 'verdictExplanation_above_market',
    explanationParams: [
      'effectivePrice',
      'marketMedianPrice',
      'vsMarketMedianPct',
    ],
  },
  fair_market: {
    label: 'verdictLabel_fair_market',
    labelParams: [],
    explanation: 'verdictExplanation_fair_market',
    explanationParams: ['effectivePrice', 'marketMedianPrice'],
  },
};

const MAX_KEYWORD_LENGTH = 64;
const MAX_VERDICT_TEXT_LENGTH = 500;
const MAX_ARIA_EXTRA_DETAILS = 24;
const MAX_VERDICT_PCT = 10_000;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
    // Reject revoked Proxies (getPrototypeOf throws) and built-in non-record objects.
    // Custom prototype records (`Object.create(proto)`) remain allowed so own-property
    // fallback contracts (#2772) stay intact while ownProp() ignores inherited keys.
    Object.getPrototypeOf(value);
    if (
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof WeakMap ||
      value instanceof WeakSet ||
      value instanceof RegExp ||
      value instanceof Error ||
      value instanceof Promise ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value) ||
      value instanceof String ||
      value instanceof Number ||
      value instanceof Boolean
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeVerdictFallbackText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sliceCodePoints(
    stripLoneSurrogates(raw).replace(/\p{Cc}+/gu, ''),
    MAX_VERDICT_TEXT_LENGTH
  );
}

function sanitizeAriaSegment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sliceCodePoints(
    stripLoneSurrogates(raw)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\p{Cc}+/gu, '')
      .replace(/ {2,}/g, ' ')
      .trim(),
    MAX_VERDICT_TEXT_LENGTH
  );
}

/**
 * Formats one verdict parameter in the active catalogue language: VND prices
 * through `formatSafeExtensionVnd` (`en-US` commas under `en`, `vi-VN`
 * dots otherwise) and percentages with a decimal comma under `vi`. Returns
 * `null` when the value is missing or out of bounds.
 */
function formatVerdictParam(
  params: Record<string, unknown>,
  name: string,
  currency: 'VND' | 'PCT'
): string | null {
  if (!isPlainRecord(params)) return null;
  const value = ownProp(params, name);
  if (value === undefined) return null;
  switch (ownProp(VERDICT_PARAM_KINDS, name) as VerdictParamKind | undefined) {
    case 'price': {
      // `minimumPrice` in accessory_price_floor is always a VND floor.
      const paramCurrency = name === 'minimumPrice' ? 'VND' : currency;
      if (!isValidExtensionPrice(value, paramCurrency)) {
        return null;
      }
      const formatted = formatSafeExtensionPrice(value, {
        currency: paramCurrency,
        fallbackText: '',
        locale: t('langCode'),
      });
      return formatted || null;
    }
    case 'pct': {
      // en prints the server's decimal point; Vietnamese writes a comma,
      // as the site does (DOS/Rate#1326, #2376). The catalogue's own language decides,
      // so nothing is read from the browser.
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Math.abs(value) > MAX_VERDICT_PCT
      ) {
        return null;
      }
      const normalized = value === 0 ? 0 : value;
      return t('langCode') === 'vi'
        ? String(normalized).replace('.', ',')
        : String(normalized);
    }
    case 'text': {
      if (typeof value !== 'string') return null;
      const text = stripLoneSurrogates(value)
        .replace(/[\p{Cc}$]/gu, '')
        .trim();
      return text && text.length <= MAX_KEYWORD_LENGTH ? text : null;
    }
    default:
      return null;
  }
}

export interface VerdictTexts {
  label: string;
  explanation: string;
}

/**
 * The verdict label and explanation in the extension's language, from the
 * server's `messageKey` and `messageParams` (DOS/Rate#1326). An older
 * server, an unknown key or a bad value keeps the server's own text. Plain
 * text; callers escape it.
 */
export function verdictTexts(
  assessment:
    | Pick<
        ExtensionPriceAssessment,
        | 'badgeLabel'
        | 'explanation'
        | 'messageKey'
        | 'messageParams'
        | 'currency'
      >
    | null
    | undefined,
  currencyOverride?: string | null
): VerdictTexts {
  if (!isPlainRecord(assessment)) {
    return { label: '', explanation: '' };
  }
  const rawBadgeLabel = ownProp(assessment, 'badgeLabel');
  const rawExplanation = ownProp(assessment, 'explanation');
  const fallback: VerdictTexts = {
    label: sanitizeVerdictFallbackText(rawBadgeLabel),
    explanation: sanitizeVerdictFallbackText(rawExplanation),
  };
  const key = ownProp(assessment, 'messageKey');
  if (
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key) ||
    !Object.prototype.hasOwnProperty.call(VERDICT_MESSAGES, key)
  ) {
    return fallback;
  }
  const spec = VERDICT_MESSAGES[key]!;
  const rawCurrency = ownProp(assessment, 'currency');
  const currency = normalizeExtensionPriceCurrency(
    typeof currencyOverride === 'string'
      ? currencyOverride
      : typeof rawCurrency === 'string' || rawCurrency === null
        ? rawCurrency
        : undefined
  );
  const rawParams = ownProp(assessment, 'messageParams');
  const params = isPlainRecord(rawParams) ? rawParams : null;
  const fill = (names: readonly string[]): string[] | null => {
    if (names.length === 0) return [];
    if (!params) return null;
    const values: string[] = [];
    for (const name of names) {
      const value = formatVerdictParam(params, name, currency);
      if (value === null) return null;
      values.push(value);
    }
    return values;
  };
  const labelValues = fill(spec.labelParams);
  const explanationValues = fill(spec.explanationParams);
  if (!labelValues || !explanationValues) return fallback;
  return {
    label: t(spec.label, labelValues),
    explanation: t(spec.explanation, explanationValues),
  };
}

type BadgeLookup = Pick<
  ExtensionLookupData,
  'matchStatus' | 'isAccessoryOrPart' | 'priceAssessment'
>;

export interface ActionBadge {
  text: string;
  /** `null`: leave the colour as it is (the badge is empty). */
  color: string | null;
}

const WARNING_COLOR = '#f59e0b';

/**
 * The toolbar badge for a lookup. A bait price warns, and an unchosen size
 * or an accessory never reads "OK" (DOS/Rate#1298).
 */
export function resolveActionBadge(
  lookup: BadgeLookup | null | undefined
): ActionBadge {
  if (!isPlainRecord(lookup)) {
    return { text: '', color: null };
  }
  const matchStatus = ownProp(lookup, 'matchStatus');
  if (matchStatus === 'not_found') {
    return { text: '', color: null };
  }
  const rawAssessment = ownProp(lookup, 'priceAssessment');
  const priceAssessment = isPlainRecord(rawAssessment) ? rawAssessment : null;
  const verdict = priceAssessment
    ? ownProp(priceAssessment, 'verdict')
    : undefined;
  if (
    Boolean(ownProp(lookup, 'isAccessoryOrPart')) ||
    matchStatus === 'accessory_skip' ||
    verdict === 'accessory_skip'
  ) {
    return { text: '', color: null };
  }
  if (priceAssessment && Boolean(ownProp(priceAssessment, 'implausiblyLow'))) {
    return { text: '!', color: WARNING_COLOR };
  }
  switch (verdict) {
    case 'inflated_fake_sale':
      return { text: t('badgeFakeSale'), color: '#d83030' };
    case 'genuine_deal':
      return { text: t('badgeGenuineDeal'), color: '#2dba69' };
    case 'above_market':
      return { text: t('badgeAboveMarket'), color: WARNING_COLOR };
    case 'fair_market_price':
      return { text: t('badgeFairPrice'), color: '#3b82f6' };
    default:
      return { text: '?', color: '#6b7280' };
  }
}

export interface PillTheme {
  bg: string;
  border: string;
  dot: string;
}

/** The trust pill's colours; a bait price uses the warning theme (#1298). */
export function resolvePillTheme(
  verdict: string,
  implausiblyLow?: boolean | null
): PillTheme {
  if (implausiblyLow) {
    return {
      bg: 'rgba(245, 158, 11, 0.16)',
      border: WARNING_COLOR,
      dot: WARNING_COLOR,
    };
  }
  switch (verdict) {
    case 'inflated_fake_sale':
      return {
        bg: 'rgba(216, 48, 48, 0.16)',
        border: '#d83030',
        dot: '#d83030',
      };
    case 'genuine_deal':
      return {
        bg: 'rgba(45, 186, 105, 0.16)',
        border: '#2dba69',
        dot: '#2dba69',
      };
    case 'above_market':
      return {
        bg: 'rgba(245, 158, 11, 0.16)',
        border: WARNING_COLOR,
        dot: WARNING_COLOR,
      };
    default:
      return {
        bg: 'rgba(59, 130, 246, 0.16)',
        border: '#3b82f6',
        dot: '#3b82f6',
      };
  }
}

function appendSanitizedAriaSegments(
  parts: string[],
  items: ReadonlyArray<string | null | undefined>
): void {
  if (!safeIsArray(items)) return;
  let keys: string[] = [];
  let len = 0;
  try {
    len = Number.isSafeInteger(items.length) ? items.length : 0;
    keys = Object.keys(items);
  } catch {
    keys = [];
    len = 0;
  }
  let count = 0;
  for (let i = 0; i < keys.length && count < MAX_ARIA_EXTRA_DETAILS; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    let detail: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(items, key)) continue;
      detail = items[idx];
    } catch {
      continue;
    }
    count += 1;
    const trimmed = sanitizeAriaSegment(detail);
    if (trimmed) parts.push(trimmed);
  }
}

/**
 * The pill's accessible name: all visible non-aria-hidden text inside the
 * button in DOM order (WCAG 2.5.3 Label in Name, DOS/Rate#1664), optional
 * non-visible screen-reader context (such as 5-star scale announcements),
 * then what activating it does (DOS/Rate#1302). Plain text; the caller
 * escapes it for the attribute.
 */
export function buildPillAriaLabel(
  badgeLabel: string,
  summary: string,
  extraDetails: ReadonlyArray<string | null | undefined> = [],
  trailingNotes: ReadonlyArray<string | null | undefined> = []
): string {
  const trimmedBadge = sanitizeAriaSegment(badgeLabel);
  const parts = [trimmedBadge ? `Rate: ${trimmedBadge}` : 'Rate'];
  appendSanitizedAriaSegments(parts, extraDetails);
  const trimmedSummary = sanitizeAriaSegment(summary);
  if (trimmedSummary) parts.push(trimmedSummary);
  const details = sanitizeAriaSegment(t('pillDetails'));
  if (details) parts.push(details);
  appendSanitizedAriaSegments(parts, trailingNotes);
  const openPanel = sanitizeAriaSegment(t('pillOpenPanel'));
  if (openPanel) parts.push(openPanel);
  return parts.join('. ');
}
