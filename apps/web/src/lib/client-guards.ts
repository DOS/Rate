/**
 * Shared runtime boundary guards (DOS/Rate#3366, DOS/Rate#4605).
 * Dependency-free, pure, and tree-shakeable primitives reused across
 * client and server modules to avoid duplicating guard boilerplate.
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
export const MAX_EXTERNAL_HTTP_URL_CODE_POINTS = 500;

const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_172_HOST_RE = /^172\.(?:1[6-9]|2\d|3[01])\./;
const CGNAT_100_HOST_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const MULTICAST_OR_RESERVED_IPV4_RE = /^(?:22[4-9]|2[34]\d|25[0-5])\./;
const TRAILING_DOTS_RE = /\.+$/;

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

export function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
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

/**
 * Checks whether an object exposes any own string key whose lowercased name
 * matches `unsafeKeys` (defaults to `UNSAFE_OBJECT_KEYS`), either as written
 * or after lone surrogates are stripped (DOS/Rate#6341). Inspects
 * `Reflect.ownKeys` inside `try/catch` and fails closed (returns `true`) on
 * revoked or throwing Proxies.
 */
export function hasUnsafeOwnKey(
  value: object,
  unsafeKeys: ReadonlySet<string> = UNSAFE_OBJECT_KEYS
): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (typeof key !== 'string') continue;
      if (unsafeKeys.has(key.toLowerCase())) return true;
      const cleaned = sanitizeLoneSurrogates(key);
      if (cleaned !== key && unsafeKeys.has(cleaned.toLowerCase())) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Accepts plain records (`Object.prototype` / `null` prototype) and one-level
 * prototype-delegated plain records (`Object.create(plainObj)` where the
 * prototype itself has `Object.prototype` and no own `constructor`).
 */
export function isPlainOrDelegatedRecord(
  value: unknown
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    if (typeof proto !== 'object' || Object.hasOwn(proto, 'constructor')) {
      return false;
    }
    const parentProto = Object.getPrototypeOf(proto);
    return parentProto === Object.prototype || parentProto === null;
  } catch {
    return false;
  }
}

/**
 * Accepts any non-null object that is not an Array, Date, RegExp, Map, Set,
 * or Error, while still failing closed on revoked or throwing Proxies.
 */
export function isNonBuiltinRecord(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (
      Array.isArray(value) ||
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof Error
    ) {
      return false;
    }
    Object.getPrototypeOf(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Defines an own data property on `target` using a null-prototype descriptor
 * so inherited setters and polluted `Object.prototype` descriptor keys cannot
 * interfere.
 */
export function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown,
  enumerable = true
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = enumerable;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

/**
 * Same as `setOwnProperty`, but silently skips unsafe prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`).
 */
export function setSafeOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown,
  enumerable = true
): void {
  if (typeof key === 'string' && UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return;
  }
  setOwnProperty(target, key, value, enumerable);
}

/**
 * Appends `item` to `list` by defining an own data property at `list.length`,
 * bypassing inherited numeric index setters on `Array.prototype`.
 */
export function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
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

export function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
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

function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

/**
 * Validate and normalize an external `http:`/`https:` URL for client-side
 * rendering (`<a href>`, `<img src>`). Rejects non-strings, lone surrogates,
 * control characters, embedded credentials (`user:pass@`), non-HTTP schemes,
 * localhost/private/link-local/IPv6 hosts, and URLs exceeding `maxCodePoints`
 * (default 500 code points). Pure and dependency-free (DOS/Rate#4064).
 */
export function safeExternalHttpUrl(
  raw: unknown,
  maxCodePoints = MAX_EXTERNAL_HTTP_URL_CODE_POINTS
): string | null {
  if (typeof raw !== 'string') return null;
  const limit =
    typeof maxCodePoints === 'number' &&
    Number.isFinite(maxCodePoints) &&
    maxCodePoints >= 1
      ? Math.min(Math.floor(maxCodePoints), 4_096)
      : MAX_EXTERNAL_HTTP_URL_CODE_POINTS;
  if (raw.length === 0 || raw.length > Math.max(limit * 4, 4_096)) {
    return null;
  }
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const rawHost = parsed.hostname.toLowerCase();
    if (rawHost.endsWith('..')) {
      return null;
    }
    const host = rawHost.replace(TRAILING_DOTS_RE, '');
    if (
      !host ||
      host.startsWith('.') ||
      host.includes('..') ||
      host === 'localhost' ||
      host === 'localhost.localdomain' ||
      host.endsWith('.local') ||
      host.endsWith('.localdomain') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host.endsWith('.lan') ||
      host.endsWith('.home.arpa') ||
      host.startsWith('[') ||
      host.includes(':') ||
      !host.includes('.')
    ) {
      return null;
    }
    if (
      IPV4_HOST_RE.test(host) &&
      (host.startsWith('0.') ||
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        PRIVATE_172_HOST_RE.test(host) ||
        CGNAT_100_HOST_RE.test(host) ||
        MULTICAST_OR_RESERVED_IPV4_RE.test(host))
    ) {
      return null;
    }
    const normalized = parsed.toString();
    if (countCodePoints(normalized) > limit) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Caches a resolved dynamic module while clearing rejected in-flight promises
 * so subsequent user actions can recover from offline or stale-chunk errors
 * (DOS/Rate#4881, DOS/Rate#4894).
 */
export function createRetryableModuleLoader<T>(
  loader: () => Promise<T>
): () => Promise<T> {
  let cached: T | null = null;
  let inFlight: Promise<T> | null = null;
  return () => {
    if (cached !== null) {
      return Promise.resolve(cached);
    }
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(loader)
        .then((mod) => {
          cached = mod;
          return mod;
        })
        .catch((err) => {
          inFlight = null;
          throw err;
        });
    }
    return inFlight;
  };
}
