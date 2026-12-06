/**
 * Keyset pagination cursor utilities for `rate.reviews` (`created_at DESC, id DESC`).
 */

export interface ReviewKeysetCursor {
  createdAt: string;
  id: string;
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const CTRL_OR_WS_RE = /[\s\p{Cc}]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_DECODE_TABLE[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function encodeBase64UrlUtf8(input: string): string {
  const bytes = UTF8_ENCODER.encode(input);
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const triple = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      BASE64URL_ALPHABET[(triple >>> 18) & 63]! +
      BASE64URL_ALPHABET[(triple >>> 12) & 63]! +
      BASE64URL_ALPHABET[(triple >>> 6) & 63]! +
      BASE64URL_ALPHABET[triple & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const a = bytes[i]!;
    out +=
      BASE64URL_ALPHABET[(a >>> 2) & 63]! + BASE64URL_ALPHABET[(a & 3) << 4]!;
  } else if (rem === 2) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    out +=
      BASE64URL_ALPHABET[(a >>> 2) & 63]! +
      BASE64URL_ALPHABET[((a & 3) << 4) | ((b >>> 4) & 15)]! +
      BASE64URL_ALPHABET[(b & 15) << 2]!;
  }
  return out;
}

function decodeBase64UrlUtf8(token: string): string | null {
  const len = token.length;
  const rem = len % 4;
  if (len === 0 || rem === 1) return null;
  const byteLen = Math.floor(len / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const bytes = new Uint8Array(byteLen);
  let byteIdx = 0;
  let i = 0;
  for (; i + 3 < len; i += 4) {
    const c0 = token.charCodeAt(i);
    const c1 = token.charCodeAt(i + 1);
    const c2 = token.charCodeAt(i + 2);
    const c3 = token.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = BASE64URL_DECODE_TABLE[c0]!;
    const v1 = BASE64URL_DECODE_TABLE[c1]!;
    const v2 = BASE64URL_DECODE_TABLE[c2]!;
    const v3 = BASE64URL_DECODE_TABLE[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    bytes[byteIdx] = (triple >>> 16) & 255;
    bytes[byteIdx + 1] = (triple >>> 8) & 255;
    bytes[byteIdx + 2] = triple & 255;
    byteIdx += 3;
  }
  if (rem === 2) {
    const c0 = token.charCodeAt(i);
    const c1 = token.charCodeAt(i + 1);
    if (c0 >= 128 || c1 >= 128) return null;
    const v0 = BASE64URL_DECODE_TABLE[c0]!;
    const v1 = BASE64URL_DECODE_TABLE[c1]!;
    if (v0 < 0 || v1 < 0) return null;
    // Reject non-canonical trailing bits.
    if ((v1 & 0x0f) !== 0) return null;
    bytes[byteIdx] = ((v0 << 2) | (v1 >>> 4)) & 255;
  } else if (rem === 3) {
    const c0 = token.charCodeAt(i);
    const c1 = token.charCodeAt(i + 1);
    const c2 = token.charCodeAt(i + 2);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return null;
    const v0 = BASE64URL_DECODE_TABLE[c0]!;
    const v1 = BASE64URL_DECODE_TABLE[c1]!;
    const v2 = BASE64URL_DECODE_TABLE[c2]!;
    if (v0 < 0 || v1 < 0 || v2 < 0) return null;
    // Reject non-canonical trailing bits.
    if ((v2 & 0x03) !== 0) return null;
    bytes[byteIdx] = ((v0 << 2) | (v1 >>> 4)) & 255;
    bytes[byteIdx + 1] = (((v1 & 0x0f) << 4) | (v2 >>> 2)) & 255;
  }
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function trimEdgeControlAndWhitespaceLocal(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && CTRL_OR_WS_RE.test(raw[start]!)) {
    start += 1;
  }
  while (end > start && CTRL_OR_WS_RE.test(raw[end - 1]!)) {
    end -= 1;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

/**
 * Validates and normalizes an ISO-8601 / RFC-3339 timestamp without losing
 * sub-millisecond precision, rejecting impossible calendar dates like Feb 31.
 */
export function normalizeReviewTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = trimEdgeControlAndWhitespaceLocal(raw);
  if (
    !cleaned ||
    cleaned.length > 64 ||
    CTRL_OR_WS_RE.test(cleaned) ||
    !ISO_TIMESTAMP_RE.test(cleaned)
  ) {
    return null;
  }
  const year = Number(cleaned.slice(0, 4));
  const month = Number(cleaned.slice(5, 7));
  const day = Number(cleaned.slice(8, 10));
  const hour = Number(cleaned.slice(11, 13));
  const minute = Number(cleaned.slice(14, 16));
  const second = Number(cleaned.slice(17, 19));
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  if (!cleaned.endsWith('Z')) {
    const tzHour = Number(cleaned.slice(-5, -3));
    const tzMin = Number(cleaned.slice(-2));
    if (tzHour > 23 || tzMin > 59) return null;
  }
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (cleaned.endsWith('+00:00') || cleaned.endsWith('-00:00')) {
    return `${cleaned.slice(0, -6)}Z`;
  }
  return cleaned;
}

function subMillisecondNanos(ts: string): number {
  const dotIdx = ts.indexOf('.');
  if (dotIdx === -1) return 0;
  let endIdx = dotIdx + 1;
  while (
    endIdx < ts.length &&
    ts.charCodeAt(endIdx) >= 48 &&
    ts.charCodeAt(endIdx) <= 57
  ) {
    endIdx += 1;
  }
  const frac = ts.slice(dotIdx + 1, endIdx);
  if (frac.length <= 3) return 0;
  const subMs = frac.slice(3, 9).padEnd(6, '0');
  const parsed = Number(subMs);
  return Number.isFinite(parsed) ? normalizeZero(parsed) : 0;
}

function fallbackTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  if (raw.length > 64 || HAS_LONE_SURROGATE_RE.test(raw)) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? normalizeZero(ms) : 0;
}

function compareTimestampDesc(aRaw: unknown, bRaw: unknown): number {
  const aTs = normalizeReviewTimestamp(aRaw);
  const bTs = normalizeReviewTimestamp(bRaw);
  const aMs = aTs ? Date.parse(aTs) : fallbackTimestampMs(aRaw);
  const bMs = bTs ? Date.parse(bTs) : fallbackTimestampMs(bRaw);
  const safeAMs = Number.isFinite(aMs) ? aMs : 0;
  const safeBMs = Number.isFinite(bMs) ? bMs : 0;
  if (safeAMs !== safeBMs) return normalizeZero(safeBMs - safeAMs);
  const aSub = aTs ? subMillisecondNanos(aTs) : 0;
  const bSub = bTs ? subMillisecondNanos(bTs) : 0;
  return normalizeZero(bSub - aSub);
}

/**
 * Total descending order on `(created_at DESC, id DESC)`, matching the
 * PostgREST query order used for keyset pagination.
 */
export function compareReviewOrderDesc(
  a: { created_at?: unknown; id?: unknown },
  b: { created_at?: unknown; id?: unknown }
): number {
  const tsCmp = compareTimestampDesc(
    ownProp(a, 'created_at'),
    ownProp(b, 'created_at')
  );
  if (tsCmp !== 0) return tsCmp;
  const rawAId = ownProp(a, 'id');
  const rawBId = ownProp(b, 'id');
  const aId =
    typeof rawAId === 'string'
      ? sanitizeLoneSurrogates(rawAId).trim().toLowerCase()
      : '';
  const bId =
    typeof rawBId === 'string'
      ? sanitizeLoneSurrogates(rawBId).trim().toLowerCase()
      : '';
  if (aId === bId) return 0;
  return bId > aId ? 1 : -1;
}

/**
 * Returns true when `row` falls strictly after `cursor` in `(created_at DESC, id DESC)` order.
 */
export function isAfterReviewCursor(
  row: { created_at?: unknown; id?: unknown },
  cursor: ReviewKeysetCursor | null | undefined
): boolean {
  if (cursor === null || cursor === undefined) return true;
  if (!isPlainRecord(cursor)) return false;
  const cursorRow = {} as { created_at?: unknown; id?: unknown };
  setOwnProperty(cursorRow, 'created_at', ownProp(cursor, 'createdAt'));
  setOwnProperty(cursorRow, 'id', ownProp(cursor, 'id'));
  return compareReviewOrderDesc(row, cursorRow) > 0;
}

/**
 * Encodes a review's `(created_at, id)` pair as an opaque base64url cursor.
 * Returns null if the row lacks a valid timestamp or UUID id.
 */
export function encodeReviewCursor(
  row: { created_at?: unknown; id?: unknown } | null | undefined
): string | null {
  if (!isPlainRecord(row)) return null;
  const createdAt = normalizeReviewTimestamp(ownProp(row, 'created_at'));
  const rawIdValue = ownProp(row, 'id');
  const rawId =
    typeof rawIdValue === 'string' && !HAS_LONE_SURROGATE_RE.test(rawIdValue)
      ? trimEdgeControlAndWhitespaceLocal(rawIdValue)
      : '';
  if (!createdAt || rawId.length !== 36 || !UUID_RE.test(rawId)) return null;
  const payloadObj = Object.create(null) as Record<string, unknown>;
  payloadObj.v = 1;
  payloadObj.c = createdAt;
  payloadObj.i = rawId.toLowerCase();
  const payload = JSON.stringify(payloadObj);
  return encodeBase64UrlUtf8(payload);
}

/**
 * Decodes and strictly validates an incoming `?cursor=` token.
 * Returns null on malformed, oversized, non-base64url, or invalid payloads.
 */
export function parseReviewCursor(raw: unknown): ReviewKeysetCursor | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = trimEdgeControlAndWhitespaceLocal(raw);
  if (
    !cleaned ||
    cleaned.length > 512 ||
    CTRL_OR_WS_RE.test(cleaned) ||
    !BASE64URL_TOKEN_RE.test(cleaned)
  ) {
    return null;
  }
  const decoded = decodeBase64UrlUtf8(cleaned);
  if (!decoded || decoded.length > 512) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }
  let keys: string[];
  try {
    keys = Object.keys(parsed);
  } catch {
    return null;
  }
  if (keys.length !== 3) return null;
  for (let i = 0; i < keys.length; i += 1) {
    if (UNSAFE_KEYS.has(keys[i]!)) return null;
  }
  if (
    !Object.hasOwn(parsed, 'v') ||
    !Object.hasOwn(parsed, 'c') ||
    !Object.hasOwn(parsed, 'i')
  ) {
    return null;
  }
  if (ownProp(parsed, 'v') !== 1) return null;
  const createdAt = normalizeReviewTimestamp(ownProp(parsed, 'c'));
  if (!createdAt) return null;
  const rawId = ownProp(parsed, 'i');
  if (
    typeof rawId !== 'string' ||
    rawId.length !== 36 ||
    !UUID_RE.test(rawId)
  ) {
    return null;
  }
  const cursor = {} as ReviewKeysetCursor;
  setOwnProperty(cursor, 'createdAt', createdAt);
  setOwnProperty(cursor, 'id', rawId.toLowerCase());
  return cursor;
}

/** Earliest `created_at` a review cursor can carry (Rate has no older reviews). */
const MIN_REVIEW_CURSOR_MS = Date.UTC(2000, 0, 1);
/**
 * Slack for a cursor ahead of the server clock: skew or a review imported with
 * a slightly future `created_at` must not dead-end pagination.
 */
const MAX_REVIEW_CURSOR_FUTURE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * True when the cursor's timestamp is a plausible review time: not before 2000
 * and not more than 30 days ahead of `now`. A client-crafted cursor outside that
 * range can only scan an empty or full range, so the public API rejects it
 * (DOS/Rate#1961).
 */
export function isReviewCursorInBounds(
  cursor: ReviewKeysetCursor | null | undefined,
  now: number = Date.now()
): boolean {
  if (!isPlainRecord(cursor)) return false;
  if (typeof now !== 'number' || !Number.isFinite(now)) return false;
  const normalized = normalizeReviewTimestamp(ownProp(cursor, 'createdAt'));
  if (!normalized) return false;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return false;
  return (
    ms >= MIN_REVIEW_CURSOR_MS &&
    ms <= normalizeZero(now) + MAX_REVIEW_CURSOR_FUTURE_MS
  );
}
