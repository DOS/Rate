const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_CATEGORY_PARAM_LEN = 256;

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

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readFirstParamString(value: unknown): string | undefined {
  let candidate: unknown = value;
  if (safeIsArray(value)) {
    try {
      const length = value.length;
      if (!Number.isSafeInteger(length) || length <= 0) {
        return undefined;
      }
      candidate = Object.hasOwn(value, '0') ? value[0] : undefined;
    } catch {
      return undefined;
    }
  }
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    candidate.length > MAX_CATEGORY_PARAM_LEN ||
    UNSAFE_KEYS.has(candidate) ||
    CONTROL_CHAR_RE.test(candidate) ||
    HAS_LONE_SURROGATE_RE.test(candidate)
  ) {
    return undefined;
  }
  return candidate;
}

/**
 * The compare page's category query parameter. Links across the site write
 * `?cat=` (leaderboard, versus, home, category pages, the extension) while
 * the page read only `?category=`, so those links opened on smartphones
 * (DOS/Rate#1303). Both are read; `category` wins when both are set.
 */
export function compareCategoryParam(params: {
  category?: string | string[];
  cat?: string | string[];
}): string | undefined {
  if (!isPlainRecord(params)) return undefined;
  // An empty value is no value, as in the API routes.
  return (
    readFirstParamString(safeOwnProp(params, 'category')) ||
    readFirstParamString(safeOwnProp(params, 'cat')) ||
    undefined
  );
}
