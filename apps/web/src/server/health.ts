import { getRateClient } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';
export { isPlainRecord };

const log = createLogger('health');

/** A probe that takes longer than this counts as a failure. */
export const DATABASE_CHECK_TIMEOUT_MS = 3_000;
const MAX_DATABASE_CHECK_TIMEOUT_MS = 60_000;
/**
 * /api/health is public: one probe result is reused for this long per
 * instance, so the endpoint cannot be used to load the database.
 */
export const DATABASE_CHECK_TTL_MS = 15_000;

const MAX_ERROR_MESSAGE_LENGTH = 512;
const MAX_ENV_URL_LENGTH = 2_048;
const MAX_HEADER_VALUE_LENGTH = 4_096;
const MAX_PROTOTYPE_CHAIN_DEPTH = 32;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const MAX_CATEGORY_ID_LENGTH = 256;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HTTP_STATUS_STRING_RE = /^ *[1-5]\d{2} *$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CTRL_OR_REPLACEMENT_RE = /[\p{Cc}\uFFFD]/u;
const CTRL_OR_REPLACEMENT_GLOBAL_RE = /[\p{Cc}\uFFFD]+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export type CheckStatus = 'ok' | 'error';

export type ParsedHealthEnvelopeStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

export type HealthEnvelopeValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

type OwnPropertyReadResult =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false; readonly reason: string };

export interface HealthCheckDeps {
  getClient?: () => unknown;
  timeoutMs?: number;
}

interface NormalizedHealthCheckDeps {
  getClient: (() => unknown) | null;
  timeoutMs: number;
}

let cached: { status: CheckStatus; at: number } | null = null;
let inFlight: Promise<CheckStatus> | null = null;
let probeGeneration = 0;

function stripLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

/**
 * Strips lone UTF-16 surrogates, control characters, and replacement characters
 * from text values and bounds output length for safe logging.
 */
export function sanitizeHealthText(
  value: unknown,
  maxLen = MAX_ERROR_MESSAGE_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLen === 'number' &&
    Number.isSafeInteger(maxLen) &&
    !Object.is(maxLen, -0) &&
    maxLen > 0
      ? Math.min(maxLen, MAX_HEADER_VALUE_LENGTH)
      : MAX_ERROR_MESSAGE_LENGTH;
  const cleaned = stripLoneSurrogates(value)
    .replace(CTRL_OR_REPLACEMENT_GLOBAL_RE, '')
    .trim();
  if (cleaned.length <= safeMax) return cleaned;
  const lastCode = cleaned.charCodeAt(safeMax - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? safeMax - 1 : safeMax;
  return cleaned.slice(0, end);
}

/**
 * Validates that a value is a clean HTTP(S) URL string without control
 * characters, lone surrogates, whitespace, or embedded credentials.
 */
export function isSafeHttpUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ENV_URL_LENGTH
  ) {
    return false;
  }
  if (
    CTRL_OR_REPLACEMENT_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    /\s/.test(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.length > 0 &&
      parsed.username.length === 0 &&
      parsed.password.length === 0
    );
  } catch {
    return false;
  }
}

/**
 * Validates that a value is a safe HTTP header token/value string without
 * control characters, lone surrogates, or surrounding whitespace.
 */
export function isSafeHeaderValue(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_HEADER_VALUE_LENGTH
  ) {
    return false;
  }
  if (
    CTRL_OR_REPLACEMENT_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    value.trim() !== value
  ) {
    return false;
  }
  return true;
}

/**
 * Normalizes a timeout bound to a safe positive integer within
 * [1, MAX_DATABASE_CHECK_TIMEOUT_MS], rejecting -0, negatives, floats,
 * non-finite values, and non-safe integers.
 */
export function normalizeTimeoutMs(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    !Number.isSafeInteger(raw) ||
    raw <= 0
  ) {
    return DATABASE_CHECK_TIMEOUT_MS;
  }
  return Math.min(MAX_DATABASE_CHECK_TIMEOUT_MS, raw);
}

/**
 * Checks whether a value is a plain object literal or null-prototype record,
 * blocking arrays, primitives, revoked proxies, and prototype-chain surprises.
 */
/**
 * Reads an own property safely without consulting Object.prototype, blocking
 * prototype-pollution keys and without propagating throwing getters or revoked
 * proxy errors.
 */
export function ownProp(obj: unknown, key: string): unknown {
  if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
    return undefined;
  }
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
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

/**
 * Resolves a data-descriptor method along an object's prototype chain while
 * stopping before Object.prototype so polluted prototype methods are ignored.
 */
export function resolveObjectMethod(
  obj: unknown,
  methodName: string
): ((...args: unknown[]) => unknown) | null {
  if (typeof methodName !== 'string' || FORBIDDEN_KEYS.has(methodName)) {
    return null;
  }
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  try {
    let cur: object | null = obj;
    let depth = 0;
    while (
      cur &&
      cur !== Object.prototype &&
      depth < MAX_PROTOTYPE_CHAIN_DEPTH
    ) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj);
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

/**
 * Extracts an error message safely without reading polluted Object.prototype
 * properties, crashing on revoked proxies or throwing getters, or leaking
 * control characters / lone UTF-16 surrogates.
 */
export function extractSafeErrorMessage(err: unknown): string {
  if (typeof err === 'string') {
    return sanitizeHealthText(err) || 'Unknown error';
  }
  try {
    if (err instanceof Error) {
      const ownMessage = ownProp(err, 'message');
      if (typeof ownMessage === 'string') {
        const cleaned = sanitizeHealthText(ownMessage);
        if (cleaned.length > 0) return cleaned;
      }
      const msg = err.message;
      if (typeof msg === 'string') {
        const cleaned = sanitizeHealthText(msg);
        if (cleaned.length > 0) return cleaned;
      }
      const name = err.name;
      if (typeof name === 'string') {
        const cleaned = sanitizeHealthText(name);
        if (cleaned.length > 0) return cleaned;
      }
      return 'Error';
    }
  } catch {
    return 'Unreadable error';
  }
  if (err && typeof err === 'object') {
    const ownMessage = ownProp(err, 'message');
    if (typeof ownMessage === 'string') {
      const cleaned = sanitizeHealthText(ownMessage);
      if (cleaned.length > 0) return cleaned;
    }
    const ownCode = ownProp(err, 'code');
    if (typeof ownCode === 'string') {
      const cleaned = sanitizeHealthText(ownCode, 64);
      if (cleaned.length > 0) return `error code ${cleaned}`;
    }
    return 'Database error object';
  }
  try {
    return sanitizeHealthText(String(err)) || 'Unknown error';
  } catch {
    return 'Unknown error';
  }
}

/**
 * Validates the default Supabase environment configuration before invoking
 * getRateClient(), rejecting non-string, malformed URL, control-char, or
 * lone-surrogate env/header values.
 */
export function validateDefaultSupabaseEnv(
  env: unknown = typeof process !== 'undefined' ? process.env : null
): { ok: true; url: string; anonKey: string } | { ok: false; reason: string } {
  if (!env || typeof env !== 'object') {
    return { ok: false, reason: 'invalid process environment' };
  }
  let rawPrimaryUrl: unknown;
  let rawFallbackUrl: unknown;
  let rawPrimaryKey: unknown;
  let rawFallbackKey: unknown;
  try {
    rawPrimaryUrl = Object.prototype.hasOwnProperty.call(
      env,
      'NEXT_PUBLIC_SUPABASE_URL'
    )
      ? (env as Record<string, unknown>).NEXT_PUBLIC_SUPABASE_URL
      : undefined;
    rawFallbackUrl = Object.prototype.hasOwnProperty.call(env, 'SUPABASE_URL')
      ? (env as Record<string, unknown>).SUPABASE_URL
      : undefined;
    rawPrimaryKey = Object.prototype.hasOwnProperty.call(
      env,
      'NEXT_PUBLIC_SUPABASE_ANON_KEY'
    )
      ? (env as Record<string, unknown>).NEXT_PUBLIC_SUPABASE_ANON_KEY
      : undefined;
    rawFallbackKey = Object.prototype.hasOwnProperty.call(
      env,
      'SUPABASE_ANON_KEY'
    )
      ? (env as Record<string, unknown>).SUPABASE_ANON_KEY
      : undefined;
  } catch {
    return { ok: false, reason: 'unreadable process environment' };
  }

  const rawUrl =
    rawPrimaryUrl === undefined || rawPrimaryUrl === ''
      ? rawFallbackUrl
      : rawPrimaryUrl;
  const rawAnonKey =
    rawPrimaryKey === undefined || rawPrimaryKey === ''
      ? rawFallbackKey
      : rawPrimaryKey;

  if (!isSafeHttpUrl(rawUrl)) {
    return { ok: false, reason: 'invalid supabase url configuration' };
  }
  if (!isSafeHeaderValue(rawAnonKey)) {
    return { ok: false, reason: 'invalid supabase anon key configuration' };
  }
  return { ok: true, url: rawUrl, anonKey: rawAnonKey };
}

function safeLogError(message: string, timedOut: boolean): void {
  try {
    log.error('database check failed', {
      message: sanitizeHealthText(message) || 'Unknown error',
      timedOut: Boolean(timedOut),
    });
  } catch {
    // Ignore logger failures so health checks always resolve cleanly.
  }
}

function isAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === '__proto__') {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function tryReadOwnProperty(
  record: Record<string, unknown>,
  key: string
): OwnPropertyReadResult {
  if (FORBIDDEN_KEYS.has(key)) {
    return { ok: false, reason: `forbidden property ${key}` };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const hasValue = Object.hasOwn(desc, 'value');
    const hasGetter =
      Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { ok: false, reason: `unreadable ${key} property` };
    }
    return { ok: true, present: true, value: record[key] };
  } catch (err) {
    return { ok: false, reason: extractSafeErrorMessage(err) };
  }
}

/**
 * Parses an HTTP `status` field from a PostgREST health-probe envelope.
 * Accepts omitted/`undefined`, integer HTTP statuses `100..599`, and clean
 * 3-digit ASCII strings; rejects `0`, `-0`, floats, out-of-range numbers,
 * control characters, lone UTF-16 surrogates, non-ASCII whitespace, and
 * non-number/non-string values.
 */
export function parseHealthEnvelopeStatus(
  raw: unknown
): ParsedHealthEnvelopeStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw > 599
    ) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      CTRL_OR_REPLACEMENT_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw) ||
      !HTTP_STATUS_STRING_RE.test(raw)
    ) {
      return { ok: false };
    }
    return { ok: true, status: Number(raw.trim()) };
  }
  return { ok: false };
}

function isHealthyHealthProbeStatus(status: number | undefined): boolean {
  return status === undefined || status === 200 || status === 206;
}

function isValidCategoryId(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_CATEGORY_ID_LENGTH
  ) {
    return false;
  }
  if (
    CTRL_OR_REPLACEMENT_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    value.trim() !== value
  ) {
    return false;
  }
  return true;
}

/**
 * Validates the `data` array returned by `.from('categories').select('id').limit(1)`:
 * must be an accessible dense array of length 0 or 1, and when length is 1,
 * index 0 must be an accessible plain object with a valid non-empty string `id`.
 */
export function isValidHealthCategoriesData(value: unknown): boolean {
  if (!safeIsArray(value)) {
    return false;
  }
  try {
    const len = value.length;
    if (
      typeof len !== 'number' ||
      Object.is(len, -0) ||
      (len !== 0 && len !== 1)
    ) {
      return false;
    }
    const ownKeys = Reflect.ownKeys(value);
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i];
      if (key === '__proto__') {
        return false;
      }
      if (typeof key === 'string' && ARRAY_INDEX_RE.test(key)) {
        const idx = Number(key);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) {
          return false;
        }
      }
    }
    if (len === 0) {
      return true;
    }
    const elemDesc = Object.getOwnPropertyDescriptor(value, '0');
    if (elemDesc === undefined) {
      return false;
    }
    const hasElemValue = Object.hasOwn(elemDesc, 'value');
    const hasElemGetter =
      Object.hasOwn(elemDesc, 'get') && typeof elemDesc.get === 'function';
    if (!hasElemValue && !hasElemGetter) {
      return false;
    }
    const row: unknown = value[0];
    if (!isAccessiblePlainRecord(row)) {
      return false;
    }
    const idProp = tryReadOwnProperty(row, 'id');
    if (!idProp.ok || !idProp.present) {
      return false;
    }
    return isValidCategoryId(idProp.value);
  } catch {
    return false;
  }
}

/**
 * Strictly validates the PostgREST read envelope returned by `probeDatabase`.
 * Fails closed on non-plain envelopes, revoked proxies, throwing getters on
 * `status`/`error`/`data`, any non-null own `error` (including falsy values
 * such as `''`, `0`, `false`, `NaN`, `undefined`), non-200/206 HTTP statuses,
 * missing or invalid `data` arrays, sparse holes, and malformed category rows.
 */
export function validateHealthProbeEnvelope(
  result: unknown
): HealthEnvelopeValidationResult {
  if (!isAccessiblePlainRecord(result)) {
    return {
      ok: false,
      reason: 'database probe returned malformed result',
    };
  }
  const statusProp = tryReadOwnProperty(result, 'status');
  if (!statusProp.ok) {
    return { ok: false, reason: statusProp.reason };
  }
  const errorProp = tryReadOwnProperty(result, 'error');
  if (!errorProp.ok) {
    return { ok: false, reason: errorProp.reason };
  }
  const dataProp = tryReadOwnProperty(result, 'data');
  if (!dataProp.ok) {
    return { ok: false, reason: dataProp.reason };
  }

  // Allow omitted own `error` only when own `data` and `status` are valid so
  // legacy mocks and Object.prototype.error pollution tests remain green;
  // reject any present own `error` that is not strictly `null` (including
  // falsy non-null values like '', 0, false, NaN, undefined).
  if (errorProp.present && errorProp.value !== null) {
    return {
      ok: false,
      reason: extractSafeErrorMessage(errorProp.value),
    };
  }

  const parsedStatus: ParsedHealthEnvelopeStatus = statusProp.present
    ? parseHealthEnvelopeStatus(statusProp.value)
    : { ok: true, status: undefined };
  if (!parsedStatus.ok) {
    return {
      ok: false,
      reason: 'database probe returned invalid HTTP status',
    };
  }
  if (!isHealthyHealthProbeStatus(parsedStatus.status)) {
    return {
      ok: false,
      reason: `database probe returned HTTP ${parsedStatus.status}`,
    };
  }

  if (!dataProp.present || !isValidHealthCategoriesData(dataProp.value)) {
    return {
      ok: false,
      reason: 'database probe returned invalid categories payload',
    };
  }

  return { ok: true };
}

function normalizeDeps(deps?: HealthCheckDeps): NormalizedHealthCheckDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const rawGetClient = safeDeps ? ownProp(safeDeps, 'getClient') : undefined;
  const rawTimeoutMs = safeDeps ? ownProp(safeDeps, 'timeoutMs') : undefined;
  return {
    getClient:
      typeof rawGetClient === 'function'
        ? (rawGetClient as () => unknown)
        : null,
    timeoutMs: normalizeTimeoutMs(rawTimeoutMs),
  };
}

async function probeDatabase(
  deps: NormalizedHealthCheckDeps
): Promise<CheckStatus> {
  const signal = AbortSignal.timeout(deps.timeoutMs);
  try {
    if (!deps.getClient) {
      const envCheck = validateDefaultSupabaseEnv();
      if (!envCheck.ok) {
        safeLogError(envCheck.reason, signal.aborted);
        return 'error';
      }
    }
    // The pages' own client and key: a disabled or rotated key fails here
    // exactly as it fails for every uncached page (DOS/Rate#814).
    const client = deps.getClient ? deps.getClient() : getRateClient();
    const fromFn = resolveObjectMethod(client, 'from');
    if (!fromFn) {
      safeLogError(
        'invalid database client: missing from method',
        signal.aborted
      );
      return 'error';
    }
    const fromResult = fromFn('categories');
    const selectFn = resolveObjectMethod(fromResult, 'select');
    if (!selectFn) {
      safeLogError(
        'invalid query builder: missing select method',
        signal.aborted
      );
      return 'error';
    }
    const selectResult = selectFn('id');
    const limitFn = resolveObjectMethod(selectResult, 'limit');
    if (!limitFn) {
      safeLogError(
        'invalid query builder: missing limit method',
        signal.aborted
      );
      return 'error';
    }
    const limitResult = limitFn(1);
    const abortSignalFn = resolveObjectMethod(limitResult, 'abortSignal');
    if (!abortSignalFn) {
      safeLogError(
        'invalid query builder: missing abortSignal method',
        signal.aborted
      );
      return 'error';
    }
    const result = await (abortSignalFn(signal) as PromiseLike<unknown>);
    const validation = validateHealthProbeEnvelope(result);
    if (!validation.ok) {
      // postgrest-js retries a network error until the abort, so keep the
      // cause next to the timeout flag.
      safeLogError(validation.reason, signal.aborted);
      return 'error';
    }
    return 'ok';
  } catch (err) {
    safeLogError(extractSafeErrorMessage(err), signal.aborted);
    return 'error';
  }
}

/**
 * Whether the app can read the database with its own client. Concurrent
 * callers share one probe, and a result is reused for DATABASE_CHECK_TTL_MS.
 */
export async function checkDatabase(
  now = Date.now(),
  deps?: HealthCheckDeps
): Promise<CheckStatus> {
  const safeNow =
    typeof now === 'number' &&
    Number.isFinite(now) &&
    !Object.is(now, -0) &&
    Number.isSafeInteger(now) &&
    now > 0
      ? now
      : Date.now();
  if (
    cached &&
    safeNow >= cached.at &&
    safeNow - cached.at < DATABASE_CHECK_TTL_MS
  ) {
    return cached.status;
  }
  if (!inFlight) {
    const generation = probeGeneration;
    const resolvedDeps = normalizeDeps(deps);
    inFlight = probeDatabase(resolvedDeps)
      .catch((): CheckStatus => 'error')
      .then((status) => {
        if (generation === probeGeneration) {
          cached = { status, at: safeNow };
        }
        return status;
      })
      .finally(() => {
        if (generation === probeGeneration) {
          inFlight = null;
        }
      });
  }
  return inFlight;
}

/** Tests only: forget the cached probe result. */
export function resetHealthCacheForTests(): void {
  cached = null;
  inFlight = null;
  probeGeneration += 1;
}
