/**
 * Shared client-side runtime boundary guards (DOS/Rate#3366).
 * Dependency-free, pure, and tree-shakeable primitives reused across
 * product-page client components to avoid duplicating guard boilerplate.
 */

export const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const CONTROL_CHARS_RE = /\p{Cc}+/gu;
export const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
export const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
export const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

export function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

export function readSafeOwnProp(obj: unknown, key: string): unknown {
  if (
    !isPlainRecord(obj) ||
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function forEachOwnArrayEntry(
  arr: unknown,
  maxVisited: number,
  visitor: (entry: unknown, index: number) => boolean | void
): void {
  if (!safeIsArray(arr) || !Number.isFinite(maxVisited) || maxVisited <= 0) {
    return;
  }
  let len: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(arr);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (!ARRAY_INDEX_RE.test(k)) continue;
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > maxVisited) break;
    let entry: unknown;
    try {
      if (!Object.hasOwn(arr, k)) continue;
      entry = arr[idx];
    } catch {
      continue;
    }
    if (visitor(entry, idx) === false) break;
  }
}

export function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

export function sliceUtf16Safe(value: string, maxLen: number): string {
  if (!Number.isFinite(maxLen) || maxLen <= 0 || value.length === 0) return '';
  const limit = Math.floor(maxLen);
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export function sanitizeInlineText(
  raw: unknown,
  maxLen = 200,
  collapseWhitespace = false
): string {
  if (typeof raw !== 'string') return '';
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : 200;
  const bounded = sliceUtf16Safe(raw, Math.max(limit * 4, 4_096));
  const noSurrogates = stripLoneSurrogates(bounded);
  const cleaned = collapseWhitespace
    ? noSurrogates
        .replace(/[\r\n\t]+/g, ' ')
        .replace(CONTROL_CHARS_RE, '')
        .replace(/\s+/g, ' ')
        .trim()
    : noSurrogates.replace(CONTROL_CHARS_RE, '').trim();
  return sliceUtf16Safe(cleaned, limit).trim();
}

export function parseSafeDecimalNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || RADIX_PREFIX_RE.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
}
