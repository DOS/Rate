/**
 * Read-only Item migration inventory (DOS/Rate#1148, design doc
 * `Docs/Proposals/2026-10-27-item-variant-listing-model.md` sections 7 and 7.3, phase M0).
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/item-inventory-report.ts
 *
 * Reads `rate.categories`, `rate.master_products` and `rate.products` with the public anon
 * key (SUPABASE_URL + SUPABASE_ANON_KEY, or the NEXT_PUBLIC_ pair the web uses) and prints
 * a JSON report. Besides the SQL checks of section 7.3, it runs today's `ProductNormalizer`
 * on every seed, master name and listing title, which SQL cannot do: that is how seed key
 * drift shows up.
 *
 * Safety invariant: SELECTs only. There is no write path and no flag that adds one.
 * Tables anon cannot read (`price_alerts`) are not queried; see the issue for the SQL.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import { createImporterLogger } from '../logger.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { ProductNormalizer, SIZELESS_CATEGORY_SLUGS } from '../product-normalizer.js';
import { scopeSupabaseToRate, type RateSupabaseClient, type ShopeeProduct } from '../types.js';

const logger = createImporterLogger('ItemInventoryReport');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
export const MAX_PAGES = 10_000;
export const MAX_THENABLE_DEPTH = 8;
export const MAX_SUPABASE_KEY_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 4096;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_TITLE_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MISSING_ENV_ERROR = 'Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.';
const MALFORMED_URL_ENV_ERROR = 'Missing or malformed SUPABASE_URL in environment.';

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeToError(err: unknown, fallbackMessage: string): Error {
  try {
    if (err instanceof Error) {
      return err;
    }
  } catch {
    // Fall through to fallback Error.
  }
  return new Error(fallbackMessage);
}

function isValidArrayIndex(key: string): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const n = Number(key);
  return Number.isSafeInteger(n) && n >= 0 && n < 0xffff_ffff;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeUtf16(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function safeTruncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  return safeTruncateUtf16(
    sanitizeUtf16(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim(),
    maxUnits
  ).trimEnd();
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
  return isPlainEnvelope(value);
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
    const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
    if ((hasGet || hasSet) && typeof desc.get !== 'function') {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function asNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || hasLoneSurrogate(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  return asNonEmptyId(ownProp(obj, key));
}

export function redactSecrets(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'symbol') {
    try {
      text = Symbol.prototype.toString.call(raw);
    } catch {
      text = 'unknown error';
    }
  } else {
    let isErr = false;
    try {
      isErr = raw instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      let msg: unknown;
      try {
        const desc = Object.getOwnPropertyDescriptor(raw as object, 'message');
        if (
          desc &&
          (Object.prototype.hasOwnProperty.call(desc, 'get') ||
            Object.prototype.hasOwnProperty.call(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          msg = undefined;
        } else {
          msg = (raw as Error).message;
        }
      } catch {
        msg = undefined;
      }
      text = typeof msg === 'string' && msg.length > 0 ? msg : 'unknown error';
    } else if (typeof raw === 'object' && raw !== null) {
      const ownMsg = ownProp(raw, 'message');
      if (typeof ownMsg === 'string' && ownMsg.length > 0) {
        text = ownMsg;
      } else {
        try {
          text = String(raw);
        } catch {
          text = 'unknown error';
        }
      }
    } else {
      try {
        text = String(raw);
      } catch {
        text = 'unknown error';
      }
    }
  }

  let out = safeTruncateUtf16(sanitizeUtf16(text), MAX_REDACT_INPUT_LENGTH)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();

  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, 64);
    } catch {
      secretsLen = 0;
    }
    for (let i = 0; i < secretsLen; i += 1) {
      let secret: unknown;
      try {
        secret = Object.prototype.hasOwnProperty.call(extraSecrets, i)
          ? extraSecrets[i]
          : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const trimmed = secret.trim();
        if (trimmed.length >= 6) {
          out = out.split(trimmed).join('[REDACTED]');
        }
      }
    }
  }

  out = out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED\]:\[REDACTED\]@)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[^\s"'`,;)}]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|supabase_anon_key|next_public_supabase_anon_key|supabase_secret_key|supabase_service_role_key|supabase_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );

  return safeTruncateUtf16(out, 1000).trimEnd() || 'unknown error';
}

export function formatFatalErrorMessage(err: unknown, env?: unknown): string {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (const key of [
      'SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_SECRET_KEY',
      'SUPABASE_KEY',
    ]) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        extraSecrets.push(value);
      }
    }
  }
  return redactSecrets(err, extraSecrets);
}

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  invalidErrorMessage: string,
  maxLength: number
): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(invalidErrorMessage);
  }
  if (value.length > maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(invalidErrorMessage);
  }
  return value.trim();
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  let hasOwn = false;
  try {
    hasOwn = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    throw new Error(`${label} could not be inspected.`);
  }
  if (!hasOwn) {
    return undefined;
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(`${label} could not be read.`);
  }
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
    throw new Error(`${label} must be a plain data property.`);
  }
  if (desc.value === undefined) {
    return undefined;
  }
  if (typeof desc.value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return desc.value as unknown as T;
}

function parseFiniteNumber(raw: unknown): number | null {
  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    if (/\p{Cc}/u.test(raw) || hasLoneSurrogate(raw)) return null;
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    parsed = Number(cleaned);
  } else {
    return null;
  }
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return Object.is(parsed, -0) ? 0 : parsed;
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const key of rawKeys) {
    if (out.length >= safeMax) break;
    if (!isValidArrayIndex(key)) continue;
    const idx = Number(key);
    if (idx >= rawLength) continue;
    try {
      out.push(value[idx] as T);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (
          desc &&
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

interface ResolvedQueryBox {
  readonly raw: unknown;
}

function wrapResolvedRaw(raw: unknown): ResolvedQueryBox {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

type ThenHandlerResult =
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'throwing'; readonly error: unknown };

function resolveThenHandler(value: unknown, label: string): ThenHandlerResult {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  if (safeIsArray(value)) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) {
          return {
            kind: 'throwing',
            error: new Error(`${label}: query thenable descriptor could not be read`),
          };
        }
        const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
        const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
        if (hasGet || hasSet) {
          if (typeof desc.get !== 'function') {
            return {
              kind: 'throwing',
              error: new Error(`${label}: query thenable "then" is a write-only accessor`),
            };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate === 'function') {
            return {
              kind: 'fn',
              fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
                onFulfilled: (v: unknown) => void,
                onRejected: (err: unknown) => void
              ) => unknown,
            };
          }
          return { kind: 'none' };
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          return {
            kind: 'fn',
            fn: (desc.value as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        return { kind: 'none' };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { kind: 'none' };
  } catch (error) {
    return { kind: 'throwing', error };
  }
}

async function awaitQueryResult(
  value: unknown,
  label = 'query',
  depth = 0
): Promise<ResolvedQueryBox> {
  if (depth > MAX_THENABLE_DEPTH) {
    throw new Error(
      `${label}: query thenable nesting exceeded maximum depth (${MAX_THENABLE_DEPTH})`
    );
  }
  if (safeInstanceOfPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(resolved);
  }
  const thenRes = resolveThenHandler(value, label);
  if (thenRes.kind === 'throwing') {
    throw safeToError(thenRes.error, `${label}: query thenable threw while reading "then"`);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(value);
  }
  return await new Promise<ResolvedQueryBox>((resolve, reject) => {
    let settled = false;
    const onFulfilled = (v: unknown) => {
      if (settled) return;
      settled = true;
      if (safeInstanceOfPromise(v)) {
        void awaitQueryResult(v, label, depth + 1).then(resolve, reject);
        return;
      }
      const nested = resolveThenHandler(v, label);
      if (nested.kind === 'throwing') {
        reject(
          safeToError(nested.error, `${label}: nested query thenable threw while reading "then"`)
        );
        return;
      }
      if (nested.kind === 'fn') {
        void awaitQueryResult(v, label, depth + 1).then(resolve, reject);
        return;
      }
      resolve(wrapResolvedRaw(v));
    };
    const onRejected = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(onFulfilled, onRejected);
    } catch (err) {
      onRejected(err);
    }
  });
}

function readOptionalErrorField(rawError: object, key: string): string {
  const value = readOwnPropStrict(rawError, key);
  if (isUnreadableProp(value)) {
    return '';
  }
  if (typeof value === 'string') {
    const normalized = sanitizeUtf16(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized ? safeTruncateUtf16(redactSecrets(normalized), 500).trimEnd() : '';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Object.is(value, -0) ? 0 : value);
  }
  return '';
}

function readSupabaseErrorMessage(
  rawError: unknown,
  envelope?: Record<string, unknown>
): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (rawError === OWN_PROP_WRITE_ONLY) return 'PostgREST response error is a write-only accessor';
  if (typeof rawError === 'string') {
    const normalized = sanitizeUtf16(rawError)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized
      ? safeTruncateUtf16(redactSecrets(normalized), 500).trimEnd()
      : 'unknown error';
  }
  if (typeof rawError === 'boolean') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError === 'bigint') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'symbol') {
    return 'unexpected error value (symbol)';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const message = readOptionalErrorField(rawError, 'message');
  const code = readOptionalErrorField(rawError, 'code');
  const details = readOptionalErrorField(rawError, 'details');
  const hint = readOptionalErrorField(rawError, 'hint');
  if (message || code || details || hint) {
    const extras: string[] = [];
    if (code) extras.push(`code: ${code}`);
    if (details && details !== message) extras.push(`details: ${details}`);
    if (hint && hint !== message && hint !== details) extras.push(`hint: ${hint}`);
    const combined =
      message && extras.length > 0
        ? `${message} (${extras.join('; ')})`
        : message || extras.join('; ');
    return safeTruncateUtf16(redactSecrets(combined), 500).trimEnd() || 'unknown error';
  }
  const statusText =
    readOptionalErrorField(rawError, 'statusText') ||
    (envelope ? readOptionalErrorField(envelope, 'statusText') : '');
  if (statusText) {
    return statusText;
  }
  return 'unknown error';
}

function validateSupabaseStatus(raw: Record<string, unknown>): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return 'PostgREST response status is a write-only accessor';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0)
  ) {
    const statusDesc = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  if (rawStatus < 200 || rawStatus >= 300 || rawStatus === 204 || rawStatus === 205) {
    const statusText = readOptionalErrorField(raw, 'statusText');
    return statusText
      ? `PostgREST returned HTTP status ${rawStatus} (${statusText})`
      : `PostgREST returned HTTP status ${rawStatus}`;
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
  data: unknown[] | null;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError, raw);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabaseStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
    };
  }
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    return {
      data: null,
      errorMessage: `PostgREST returned non-array data (${dataDesc})`,
    };
  }
  let dataLength: unknown;
  try {
    dataLength = rawData.length;
  } catch {
    return {
      data: null,
      errorMessage: 'PostgREST response data length could not be read',
    };
  }
  if (
    typeof dataLength !== 'number' ||
    !Number.isInteger(dataLength) ||
    dataLength < 0 ||
    Object.is(dataLength, -0)
  ) {
    return {
      data: null,
      errorMessage: 'PostgREST response data has invalid length',
    };
  }
  return {
    data: rawData,
    errorMessage: null,
  };
}

export interface InventoryMaster {
  id: string;
  model_key: string;
  slug: string;
  name: string;
  brand: string | null;
  status: string | null;
  category_id: string | null;
  storage_gb: number | null;
}

export interface InventoryListing {
  id: string;
  cluster_id: string | null;
  title: string | null;
  platform: string | null;
  platform_item_id: string | null;
  price_min: number | string | null;
  price_max: number | string | null;
}

export interface InventoryCategory {
  id: string;
  slug: string;
}

/** Section 7.3 shape check: three `:`-separated segments. */
const KEY_SHAPE = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9.-]*:[a-z0-9-]+$/;
/** The suffix `rate.item_slug_from_master` strips (section 7.1). */
const VARIANT_SLUG_SUFFIX = /-(\d+(gb|tb)|standard|unknown)$/;
/** The trailing size `rate.item_name_from_master` strips (section 7.1). */
const VARIANT_NAME_SUFFIX = /\s\d+\s?(gb|tb)$/i;
/** Categories with no storage axis (section 4.2 + Wave E1/E2). */
const SIZELESS_CATEGORIES: ReadonlySet<string> = SIZELESS_CATEGORY_SLUGS;

/** `split_part(k, ':', 1) || ':' || split_part(k, ':', 2)`, as the M2 backfill groups. */
export const itemKeyOf = (modelKey: string): string => {
  if (typeof modelKey !== 'string') return ':';
  const clean = sanitizeUtf16(modelKey);
  const firstColon = clean.indexOf(':');
  if (firstColon === -1) return `${clean}:`;
  const secondColon = clean.indexOf(':', firstColon + 1);
  return secondColon === -1 ? clean : clean.slice(0, secondColon);
};
export const variantKeyOf = (modelKey: string): string => {
  if (typeof modelKey !== 'string') return '';
  const clean = sanitizeUtf16(modelKey);
  const firstColon = clean.indexOf(':');
  if (firstColon === -1) return '';
  const secondColon = clean.indexOf(':', firstColon + 1);
  if (secondColon === -1) return '';
  const thirdColon = clean.indexOf(':', secondColon + 1);
  return thirdColon === -1
    ? clean.slice(secondColon + 1)
    : clean.slice(secondColon + 1, thirdColon);
};
export const itemSlugOf = (slug: string): string =>
  typeof slug === 'string' ? sanitizeUtf16(slug).replace(VARIANT_SLUG_SUFFIX, '') : '';
export const itemNameOf = (name: string): string =>
  typeof name === 'string' ? sanitizeUtf16(name).replace(VARIANT_NAME_SUFFIX, '') : '';

/** What the normalizer makes of a bare title, with no marketplace SKUs to help it. */
export function normalizedCandidateOf(
  normalizer: ProductNormalizer,
  title: string,
  categorySlug?: string | null
): unknown {
  const normalizeFn = resolveObjectMethod<(product: ShopeeProduct) => unknown>(
    normalizer,
    'normalize'
  );
  if (!normalizeFn) {
    throw new Error('ProductNormalizer.normalize is not available');
  }
  const safeTitle =
    typeof title === 'string' ? safeTruncateUtf16(sanitizeUtf16(title), MAX_TITLE_LENGTH) : '';
  const shop = Object.assign(Object.create(null) as object, {
    shopId: 'inventory',
    name: 'inventory',
    isMall: false,
  }) as ShopeeProduct['shop'];
  const raw = Object.assign(Object.create(null) as object, {
    itemId: 'inventory',
    shopId: 'inventory',
    url: 'https://rate.vn',
    title: safeTitle,
    priceMin: 0,
    priceMax: 0,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 0,
    ratingCount: 0,
    images: [],
    models: [],
    attributes: [],
    shop,
    reviews: [],
    ...(categorySlug ? { categorySlug } : {}),
  }) as ShopeeProduct;
  return normalizeFn(raw);
}

/** What the normalizer keys a bare title as, with no marketplace SKUs to help it. */
export function normalizedKeyOf(normalizer: ProductNormalizer, title: string): string {
  const result = normalizedCandidateOf(normalizer, title);
  const modelKey = readOwnString(result, 'model_key');
  return modelKey !== null ? sanitizeUtf16(modelKey) : '';
}

function sanitizeCategories(raw: unknown): InventoryCategory[] {
  const out: InventoryCategory[] = [];
  for (const row of denseArrayElements(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    const slug = readOwnString(row, 'slug');
    if (!id || slug === null) continue;
    out.push({ id, slug });
  }
  return out;
}

function sanitizeMasters(raw: unknown): InventoryMaster[] {
  const out: InventoryMaster[] = [];
  for (const row of denseArrayElements(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    const modelKey = readOwnNonEmptyId(row, 'model_key');
    const rawSlug = readOwnPropStrict(row, 'slug');
    const rawName = readOwnPropStrict(row, 'name');
    const rawBrand = readOwnPropStrict(row, 'brand');
    const rawStatus = readOwnPropStrict(row, 'status');
    const rawCategoryId = readOwnPropStrict(row, 'category_id');
    const rawStorageGb = readOwnPropStrict(row, 'storage_gb');
    if (
      !id ||
      !modelKey ||
      isUnreadableProp(rawSlug) ||
      typeof rawSlug !== 'string' ||
      isUnreadableProp(rawName) ||
      typeof rawName !== 'string' ||
      isUnreadableProp(rawBrand) ||
      isUnreadableProp(rawStatus) ||
      isUnreadableProp(rawCategoryId) ||
      isUnreadableProp(rawStorageGb)
    ) {
      continue;
    }
    const categoryId = asNonEmptyId(rawCategoryId);
    const safeStorageGb =
      typeof rawStorageGb === 'number' &&
      Number.isFinite(rawStorageGb) &&
      rawStorageGb >= 0 &&
      rawStorageGb <= Number.MAX_SAFE_INTEGER
        ? Object.is(rawStorageGb, -0)
          ? 0
          : rawStorageGb
        : null;
    out.push({
      id,
      model_key: modelKey,
      slug: sanitizeUtf16(rawSlug),
      name: sanitizeUtf16(rawName),
      brand: typeof rawBrand === 'string' ? sanitizeUtf16(rawBrand) : null,
      status: typeof rawStatus === 'string' ? sanitizeUtf16(rawStatus) : null,
      category_id: categoryId,
      storage_gb: safeStorageGb,
    });
  }
  return out;
}

interface SanitizedListing {
  id: string;
  cluster_id: string | null;
  title: string | null;
  platform: string | null;
  platform_item_id: string | null;
  price_min: number | null;
  price_max: number | null;
}

function sanitizeListings(raw: unknown): SanitizedListing[] {
  const out: SanitizedListing[] = [];
  for (const row of denseArrayElements(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    const rawClusterId = readOwnPropStrict(row, 'cluster_id');
    const rawTitle = readOwnPropStrict(row, 'title');
    const rawPlatform = readOwnPropStrict(row, 'platform');
    const rawPlatformItemId = readOwnPropStrict(row, 'platform_item_id');
    const rawPriceMin = readOwnPropStrict(row, 'price_min');
    const rawPriceMax = readOwnPropStrict(row, 'price_max');
    if (
      !id ||
      isUnreadableProp(rawClusterId) ||
      isUnreadableProp(rawTitle) ||
      isUnreadableProp(rawPlatform) ||
      isUnreadableProp(rawPlatformItemId) ||
      isUnreadableProp(rawPriceMin) ||
      isUnreadableProp(rawPriceMax)
    ) {
      continue;
    }
    out.push({
      id,
      cluster_id: asNonEmptyId(rawClusterId),
      title: typeof rawTitle === 'string' ? sanitizeUtf16(rawTitle) : null,
      platform: typeof rawPlatform === 'string' ? sanitizeUtf16(rawPlatform) : null,
      platform_item_id:
        typeof rawPlatformItemId === 'string' ? sanitizeUtf16(rawPlatformItemId) : null,
      price_min: parseFiniteNumber(rawPriceMin),
      price_max: parseFiniteNumber(rawPriceMax),
    });
  }
  return out;
}

function sanitizeSeeds(raw: unknown): Array<{ model_key: string; name: string }> {
  const out: Array<{ model_key: string; name: string }> = [];
  for (const row of denseArrayElements(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const modelKey = readOwnNonEmptyId(row, 'model_key');
    const rawName = readOwnPropStrict(row, 'name');
    if (!modelKey || isUnreadableProp(rawName) || typeof rawName !== 'string') {
      continue;
    }
    out.push({ model_key: modelKey, name: rawName });
  }
  return out;
}

export function buildInventoryReport(input: {
  categories: InventoryCategory[];
  masters: InventoryMaster[];
  listings: InventoryListing[];
  seeds?: FlagshipDeviceSeed[];
  normalizer?: ProductNormalizer;
}) {
  if (!isPlainRecord(input)) {
    throw new Error('buildInventoryReport requires a plain input object');
  }
  const rawCategories = readOwnPropStrict(input, 'categories');
  const rawMasters = readOwnPropStrict(input, 'masters');
  const rawListings = readOwnPropStrict(input, 'listings');
  const rawSeeds = readOwnPropStrict(input, 'seeds');
  const rawNormalizer = readOwnPropStrict(input, 'normalizer');
  if (
    isUnreadableProp(rawCategories) ||
    isUnreadableProp(rawMasters) ||
    isUnreadableProp(rawListings) ||
    isUnreadableProp(rawSeeds) ||
    isUnreadableProp(rawNormalizer)
  ) {
    throw new Error('buildInventoryReport could not read input properties');
  }

  let normalizer: ProductNormalizer;
  if (rawNormalizer === undefined) {
    normalizer = new ProductNormalizer();
  } else {
    if (!resolveObjectMethod(rawNormalizer, 'normalize')) {
      throw new Error('ProductNormalizer.normalize is not available');
    }
    normalizer = rawNormalizer as ProductNormalizer;
  }

  const categories = sanitizeCategories(rawCategories);
  const masters = sanitizeMasters(rawMasters);
  const listings = sanitizeListings(rawListings);
  const seeds = sanitizeSeeds(rawSeeds === undefined ? FLAGSHIP_DEVICES_TO_SEED : rawSeeds);

  const categorySlug = new Map(categories.map(c => [c.id, c.slug]));
  const byId = new Map(masters.map(m => [m.id, m]));
  const byKey = new Map(masters.map(m => [m.model_key, m]));

  const items = new Map<string, InventoryMaster[]>();
  for (const m of masters) {
    const list = items.get(itemKeyOf(m.model_key)) ?? [];
    list.push(m);
    items.set(itemKeyOf(m.model_key), list);
  }

  let multiVariantItems = 0;
  for (const v of items.values()) {
    if (v.length > 1) multiVariantItems += 1;
  }

  const counts = {
    total: masters.length,
    published: masters.filter(m => m.status === 'published').length,
    draft: masters.filter(m => m.status === 'draft').length,
    archived: masters.filter(m => m.status === 'archived').length,
    null_status: masters.filter(m => m.status === null).length,
    bad_shape: masters.filter(m => !KEY_SHAPE.test(m.model_key)).length,
    khc_keys: masters.filter(m => m.model_key.startsWith('khc:')).length,
    unknown_masters: masters.filter(m => variantKeyOf(m.model_key) === 'unknown').length,
    standard_masters: masters.filter(m => variantKeyOf(m.model_key) === 'standard').length,
    items: items.size,
    multi_variant_items: multiVariantItems,
    listings: listings.length,
    listings_without_master: listings.filter(p => !p.cluster_id).length,
    listings_on_missing_master: listings.filter(p => p.cluster_id && !byId.has(p.cluster_id))
      .length,
  };

  const legacyKeys = masters
    .filter(m => !KEY_SHAPE.test(m.model_key) || m.model_key.startsWith('khc:'))
    .map(m => ({ model_key: m.model_key, status: m.status }));

  const itemConflicts: Array<{ item_key: string; variants: string[] }> = [];
  for (const [item_key, v] of items.entries()) {
    const brands = new Set<string>();
    const cats = new Set<string>();
    for (const m of v) {
      if (m.brand !== null) brands.add(m.brand);
      if (m.category_id !== null) cats.add(m.category_id);
    }
    if (brands.size > 1 || cats.size > 1) {
      itemConflicts.push({ item_key, variants: v.map(m => m.model_key) });
    }
  }

  const sizelessWithSize = masters
    .filter(
      m =>
        SIZELESS_CATEGORIES.has(categorySlug.get(m.category_id ?? '') ?? '') &&
        variantKeyOf(m.model_key) !== 'unknown'
    )
    .map(m => ({ model_key: m.model_key, status: m.status, storage_gb: m.storage_gb }));

  const seedDrift = seeds
    .map(s => {
      const normalized = normalizedKeyOf(normalizer, s.name);
      const stored = byKey.get(s.model_key);
      return {
        seed_key: s.model_key,
        normalized_key: normalized,
        stored_status: stored?.status ?? null,
        normalized_key_stored: byKey.has(normalized),
      };
    })
    .filter(d => d.seed_key !== d.normalized_key);

  const masterDrift = masters
    .map(m => ({
      model_key: m.model_key,
      normalized_key: normalizedKeyOf(normalizer, m.name),
      status: m.status,
    }))
    .filter(d => d.model_key !== d.normalized_key);

  // Listings whose own title keys elsewhere: another Item, the same Item at another size, or
  // the same Item with no size stated (the listings that lose their variant on multi-size Items).
  const listingDrift = listings.flatMap(p => {
    const master = p.cluster_id ? byId.get(p.cluster_id) : undefined;
    if (!master || !p.title) return [];
    const normalized = normalizedKeyOf(normalizer, p.title);
    if (normalized === master.model_key) return [];
    return [
      {
        kind:
          itemKeyOf(normalized) !== itemKeyOf(master.model_key)
            ? 'item'
            : variantKeyOf(normalized) === 'unknown'
              ? 'size_not_stated'
              : 'variant',
        master_key: master.model_key,
        normalized_key: normalized,
        platform: p.platform,
        platform_item_id: p.platform_item_id,
        title: safeTruncateUtf16(sanitizeUtf16(p.title), 120),
      },
    ];
  });

  // Item slugs from the section 7.1 helper. Two Items on one slug abort the M2 backfill. This
  // also covers an Item slug that is another Item's variant slug: that variant slug carries no
  // size suffix, so it strips to itself. An Item whose masters strip to different slugs gets
  // whichever one the backfill's representative master has, and a slug that still ends in a
  // size after stripping fails the post-M2 check of section 7.3.
  const itemSlugOwners = new Map<string, Set<string>>();
  const itemSlugsByItem = new Map<string, Set<string>>();
  for (const m of masters) {
    const slug = itemSlugOf(m.slug);
    const owners = itemSlugOwners.get(slug) ?? new Set<string>();
    owners.add(itemKeyOf(m.model_key));
    itemSlugOwners.set(slug, owners);
    const slugs = itemSlugsByItem.get(itemKeyOf(m.model_key)) ?? new Set<string>();
    slugs.add(slug);
    itemSlugsByItem.set(itemKeyOf(m.model_key), slugs);
  }
  const slugCollisions: Array<{ kind: string; slugs: string[]; items: string[] }> = [];
  for (const [slug, owners] of itemSlugOwners.entries()) {
    if (owners.size > 1) {
      slugCollisions.push({ kind: 'two_items', slugs: [slug], items: Array.from(owners) });
    }
  }
  for (const [item, slugs] of itemSlugsByItem.entries()) {
    if (slugs.size > 1) {
      slugCollisions.push({ kind: 'item_slug_differs', slugs: Array.from(slugs), items: [item] });
    }
  }
  for (const [slug, owners] of itemSlugOwners.entries()) {
    if (/-\d+(gb|tb)$/.test(slug)) {
      slugCollisions.push({ kind: 'still_sized', slugs: [slug], items: Array.from(owners) });
    }
  }

  // Broader than the section 7.3 check (a size anywhere, not only at the end), so a name such as
  // "12GB RAM" is flagged too; those rows are read by hand.
  const sizedItemNames = masters
    .filter(m => /(?<!\d)\d+\s?(gb|tb)\b/i.test(itemNameOf(m.name)))
    .map(m => ({ model_key: m.model_key, name: m.name }));

  const storageMismatch = masters
    .filter(m => {
      const v = variantKeyOf(m.model_key);
      // `1tb` and suffixed keys such as `256gb-cellular` (section 4.2) are sized too.
      const sized = /^(\d+)(gb|tb)(?:-|$)/.exec(v);
      if (!sized) return m.storage_gb !== null;
      const expectedGb = Number(sized[1]) * (sized[2] === 'tb' ? 1024 : 1);
      if (!Number.isSafeInteger(expectedGb)) return true;
      return expectedGb !== m.storage_gb;
    })
    .map(m => ({ model_key: m.model_key, storage_gb: m.storage_gb }));

  const multiSkuListings = listings
    .filter(p => p.price_min !== null && p.price_max !== null && p.price_min !== p.price_max)
    .map(p => ({
      master_key: p.cluster_id ? (byId.get(p.cluster_id)?.model_key ?? null) : null,
      platform: p.platform,
      platform_item_id: p.platform_item_id,
      price_min: p.price_min as number,
      price_max: p.price_max as number,
    }));

  return {
    counts,
    legacy_keys: legacyKeys,
    item_conflicts: itemConflicts,
    sizeless_with_size: sizelessWithSize,
    seed_drift: seedDrift,
    master_drift: masterDrift,
    listing_drift: listingDrift,
    slug_collisions: slugCollisions,
    sized_item_names: sizedItemNames,
    storage_mismatch: storageMismatch,
    multi_sku_listings: multiSkuListings,
  };
}

export function parseItemInventoryArgs(argv: readonly string[]): void {
  if (!safeIsArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(argv);
  } catch {
    throw new Error('CLI arguments could not be enumerated.');
  }
  let ownIndexCount = 0;
  for (const key of ownKeys) {
    if (isValidArrayIndex(key) && Number(key) < rawLength) {
      ownIndexCount += 1;
    }
  }
  if (ownIndexCount !== rawLength) {
    throw new Error('CLI arguments must not contain sparse holes.');
  }

  for (let i = 0; i < rawLength; i += 1) {
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(item)}.`);
  }
}

async function fetchCatalogByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  key: string
): Promise<T[]> {
  const rawTable = typeof table === 'string' ? table.trim() : '';
  if (!rawTable || /[\s\p{Cc}]/u.test(rawTable) || isUnsafeObjectKey(rawTable)) {
    throw new Error('fetchCatalogByKey: table must be a non-empty table name');
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (!safeKey || /[\s\p{Cc}]/u.test(safeKey) || isUnsafeObjectKey(safeKey)) {
    throw new Error(`${rawTable}: key must be a non-empty column name`);
  }
  if (typeof columns !== 'string' || !columns.trim() || /\p{Cc}/u.test(columns)) {
    throw new Error(`${rawTable}: columns must be a non-empty string`);
  }

  const out: T[] = [];
  const seenCursors = new Set<string>();
  let totalRawRows = 0;
  let nonEmptyPages = 0;
  let last: string | null = null;

  for (;;) {
    const tableBuilder = callClientMethod(supabase, 'from', rawTable);
    const selected = callClientMethod(tableBuilder, 'select', columns);
    const gtQuery = last !== null ? callClientMethod(selected, 'gt', safeKey, last) : selected;
    const ordered = callClientMethod(gtQuery, 'order', safeKey);
    const limited = callClientMethod(ordered, 'limit', PAGE_ROWS);
    const { raw: rawRes } = await awaitQueryResult(limited, rawTable);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null || data === null) {
      throw new Error(`Failed to read ${rawTable}: ${errorMessage ?? 'unknown error'}`);
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (rawRows.length === 0) {
      if (data.length > 0) {
        throw new Error(`${rawTable}: page contained no readable rows`);
      }
      return out;
    }
    totalRawRows += rawRows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    nonEmptyPages += 1;
    if (nonEmptyPages > MAX_PAGES) {
      throw new Error(`${rawTable}: exceeded maximum page count (${MAX_PAGES})`);
    }
    for (const row of rawRows) {
      if (isPlainRecord(row)) {
        out.push(row as T);
      }
    }
    let nextCursor = '';
    for (let i = rawRows.length - 1; i >= 0; i -= 1) {
      const candidate = rawRows[i];
      if (!isPlainRecord(candidate)) continue;
      const rawCursor = readOwnPropStrict(candidate, safeKey);
      if (isUnreadableProp(rawCursor)) continue;
      if (
        typeof rawCursor === 'string' &&
        rawCursor.trim().length > 0 &&
        !/\p{Cc}/u.test(rawCursor) &&
        !hasLoneSurrogate(rawCursor) &&
        !isUnsafeObjectKey(rawCursor)
      ) {
        nextCursor = rawCursor;
        break;
      }
      if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
        nextCursor = String(Object.is(rawCursor, -0) ? 0 : rawCursor);
        break;
      }
    }
    if (!nextCursor) {
      throw new Error(`${rawTable}: missing key "${safeKey}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `${rawTable}: keyset cursor "${safeKey}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

export async function loadInventory(supabase: RateSupabaseClient) {
  const categories = await fetchCatalogByKey<InventoryCategory>(
    supabase,
    'categories',
    'id, slug',
    'id'
  );
  const masters = await fetchCatalogByKey<InventoryMaster>(
    supabase,
    'master_products',
    'id, model_key, slug, name, brand, status, category_id, storage_gb',
    'id'
  );
  const listings = await fetchCatalogByKey<InventoryListing>(
    supabase,
    'products',
    'id, cluster_id, title, platform, platform_item_id, price_min, price_max',
    'id'
  );
  return { categories, masters, listings };
}

export interface CreateRateSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateRateSupabaseClientOptions
): Promise<{ supabase: RateSupabaseClient; host: string }> {
  if (!isEnvRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }
  let createClientFn: typeof import('@supabase/supabase-js').createClient | undefined;
  let resolveTargetFn: typeof resolveBackfillSupabaseTarget | undefined;
  if (options !== undefined) {
    if (!isPlainEnvelope(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['createClientFn']>
    >(options as Record<string, unknown>, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['resolveTargetFn']>
    >(options as Record<string, unknown>, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const rawUrl =
    readEnvVarStrict(env, 'SUPABASE_URL', MALFORMED_URL_ENV_ERROR, MAX_SUPABASE_URL_LENGTH) ||
    readEnvVarStrict(
      env,
      'NEXT_PUBLIC_SUPABASE_URL',
      MALFORMED_URL_ENV_ERROR,
      MAX_SUPABASE_URL_LENGTH
    );
  // The anon key on purpose: the report must see what any visitor sees, and nothing more.
  const key =
    readEnvVarStrict(env, 'SUPABASE_ANON_KEY', MISSING_ENV_ERROR, MAX_SUPABASE_KEY_LENGTH) ||
    readEnvVarStrict(
      env,
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      MISSING_ENV_ERROR,
      MAX_SUPABASE_KEY_LENGTH
    );
  if (!rawUrl || !key || key.length > MAX_SUPABASE_KEY_LENGTH || /\s/.test(key)) {
    throw new Error(MISSING_ENV_ERROR);
  }

  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: { url: string; host: string };
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, [rawUrl, key]));
  }
  const safeUrl = isPlainRecord(target) ? readOwnString(target, 'url') : null;
  const safeHostRaw = isPlainRecord(target) ? readOwnString(target, 'host') : null;
  if (!safeUrl || !safeHostRaw) {
    throw new Error(MALFORMED_URL_ENV_ERROR);
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(safeUrl, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(`Failed to initialize Supabase client: ${redactSecrets(err, [key])}`);
  }
  if (!resolveObjectMethod(rawClient, 'schema')) {
    throw new Error('Supabase client method "schema" is not available');
  }
  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate(rawClient as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, [key])}`);
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return {
    supabase: scopedClient,
    host: sanitizeText(safeHostRaw, 256) || 'unknown',
  };
}

export function isDirectCliEntry(entryArg: unknown, moduleUrl: string = import.meta.url): boolean {
  if (typeof entryArg !== 'string' || entryArg.length === 0 || typeof moduleUrl !== 'string') {
    return false;
  }
  if (/\p{Cc}/u.test(entryArg) || hasLoneSurrogate(entryArg)) {
    return false;
  }
  try {
    return moduleUrl === pathToFileURL(entryArg).href;
  } catch {
    return false;
  }
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !safeIsArray(process.argv)) return false;
  try {
    if (!Object.prototype.hasOwnProperty.call(process.argv, 1)) return false;
    const desc = Object.getOwnPropertyDescriptor(process.argv, 1);
    if (!desc) return false;
    const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
    const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
    if ((hasGet || hasSet) && typeof desc.get !== 'function') return false;
    return isDirectCliEntry(process.argv[1], import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  void (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    parseItemInventoryArgs(rawArgv.slice(2));
    const { supabase, host } = await createRateSupabaseClientFromEnv(process.env);
    // stderr, so stdout stays one JSON document.
    const safeHost = sanitizeText(host, 256) || 'unknown';
    try {
      process.stderr.write(`Target: ${safeHost} (read-only)\n`);
    } catch {
      // Ignore diagnostic stderr write failures so stdout JSON output remains intact.
    }
    const report = buildInventoryReport(await loadInventory(supabase));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error(
        'inventory.fatal',
        `Item inventory report failed: ${formatFatalErrorMessage(err, env)}`
      );
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exit(1);
  });
}
