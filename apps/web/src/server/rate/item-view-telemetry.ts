import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';
import { metric } from '@vercel/functions';
import { NextResponse } from 'next/server';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain';
import {
  BoundedSlidingWindowRateLimiter,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from './api-handler';
import {
  classifyAgentClientGroup,
  extractRequestUserAgent,
  type MetricEmitterFn,
} from './agent-telemetry';
import { getPlacePhotosAdminClient } from './place-photos';
import { isSameOriginRequest } from './request-auth';
import {
  appendItem,
  hasUnsafeOwnKey,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  setSafeOwnProperty,
} from '@/lib/client-guards';

export const ITEM_VIEW_CALLS_METRIC = 'rate.item_view.calls';
export const ITEM_VIEW_DURATION_METRIC = 'rate.item_view.duration_ms';

export const ITEM_VIEW_OUTCOMES = [
  'recorded',
  'duplicate',
  'bot',
  'rate_limited',
  'rejected',
  'unavailable',
  'error',
] as const;

export type ItemViewTelemetryOutcome = (typeof ITEM_VIEW_OUTCOMES)[number];

export const MAX_ITEM_VIEW_BODY_BYTES = 1_024;
export const ITEM_VIEW_RATE_LIMIT_WINDOW_MS = 60_000;
export const ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS = 20;
export const ITEM_VIEW_RATE_LIMIT_MAX_BUCKETS = 5_000;
export const ITEM_VIEW_DEDUP_WINDOW_MS = 15 * 60_000;
export const ITEM_VIEW_DEDUP_MAX_ENTRIES = 10_000;
export const ITEM_VIEW_VERIFIED_ITEM_CACHE_MAX_ENTRIES = 4_000;
export const ITEM_VIEW_VERIFIED_ITEM_POSITIVE_TTL_MS = 5 * 60_000;
export const ITEM_VIEW_VERIFIED_ITEM_NEGATIVE_TTL_MS = 60_000;
export const ITEM_VIEW_CATEGORIES_CACHE_TTL_MS = 10 * 60_000;
export const ITEM_VIEW_MAX_COALESCER_KEYS = 1_024;
export const ITEM_VIEW_MAX_RPC_DELTA = 50;
export const ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN = 600;
export const ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN = 120;
export const ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN = 60;
export const ITEM_VIEW_GLOBAL_DAILY_LIMIT = 200_000;
export const ITEM_VIEW_GLOBAL_DAILY_WINDOW_MS = 86_400_000;

const ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS =
  ITEM_VIEW_RATE_LIMIT_WINDOW_MS / 1_000;
const ITEM_VIEW_GLOBAL_DAILY_WINDOW_SECONDS =
  ITEM_VIEW_GLOBAL_DAILY_WINDOW_MS / 1_000;

const MAX_HEADER_VALUE_LENGTH = 2_048;
const MAX_URL_LENGTH = 8_192;
const MAX_PROTO_DEPTH = 16;
const MAX_PAYLOAD_KEYS = 8;
const MAX_DURATION_MS = 300_000;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_ZEROS_HEX_RE = /^0+$/;
const JSON_CONTENT_TYPE_RE = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const EXTRA_BOT_OR_PROBE_UA_RE =
  /lighthouse|chrome-lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|upptime|statuscake|datadog|newrelic|vercel-screenshot|headless|selenium|webdriver|cypress|jsdom|happy-dom|prerender/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
]);

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

const ALLOWED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'itemId',
  'categorySlug',
]);

const ITEM_VIEW_OUTCOME_SET: ReadonlySet<string> = new Set(ITEM_VIEW_OUTCOMES);

const BASE_NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  Vary: 'Origin, Sec-Fetch-Site',
  'X-Content-Type-Options': 'nosniff',
});

const OPTIONS_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'no-store',
    Vary: 'Origin, Sec-Fetch-Site',
    Allow: 'POST, OPTIONS',
    'X-Content-Type-Options': 'nosniff',
  });

export interface ItemViewRateSchemaClient {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string
      ) => {
        eq: (
          column2: string,
          value2: string
        ) => {
          maybeSingle: () => PromiseLike<{
            data: unknown;
            error: { message?: string; code?: string } | null;
            status?: number | string | null;
          }>;
        };
        maybeSingle?: () => PromiseLike<{
          data: unknown;
          error: { message?: string; code?: string } | null;
          status?: number | string | null;
        }>;
      };
    } & PromiseLike<{
      data: unknown;
      error: { message?: string; code?: string } | null;
      status?: number | string | null;
    }>;
  };
  rpc: (
    fn: string,
    args: {
      p_item_id: string;
      p_category_slug: string;
      p_delta: number;
    }
  ) => PromiseLike<{
    data?: unknown;
    error: { message?: string; code?: string } | null;
    status?: number | string | null;
  }>;
}

export interface ItemViewPublicRateLimitsTableClient {
  update: (values: {
    hits: number;
    expires_at: string;
    blocked_until: null;
  }) => {
    eq: (
      column: 'key',
      value: string
    ) => {
      lte?: (
        column2: 'expires_at',
        maxIso: string
      ) => PromiseLike<{
        error: { message?: string; code?: string } | null;
        status?: number | string | null;
      }>;
    } & PromiseLike<{
      error: { message?: string; code?: string } | null;
      status?: number | string | null;
    }>;
  };
}

export interface ItemViewAdminClient {
  schema: (name: 'rate') => ItemViewRateSchemaClient;
  rpc?: (
    fn: 'consume_api_rate_limit',
    args: {
      p_key: string;
      p_ttl_ms: number;
      p_limit: number;
      p_block_duration_ms?: number;
    }
  ) => PromiseLike<{
    data: unknown;
    error: { message?: string; code?: string } | null;
    status?: number | string | null;
  }>;
  from?: (table: 'api_rate_limits') => ItemViewPublicRateLimitsTableClient;
}

export interface AtomicRateLimitConsumeResult {
  readonly totalHits: number;
  readonly timeToExpireSec: number;
  readonly isBlocked: boolean;
  readonly timeToBlockExpireSec: number;
}

export type AtomicDedupAcquireResult =
  | { readonly kind: 'acquired'; readonly timeToExpireSec: number }
  | { readonly kind: 'duplicate'; readonly timeToExpireSec: number }
  | { readonly kind: 'unavailable' };

export interface ItemViewAtomicQuotaStore {
  consumeLimit: (
    key: string,
    ttlMs: number,
    limit: number
  ) => Promise<AtomicRateLimitConsumeResult | null>;
  acquireDedup: (
    key: string,
    ttlMs: number
  ) => Promise<AtomicDedupAcquireResult>;
  releaseDedup: (key: string, maxExpiresAtIso: string) => Promise<void>;
}

export interface ItemViewQuotaCheckResult extends RateLimitCheckResult {
  readonly windowSeconds?: number;
  readonly quotaStoreUnavailable?: boolean;
}

export interface ItemViewTelemetryDeps {
  readonly now?: () => number;
  readonly getAdminClient?: () => ItemViewAdminClient | null;
  readonly rateLimiter?: BoundedSlidingWindowRateLimiter;
  readonly deploymentLimiter?: BoundedSlidingWindowRateLimiter;
  readonly sharedQuotaStore?: ItemViewAtomicQuotaStore | null;
  readonly deduplicator?: BoundedItemViewDeduplicator;
  readonly verificationCache?: ItemCategoryVerificationCache;
  readonly coalescer?: ItemViewWriteCoalescer;
  readonly hashSalt?: Buffer;
  readonly emitMetric?: MetricEmitterFn;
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

const POSTGREST_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;

type SafeOwnEnvelopePropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function isReadableOwnDescriptor(
  desc: PropertyDescriptor
):
  | { readonly readable: true; readonly isData: boolean }
  | { readonly readable: false } {
  const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
  if (hasValue) {
    return { readable: true, isData: true };
  }
  const hasGetter =
    Object.prototype.hasOwnProperty.call(desc, 'get') &&
    typeof desc.get === 'function';
  if (hasGetter) {
    return { readable: true, isData: false };
  }
  return { readable: false };
}

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return !hasUnsafeOwnKey(value, UNSAFE_KEYS);
}

function safeIsReadablePlainRecordWithProps(
  value: unknown
): value is Record<string, unknown> {
  if (!safeIsAccessiblePlainRecord(value)) {
    return false;
  }
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) {
        return false;
      }
      const check = isReadableOwnDescriptor(desc);
      if (!check.readable) {
        return false;
      }
      if (!check.isData) {
        Reflect.get(value, key, value);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function safeIsAccessibleArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) {
    return false;
  }
  try {
    if (hasUnsafeOwnKey(value, UNSAFE_KEYS)) {
      return false;
    }
    const len = value.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function safeReadDensePlainRecordArray(
  value: unknown
): readonly Record<string, unknown>[] | null {
  if (!safeIsAccessibleArray(value)) {
    return null;
  }
  try {
    const len = value.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
      return null;
    }
    const snapshot: Record<string, unknown>[] = [];
    for (let i = 0; i < len; i += 1) {
      const key = String(i);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) {
        return null;
      }
      const check = isReadableOwnDescriptor(desc);
      if (!check.readable) {
        return null;
      }
      const entry = check.isData ? desc.value : value[i];
      if (!safeIsReadablePlainRecordWithProps(entry)) {
        return null;
      }
      appendItem(snapshot, entry);
    }
    return snapshot;
  } catch {
    return null;
  }
}

function safeReadOwnEnvelopeProp(
  obj: Record<string, unknown>,
  key: string
): SafeOwnEnvelopePropRead {
  if (isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const check = isReadableOwnDescriptor(desc);
    if (!check.readable) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: check.isData ? desc.value : obj[key],
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Parses an optional PostgREST envelope HTTP status.
 * Preserves compatibility when `status` is omitted (`undefined`) in mocks while
 * rejecting `-0`, non-finite / non-integer / out-of-range numbers, `null`, and
 * malformed strings. Returns `{ ok: true, status: 0 }` for transport-failure
 * `0` / `'0'` so callers fail closed on `status === 0`.
 *
 * @internal Exported for unit tests.
 */
export function parsePostgrestEnvelopeStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      CONTROL_CHAR_RE.test(raw) ||
      hasLoneSurrogate(raw)
    ) {
      return { ok: false, status: null };
    }
    const trimmed = raw.trim();
    if (!POSTGREST_STATUS_STR_RE.test(trimmed)) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(trimmed) };
  }
  return { ok: false, status: null };
}

export type TelemetryPostgrestEnvelopeValidation<T> =
  | {
      readonly ok: true;
      readonly data: T;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly status: number | null;
      readonly reason: string;
    };

/**
 * Self-contained PostgREST envelope validator for item-view telemetry reads
 * and RPCs. Fails closed on non-plain/unreadable/revoked envelopes, own
 * `__proto__` keys, write-only accessors, throwing getters, empty envelopes
 * missing both `data` and `error`, invalid/non-2xx/0/205/429/5xx HTTP statuses,
 * non-null `error`, HTTP `204` on data-returning queries, sparse/malformed
 * array rows, and unexpected `data` shapes.
 *
 * @internal Exported for unit tests.
 */
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'nullable-object' }
): TelemetryPostgrestEnvelopeValidation<Record<string, unknown> | null>;
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'array' }
): TelemetryPostgrestEnvelopeValidation<readonly Record<string, unknown>[]>;
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'object' }
): TelemetryPostgrestEnvelopeValidation<Record<string, unknown>>;
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'void' }
): TelemetryPostgrestEnvelopeValidation<unknown>;
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: {
    readonly expectData: 'nullable-object' | 'array' | 'object' | 'void';
  }
): TelemetryPostgrestEnvelopeValidation<unknown>;
export function validateTelemetryPostgrestEnvelope(
  raw: unknown,
  options: {
    readonly expectData: 'nullable-object' | 'array' | 'object' | 'void';
  }
): TelemetryPostgrestEnvelopeValidation<unknown> {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, status: null, reason: 'malformed_envelope' };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return { ok: false, status: null, reason: 'unreadable_envelope' };
  }

  if (!dataProp.present && !errorProp.present) {
    return { ok: false, status: null, reason: 'empty_envelope' };
  }

  const parsedStatus = parsePostgrestEnvelopeStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, status: null, reason: 'invalid_status' };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;

  if (status !== null) {
    if (status === 0 || status < 200 || status >= 300) {
      return { ok: false, status, reason: 'non_2xx_status' };
    }
    if (status === 205) {
      return { ok: false, status: 205, reason: 'unexpected_205' };
    }
    if (status === 204 && options.expectData !== 'void') {
      return { ok: false, status: 204, reason: 'unexpected_204' };
    }
  }

  if (rawError !== null && rawError !== undefined) {
    return { ok: false, status, reason: 'postgrest_error' };
  }

  if (options.expectData === 'void') {
    if (
      dataProp.present &&
      dataProp.value !== null &&
      dataProp.value !== undefined
    ) {
      if (safeIsArray(dataProp.value)) {
        const denseRows = safeReadDensePlainRecordArray(dataProp.value);
        if (denseRows === null) {
          return { ok: false, status, reason: 'invalid_data_shape' };
        }
        return { ok: true, data: denseRows, status };
      }
      if (!safeIsReadablePlainRecordWithProps(dataProp.value)) {
        return { ok: false, status, reason: 'invalid_data_shape' };
      }
      return { ok: true, data: dataProp.value, status };
    }
    return {
      ok: true,
      data: dataProp.present ? dataProp.value : null,
      status,
    };
  }

  if (!dataProp.present) {
    return { ok: false, status, reason: 'missing_data' };
  }

  const rawData = dataProp.value;
  if (options.expectData === 'nullable-object') {
    if (rawData === null) {
      return { ok: true, data: null, status };
    }
    if (!safeIsReadablePlainRecordWithProps(rawData)) {
      return { ok: false, status, reason: 'invalid_data_shape' };
    }
    return { ok: true, data: rawData, status };
  }

  if (options.expectData === 'array') {
    const denseRows = safeReadDensePlainRecordArray(rawData);
    if (denseRows === null) {
      return { ok: false, status, reason: 'invalid_data_shape' };
    }
    return { ok: true, data: denseRows, status };
  }

  if (options.expectData === 'object') {
    if (!safeIsReadablePlainRecordWithProps(rawData)) {
      return { ok: false, status, reason: 'invalid_data_shape' };
    }
    return { ok: true, data: rawData, status };
  }

  return { ok: false, status, reason: 'invalid_expectation' };
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  const prop = safeReadOwnEnvelopeProp(obj, key);
  return prop.ok && prop.present ? prop.value : undefined;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (!isObjectLike(obj) || isUnsafeKey(propName)) {
    return undefined;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, propName);
      if (desc) {
        if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
          return desc.value;
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'get') &&
          typeof desc.get === 'function'
        ) {
          return Reflect.get(obj, propName, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (!isObjectLike(obj) || isUnsafeKey(methodName)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, methodName);
      if (desc) {
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          const fn = obj[methodName];
          return typeof fn === 'function' ? (fn.bind(obj) as T) : null;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return null;
  }
  return null;
}

function safeRequestHeaders(request: unknown): Headers | null {
  const headers = resolveObjectProp(request, 'headers');
  if (!isObjectLike(headers)) return null;
  const getFn = resolveObjectMethod<(name: string) => unknown>(headers, 'get');
  if (!getFn) return null;
  return headers as unknown as Headers;
}

type SafeHeaderRead =
  | { readonly state: 'unreadable' }
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'ok'; readonly value: string };

function readHeaderState(request: unknown, name: string): SafeHeaderRead {
  const headers = resolveObjectProp(request, 'headers');
  const getFn = resolveObjectMethod<(headerName: string) => unknown>(
    headers,
    'get'
  );
  if (!getFn) return { state: 'unreadable' };
  try {
    const raw = getFn(name);
    if (raw === null || raw === undefined) {
      return { state: 'absent' };
    }
    if (typeof raw !== 'string') {
      return { state: 'invalid' };
    }
    if (
      raw.length > MAX_HEADER_VALUE_LENGTH ||
      CONTROL_CHAR_RE.test(raw) ||
      hasLoneSurrogate(raw)
    ) {
      return { state: 'invalid' };
    }
    return { state: 'ok', value: raw };
  } catch {
    return { state: 'invalid' };
  }
}

function readSafeHeader(request: unknown, name: string): string | null {
  const result = readHeaderState(request, name);
  return result.state === 'ok' ? result.value : null;
}

function buildResponseHeaders(
  rateLimitCheck?: RateLimitCheckResult | null,
  extra?: Readonly<Record<string, string>>
): Record<string, string> {
  const headers: Record<string, string> = {
    ...BASE_NO_STORE_HEADERS,
  };
  if (rateLimitCheck) {
    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    for (const [k, v] of Object.entries(rlHeaders)) {
      setSafeOwnProperty(headers, k, v);
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      setSafeOwnProperty(headers, k, v);
    }
  }
  return headers;
}

function buildTelemetryErrorResponse(
  status: number,
  code: string,
  error: string,
  headers: Readonly<Record<string, string>> = BASE_NO_STORE_HEADERS
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error,
      code,
    },
    {
      status,
      headers: { ...BASE_NO_STORE_HEADERS, ...headers },
    }
  );
}

/**
 * Ephemeral in-memory cooldown deduplicator keyed by `<saltedIpHash>:<itemId>`.
 * Synchronously claims a slot before async DB verification so concurrent duplicate
 * beacons from the same client cannot race past the check, while allowing transient
 * DB errors or rejected payloads to release their claim token cleanly.
 */
export class BoundedItemViewDeduplicator {
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<
    string,
    { expiresAt: number; token: number }
  >();
  private nextToken = 0;

  constructor(options?: { windowMs?: number; maxEntries?: number }) {
    this.windowMs =
      typeof options?.windowMs === 'number' &&
      Number.isFinite(options.windowMs) &&
      options.windowMs > 0
        ? Math.trunc(options.windowMs)
        : ITEM_VIEW_DEDUP_WINDOW_MS;
    this.maxEntries =
      typeof options?.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.trunc(options.maxEntries)
        : ITEM_VIEW_DEDUP_MAX_ENTRIES;
  }

  tryAcquire(
    key: string,
    nowMs = Date.now()
  ): { acquired: true; token: number } | { acquired: false } {
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > nowMs) {
      return { acquired: false };
    }
    if (existing) {
      this.entries.delete(key);
    }
    if (this.entries.size >= this.maxEntries) {
      this.evictExpiredOrOldest(nowMs);
    }
    this.nextToken =
      this.nextToken >= Number.MAX_SAFE_INTEGER - 1 ? 1 : this.nextToken + 1;
    const token = this.nextToken;
    this.entries.set(key, {
      expiresAt: nowMs + this.windowMs,
      token,
    });
    return { acquired: true, token };
  }

  release(key: string, token: number): void {
    const existing = this.entries.get(key);
    if (existing && existing.token === token) {
      this.entries.delete(key);
    }
  }

  syncExpiry(key: string, token: number, expiresAtMs: number): void {
    const existing = this.entries.get(key);
    if (!existing || existing.token !== token) {
      return;
    }
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
      this.entries.delete(key);
      return;
    }
    this.entries.set(key, {
      expiresAt: Math.trunc(expiresAtMs),
      token,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private evictExpiredOrOldest(nowMs: number): void {
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= nowMs) {
        this.entries.delete(k);
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }
}

type CachedItemVerificationEntry =
  | {
      readonly status: 'valid';
      readonly categorySlug: CanonicalCategorySlug;
      readonly expiresAt: number;
    }
  | {
      readonly status: 'not_found';
      readonly expiresAt: number;
    };

export type ItemVerificationResult =
  | { readonly kind: 'ok'; readonly categorySlug: CanonicalCategorySlug }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'category_mismatch' }
  | { readonly kind: 'db_error' };

function extractCanonicalCategorySlugFromRecord(
  raw: unknown
): CanonicalCategorySlug | null {
  if (!safeIsAccessiblePlainRecord(raw)) return null;
  const slugProp = safeReadOwnEnvelopeProp(raw, 'category_slug');
  if (!slugProp.ok || !slugProp.present || typeof slugProp.value !== 'string') {
    return null;
  }
  const normalized = slugProp.value.trim().toLowerCase();
  return isCanonicalCategorySlug(normalized) ? normalized : null;
}

/**
 * Bounded positive/negative cache verifying that `itemId` exists in `rate.items`
 * with `status = 'published'` and belongs to `categorySlug`. Prevents unvalidated
 * UUIDs or mismatched category slugs from polluting `rate.category_view_daily`.
 */
export class ItemCategoryVerificationCache {
  private readonly maxEntries: number;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly categoriesTtlMs: number;
  private readonly items = new Map<string, CachedItemVerificationEntry>();
  private categorySlugById = new Map<string, CanonicalCategorySlug>();
  private categoriesExpiresAt = 0;

  constructor(options?: {
    maxEntries?: number;
    positiveTtlMs?: number;
    negativeTtlMs?: number;
    categoriesTtlMs?: number;
  }) {
    this.maxEntries =
      typeof options?.maxEntries === 'number' && options.maxEntries > 0
        ? Math.trunc(options.maxEntries)
        : ITEM_VIEW_VERIFIED_ITEM_CACHE_MAX_ENTRIES;
    this.positiveTtlMs =
      typeof options?.positiveTtlMs === 'number' && options.positiveTtlMs > 0
        ? Math.trunc(options.positiveTtlMs)
        : ITEM_VIEW_VERIFIED_ITEM_POSITIVE_TTL_MS;
    this.negativeTtlMs =
      typeof options?.negativeTtlMs === 'number' && options.negativeTtlMs > 0
        ? Math.trunc(options.negativeTtlMs)
        : ITEM_VIEW_VERIFIED_ITEM_NEGATIVE_TTL_MS;
    this.categoriesTtlMs =
      typeof options?.categoriesTtlMs === 'number' &&
      options.categoriesTtlMs > 0
        ? Math.trunc(options.categoriesTtlMs)
        : ITEM_VIEW_CATEGORIES_CACHE_TTL_MS;
  }

  clear(): void {
    this.items.clear();
    this.categorySlugById = new Map();
    this.categoriesExpiresAt = 0;
  }

  async verify(
    rateSchema: ItemViewRateSchemaClient,
    itemId: string,
    expectedCategorySlug: CanonicalCategorySlug,
    nowMs = Date.now()
  ): Promise<ItemVerificationResult> {
    const cached = this.items.get(itemId);
    if (cached && cached.expiresAt > nowMs) {
      if (cached.status === 'not_found') {
        return { kind: 'not_found' };
      }
      return cached.categorySlug === expectedCategorySlug
        ? { kind: 'ok', categorySlug: cached.categorySlug }
        : { kind: 'category_mismatch' };
    }
    if (cached) {
      this.items.delete(itemId);
    }

    let itemRow: Record<string, unknown> | null;
    try {
      const res = await rateSchema
        .from('items')
        .select('id, category_id, metadata, specifications')
        .eq('id', itemId)
        .eq('status', 'published')
        .maybeSingle();
      const validated = validateTelemetryPostgrestEnvelope(res, {
        expectData: 'nullable-object',
      });
      if (!validated.ok) {
        return { kind: 'db_error' };
      }
      itemRow = validated.data;
    } catch {
      return { kind: 'db_error' };
    }

    if (itemRow === null) {
      this.setEntry(
        itemId,
        { status: 'not_found', expiresAt: nowMs + this.negativeTtlMs },
        nowMs
      );
      return { kind: 'not_found' };
    }

    const expectedItemId = itemId.trim().toLowerCase();
    const rowIdProp = safeReadOwnEnvelopeProp(itemRow, 'id');
    if (
      !rowIdProp.ok ||
      !rowIdProp.present ||
      typeof rowIdProp.value !== 'string' ||
      CONTROL_CHAR_RE.test(rowIdProp.value) ||
      hasLoneSurrogate(rowIdProp.value) ||
      rowIdProp.value.trim().toLowerCase() !== expectedItemId
    ) {
      return { kind: 'db_error' };
    }

    const categoryIdProp = safeReadOwnEnvelopeProp(itemRow, 'category_id');
    if (!categoryIdProp.ok) {
      return { kind: 'db_error' };
    }
    const rawCategoryId = categoryIdProp.present
      ? categoryIdProp.value
      : undefined;
    const categoryId =
      typeof rawCategoryId === 'string' && rawCategoryId.trim().length > 0
        ? rawCategoryId.trim().toLowerCase()
        : null;

    let resolvedCategorySlug: CanonicalCategorySlug | null = null;
    if (categoryId) {
      const lookup = await this.resolveCategorySlugById(
        rateSchema,
        categoryId,
        nowMs
      );
      if (lookup === 'db_error') {
        return { kind: 'db_error' };
      }
      resolvedCategorySlug = lookup;
    }
    if (!resolvedCategorySlug) {
      const metadataProp = safeReadOwnEnvelopeProp(itemRow, 'metadata');
      const specsProp = safeReadOwnEnvelopeProp(itemRow, 'specifications');
      if (!metadataProp.ok || !specsProp.ok) {
        return { kind: 'db_error' };
      }
      resolvedCategorySlug =
        extractCanonicalCategorySlugFromRecord(
          metadataProp.present ? metadataProp.value : undefined
        ) ??
        extractCanonicalCategorySlugFromRecord(
          specsProp.present ? specsProp.value : undefined
        );
    }

    if (!resolvedCategorySlug) {
      this.setEntry(
        itemId,
        { status: 'not_found', expiresAt: nowMs + this.negativeTtlMs },
        nowMs
      );
      return { kind: 'not_found' };
    }

    this.setEntry(
      itemId,
      {
        status: 'valid',
        categorySlug: resolvedCategorySlug,
        expiresAt: nowMs + this.positiveTtlMs,
      },
      nowMs
    );

    return resolvedCategorySlug === expectedCategorySlug
      ? { kind: 'ok', categorySlug: resolvedCategorySlug }
      : { kind: 'category_mismatch' };
  }

  private async resolveCategorySlugById(
    rateSchema: ItemViewRateSchemaClient,
    categoryId: string,
    nowMs: number
  ): Promise<CanonicalCategorySlug | null | 'db_error'> {
    if (this.categoriesExpiresAt > nowMs && this.categorySlugById.size > 0) {
      const hit = this.categorySlugById.get(categoryId);
      if (hit) return hit;
    }
    const refreshed = await this.refreshCategories(rateSchema, nowMs);
    if (!refreshed) {
      return 'db_error';
    }
    return this.categorySlugById.get(categoryId) ?? null;
  }

  private async refreshCategories(
    rateSchema: ItemViewRateSchemaClient,
    nowMs: number
  ): Promise<boolean> {
    try {
      const res = await rateSchema.from('categories').select('id, slug');
      const validated = validateTelemetryPostgrestEnvelope(res, {
        expectData: 'array',
      });
      if (!validated.ok) {
        return false;
      }
      const nextMap = new Map<string, CanonicalCategorySlug>();
      for (let i = 0; i < validated.data.length; i += 1) {
        const row = validated.data[i];
        if (!safeIsAccessiblePlainRecord(row)) {
          return false;
        }
        const idProp = safeReadOwnEnvelopeProp(row, 'id');
        const slugProp = safeReadOwnEnvelopeProp(row, 'slug');
        if (!idProp.ok || !slugProp.ok) {
          return false;
        }
        if (
          typeof idProp.value !== 'string' ||
          typeof slugProp.value !== 'string'
        ) {
          continue;
        }
        const cleanId = idProp.value.trim().toLowerCase();
        const cleanSlug = slugProp.value.trim().toLowerCase();
        if (cleanId && isCanonicalCategorySlug(cleanSlug)) {
          nextMap.set(cleanId, cleanSlug);
        }
      }
      this.categorySlugById = nextMap;
      this.categoriesExpiresAt = nowMs + this.categoriesTtlMs;
      return true;
    } catch {
      return false;
    }
  }

  private setEntry(
    key: string,
    entry: CachedItemVerificationEntry,
    nowMs: number
  ): void {
    if (this.items.has(key)) {
      this.items.delete(key);
    } else if (this.items.size >= this.maxEntries) {
      for (const [k, v] of this.items) {
        if (v.expiresAt <= nowMs) {
          this.items.delete(k);
        }
      }
      while (this.items.size >= this.maxEntries) {
        const oldestKey = this.items.keys().next().value;
        if (oldestKey === undefined) break;
        this.items.delete(oldestKey);
      }
    }
    this.items.set(key, entry);
  }
}

interface QueuedFlushState {
  readonly itemId: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly queuedWaiters: Array<(ok: boolean) => void>;
}

/**
 * Coalesces concurrent accepted views of the same `(itemId, categorySlug)` into
 * batched `rate.record_item_view(..., p_delta)` writes (up to 50 per RPC call)
 * while guaranteeing every request awaits its persisted flush before the serverless
 * invocation returns. Single views flush immediately with zero timer delay.
 */
export class ItemViewWriteCoalescer {
  private readonly maxKeys: number;
  private readonly activeFlushes = new Map<string, QueuedFlushState>();

  constructor(options?: { maxKeys?: number }) {
    this.maxKeys =
      typeof options?.maxKeys === 'number' && options.maxKeys > 0
        ? Math.trunc(options.maxKeys)
        : ITEM_VIEW_MAX_COALESCER_KEYS;
  }

  async record(
    rateSchema: ItemViewRateSchemaClient,
    itemId: string,
    categorySlug: CanonicalCategorySlug
  ): Promise<boolean> {
    const key = `${itemId}:${categorySlug}`;
    const existing = this.activeFlushes.get(key);
    if (existing) {
      return new Promise<boolean>((resolve) => {
        existing.queuedWaiters.push(resolve);
      });
    }

    if (this.activeFlushes.size >= this.maxKeys) {
      return executeRecordItemViewRpc(rateSchema, itemId, categorySlug, 1);
    }

    return new Promise<boolean>((resolve) => {
      const state: QueuedFlushState = {
        itemId,
        categorySlug,
        queuedWaiters: [resolve],
      };
      this.activeFlushes.set(key, state);
      void this.drainKey(rateSchema, key, state);
    });
  }

  private async drainKey(
    rateSchema: ItemViewRateSchemaClient,
    key: string,
    state: QueuedFlushState
  ): Promise<void> {
    try {
      while (state.queuedWaiters.length > 0) {
        const batch = state.queuedWaiters.splice(0, ITEM_VIEW_MAX_RPC_DELTA);
        const delta = batch.length;
        const ok = await executeRecordItemViewRpc(
          rateSchema,
          state.itemId,
          state.categorySlug,
          delta
        );
        for (let i = 0; i < batch.length; i += 1) {
          const waiter = batch[i];
          if (waiter) waiter(ok);
        }
      }
    } finally {
      if (this.activeFlushes.get(key) === state) {
        this.activeFlushes.delete(key);
      }
    }
  }
}

async function executeRecordItemViewRpc(
  rateSchema: ItemViewRateSchemaClient,
  itemId: string,
  categorySlug: CanonicalCategorySlug,
  delta: number
): Promise<boolean> {
  const clampedDelta = Math.min(
    ITEM_VIEW_MAX_RPC_DELTA,
    Math.max(1, Math.trunc(delta))
  );
  try {
    const res = await rateSchema.rpc('record_item_view', {
      p_item_id: itemId,
      p_category_slug: categorySlug,
      p_delta: clampedDelta,
    });
    const validated = validateTelemetryPostgrestEnvelope(res, {
      expectData: 'void',
    });
    return validated.ok;
  } catch {
    return false;
  }
}

const DEFAULT_HASH_SALT = randomBytes(32);

function createDefaultRateLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
    maxRequests: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    maxBuckets: ITEM_VIEW_RATE_LIMIT_MAX_BUCKETS,
  });
}

function createDefaultDeploymentLimiter(
  maxRequests: number
): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
    maxRequests,
    maxBuckets: 4,
  });
}

let defaultRateLimiter = createDefaultRateLimiter();
let defaultDeploymentLimiter = createDefaultDeploymentLimiter(
  ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN
);
let defaultDegradedDeploymentLimiter = createDefaultDeploymentLimiter(
  ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN
);

const MAX_RATE_LIMIT_KEY_LENGTH = 512;
const MIN_ATOMIC_TTL_MS = 100;
const MAX_ATOMIC_TTL_MS = 86_400_000;
const MAX_ATOMIC_LIMIT = 1_000_000;
const EXPIRED_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

function isAtomicQuotaStore(
  candidate: unknown
): candidate is ItemViewAtomicQuotaStore {
  if (!isObjectLike(candidate)) return false;
  return (
    typeof resolveObjectMethod(candidate, 'consumeLimit') === 'function' &&
    typeof resolveObjectMethod(candidate, 'acquireDedup') === 'function' &&
    typeof resolveObjectMethod(candidate, 'releaseDedup') === 'function'
  );
}

function parseNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return !Object.is(value, -0) && Number.isSafeInteger(value) && value >= 0
      ? value
      : null;
  }
  if (typeof value === 'string' && ARRAY_INDEX_RE.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Parses and validates the payload returned by `public.consume_api_rate_limit`.
 * Rejects non-plain objects, own `__proto__` properties, write-only accessors,
 * throwing getters, `-0`, and out-of-range or missing counter fields.
 *
 * @internal Exported for unit tests.
 */
export function parseAtomicRateLimitPayload(
  raw: unknown,
  limit: number
): AtomicRateLimitConsumeResult | null {
  if (!safeIsAccessiblePlainRecord(raw)) return null;
  const totalHitsProp = safeReadOwnEnvelopeProp(raw, 'totalHits');
  const timeToExpireProp = safeReadOwnEnvelopeProp(raw, 'timeToExpire');
  const timeToBlockExpireProp = safeReadOwnEnvelopeProp(
    raw,
    'timeToBlockExpire'
  );
  const blockedProp = safeReadOwnEnvelopeProp(raw, 'isBlocked');
  if (
    !totalHitsProp.ok ||
    !totalHitsProp.present ||
    !timeToExpireProp.ok ||
    !timeToExpireProp.present ||
    !timeToBlockExpireProp.ok ||
    !timeToBlockExpireProp.present ||
    !blockedProp.ok ||
    !blockedProp.present
  ) {
    return null;
  }
  const totalHits = parseNonNegativeSafeInt(totalHitsProp.value);
  const timeToExpire = parseNonNegativeSafeInt(timeToExpireProp.value);
  const timeToBlockExpire = parseNonNegativeSafeInt(
    timeToBlockExpireProp.value
  );
  const rawBlocked = blockedProp.value;
  if (
    totalHits === null ||
    totalHits < 1 ||
    timeToExpire === null ||
    timeToBlockExpire === null ||
    typeof rawBlocked !== 'boolean'
  ) {
    return null;
  }
  const timeToExpireSec = Math.max(1, timeToExpire);
  const isBlocked = rawBlocked || totalHits > limit;
  const timeToBlockExpireSec = isBlocked
    ? Math.max(1, timeToBlockExpire || timeToExpireSec)
    : 0;
  return {
    totalHits,
    timeToExpireSec,
    isBlocked,
    timeToBlockExpireSec,
  };
}

/**
 * Creates a cross-instance, cross-region atomic quota and deduplication store
 * backed by PostgreSQL `public.consume_api_rate_limit` (`SELECT ... FOR UPDATE`
 * row serialization on `public.api_rate_limits`). Contains zero read-modify-write
 * client fallbacks.
 */
export function createPostgresAtomicQuotaStore(
  adminClient: ItemViewAdminClient | null | undefined
): ItemViewAtomicQuotaStore | null {
  if (!adminClient || !isObjectLike(adminClient)) {
    return null;
  }
  const rpcFn = resolveObjectMethod<NonNullable<ItemViewAdminClient['rpc']>>(
    adminClient,
    'rpc'
  );
  const fromFn = resolveObjectMethod<NonNullable<ItemViewAdminClient['from']>>(
    adminClient,
    'from'
  );
  if (!rpcFn || !fromFn) {
    return null;
  }

  const consumeLimit = async (
    key: string,
    ttlMs: number,
    limit: number
  ): Promise<AtomicRateLimitConsumeResult | null> => {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > MAX_RATE_LIMIT_KEY_LENGTH ||
      CONTROL_CHAR_RE.test(key) ||
      hasLoneSurrogate(key)
    ) {
      return null;
    }
    const cleanTtlMs = Math.trunc(ttlMs);
    const cleanLimit = Math.trunc(limit);
    if (
      !Number.isSafeInteger(cleanTtlMs) ||
      cleanTtlMs < MIN_ATOMIC_TTL_MS ||
      cleanTtlMs > MAX_ATOMIC_TTL_MS ||
      !Number.isSafeInteger(cleanLimit) ||
      cleanLimit < 1 ||
      cleanLimit > MAX_ATOMIC_LIMIT
    ) {
      return null;
    }
    try {
      const res = await rpcFn('consume_api_rate_limit', {
        p_key: key,
        p_ttl_ms: cleanTtlMs,
        p_limit: cleanLimit,
        p_block_duration_ms: 0,
      });
      const validated = validateTelemetryPostgrestEnvelope(res, {
        expectData: 'object',
      });
      if (!validated.ok) {
        return null;
      }
      return parseAtomicRateLimitPayload(validated.data, cleanLimit);
    } catch {
      return null;
    }
  };

  const acquireDedup = async (
    key: string,
    ttlMs: number
  ): Promise<AtomicDedupAcquireResult> => {
    const res = await consumeLimit(key, ttlMs, 1);
    if (!res) {
      return { kind: 'unavailable' };
    }
    if (!res.isBlocked && res.totalHits === 1) {
      return { kind: 'acquired', timeToExpireSec: res.timeToExpireSec };
    }
    return { kind: 'duplicate', timeToExpireSec: res.timeToExpireSec };
  };

  const releaseDedup = async (
    key: string,
    maxExpiresAtIso: string
  ): Promise<void> => {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > MAX_RATE_LIMIT_KEY_LENGTH
    ) {
      return;
    }
    try {
      const eqBuilder = fromFn('api_rate_limits')
        .update({
          hits: 0,
          expires_at: EXPIRED_EPOCH_ISO,
          blocked_until: null,
        })
        .eq('key', key);
      if (
        typeof maxExpiresAtIso === 'string' &&
        maxExpiresAtIso.length > 0 &&
        typeof eqBuilder.lte === 'function'
      ) {
        await eqBuilder.lte('expires_at', maxExpiresAtIso);
      } else {
        await eqBuilder;
      }
    } catch {
      // Cleanup errors must never mask primary response status.
    }
  };

  return {
    consumeLimit,
    acquireDedup,
    releaseDedup,
  };
}

/**
 * Enforces atomic durable cross-instance item-view quotas (`20/min` per client
 * network, `600/min` deployment-wide, and `200,000/day` global durable budget).
 * Fails closed (`quotaStoreUnavailable: true` -> `503`) whenever any atomic
 * counter operation fails or returns malformed output.
 */
export async function checkItemViewSharedQuotas(
  hashedClientKey: string,
  atomicStore: ItemViewAtomicQuotaStore,
  fallbackResetSeconds = 60
): Promise<ItemViewQuotaCheckResult> {
  const safeFallbackReset = Math.max(1, Math.trunc(fallbackResetSeconds));
  let results: [
    AtomicRateLimitConsumeResult | null,
    AtomicRateLimitConsumeResult | null,
    AtomicRateLimitConsumeResult | null,
  ];
  try {
    results = await Promise.all([
      atomicStore.consumeLimit(
        `rate:iv:client:${hashedClientKey}`,
        ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
        ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS
      ),
      atomicStore.consumeLimit(
        'rate:iv:global:min',
        ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
        ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN
      ),
      atomicStore.consumeLimit(
        'rate:iv:global:day',
        ITEM_VIEW_GLOBAL_DAILY_WINDOW_MS,
        ITEM_VIEW_GLOBAL_DAILY_LIMIT
      ),
    ]);
  } catch {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: safeFallbackReset,
      quotaStoreUnavailable: true,
    };
  }

  const [clientRes, globalMinRes, globalDayRes] = results;
  if (!clientRes || !globalMinRes || !globalDayRes) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: safeFallbackReset,
      quotaStoreUnavailable: true,
    };
  }

  if (clientRes.isBlocked) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: clientRes.timeToBlockExpireSec,
      windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS,
    };
  }

  if (globalMinRes.isBlocked) {
    return {
      allowed: false,
      limit: ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: globalMinRes.timeToBlockExpireSec,
      windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS,
    };
  }

  if (globalDayRes.isBlocked) {
    return {
      allowed: false,
      limit: ITEM_VIEW_GLOBAL_DAILY_LIMIT,
      remaining: 0,
      resetSeconds: globalDayRes.timeToBlockExpireSec,
      windowSeconds: ITEM_VIEW_GLOBAL_DAILY_WINDOW_SECONDS,
    };
  }

  const clientRemaining = Math.max(
    0,
    ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS - clientRes.totalHits
  );
  const globalMinRemaining = Math.max(
    0,
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN - globalMinRes.totalHits
  );
  const globalDayRemaining = Math.max(
    0,
    ITEM_VIEW_GLOBAL_DAILY_LIMIT - globalDayRes.totalHits
  );

  return {
    allowed: true,
    limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    remaining: Math.min(
      clientRemaining,
      globalMinRemaining,
      globalDayRemaining
    ),
    resetSeconds: clientRes.timeToExpireSec,
  };
}

const defaultDeduplicator = new BoundedItemViewDeduplicator({
  windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
  maxEntries: ITEM_VIEW_DEDUP_MAX_ENTRIES,
});

const defaultVerificationCache = new ItemCategoryVerificationCache();
const defaultCoalescer = new ItemViewWriteCoalescer();

let testMetricSink: MetricEmitterFn | null = null;

export function setItemViewMetricSinkForTests(
  sink: MetricEmitterFn | null
): void {
  testMetricSink = typeof sink === 'function' ? sink : null;
}

export function resetItemViewTelemetryStateForTests(): void {
  defaultRateLimiter = createDefaultRateLimiter();
  defaultDeploymentLimiter = createDefaultDeploymentLimiter(
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN
  );
  defaultDegradedDeploymentLimiter = createDefaultDeploymentLimiter(
    ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN
  );
  defaultDeduplicator.clear();
  defaultVerificationCache.clear();
  testMetricSink = null;
}

function emitItemViewMetrics(
  outcome: ItemViewTelemetryOutcome,
  durationMs: number,
  customEmitter?: MetricEmitterFn
): void {
  const safeOutcome: ItemViewTelemetryOutcome = ITEM_VIEW_OUTCOME_SET.has(
    outcome
  )
    ? outcome
    : 'error';
  const safeDuration =
    typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? Math.min(MAX_DURATION_MS, Math.max(0, Math.round(durationMs)))
      : 0;
  const attrs: Record<string, string> = {};
  setSafeOwnProperty(attrs, 'outcome', safeOutcome);
  const sink = customEmitter ?? testMetricSink ?? metric;
  try {
    sink(ITEM_VIEW_CALLS_METRIC, 1, attrs);
    sink(ITEM_VIEW_DURATION_METRIC, safeDuration, attrs);
  } catch {
    // Telemetry emission must never disrupt API responses.
  }
}

function resolveDeploymentHashSalt(
  explicitSalt?: Buffer,
  nowMs = Date.now()
): Buffer {
  if (Buffer.isBuffer(explicitSalt) && explicitSalt.length > 0) {
    return explicitSalt;
  }
  const deploymentSecret =
    process.env.RATE_TELEMETRY_HASH_SECRET?.trim() ||
    process.env.RATE_REVALIDATE_SECRET?.trim() ||
    process.env.VERCEL_DEPLOYMENT_ID?.trim() ||
    process.env.VERCEL_GIT_COMMIT_SHA?.trim();
  if (deploymentSecret) {
    const safeNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const utcDay = new Date(safeNow).toISOString().slice(0, 10);
    return createHmac('sha256', deploymentSecret)
      .update(`rate-item-view-salt-v1:${utcDay}`)
      .digest();
  }
  return DEFAULT_HASH_SALT;
}

function extractTrustedRawClientKey(request: unknown): string {
  const headers = safeRequestHeaders(request);
  if (!headers) return 'anon';
  // On Vercel, trust exclusively the platform-overwritten x-vercel-forwarded-for
  // header and never fall back to client-supplied x-forwarded-for or x-real-ip.
  if (process.env.VERCEL === '1') {
    const rawPlatformHeader = readSafeHeader(request, 'x-vercel-forwarded-for');
    if (!rawPlatformHeader) return 'anon';
    const firstIp = rawPlatformHeader
      .split(',')[0]
      ?.replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, '')
      .slice(0, 128);
    return firstIp || 'anon';
  }
  return extractClientRateLimitKey(headers);
}

function isSafeAdminSupabaseUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    hasLoneSurrogate(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function resolveSafeDefaultItemViewAdminClient(): ItemViewAdminClient | null {
  const configuredUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  if (!isSafeAdminSupabaseUrl(configuredUrl)) {
    return null;
  }
  return getPlacePhotosAdminClient() as unknown as ItemViewAdminClient | null;
}

/**
 * Derives a non-reversible, zero-PII client key from trusted ingress headers.
 * Across deployed Vercel function instances, keys are deterministically
 * derived via daily-rotated HMAC-SHA256 so shared quota and 15-minute
 * deduplication keys match across isolates without persisting raw IP addresses.
 */
export function extractHashedClientRateKey(
  request: unknown,
  salt?: Buffer,
  nowMs = Date.now()
): string {
  const rawKey = extractTrustedRawClientKey(request);
  const resolvedSalt = resolveDeploymentHashSalt(salt, nowMs);
  const digest = createHmac('sha256', resolvedSalt)
    .update(rawKey)
    .digest('hex')
    .slice(0, 32);
  return `net:${digest}`;
}

function isOriginSchemeMatchingRequest(request: Request): boolean {
  const rawOrigin = readSafeHeader(request, 'origin');
  if (!rawOrigin) return false;
  let originProtocol: string;
  try {
    originProtocol = new URL(rawOrigin.trim()).protocol.toLowerCase();
  } catch {
    return false;
  }
  const forwardedProtoState = readHeaderState(request, 'x-forwarded-proto');
  if (forwardedProtoState.state === 'invalid') {
    return false;
  }
  if (forwardedProtoState.state === 'ok') {
    const forwardedProto = forwardedProtoState.value
      .split(',')[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === 'https' || forwardedProto === 'http') {
      return originProtocol === `${forwardedProto}:`;
    }
    return false;
  }
  try {
    const reqUrl = resolveObjectProp(request, 'url');
    if (
      typeof reqUrl === 'string' &&
      reqUrl.length > 0 &&
      reqUrl.length <= MAX_URL_LENGTH &&
      !hasLoneSurrogate(reqUrl)
    ) {
      return originProtocol === new URL(reqUrl).protocol.toLowerCase();
    }
  } catch {
    return false;
  }
  return false;
}

function isStrictSameOriginTelemetryRequest(request: Request): boolean {
  return (
    isSameOriginRequest(request) &&
    isOriginSchemeMatchingRequest(request) &&
    isSecFetchSiteAllowed(request)
  );
}

function isSecFetchSiteAllowed(request: unknown): boolean {
  const secFetchState = readHeaderState(request, 'sec-fetch-site');
  if (secFetchState.state === 'absent') {
    return true;
  }
  if (secFetchState.state !== 'ok') {
    return false;
  }
  return secFetchState.value.trim().toLowerCase() === 'same-origin';
}

function isPrefetchRequest(request: unknown): boolean {
  for (const headerName of ['purpose', 'sec-purpose', 'x-purpose'] as const) {
    const val = readSafeHeader(request, headerName)?.trim().toLowerCase();
    if (val && (val.includes('prefetch') || val.includes('preview'))) {
      return true;
    }
  }
  if (readSafeHeader(request, 'next-router-prefetch') !== null) {
    return true;
  }
  if (readSafeHeader(request, 'x-middleware-prefetch') !== null) {
    return true;
  }
  return false;
}

export function isBotOrProbeUserAgent(userAgent: string | null): boolean {
  if (typeof userAgent !== 'string') return true;
  const trimmed = userAgent.trim();
  if (!trimmed) return true;
  const lower = trimmed.slice(0, 512).toLowerCase();
  if (EXTRA_BOT_OR_PROBE_UA_RE.test(lower)) {
    return true;
  }
  return classifyAgentClientGroup(trimmed) !== 'browser';
}

function validateItemViewPayload(raw: unknown):
  | {
      readonly ok: true;
      readonly itemId: string;
      readonly categorySlug: CanonicalCategorySlug;
    }
  | { readonly ok: false; readonly error: string } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: 'Request body must be a JSON object.',
    };
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(raw);
    if (Object.getOwnPropertySymbols(raw).length > 0) {
      return {
        ok: false,
        error: 'Request body contains unsupported properties.',
      };
    }
  } catch {
    return {
      ok: false,
      error: 'Request body could not be inspected.',
    };
  }
  if (ownNames.length > MAX_PAYLOAD_KEYS) {
    return {
      ok: false,
      error: 'Request body contains too many properties.',
    };
  }
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i];
    if (
      typeof key !== 'string' ||
      isUnsafeKey(key) ||
      !ALLOWED_PAYLOAD_KEYS.has(key)
    ) {
      return {
        ok: false,
        error: 'Request body contains unknown properties.',
      };
    }
  }

  const rawItemId = safeGetOwn(raw, 'itemId');
  if (
    typeof rawItemId !== 'string' ||
    rawItemId.length > 64 ||
    CONTROL_CHAR_RE.test(rawItemId) ||
    hasLoneSurrogate(rawItemId)
  ) {
    return {
      ok: false,
      error: 'Field "itemId" must be a valid UUID string.',
    };
  }
  const cleanItemId = rawItemId.trim().toLowerCase();
  if (
    !ITEM_UUID_RE.test(cleanItemId) ||
    ALL_ZEROS_HEX_RE.test(cleanItemId.replace(/-/g, ''))
  ) {
    return {
      ok: false,
      error: 'Field "itemId" must be a valid non-nil UUID.',
    };
  }

  const rawCategorySlug = safeGetOwn(raw, 'categorySlug');
  if (
    typeof rawCategorySlug !== 'string' ||
    rawCategorySlug.length === 0 ||
    rawCategorySlug.length > 64 ||
    CONTROL_CHAR_RE.test(rawCategorySlug) ||
    hasLoneSurrogate(rawCategorySlug)
  ) {
    return {
      ok: false,
      error: 'Field "categorySlug" must be a valid canonical category slug.',
    };
  }
  const cleanCategorySlug = rawCategorySlug.trim().toLowerCase();
  if (!isCanonicalCategorySlug(cleanCategorySlug)) {
    return {
      ok: false,
      error: 'Field "categorySlug" is not a recognized canonical category.',
    };
  }

  return {
    ok: true,
    itemId: cleanItemId,
    categorySlug: cleanCategorySlug,
  };
}

export async function handleItemViewTelemetryOptions(
  request?: Request
): Promise<NextResponse> {
  try {
    if (request !== undefined) {
      const headers = safeRequestHeaders(request);
      if (headers) {
        const originState = readHeaderState(request, 'origin');
        if (
          originState.state === 'invalid' ||
          (originState.state === 'ok' &&
            (!isSameOriginRequest(request) ||
              !isOriginSchemeMatchingRequest(request))) ||
          !isSecFetchSiteAllowed(request)
        ) {
          return buildTelemetryErrorResponse(
            403,
            'ORIGIN_NOT_ALLOWED',
            'Cross-origin requests are not allowed.',
            OPTIONS_NO_STORE_HEADERS
          );
        }
      }
    }
    return new NextResponse(null, {
      status: 204,
      headers: OPTIONS_NO_STORE_HEADERS,
    });
  } catch {
    return new NextResponse(null, {
      status: 204,
      headers: OPTIONS_NO_STORE_HEADERS,
    });
  }
}

export async function handleItemViewTelemetryPost(
  request: Request,
  deps: ItemViewTelemetryDeps = {}
): Promise<NextResponse> {
  const safeDeps: ItemViewTelemetryDeps = isPlainRecord(deps)
    ? (deps as ItemViewTelemetryDeps)
    : {};
  const nowFn =
    typeof safeDeps.now === 'function' ? safeDeps.now : () => Date.now();
  const startedAt = nowFn();
  const customMetricEmitter =
    typeof safeDeps.emitMetric === 'function' ? safeDeps.emitMetric : undefined;
  let rateLimitCheck: ItemViewQuotaCheckResult | null = null;
  let activeDeduplicator: BoundedItemViewDeduplicator | null = null;
  let activeSharedStore: ItemViewAtomicQuotaStore | null = null;
  let activeDedupClaim: {
    dedupKey: string;
    localToken: number;
    sharedDedupKey: string | null;
    maxReleaseExpiresIso: string;
    persisted: boolean;
    released: boolean;
  } | null = null;

  const releaseUnpersistedDedupClaim = async (): Promise<void> => {
    if (
      !activeDedupClaim ||
      activeDedupClaim.persisted ||
      activeDedupClaim.released
    ) {
      return;
    }
    activeDedupClaim.released = true;
    try {
      activeDeduplicator?.release(
        activeDedupClaim.dedupKey,
        activeDedupClaim.localToken
      );
    } catch {
      // Ignore local cleanup failure.
    }
    if (activeDedupClaim.sharedDedupKey && activeSharedStore) {
      try {
        await activeSharedStore.releaseDedup(
          activeDedupClaim.sharedDedupKey,
          activeDedupClaim.maxReleaseExpiresIso
        );
      } catch {
        // Ignore shared cleanup failure.
      }
    }
  };

  const finish = (
    outcome: ItemViewTelemetryOutcome,
    response: NextResponse
  ): NextResponse => {
    emitItemViewMetrics(outcome, nowFn() - startedAt, customMetricEmitter);
    return response;
  };

  try {
    if (
      !request ||
      typeof request !== 'object' ||
      !safeRequestHeaders(request)
    ) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_REQUEST',
          'Malformed HTTP request.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    if (!isStrictSameOriginTelemetryRequest(request)) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          403,
          'ORIGIN_NOT_ALLOWED',
          'Cross-origin requests are not allowed.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    const rawContentType = readSafeHeader(request, 'content-type');
    if (!rawContentType || !JSON_CONTENT_TYPE_RE.test(rawContentType.trim())) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Content-Type must be application/json.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    const limiter =
      safeDeps.rateLimiter instanceof BoundedSlidingWindowRateLimiter
        ? safeDeps.rateLimiter
        : defaultRateLimiter;
    const deploymentLimiter =
      safeDeps.deploymentLimiter instanceof BoundedSlidingWindowRateLimiter
        ? safeDeps.deploymentLimiter
        : undefined;
    const explicitSalt = Buffer.isBuffer(safeDeps.hashSalt)
      ? safeDeps.hashSalt
      : undefined;
    const nowMs = nowFn();
    const hashedClientKey = extractHashedClientRateKey(
      request,
      explicitSalt,
      nowMs
    );

    const hasExplicitSharedStore = Object.prototype.hasOwnProperty.call(
      safeDeps,
      'sharedQuotaStore'
    );
    const deploymentRequiresSharedStore =
      Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

    const localClient = limiter.check(hashedClientKey, nowMs);
    if (!localClient.allowed) {
      rateLimitCheck = {
        ...localClient,
        windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS,
      };
      return finish(
        'rate_limited',
        rateLimitExceededResponse(
          'Too many item view beacon requests from this network.',
          { ...BASE_NO_STORE_HEADERS },
          rateLimitCheck.resetSeconds,
          {
            limit: rateLimitCheck.limit,
            resetSeconds: rateLimitCheck.resetSeconds,
            windowSeconds: rateLimitCheck.windowSeconds,
          }
        )
      );
    }

    const expectsSharedStoreForLocalCap = hasExplicitSharedStore
      ? safeDeps.sharedQuotaStore !== null &&
        safeDeps.sharedQuotaStore !== undefined
      : true;
    const resolvedDeploymentLimiter =
      deploymentLimiter ??
      (expectsSharedStoreForLocalCap
        ? defaultDeploymentLimiter
        : defaultDegradedDeploymentLimiter);
    const localDeployment = resolvedDeploymentLimiter.check(
      '__deployment__',
      nowMs
    );
    if (!localDeployment.allowed) {
      rateLimitCheck = {
        ...localDeployment,
        windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS,
      };
      return finish(
        'rate_limited',
        rateLimitExceededResponse(
          'Too many item view beacon requests from this network.',
          { ...BASE_NO_STORE_HEADERS },
          rateLimitCheck.resetSeconds,
          {
            limit: rateLimitCheck.limit,
            resetSeconds: rateLimitCheck.resetSeconds,
            windowSeconds: rateLimitCheck.windowSeconds,
          }
        )
      );
    }

    rateLimitCheck = {
      ...localClient,
      remaining: Math.min(localClient.remaining, localDeployment.remaining),
    };
    let responseHeaders = buildResponseHeaders(rateLimitCheck);

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_ITEM_VIEW_BODY_BYTES
    );
    if (bodyRead.tooLarge) {
      return finish('rejected', payloadTooLargeResponse(responseHeaders));
    }
    if (bodyRead.value === null) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_JSON',
          'Malformed JSON request body.',
          responseHeaders
        )
      );
    }

    const validated = validateItemViewPayload(bodyRead.value);
    if (!validated.ok) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_PAYLOAD',
          validated.error,
          responseHeaders
        )
      );
    }

    if (isPrefetchRequest(request)) {
      return finish(
        'bot',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'prefetch',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    const userAgent = extractRequestUserAgent(request);
    if (isBotOrProbeUserAgent(userAgent)) {
      return finish(
        'bot',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'bot',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    const resolveAdminClient =
      typeof safeDeps.getAdminClient === 'function'
        ? safeDeps.getAdminClient
        : resolveSafeDefaultItemViewAdminClient;
    const adminClient = resolveAdminClient();
    if (!adminClient || typeof adminClient.schema !== 'function') {
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    let atomicQuotaStore: ItemViewAtomicQuotaStore | null = null;
    if (hasExplicitSharedStore) {
      const explicitCandidate = safeDeps.sharedQuotaStore;
      if (explicitCandidate === null || explicitCandidate === undefined) {
        if (deploymentRequiresSharedStore) {
          return finish(
            'unavailable',
            buildTelemetryErrorResponse(
              503,
              'QUOTA_STORE_UNAVAILABLE',
              'Item view telemetry quota store is temporarily unavailable.',
              {
                ...responseHeaders,
                'Retry-After': String(localClient.resetSeconds),
              }
            )
          );
        }
        atomicQuotaStore = null;
      } else if (!isAtomicQuotaStore(explicitCandidate)) {
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            {
              ...responseHeaders,
              'Retry-After': String(localClient.resetSeconds),
            }
          )
        );
      } else {
        atomicQuotaStore = explicitCandidate;
      }
    } else {
      const pgAtomicStore = createPostgresAtomicQuotaStore(adminClient);
      if (pgAtomicStore) {
        atomicQuotaStore = pgAtomicStore;
      } else if (deploymentRequiresSharedStore) {
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            {
              ...responseHeaders,
              'Retry-After': String(localClient.resetSeconds),
            }
          )
        );
      }
    }
    activeSharedStore = atomicQuotaStore;

    if (atomicQuotaStore) {
      const sharedCheck = await checkItemViewSharedQuotas(
        hashedClientKey,
        atomicQuotaStore,
        localClient.resetSeconds
      );
      if (!sharedCheck.allowed) {
        rateLimitCheck = sharedCheck;
        if (sharedCheck.quotaStoreUnavailable) {
          return finish(
            'unavailable',
            buildTelemetryErrorResponse(
              503,
              'QUOTA_STORE_UNAVAILABLE',
              'Item view telemetry quota store is temporarily unavailable.',
              {
                ...buildResponseHeaders(sharedCheck),
                'Retry-After': String(sharedCheck.resetSeconds),
              }
            )
          );
        }
        return finish(
          'rate_limited',
          rateLimitExceededResponse(
            'Too many item view beacon requests from this network.',
            { ...BASE_NO_STORE_HEADERS },
            sharedCheck.resetSeconds,
            {
              limit: sharedCheck.limit,
              resetSeconds: sharedCheck.resetSeconds,
              windowSeconds: sharedCheck.windowSeconds,
            }
          )
        );
      }
      rateLimitCheck = {
        allowed: true,
        limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
        remaining: Math.min(rateLimitCheck.remaining, sharedCheck.remaining),
        resetSeconds: sharedCheck.resetSeconds,
      };
      responseHeaders = buildResponseHeaders(rateLimitCheck);
    }

    const deduplicator =
      safeDeps.deduplicator instanceof BoundedItemViewDeduplicator
        ? safeDeps.deduplicator
        : defaultDeduplicator;
    activeDeduplicator = deduplicator;
    const dedupNowMs = nowFn();
    const dedupKey = `${hashedClientKey}:${validated.itemId}`;
    const dedupClaim = deduplicator.tryAcquire(dedupKey, dedupNowMs);
    if (!dedupClaim.acquired) {
      return finish(
        'duplicate',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'duplicate',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    activeDedupClaim = {
      dedupKey,
      localToken: dedupClaim.token,
      sharedDedupKey: null,
      maxReleaseExpiresIso: '',
      persisted: false,
      released: false,
    };

    const rateSchema = adminClient.schema('rate');
    const verificationCache =
      safeDeps.verificationCache instanceof ItemCategoryVerificationCache
        ? safeDeps.verificationCache
        : defaultVerificationCache;
    const verification = await verificationCache.verify(
      rateSchema,
      validated.itemId,
      validated.categorySlug,
      nowFn()
    );

    if (verification.kind === 'not_found') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          404,
          'ITEM_NOT_FOUND',
          'Published item was not found.',
          responseHeaders
        )
      );
    }

    if (verification.kind === 'category_mismatch') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'CATEGORY_MISMATCH',
          'Category slug does not match the published item category.',
          responseHeaders
        )
      );
    }

    if (verification.kind === 'db_error') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    if (atomicQuotaStore) {
      const sharedDedupKey = `rate:iv:dedup:${hashedClientKey}:${validated.itemId}`;
      const acquireNowMs = nowFn();
      const maxReleaseExpiresIso = new Date(
        acquireNowMs + ITEM_VIEW_DEDUP_WINDOW_MS + 30_000
      ).toISOString();
      const sharedDedupOutcome = await atomicQuotaStore.acquireDedup(
        sharedDedupKey,
        ITEM_VIEW_DEDUP_WINDOW_MS
      );
      if (sharedDedupOutcome.kind === 'unavailable') {
        await releaseUnpersistedDedupClaim();
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            responseHeaders
          )
        );
      }
      if (sharedDedupOutcome.kind === 'duplicate') {
        deduplicator.syncExpiry(
          dedupKey,
          dedupClaim.token,
          acquireNowMs +
            Math.min(
              ITEM_VIEW_DEDUP_WINDOW_MS,
              sharedDedupOutcome.timeToExpireSec * 1000
            )
        );
        activeDedupClaim = null;
        return finish(
          'duplicate',
          NextResponse.json(
            {
              ok: true,
              data: {
                accepted: false,
                reason: 'duplicate',
              },
            },
            { status: 202, headers: responseHeaders }
          )
        );
      }

      activeDedupClaim.sharedDedupKey = sharedDedupKey;
      activeDedupClaim.maxReleaseExpiresIso = maxReleaseExpiresIso;

      const itemQuota = await atomicQuotaStore.consumeLimit(
        `rate:iv:item:${validated.itemId}`,
        ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
        ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN
      );
      if (!itemQuota) {
        await releaseUnpersistedDedupClaim();
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            responseHeaders
          )
        );
      }
      if (itemQuota.isBlocked) {
        await releaseUnpersistedDedupClaim();
        const perItemCheck: ItemViewQuotaCheckResult = {
          allowed: false,
          limit: ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN,
          remaining: 0,
          resetSeconds: itemQuota.timeToBlockExpireSec,
          windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_SECONDS,
        };
        return finish(
          'rate_limited',
          rateLimitExceededResponse(
            'Too many item view beacon requests for this item.',
            { ...BASE_NO_STORE_HEADERS },
            itemQuota.timeToBlockExpireSec,
            {
              limit: perItemCheck.limit,
              resetSeconds: perItemCheck.resetSeconds,
              windowSeconds: perItemCheck.windowSeconds,
            }
          )
        );
      }
    }

    const coalescer =
      safeDeps.coalescer instanceof ItemViewWriteCoalescer
        ? safeDeps.coalescer
        : defaultCoalescer;
    const recorded = await coalescer.record(
      rateSchema,
      validated.itemId,
      verification.categorySlug
    );
    if (!recorded) {
      await releaseUnpersistedDedupClaim();
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    activeDedupClaim.persisted = true;

    return finish(
      'recorded',
      NextResponse.json(
        {
          ok: true,
          data: {
            accepted: true,
          },
        },
        { status: 202, headers: responseHeaders }
      )
    );
  } catch {
    await releaseUnpersistedDedupClaim();
    return finish(
      'error',
      buildTelemetryErrorResponse(
        500,
        'INTERNAL_ERROR',
        'Internal error while recording item view.',
        buildResponseHeaders(rateLimitCheck)
      )
    );
  }
}
