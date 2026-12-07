/**
 * Structured server logger: one JSON object per line, so Vercel / log drains can
 * filter by level and scope. Values under secret-looking keys are redacted and
 * error stacks are kept out of production logs.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const SECRET_KEY =
  /token|secret|password|passwd|authorization|cookie|api[-_]?key|service[-_]?role|anon[-_]?key|e-?mail/i;
// Postgres error text can echo user input ("Key (email)=(a@b.c) ..."); emails
// are personal data, so they are masked inside any logged string.
// Use bounded quantifiers and a negative lookbehind on the local-part so
// long non-email strings fail in O(n) rather than polynomial backtracking.
const EMAIL_IN_TEXT =
  /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}/gi;
const BEARER_IN_TEXT = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,2048}/gi;
const URL_CREDENTIALS_IN_TEXT =
  /(https?:\/\/[^/\s:@]{1,128}:)([^/\s@]{1,256})(@)/gi;
const JWT_IN_TEXT =
  /\beyJ[A-Za-z0-9_-]{10,512}\.[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,1024}\b/g;

const BEARER_HINT_RE = /bearer/i;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_DEPTH = 4;
const MAX_STRING = 2000;
const MAX_KEYS = 60;
const MAX_ARRAY_ITEMS = 50;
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

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function safeIsUrl(value: unknown): value is URL {
  try {
    return value instanceof URL;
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

function safeToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? String(normalizeZero(value))
      : String(value);
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') {
    return value.toString();
  }
  try {
    return String(value);
  } catch {
    return '[Unserializable]';
  }
}

function scrubText(text: string): string {
  let out = sanitizeLoneSurrogates(text.slice(0, MAX_STRING + 256));
  if (out.includes('://')) {
    out = out.replace(URL_CREDENTIALS_IN_TEXT, '$1[redacted]$3');
  }
  if (out.includes('@')) {
    out = out.replace(EMAIL_IN_TEXT, '[email]');
  }
  if (BEARER_HINT_RE.test(out)) {
    out = out.replace(BEARER_IN_TEXT, 'Bearer [redacted]');
  }
  if (out.includes('eyJ')) {
    out = out.replace(JWT_IN_TEXT, '[redacted]');
  }
  return sanitizeLoneSurrogates(out.slice(0, MAX_STRING));
}

function isProduction(): boolean {
  try {
    return (
      typeof process !== 'undefined' &&
      process !== null &&
      typeof process.env === 'object' &&
      process.env !== null &&
      process.env.NODE_ENV === 'production'
    );
  } catch {
    return false;
  }
}

function safeReadOwn(obj: object, key: string): unknown {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeReadProp(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function normalizeSeen(
  seen?: Set<object> | WeakSet<object>
): Set<object> | WeakSet<object> {
  if (seen === undefined) return new Set<object>();
  try {
    if (seen instanceof Set || seen instanceof WeakSet) return seen;
  } catch {
    // Fall through to a fresh Set if a revoked Proxy was passed.
  }
  return new Set<object>();
}

function seenHas(seen: Set<object> | WeakSet<object>, value: object): boolean {
  try {
    return seen instanceof WeakSet
      ? WeakSet.prototype.has.call(seen, value)
      : Set.prototype.has.call(seen, value);
  } catch {
    return false;
  }
}

function seenAdd(seen: Set<object> | WeakSet<object>, value: object): void {
  try {
    if (seen instanceof WeakSet) {
      WeakSet.prototype.add.call(seen, value);
    } else {
      Set.prototype.add.call(seen, value);
    }
  } catch {
    // Ignore tampered or revoked Set/WeakSet instances.
  }
}

function seenDelete(seen: Set<object> | WeakSet<object>, value: object): void {
  try {
    if (seen instanceof WeakSet) {
      WeakSet.prototype.delete.call(seen, value);
    } else {
      Set.prototype.delete.call(seen, value);
    }
  } catch {
    // Ignore tampered or revoked Set/WeakSet instances.
  }
}

function normalizeDepth(depth: number): number {
  if (typeof depth !== 'number' || !Number.isFinite(depth) || depth <= 0) {
    return 0;
  }
  return Math.floor(normalizeZero(depth));
}

function throwUnreadableToJson(): never {
  throw new Error('toJSON getter failed');
}

function serializeErrorInternal(
  err: unknown,
  depth: number,
  seen: Set<object> | WeakSet<object>
): LogFields {
  if (safeIsError(err)) {
    if (seenHas(seen, err)) {
      const circularOut: LogFields = {};
      setOwnProperty(circularOut, 'message', '[Circular]');
      return circularOut;
    }
    seenAdd(seen, err);
    try {
      const rawName = safeReadProp(err, 'name');
      const cleanedName =
        typeof rawName === 'string' && rawName.trim()
          ? sanitizeLoneSurrogates(
              scrubText(
                rawName
                  .slice(0, 512)
                  .replace(CONTROL_CHARS_GLOBAL_RE, '')
                  .trim()
              ).slice(0, 128)
            )
          : 'Error';
      const rawMessage = safeReadProp(err, 'message');
      const rawCode = safeReadOwn(err, 'code');
      const rawDigest = safeReadOwn(err, 'digest');
      const out: LogFields = {};
      setOwnProperty(out, 'name', cleanedName || 'Error');
      setOwnProperty(
        out,
        'message',
        scrubText(typeof rawMessage === 'string' ? rawMessage : '')
      );
      if (rawCode !== undefined) {
        setOwnProperty(out, 'code', redact(rawCode, depth + 1, seen));
      }
      if (rawDigest !== undefined) {
        setOwnProperty(out, 'digest', redact(rawDigest, depth + 1, seen));
      }
      if (!isProduction()) {
        const rawStack = safeReadProp(err, 'stack');
        setOwnProperty(
          out,
          'stack',
          typeof rawStack === 'string'
            ? scrubText(rawStack)
            : rawStack === undefined
              ? undefined
              : redact(rawStack, depth + 1, seen)
        );
      }
      return out;
    } finally {
      seenDelete(seen, err);
    }
  }
  if (safeIsArray(err)) {
    const out: LogFields = {};
    setOwnProperty(out, 'items', redact(err, depth + 1, seen));
    return out;
  }
  if (err && typeof err === 'object') {
    // PostgREST / Supabase errors are plain objects: { code, message, details, hint }.
    const redacted = redact(err, depth + 1, seen);
    if (isPlainRecord(redacted)) {
      return redacted;
    }
    const fallback: LogFields = {};
    setOwnProperty(
      fallback,
      'message',
      typeof redacted === 'string' ? redacted : '[Unserializable]'
    );
    return fallback;
  }
  const out: LogFields = {};
  setOwnProperty(out, 'message', scrubText(safeToString(err)));
  return out;
}

export function serializeError(err: unknown): LogFields {
  return serializeErrorInternal(err, 0, new Set<object>());
}

export function redact(
  value: unknown,
  depth = 0,
  seen: Set<object> | WeakSet<object> = new Set<object>()
): unknown {
  const safeDepth = normalizeDepth(depth);
  const activeSeen = normalizeSeen(seen);
  if (safeIsError(value)) {
    if (seenHas(activeSeen, value)) return '[Circular]';
    if (safeDepth >= MAX_DEPTH) return '[truncated]';
    return serializeErrorInternal(value, safeDepth, activeSeen);
  }
  if (safeIsUrl(value)) {
    try {
      return scrubText(value.toString());
    } catch {
      return '[Unserializable]';
    }
  }
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (seenHas(activeSeen, value)) return '[Circular]';
  if (safeDepth >= MAX_DEPTH) return '[truncated]';
  seenAdd(activeSeen, value);
  try {
    if (safeIsArray(value)) {
      const length = safeArrayLength(value);
      const out: unknown[] = [];
      if (length === 0) return out;
      let keys: string[];
      try {
        keys = Object.keys(value);
      } catch {
        return out;
      }
      let count = 0;
      for (let i = 0; i < keys.length && count < MAX_ARRAY_ITEMS; i += 1) {
        const key = keys[i]!;
        if (!isArrayIndexKey(key, length)) continue;
        let item: unknown;
        try {
          if (!Object.hasOwn(value, key)) continue;
          item = value[Number(key)];
        } catch {
          continue;
        }
        appendItem(out, redact(item, safeDepth + 1, activeSeen));
        count += 1;
      }
      return out;
    }
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return '[Unserializable]';
    }
    const out: LogFields = {};
    const limit = Math.min(keys.length, MAX_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i]!;
      if (Set.prototype.has.call(UNSAFE_KEYS, key)) continue;
      const safeKey = sanitizeLoneSurrogates(
        key
          .slice(0, 512)
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
          .slice(0, 120)
      );
      if (!safeKey || Set.prototype.has.call(UNSAFE_KEYS, safeKey)) continue;
      if (SECRET_KEY.test(safeKey)) {
        setOwnProperty(out, safeKey, '[redacted]');
        continue;
      }
      let propValue: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        propValue = (value as Record<string, unknown>)[key];
      } catch {
        if (safeKey === 'toJSON') {
          setOwnProperty(out, 'toJSON', throwUnreadableToJson);
        }
        continue;
      }
      setOwnProperty(
        out,
        safeKey,
        redact(propValue, safeDepth + 1, activeSeen)
      );
    }
    return out;
  } finally {
    seenDelete(activeSeen, value);
  }
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

function writeLog(
  safeScope: string,
  level: LogLevel,
  msg: string,
  fields?: LogFields
): void {
  if (level === 'debug' && isProduction()) return;
  const ts = new Date().toISOString();
  const safeMsg = scrubText(safeToString(msg));
  let line: string;
  try {
    const payload: LogFields = {};
    if (fields && typeof fields === 'object' && !safeIsArray(fields)) {
      const redactedFields = redact(fields);
      if (isPlainRecord(redactedFields)) {
        const fieldKeys = Object.keys(redactedFields);
        for (let i = 0; i < fieldKeys.length; i += 1) {
          const key = fieldKeys[i]!;
          if (
            Set.prototype.has.call(UNSAFE_KEYS, key) ||
            !Object.hasOwn(redactedFields, key)
          ) {
            continue;
          }
          setOwnProperty(payload, key, redactedFields[key]);
        }
      }
    }
    setOwnProperty(payload, 'ts', ts);
    setOwnProperty(payload, 'level', level);
    setOwnProperty(payload, 'scope', safeScope);
    setOwnProperty(payload, 'msg', safeMsg);
    line = JSON.stringify(payload);
  } catch {
    const fallback: LogFields = {};
    setOwnProperty(fallback, 'ts', ts);
    setOwnProperty(fallback, 'level', level);
    setOwnProperty(fallback, 'scope', safeScope);
    setOwnProperty(fallback, 'msg', safeMsg);
    setOwnProperty(fallback, 'serializationError', true);
    line = JSON.stringify(fallback);
  }
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    // eslint-disable-next-line no-console -- the logger is the one sanctioned console writer
    console.log(line);
  }
}

export function createLogger(scope: string): Logger {
  const safeScope =
    (typeof scope === 'string'
      ? sanitizeLoneSurrogates(
          scope
            .slice(0, 512)
            .replace(CONTROL_CHARS_GLOBAL_RE, '')
            .trim()
            .slice(0, 128)
        )
      : '') || 'app';
  const logger = {} as Logger;
  setOwnProperty(logger, 'debug', writeLog.bind(null, safeScope, 'debug'));
  setOwnProperty(logger, 'info', writeLog.bind(null, safeScope, 'info'));
  setOwnProperty(logger, 'warn', writeLog.bind(null, safeScope, 'warn'));
  setOwnProperty(logger, 'error', writeLog.bind(null, safeScope, 'error'));
  return logger;
}
