import { trimOuterChars, trimTrailingChars } from './string-trim';

const SAFE_COMBO_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const UNSAFE_COMBO_SLUG_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
  'infinity',
  '-infinity',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

const COMBO_LINK_MAX_ITEMS = 5;
const MAX_COMBO_SLUGS_SCAN = 1_000;
const DEFAULT_SLUG_FILE_TOKEN_LENGTH = 80;
const MAX_SLUG_FILE_TOKEN_LENGTH = 256;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (Set.prototype.has.call(UNSAFE_KEYS, key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Validates a product or Item slug for safe `/watchlist?items=...` linking.
 */
export function isValidComboSlugToken(token: unknown): token is string {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > 120 ||
    HAS_LONE_SURROGATE_RE.test(token) ||
    !SAFE_COMBO_SLUG_RE.test(token)
  ) {
    return false;
  }
  const lower = token.toLowerCase();
  if (
    /^0+$/.test(token) ||
    token.endsWith('.') ||
    token.includes('..') ||
    Object.hasOwn(Object.prototype, token) ||
    Object.hasOwn(Object.prototype, lower) ||
    Set.prototype.has.call(UNSAFE_COMBO_SLUG_TOKENS, lower)
  ) {
    return false;
  }
  return true;
}

/**
 * Builds a bounded, deduplicated `/watchlist?items=...` URL for cross-feature
 * combo cart CTAs, or `null` when fewer than `minItems` valid slugs remain.
 */
export function buildWatchlistComboHref(
  slugs: readonly (string | null | undefined)[],
  options?: {
    readonly minItems?: number;
    readonly maxItems?: number;
  }
): string | null {
  if (!safeIsArray(slugs)) return null;
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawMinItems = safeOptions
    ? ownProp(safeOptions, 'minItems')
    : undefined;
  const rawMaxItems = safeOptions
    ? ownProp(safeOptions, 'maxItems')
    : undefined;

  const minItems =
    typeof rawMinItems === 'number' &&
    Number.isFinite(rawMinItems) &&
    normalizeZero(rawMinItems) >= 1
      ? Math.floor(normalizeZero(rawMinItems))
      : 2;
  const maxItems =
    typeof rawMaxItems === 'number' &&
    Number.isFinite(rawMaxItems) &&
    normalizeZero(rawMaxItems) >= 1
      ? Math.min(COMBO_LINK_MAX_ITEMS, Math.floor(normalizeZero(rawMaxItems)))
      : COMBO_LINK_MAX_ITEMS;

  const length = safeArrayLength(slugs);
  if (length === 0) return null;
  let keys: string[];
  try {
    keys = Object.keys(slugs);
  } catch {
    return null;
  }

  let encoded = '';
  let count = 0;
  let inspected = 0;
  const seenLower = new Set<string>();
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_COMBO_SLUGS_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let raw: unknown;
    try {
      if (!Object.hasOwn(slugs, key)) continue;
      raw = slugs[Number(key)];
    } catch {
      continue;
    }
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.length > 1_024 ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      continue;
    }
    const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
    if (!isValidComboSlugToken(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (Set.prototype.has.call(seenLower, lower)) continue;
    Set.prototype.add.call(seenLower, lower);
    const segment = encodeURIComponent(cleaned);
    encoded = encoded ? `${encoded},${segment}` : segment;
    count += 1;
    if (count >= maxItems) break;
  }

  if (count < minItems) {
    return null;
  }
  return `/watchlist?items=${encoded}`;
}

/**
 * Normalizes a string into a bounded, URL/filename-safe lowercase token using
 * linear-time dash trimming, returning `fallback` if nothing remains.
 */
export function sanitizeSlugFileToken(
  raw: unknown,
  fallback = 'combo',
  maxLength = DEFAULT_SLUG_FILE_TOKEN_LENGTH
): string {
  const safeFallback =
    typeof fallback === 'string'
      ? fallback
          .slice(0, MAX_SLUG_FILE_TOKEN_LENGTH)
          .replace(LONE_SURROGATE_RE, '')
      : 'combo';
  let safeMaxLength = DEFAULT_SLUG_FILE_TOKEN_LENGTH;
  if (typeof maxLength === 'number' && Number.isFinite(maxLength)) {
    const normalizedMax = Math.floor(normalizeZero(maxLength));
    if (normalizedMax <= 0) return safeFallback;
    safeMaxLength = Math.min(MAX_SLUG_FILE_TOKEN_LENGTH, normalizedMax);
  }
  if (typeof raw !== 'string') return safeFallback;
  const collapsed = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const trimmed = trimTrailingChars(
    trimOuterChars(collapsed, '-').slice(0, safeMaxLength),
    '-'
  );
  return trimmed || safeFallback;
}

/**
 * Matches the server `Content-Disposition` filename format for combo truth card PNGs.
 */
export function buildComboTruthCardFilename(
  slugs: readonly string[],
  format: 'og' | 'social' = 'social'
): string {
  let joined = '';
  if (safeIsArray(slugs)) {
    const length = safeArrayLength(slugs);
    if (length > 0) {
      let keys: string[] = [];
      try {
        keys = Object.keys(slugs);
      } catch {
        keys = [];
      }
      let inspected = 0;
      for (let i = 0; i < keys.length; i += 1) {
        if (inspected >= MAX_COMBO_SLUGS_SCAN) break;
        const key = keys[i]!;
        if (!isArrayIndexKey(key, length)) continue;
        inspected += 1;
        let item: unknown;
        try {
          if (!Object.hasOwn(slugs, key)) continue;
          item = slugs[Number(key)];
        } catch {
          continue;
        }
        if (typeof item !== 'string') continue;
        const cleanItem = item.replace(LONE_SURROGATE_RE, '');
        if (!cleanItem) continue;
        joined = joined ? `${joined}-${cleanItem}` : cleanItem;
        if (joined.length >= MAX_SLUG_FILE_TOKEN_LENGTH) break;
      }
    }
  }
  const token = sanitizeSlugFileToken(
    joined ? `combo-${joined}` : 'combo',
    'combo'
  );
  const suffix = format === 'social' ? '-4x5' : '';
  return `rate-truth-card-${token}${suffix}.png`;
}
