import crypto from 'node:crypto';

export interface ImporterAlgorithmMetadata {
  algo: string;
  version: string;
  paramsHash: string;
}

const MAX_DENSE_ARRAY_ITEMS = 1000;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

const toWellFormedUtf16 = (value: string): string =>
  typeof (value as string & { toWellFormed?: () => string }).toWellFormed === 'function'
    ? (value as string & { toWellFormed(): string }).toWellFormed()
    : value;

function sliceUtf16WellFormed(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return toWellFormedUtf16(value);
  let end = maxUnits;
  if (end > 0) {
    const prev = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return toWellFormedUtf16(value.slice(0, end));
}

function normalizeFiniteNumber(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function defineSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwnSafe(obj: unknown, key: string): boolean {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return false;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): unknown[] {
  if (!safeIsArray(value)) return [];
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.min(Math.floor(maxItems), MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (safeMax === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  let isSorted = true;
  let prevIdx = -1;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (!/^(?:0|[1-9]\d{0,9})$/.test(k)) continue;
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= 0xffffffff) continue;
    if (idx < prevIdx) isSorted = false;
    prevIdx = idx;
    indices.push(idx);
    if (isSorted && indices.length >= safeMax) break;
  }
  if (!isSorted) {
    indices.sort((a, b) => a - b);
  }
  const limit = Math.min(indices.length, safeMax);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i]!;
    try {
      out.push(value[idx]);
    } catch {
      // Skip elements whose index getter or Proxy trap throws.
    }
  }
  return out;
}

function isInstanceOf(value: unknown, ctor: abstract new (...args: never[]) => unknown): boolean {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function safeErrorProtoProp(err: Error, key: 'name' | 'message' | 'code'): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    let cur: object | null = err;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) {
        const desc = Object.getOwnPropertyDescriptor(cur, key);
        if (!desc) return undefined;
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') {
          return desc.get.call(err);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const DISALLOWED_IMPORTER_IDENTIFIER_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

export function sanitizeImporterIdentifier(value: unknown, maxLen = 128): string {
  if (typeof value !== 'string') return '';
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 1
      ? Math.min(Math.floor(maxLen), 256)
      : 128;
  const cleaned = sliceUtf16WellFormed(value.replace(/\p{Cc}+/gu, '').trim(), safeMaxLen).trimEnd();
  if (
    !cleaned ||
    /^0+$/.test(cleaned) ||
    /^[-_.]+$/.test(cleaned) ||
    DISALLOWED_IMPORTER_IDENTIFIER_REGEX.test(cleaned) ||
    isUnsafeObjectKey(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function sanitizeImporterMetaKey(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return sliceUtf16WellFormed(value.replace(/\p{Cc}+/gu, '').trim(), maxLen).trimEnd();
}

function canonicalizeParamValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') return normalizeFiniteNumber(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return sliceUtf16WellFormed(value, 1000);
  if (typeof value !== 'object') {
    try {
      return sliceUtf16WellFormed(String(value), 200);
    } catch {
      return '';
    }
  }
  if (seen.has(value)) return '[Circular]';
  if (depth > 8) return '[MaxDepth]';
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      return denseArrayElements(value, 100).map(item =>
        canonicalizeParamValue(item, depth + 1, seen)
      );
    }
    if (isInstanceOf(value, Date)) {
      try {
        const ts = (value as Date).getTime();
        return Number.isFinite(ts) ? (value as Date).toISOString() : '[InvalidDate]';
      } catch {
        return '[Date]';
      }
    }
    if (isInstanceOf(value, Map)) return '[Map]';
    if (isInstanceOf(value, Set)) return '[Set]';
    if (isInstanceOf(value, Error)) return '[Error]';
    if (!isPlainRecord(value)) return '[NonPlainObject]';
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return [];
    }
    return keys
      .filter(k => !isUnsafeObjectKey(k) && !isUnsafeObjectKey(sliceUtf16WellFormed(k, 128)))
      .sort()
      .slice(0, 100)
      .map(k => [
        sliceUtf16WellFormed(k, 128),
        canonicalizeParamValue(ownProp(value, k), depth + 1, seen),
      ]);
  } finally {
    seen.delete(value);
  }
}

/**
 * Computes a deterministic algorithm provenance descriptor `{ algo, version, paramsHash }`
 * for Open-Core scoring and normalization engines.
 */
export function computeImporterAlgorithmMetadata(
  algo: string,
  version: string,
  params: Record<string, unknown> = {}
): ImporterAlgorithmMetadata {
  const safeAlgo = sanitizeImporterIdentifier(algo, 128) || 'unknown';
  const safeVersion = sanitizeImporterIdentifier(version, 64) || '0.0.0';
  const safeParams = isPlainRecord(params) ? params : {};
  const sortedEntries = canonicalizeParamValue(safeParams, 0);
  const canonicalJson = JSON.stringify(sortedEntries) ?? '[]';
  const paramsHash = crypto
    .createHash('sha256')
    .update(`${safeAlgo}@${safeVersion}:${canonicalJson}`)
    .digest('hex')
    .slice(0, 12);
  return {
    algo: safeAlgo,
    version: safeVersion,
    paramsHash,
  };
}

export const MAX_LOG_STRING_LENGTH = 8000;
export const MAX_LOG_META_KEYS = 60;

/**
 * ": message (code X)" for a Supabase error, so a run log names what failed and how
 * (DOS/Rate#1432). A missing error reads as a missing row.
 */
export function errorDetail(err: unknown): string {
  if (!err) return ': no row returned';
  if (typeof err !== 'object' || safeIsArray(err)) return ': unknown error';
  const isErr = isInstanceOf(err, Error);
  const rawMessage =
    ownProp(err, 'message') ?? (isErr ? safeErrorProtoProp(err as Error, 'message') : undefined);
  const rawCode =
    ownProp(err, 'code') ?? (isErr ? safeErrorProtoProp(err as Error, 'code') : undefined);
  const message =
    typeof rawMessage === 'string'
      ? sliceUtf16WellFormed(rawMessage, MAX_LOG_STRING_LENGTH)
      : 'unknown error';
  const code =
    typeof rawCode === 'string' && rawCode.length > 0
      ? sliceUtf16WellFormed(rawCode, 128)
      : typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? String(Object.is(rawCode, -0) ? 0 : rawCode)
        : '';
  return `: ${message}${code ? ` (code ${code})` : ''}`;
}

/**
 * Computes exponential backoff with full jitter for LLM / network retries on 429 or 5xx (Audit C8).
 */
export function computeRetryDelayMs(
  attempt: number,
  baseDelayMs = 400,
  maxDelayMs = 5000,
  randomFn: () => number = Math.random
): number {
  const safeAttempt =
    typeof attempt === 'number' && Number.isFinite(attempt)
      ? Math.max(0, Math.min(10, Math.floor(attempt)))
      : 0;
  const safeBaseDelayMs =
    typeof baseDelayMs === 'number' && Number.isFinite(baseDelayMs) && baseDelayMs >= 1
      ? Math.min(Math.floor(baseDelayMs), 3_600_000)
      : 400;
  const safeMaxDelayMs =
    typeof maxDelayMs === 'number' && Number.isFinite(maxDelayMs) && maxDelayMs >= safeBaseDelayMs
      ? Math.min(Math.floor(maxDelayMs), 3_600_000)
      : Math.max(5000, safeBaseDelayMs);
  const exp = Math.min(safeMaxDelayMs, safeBaseDelayMs * Math.pow(2, safeAttempt));
  const half = Math.floor(exp / 2);
  let rawRand = 0.5;
  if (typeof randomFn === 'function') {
    try {
      rawRand = randomFn();
    } catch {
      rawRand = 0.5;
    }
  }
  const clampedRand =
    typeof rawRand === 'number' && Number.isFinite(rawRand)
      ? Math.max(0, Math.min(0.999999999, rawRand))
      : 0.5;
  const jitter = Math.floor(clampedRand * (exp - half + 1));
  const delay = Math.min(safeMaxDelayMs, half + jitter);
  return Object.is(delay, -0) ? 0 : delay;
}

/**
 * Sanitizes untrusted AI-generated output text (`ai_summary`, `pros`, `cons`, `reason`)
 * by stripping HTML tags, control characters, URLs, and phone/Zalo numbers to prevent
 * prompt-injection phishing or rival spam from surfacing on public pages (Audit C8).
 */
export function sanitizeAiGeneratedText(raw: unknown, maxLen = 400): string {
  if (typeof raw !== 'string') return '';
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 1
      ? Math.min(Math.floor(maxLen), MAX_LOG_STRING_LENGTH)
      : 400;
  const boundedInput = sliceUtf16WellFormed(raw, Math.max(safeMaxLen * 4, 4096));
  const cleaned = boundedInput
    // `[^<>]` rather than `[^>]`: a run of unclosed '<' would otherwise be
    // rescanned to the end of the string from each '<' (quadratic).
    .replace(/<[^<>]*>/g, ' ')
    // Strip explicit http(s):// and www. URLs
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link-removed]')
    // Strip bare domain links with common TLDs/paths (e.g. bit.ly/xyz, shopee.vn/abc, t.me/xyz)
    .replace(
      /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:vn|com|net|org|io|me|ly|gg|co|shop|store|xyz|info)(?:\/\S*)?\b/gi,
      '[link-removed]'
    )
    // Strip Vietnamese phone / Zalo numbers (e.g. 0912345678, +84 912 345 678, 098.123.4567)
    .replace(/(?:\+?84|0)\s*[1-9](?:[\s.-]*\d){7,9}\b/g, '[phone-removed]')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16WellFormed(cleaned, safeMaxLen).trimEnd();
}

/**
 * Redacts PII (emails), proxy credentials (`user:pass@`), Bearer/JWT tokens, and API keys
 * from log strings and metadata values (Audit Low).
 */
export function redactSensitiveString(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  const maxScanLen = MAX_LOG_STRING_LENGTH + 512;
  const bounded = sliceUtf16WellFormed(raw, maxScanLen);
  const redacted = bounded
    // Proxy / connection credentials in URLs: http://user:pass@host -> http://u***:p***@host
    .replace(
      /(\b(?:https?|wss?|socks[45]h?|postgres(?:ql)?|redis|amqps?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
      '$1u***:p***@'
    )
    // Query-parameter secrets: ?api_key=... / &token=... -> ?api_key=[REDACTED]
    .replace(
      /([?&](?:api_?key|token|secret|password|access_token|refresh_token|client_secret|auth_token|private_key|service_role_key)=)[^&\s#]+/gi,
      '$1[REDACTED]'
    )
    // Bearer / Basic / eyJ JWT tokens
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/gi, 'Basic [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')
    // API keys (sk-..., sbp_..., sb_secret_..., AIza..., ghp_..., github_pat_...)
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|sbp_[A-Za-z0-9_-]{12,}|sb_secret_[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      '[REDACTED_KEY]'
    )
    // Email addresses: alice@example.com -> a***@example.com
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2');
  return sliceUtf16WellFormed(redacted, MAX_LOG_STRING_LENGTH);
}

const SENSITIVE_META_KEY_RE =
  /(password|secret|token|api_?key|service_role|authorization|cookie|credential|jwt|publishable_?key)/i;

export function sanitizeLogMeta(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  const safeDepth =
    typeof depth === 'number' && Number.isFinite(depth) && depth >= 0 ? Math.floor(depth) : 0;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return normalizeFiniteNumber(value);
  if (typeof value === 'bigint') return value.toString().slice(0, MAX_LOG_STRING_LENGTH);
  if (typeof value === 'symbol') {
    try {
      return redactSensitiveString(String(value));
    } catch {
      return '[Symbol]';
    }
  }
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    if (safeDepth > 4) return '[MaxDepth]';
    seen.add(value);
    try {
      if (isInstanceOf(value, Error)) {
        const rawName = ownProp(value, 'name') ?? safeErrorProtoProp(value as Error, 'name');
        const rawMessage =
          ownProp(value, 'message') ?? safeErrorProtoProp(value as Error, 'message');
        return {
          name: sanitizeImporterIdentifier(rawName, 128) || 'Error',
          message: redactSensitiveString(typeof rawMessage === 'string' ? rawMessage : ''),
        };
      }
      if (safeIsArray(value)) {
        return denseArrayElements(value, 50).map(item =>
          sanitizeLogMeta(item, safeDepth + 1, seen)
        );
      }
      if (isInstanceOf(value, Date)) {
        try {
          const ts = (value as Date).getTime();
          return Number.isFinite(ts) ? (value as Date).toISOString() : '[InvalidDate]';
        } catch {
          return '[Date]';
        }
      }
      if (isInstanceOf(value, Map)) return '[Map]';
      if (isInstanceOf(value, Set)) return '[Set]';
      if (isInstanceOf(value, RegExp)) {
        try {
          return redactSensitiveString(String(value));
        } catch {
          return '[RegExp]';
        }
      }
      if (!isPlainRecord(value)) return '[NonPlainObject]';
      let keys: string[];
      try {
        keys = Object.keys(value);
      } catch {
        return {};
      }
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const k of keys) {
        if (isUnsafeObjectKey(k)) continue;
        const safeKey = sanitizeImporterMetaKey(k, 128);
        if (!safeKey || isUnsafeObjectKey(safeKey)) continue;
        if (count >= MAX_LOG_META_KEYS) break;
        count += 1;
        if (SENSITIVE_META_KEY_RE.test(safeKey)) {
          defineSafeProp(out, safeKey, '[REDACTED]');
        } else {
          defineSafeProp(out, safeKey, sanitizeLogMeta(ownProp(value, k), safeDepth + 1, seen));
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return '';
}

export type ImporterLogLevel = 'info' | 'warn' | 'error';

export interface ImporterLogContext {
  component: string;
  runId?: string | null;
  jobId?: string | null;
  platform?: string | null;
}

export interface ImporterLogEntry {
  timestamp: string;
  level: ImporterLogLevel;
  service: '@repo/crawlers';
  component: string;
  run_id: string | null;
  job_id: string | null;
  platform: string | null;
  event: string;
  message: string;
  meta?: Record<string, unknown>;
}

function cleanLogField(val: unknown, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  const cleaned = sliceUtf16WellFormed(
    val
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    120
  ).trimEnd();
  if (
    !cleaned ||
    /^0+$/.test(cleaned) ||
    /^[-_.]+$/.test(cleaned) ||
    DISALLOWED_IMPORTER_IDENTIFIER_REGEX.test(cleaned) ||
    isUnsafeObjectKey(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

function cleanNullableLogField(val: unknown): string | null {
  const cleaned = cleanLogField(val, '');
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Structured JSON logger for `@repo/crawlers` (`apps/importer`) with secret/PII redaction (Audit Low).
 */
export class ImporterStructuredLogger {
  private context: ImporterLogContext;

  constructor(context: ImporterLogContext) {
    const safeCtx = isPlainRecord(context) ? context : null;
    this.context = {
      component: cleanLogField(safeCtx ? ownProp(safeCtx, 'component') : undefined, 'Importer'),
      runId: cleanNullableLogField(safeCtx ? ownProp(safeCtx, 'runId') : undefined),
      jobId: cleanNullableLogField(safeCtx ? ownProp(safeCtx, 'jobId') : undefined),
      platform: cleanNullableLogField(safeCtx ? ownProp(safeCtx, 'platform') : undefined),
    };
  }

  public child(overrides: Partial<ImporterLogContext>): ImporterStructuredLogger {
    const safeOverrides = isPlainRecord(overrides) ? overrides : null;
    return new ImporterStructuredLogger({
      component:
        safeOverrides && hasOwnSafe(safeOverrides, 'component')
          ? (ownProp(safeOverrides, 'component') as string)
          : this.context.component,
      runId:
        safeOverrides && hasOwnSafe(safeOverrides, 'runId')
          ? (ownProp(safeOverrides, 'runId') as string | null | undefined)
          : this.context.runId,
      jobId:
        safeOverrides && hasOwnSafe(safeOverrides, 'jobId')
          ? (ownProp(safeOverrides, 'jobId') as string | null | undefined)
          : this.context.jobId,
      platform:
        safeOverrides && hasOwnSafe(safeOverrides, 'platform')
          ? (ownProp(safeOverrides, 'platform') as string | null | undefined)
          : this.context.platform,
    });
  }

  public formatEntry(
    level: ImporterLogLevel,
    event: string,
    message: string,
    meta?: Record<string, unknown>
  ): ImporterLogEntry {
    const safeLevel: ImporterLogLevel =
      level === 'info' || level === 'warn' || level === 'error' ? level : 'info';
    const envRunId =
      typeof process !== 'undefined' && process.env && hasOwnSafe(process.env, 'RATE_RUN_ID')
        ? ownProp(process.env, 'RATE_RUN_ID')
        : null;
    const rawMeta = isPlainRecord(meta) ? sanitizeLogMeta(meta) : undefined;
    const sanitizedMeta = isPlainRecord(rawMeta) ? rawMeta : undefined;
    return {
      timestamp: new Date().toISOString(),
      level: safeLevel,
      service: '@repo/crawlers',
      component: cleanLogField(ownProp(this.context, 'component'), 'Importer'),
      run_id: cleanNullableLogField(ownProp(this.context, 'runId') ?? envRunId ?? null),
      job_id: cleanNullableLogField(ownProp(this.context, 'jobId') ?? null),
      platform: cleanNullableLogField(ownProp(this.context, 'platform') ?? null),
      event: cleanLogField(event, 'importer.event'),
      message: typeof message === 'string' ? redactSensitiveString(message) : '',
      ...(sanitizedMeta && Object.keys(sanitizedMeta).length > 0 ? { meta: sanitizedMeta } : {}),
    };
  }

  public info(event: string, message: string, meta?: Record<string, unknown>): ImporterLogEntry {
    const entry = this.formatEntry('info', event, message, meta);
    console.log(JSON.stringify(entry));
    return entry;
  }

  public warn(event: string, message: string, meta?: Record<string, unknown>): ImporterLogEntry {
    const entry = this.formatEntry('warn', event, message, meta);
    console.warn(JSON.stringify(entry));
    return entry;
  }

  public error(event: string, message: string, meta?: Record<string, unknown>): ImporterLogEntry {
    const entry = this.formatEntry('error', event, message, meta);
    console.error(JSON.stringify(entry));
    return entry;
  }
}

export function createImporterLogger(
  component: string,
  overrides: Omit<ImporterLogContext, 'component'> = {}
): ImporterStructuredLogger {
  const safeOverrides = isPlainRecord(overrides) ? overrides : null;
  return new ImporterStructuredLogger({
    component,
    runId: safeOverrides ? (ownProp(safeOverrides, 'runId') as string | null | undefined) : null,
    jobId: safeOverrides ? (ownProp(safeOverrides, 'jobId') as string | null | undefined) : null,
    platform: safeOverrides
      ? (ownProp(safeOverrides, 'platform') as string | null | undefined)
      : null,
  });
}
