import type { MerchantSummary } from './rate-domain';

/**
 * The merchant fields the hero search dropdown shows and filters on. Pages
 * pass these instead of whole MerchantSummary objects: the dropdown shows at
 * most three stores, yet every store's risk breakdown and stats were being
 * serialized into the page payload.
 */
export type HeroMerchantSuggestion = Pick<
  MerchantSummary,
  | 'id'
  | 'name'
  | 'platform'
  | 'platform_shop_id'
  | 'is_official'
  | 'trust_score'
> & {
  /** Null when the store has no DOSafe score, never 0 (DOS/Rate#1479). */
  dosafe_risk_score: number | null;
};

/** A summary as pages pass it, with the server-side flag for an unknown DOSafe score. */
type HeroMerchantInput = Omit<HeroMerchantSuggestion, 'dosafe_risk_score'> & {
  dosafe_risk_score?: number | null;
  dosafe_risk_known?: boolean;
};

/** Pages pass only the first few: the dropdown fetches matches as the user types. */
export const HERO_MERCHANT_PRELOAD = 2;
export const MAX_HERO_MERCHANTS = 50;

const MAX_HERO_MERCHANTS_SCAN = 1_000;
const MAX_MERCHANT_TEXT_LEN = 512;
const MAX_SCORE_INPUT_LEN = 128;

const DISALLOWED_HERO_MERCHANT_ID_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function normalizeMaxLen(maxLen: number): number {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen)) return 0;
  const normalized = Math.floor(normalizeZero(maxLen));
  if (normalized <= 0) return 0;
  return Math.min(MAX_MERCHANT_TEXT_LEN, normalized);
}

function sanitizeMerchantText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const safeMax = normalizeMaxLen(maxLen);
  if (safeMax === 0) return '';
  const bounded = value.slice(0, safeMax * 4);
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (cleaned.length <= safeMax) return cleaned;
  return sanitizeLoneSurrogates(cleaned.slice(0, safeMax));
}

export function sanitizeMerchantIdentifier(
  value: unknown,
  maxLen: number
): string {
  const cleaned = sanitizeMerchantText(value, maxLen);
  if (
    !cleaned ||
    !/[a-zA-Z0-9]/.test(cleaned) ||
    /^0+$/.test(cleaned) ||
    DISALLOWED_HERO_MERCHANT_ID_REGEX.test(cleaned) ||
    Object.hasOwn(Object.prototype, cleaned) ||
    Object.hasOwn(Object.prototype, cleaned.toLowerCase())
  ) {
    return '';
  }
  return cleaned;
}

export function clampScore100(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? normalizeZero(Math.min(100, Math.max(0, value)))
      : 0;
  }
  if (typeof value === 'string') {
    if (
      value.length === 0 ||
      value.length > MAX_SCORE_INPUT_LEN ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return 0;
    }
    const cleaned = value.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n)
      ? normalizeZero(Math.min(100, Math.max(0, n)))
      : 0;
  }
  return 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (Set.prototype.has.call(UNSAFE_KEYS, key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function toHeroMerchantSuggestions(
  merchants: readonly HeroMerchantInput[]
): HeroMerchantSuggestion[] {
  const out: HeroMerchantSuggestion[] = [];
  if (!safeIsArray(merchants)) return out;
  const length = safeArrayLength(merchants);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(merchants);
  } catch {
    return out;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length && out.length < MAX_HERO_MERCHANTS; i += 1) {
    if (inspected >= MAX_HERO_MERCHANTS_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let rawEntry: unknown;
    try {
      if (!Object.hasOwn(merchants, key)) continue;
      rawEntry = merchants[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(rawEntry)) continue;
    const trustScore = ownProp(rawEntry, 'trust_score');
    const dosafeRiskScore = ownProp(rawEntry, 'dosafe_risk_score');
    const dosafeRiskKnown = ownProp(rawEntry, 'dosafe_risk_known');

    const suggestion = {} as HeroMerchantSuggestion;
    setOwnProperty(
      suggestion,
      'id',
      sanitizeMerchantIdentifier(ownProp(rawEntry, 'id'), 128)
    );
    setOwnProperty(
      suggestion,
      'name',
      sanitizeMerchantText(ownProp(rawEntry, 'name'), 200)
    );
    setOwnProperty(
      suggestion,
      'platform',
      sanitizeMerchantText(ownProp(rawEntry, 'platform'), 40)
    );
    setOwnProperty(
      suggestion,
      'platform_shop_id',
      sanitizeMerchantIdentifier(ownProp(rawEntry, 'platform_shop_id'), 128)
    );
    setOwnProperty(
      suggestion,
      'is_official',
      Boolean(ownProp(rawEntry, 'is_official'))
    );
    // No data to score stays unknown, never 0 or 100 (DOS/Rate#1484).
    setOwnProperty(
      suggestion,
      'trust_score',
      trustScore == null ? null : clampScore100(trustScore)
    );
    // The flag is dropped here, so read it first (DOS/Rate#1479).
    setOwnProperty(
      suggestion,
      'dosafe_risk_score',
      dosafeRiskKnown === false || dosafeRiskScore == null
        ? null
        : clampScore100(dosafeRiskScore)
    );
    appendItem(out, suggestion);
  }
  return out;
}
