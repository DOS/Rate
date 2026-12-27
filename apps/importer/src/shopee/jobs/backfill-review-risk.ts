/**
 * Merchant review risk report (DOS/Rate#691)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-review-risk.ts
 *
 * Scores every seller that has analyzed reviews over all of its reviews with
 * the scoring ingestion logs (../merchant-review-risk.ts) and reports how it
 * differs from the stored score.
 *
 * Read-only: Rate Services' MerchantRiskAuditor is the single writer of
 * review_risk_score, review_risk_breakdown and the risk keys in
 * merchants.metadata (DOS/Rate#1341, DOS/Rate-Services#724). `--apply` is
 * refused.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import {
  MERCHANT_RISK_SELECT,
  PRODUCT_RISK_SELECT,
  REVIEW_RISK_SELECT,
  normalizeSafeId,
  scoreMerchants,
  toValidPrice,
  type MerchantRow,
  type MerchantScore,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

export {
  mapStoredReview,
  scoreMerchants,
  strongestPriceAnomaly,
  type MerchantRow,
  type MerchantScore,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';

const logger = createImporterLogger('BackfillReviewRiskJob');
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
export const MAX_CLI_ARGS = 256;
const MAX_CLI_ARG_LENGTH = 1024;
export const MAX_ENV_CREDENTIAL_LENGTH = 4096;
export const MAX_PROTO_DEPTH = 32;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const objectHasOwn = Object.hasOwn;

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
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isCanonicalArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  if (key.length > 1 && key.charCodeAt(0) === 48) return false;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff;
}

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i]! + value[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += value[i]!;
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    if (objectHasOwn(value, '__proto__')) {
      return false;
    }
    const keys = Object.getOwnPropertyNames(value);
    return !keys.includes('__proto__');
  } catch {
    return false;
  }
}

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return objectHasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasUnsafeOwnKey(record: object): boolean | typeof OWN_PROP_THREW {
  for (const key of UNSAFE_OWN_KEYS) {
    const has = hasOwnStrict(record, key);
    if (has === OWN_PROP_THREW) return OWN_PROP_THREW;
    if (has) return true;
  }
  return false;
}

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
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
  return isPlainRecord(value);
}

function validateEnvObject(env: unknown): Record<string, string | undefined> {
  if (!isEnvRecord(env)) {
    throw new Error('Environment must be a plain object.');
  }
  if (typeof process === 'undefined' || env !== process.env) {
    const unsafeKey = hasUnsafeOwnKey(env);
    if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
      throw new Error('Environment contains an unsafe property key.');
    }
  }
  return env;
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!objectHasOwn(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  record: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const value = readOwnPropStrict(record, key);
  if (isUnreadableProp(value)) {
    throw new Error(`${label} could not be read.`);
  }
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return value as T;
}

function readEnvString(
  env: unknown,
  key: string,
  options?: { readonly asciiPrintable?: boolean }
): string {
  const safeEnv = validateEnvObject(env);
  const value = readOwnPropStrict(safeEnv, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  const invalidMsg = `Environment variable "${key}" is invalid (non-string, too long, control character, or lone surrogate).`;
  if (typeof value !== 'string') {
    throw new Error(invalidMsg);
  }
  if (
    value.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(invalidMsg);
  }
  if (options?.asciiPrintable && /[^\x20-\x7e]/.test(value)) {
    throw new Error(`Environment variable "${key}" must be a printable ASCII credential.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (/\s/u.test(trimmed)) {
    throw new Error(`Environment variable "${key}" must not contain whitespace.`);
  }
  if (options?.asciiPrintable && /[^\x21-\x7e]/.test(trimmed)) {
    throw new Error(`Environment variable "${key}" must be a printable ASCII credential.`);
  }
  return trimmed;
}

function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  let out = truncateUtf16Safe(stripLoneSurrogates(text), MAX_REDACT_INPUT_LENGTH)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();

  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, 64);
    } catch {
      secretsLen = 0;
    }
    const candidates: string[] = [];
    for (let i = 0; i < secretsLen; i += 1) {
      let secret: unknown;
      try {
        secret = objectHasOwn(extraSecrets, i) ? extraSecrets[i] : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const sanitizedRaw = stripLoneSurrogates(secret).replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (sanitizedRaw.length >= 6 && sanitizedRaw !== trimmed) {
          appendArrayElement(candidates, sanitizedRaw);
        }
        if (trimmed.length >= 6) {
          appendArrayElement(candidates, trimmed);
        }
      }
    }
    candidates.sort((a, b) => b.length - a.length);
    for (const secret of candidates) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  return out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED\]:\[REDACTED\]@)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[^\s"'`,;)}]+/gi, '$1 [REDACTED]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}(?![A-Za-z0-9_-])/g,
      '[REDACTED]'
    )
    .replace(/\bAIza[0-9A-Za-z_-]{10,}(?![A-Za-z0-9_-])/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|next_public_supabase_[a-z_]*key|supabase_[a-z_]*key|password)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );
}

function collectEnvSecrets(env?: unknown): Array<string | undefined> {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (const key of [
      'SUPABASE_SECRET_KEY',
      'SUPABASE_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_PUBLISHABLE_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    ]) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        appendArrayElement(extraSecrets, value);
      }
    }
  }
  return extraSecrets;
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
          (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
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

  const redacted = redactSecretPatterns(text, extraSecrets);
  return truncateUtf16Safe(redacted, 500).trimEnd() || 'unknown error';
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactSecrets(err, collectEnvSecrets(env));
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
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  if (limit === 0) {
    return [];
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i]!;
    if (!isCanonicalArrayIndex(key)) continue;
    const idx = Number(key);
    if (idx < limit) {
      appendArrayElement(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const out: T[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    try {
      if (Object.prototype.hasOwnProperty.call(value, idx)) {
        appendArrayElement(out, value[idx] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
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
    let depth = 0;
    while (cur && cur !== Object.prototype && depth <= MAX_PROTO_DEPTH) {
      if (objectHasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && objectHasOwn(desc, 'value') && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
      depth += 1;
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

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (safeInstanceOfPromise(value)) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        Object.getPrototypeOf(value);
        if (objectHasOwn(value, 'then')) {
          const desc = Object.getOwnPropertyDescriptor(value, 'then');
          if (desc && (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set'))) {
            return null;
          }
        }
      } catch {
        return null;
      }
    }
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(v => {
      if (typeof v === 'object' && v !== null) {
        try {
          Object.getPrototypeOf(v);
        } catch {
          resolve(null);
          return;
        }
      }
      resolve(v);
    }, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (isUnreadableProp(rawError)) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = truncateUtf16Safe(
      stripLoneSurrogates(rawError)
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = truncateUtf16Safe(
      stripLoneSurrogates(msg)
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function validateSupabaseStatus(raw: object): string | null {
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
    !Number.isInteger(rawStatus)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  const status = Object.is(rawStatus, -0) ? 0 : rawStatus;
  if (status === 0 || status === 204 || status < 200 || status >= 300) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  try {
    Object.getPrototypeOf(raw);
  } catch {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'unknown error (PostgREST response error getter threw)',
    };
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'unknown error (PostgREST response error is a write-only accessor)',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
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
  return {
    data: rawData,
    errorMessage: null,
  };
}

function wrapQueryBuilder(
  target: unknown,
  onRows: (rawRowCount: number) => void
): Record<string, unknown> {
  const wrapper: Record<string, unknown> = Object.create(null);
  for (const chainMethod of ['select', 'in', 'gt', 'order'] as const) {
    wrapper[chainMethod] = (...args: unknown[]) =>
      wrapQueryBuilder(callClientMethod(target, chainMethod, ...args), onRows);
  }
  wrapper.limit = async (n: number) => {
    const rawRes = await awaitQueryResult(callClientMethod(target, 'limit', n));
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      return { data: null, error: { message: errorMessage } };
    }
    if (!safeIsArray(data)) {
      const dataDesc = data === null ? 'null' : typeof data;
      return {
        data: null,
        error: { message: `PostgREST returned non-array data (${dataDesc})` },
      };
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    onRows(rawRows.length);
    const plainRows = rawRows.filter(isPlainRecord);
    return { data: plainRows, error: null };
  };
  return wrapper;
}

async function fetchCatalogTable<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string
): Promise<T[]> {
  if (!resolveObjectMethod(supabase, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  let totalRawRows = 0;
  const guardedClient = Object.create(null) as Record<string, unknown>;
  guardedClient.from = (tableName: string) =>
    wrapQueryBuilder(callClientMethod(supabase, 'from', tableName), rawCount => {
      if (!Number.isSafeInteger(rawCount) || rawCount < 0) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
      totalRawRows += rawCount;
      if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
    });
  return sanitizePlainRows<T>(
    await fetchByKey<T>(guardedClient as unknown as RateSupabaseClient, table, columns, 'id')
  );
}

export const REVIEW_RISK_OWNER_MESSAGE =
  "Merchant review risk is written by Rate Services' MerchantRiskAuditor (DOS/Rate#1341); this job only reports.";

export function parseReviewRiskBackfillArgs(argv: readonly string[]): { apply: boolean } {
  if (!isPlainArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  const unsafeKey = hasUnsafeOwnKey(argv);
  if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
    throw new Error('CLI arguments contain an unsafe property key.');
  }
  let rawLength: unknown = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (
    typeof rawLength !== 'number' ||
    Object.is(rawLength, -0) ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > MAX_CLI_ARGS
  ) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  let ownKeys: string[] = [];
  if (rawLength > 0) {
    try {
      ownKeys = Object.keys(argv);
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    let numericCount = 0;
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i]!;
      if (isCanonicalArrayIndex(key) && Number(key) < rawLength) {
        numericCount += 1;
      }
    }
    if (numericCount !== rawLength) {
      let allOwnNames: string[];
      try {
        allOwnNames = Object.getOwnPropertyNames(argv);
      } catch {
        throw new Error('CLI argument could not be read.');
      }
      let allIndexCount = 0;
      for (let i = 0; i < allOwnNames.length; i += 1) {
        const key = allOwnNames[i]!;
        if (isCanonicalArrayIndex(key) && Number(key) < rawLength) {
          allIndexCount += 1;
        }
      }
      if (allIndexCount !== rawLength) {
        throw new Error('CLI arguments must not contain sparse holes.');
      }
      throw new Error('CLI arguments must not contain non-enumerable elements.');
    }
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    let hasIndex = false;
    let desc: PropertyDescriptor | undefined;
    try {
      hasIndex = objectHasOwn(argv, indexKey);
      if (hasIndex) {
        desc = Object.getOwnPropertyDescriptor(argv, indexKey);
      }
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasIndex) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    if (!desc) {
      throw new Error('CLI argument could not be read.');
    }
    if (desc.enumerable !== true) {
      throw new Error('CLI arguments must not contain non-enumerable elements.');
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      throw new Error('CLI argument is a write-only accessor.');
    }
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
    appendArrayElement(args, item);
  }

  let apply = false;
  for (const arg of args) {
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }
  return { apply };
}

export async function loadAndScore(supabase: RateSupabaseClient): Promise<MerchantScore[]> {
  const merchants = await fetchCatalogTable<MerchantRow>(
    supabase,
    'merchants',
    MERCHANT_RISK_SELECT
  );
  const products = await fetchCatalogTable<ProductRow>(supabase, 'products', PRODUCT_RISK_SELECT);
  const reviews = await fetchCatalogTable<ReviewRow>(supabase, 'reviews', REVIEW_RISK_SELECT);
  const masters = await fetchCatalogTable<{ id: string; min_price: number | string | null }>(
    supabase,
    'master_products',
    'id, min_price'
  );
  const masterMinByCluster = new Map<string, number>();
  for (const m of masters) {
    if (!isPlainRecord(m)) continue;
    const clusterId = normalizeSafeId(ownProp(m, 'id'));
    if (!clusterId) continue;
    const rawMinPrice = readOwnPropStrict(m, 'min_price');
    if (isUnreadableProp(rawMinPrice)) continue;
    const price = toValidPrice(rawMinPrice);
    if (price !== null && Number.isFinite(price) && price > 0) {
      masterMinByCluster.set(clusterId, price);
    }
  }
  logger.info(
    'backfill.loaded',
    `Loaded ${merchants.length} merchants, ${products.length} listings, ${reviews.length} reviews.`,
    { merchants: merchants.length, products: products.length, reviews: reviews.length }
  );
  return scoreMerchants(new AiReviewAnalyzer(), merchants, products, reviews, masterMinByCluster);
}

export async function runReviewRiskBackfill(
  supabase: RateSupabaseClient,
  options: { apply?: boolean } = {}
): Promise<{ apply: boolean; scored: number; changed: number; written: number }> {
  if (!isPlainRecord(options)) {
    throw new Error('runReviewRiskBackfill options must be a plain object');
  }
  const unsafeOptKey = hasUnsafeOwnKey(options);
  if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
    throw new Error('runReviewRiskBackfill options contains an unsafe property key');
  }
  const rawApply = readOwnPropStrict(options, 'apply');
  if (rawApply === OWN_PROP_THREW) {
    throw new Error('runReviewRiskBackfill could not read options.apply');
  }
  if (rawApply === OWN_PROP_WRITE_ONLY) {
    throw new Error('runReviewRiskBackfill options.apply is a write-only accessor');
  }
  if (rawApply !== undefined && typeof rawApply !== 'boolean') {
    throw new Error('runReviewRiskBackfill options.apply must be a boolean');
  }
  if (rawApply === true) {
    throw new Error(REVIEW_RISK_OWNER_MESSAGE);
  }
  const apply = false;
  const scores = await loadAndScore(supabase);
  const changed = scores.filter(s => s.previousScore !== s.risk.risk_score);
  for (const s of changed.slice(0, 25)) {
    logger.info(
      'backfill.change',
      `${s.merchantId}: ${s.previousScore ?? 'none'} -> ${s.risk.risk_score} (${s.risk.total_reviews} reviews${s.risk.price_anomaly_detected ? ', price anomaly' : ''})`,
      { merchantId: s.merchantId }
    );
  }
  const written = 0;
  logger.info(
    'backfill.summary',
    `Review risk report [read-only]: ${scores.length} sellers scored, ${changed.length} differ from the stored score.`,
    { apply, scored: scores.length, changed: changed.length, written }
  );
  return { apply, scored: scores.length, changed: changed.length, written };
}

export interface CreateRateSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateRateSupabaseClientOptions
): Promise<{ supabase: RateSupabaseClient; host: string }> {
  const safeEnv = validateEnvObject(env);
  let createClientFn: CreateRateSupabaseClientOptions['createClientFn'];
  let resolveTargetFn: CreateRateSupabaseClientOptions['resolveTargetFn'];
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    const unsafeOptKey = hasUnsafeOwnKey(options);
    if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
      throw new Error('createRateSupabaseClientFromEnv options contains an unsafe property key.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['createClientFn']>
    >(options, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['resolveTargetFn']>
    >(options, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const rawUrl =
    readEnvString(safeEnv, 'SUPABASE_URL') || readEnvString(safeEnv, 'NEXT_PUBLIC_SUPABASE_URL');
  const key =
    readEnvString(safeEnv, 'SUPABASE_SECRET_KEY', { asciiPrintable: true }) ||
    readEnvString(safeEnv, 'SUPABASE_KEY', { asciiPrintable: true });
  if (!rawUrl || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }

  const secrets: readonly string[] = [key];
  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: unknown;
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, secrets));
  }
  const url = isPlainRecord(target) ? readOwnPropStrict(target, 'url') : undefined;
  const host = isPlainRecord(target) ? readOwnPropStrict(target, 'host') : undefined;
  if (
    typeof url !== 'string' ||
    !url.trim() ||
    url.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(url) ||
    hasLoneSurrogate(url) ||
    typeof host !== 'string' ||
    !host.trim() ||
    host.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(host) ||
    hasLoneSurrogate(host)
  ) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(url, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(`Failed to initialize Supabase client: ${redactSecrets(err, secrets)}`);
  }
  const schemaFn = resolveObjectMethod<(name: 'rate') => RateSupabaseClient>(rawClient, 'schema');
  if (!schemaFn) {
    throw new Error('Supabase client method "schema" is not available');
  }
  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate({
      schema: schemaFn,
    } as unknown as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, secrets)}`);
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return {
    supabase: scopedClient,
    host,
  };
}

function readEntryArgv1(argv: unknown): string | null {
  if (!isPlainArray(argv)) return null;
  if (hasUnsafeOwnKey(argv) !== false) return null;
  try {
    if (!objectHasOwn(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc) return null;
    if (desc.enumerable !== true) return null;
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return null;
    }
    const value = (argv as unknown[])[1];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(value) ||
      hasLoneSurrogate(value)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function isDirectExecution(...args: [argv?: unknown, moduleUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return false;
  }
  try {
    const modulePath = fileURLToPath(moduleUrl);
    if (
      modulePath.length === 0 ||
      modulePath.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(modulePath) ||
      hasLoneSurrogate(modulePath)
    ) {
      return false;
    }
    const resolved = path.resolve(entryArg);
    const realEntry = realpathSync(resolved);
    const realModule = realpathSync(modulePath);
    return realEntry === realModule;
  } catch {
    return false;
  }
}

export function resolveDotenvPaths(moduleUrl: unknown = import.meta.url): readonly string[] {
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return [];
  }
  try {
    let modulePath = fileURLToPath(moduleUrl);
    if (
      modulePath.length === 0 ||
      modulePath.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(modulePath) ||
      hasLoneSurrogate(modulePath)
    ) {
      return [];
    }
    try {
      modulePath = realpathSync(modulePath);
    } catch {
      // Keep resolved fileURLToPath when testing with non-existent virtual paths.
    }
    if (/\p{Cc}/u.test(modulePath) || hasLoneSurrogate(modulePath)) {
      return [];
    }
    const moduleDir = path.dirname(modulePath);
    const packageEnv = path.resolve(moduleDir, '..', '..', '..', '.env');
    const repoEnv = path.resolve(moduleDir, '..', '..', '..', '..', '..', '.env');
    return packageEnv === repoEnv ? [packageEnv] : [packageEnv, repoEnv];
  } catch {
    return [];
  }
}

export function loadDotenv(
  configFn: (options?: { path?: string; quiet?: boolean }) => unknown = dotenv.config,
  moduleUrl: unknown = import.meta.url
): void {
  if (typeof configFn !== 'function') return;
  for (const envPath of resolveDotenvPaths(moduleUrl)) {
    try {
      configFn({ path: envPath, quiet: true });
    } catch {
      // Ignore dotenv errors so already-populated process.env values can still be used.
    }
  }
}

if (isDirectExecution()) {
  void (async () => {
    loadDotenv();
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const { apply } = parseReviewRiskBackfillArgs(rawArgv.slice(2));
    if (apply) {
      throw new Error(REVIEW_RISK_OWNER_MESSAGE);
    }
    const { supabase, host } = await createRateSupabaseClientFromEnv(process.env);
    // The host is not secret; it shows which project the report reads.
    logger.info('backfill.target', `Target: ${host} (read-only)`, { host });
    await runReviewRiskBackfill(supabase, { apply });
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error(
        'backfill.fatal',
        `Review risk report (read-only; Rate Services' MerchantRiskAuditor owns the stored risk) failed: ${formatErrorMessage(err, env)}`
      );
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
