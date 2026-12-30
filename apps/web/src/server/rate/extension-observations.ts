import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getRateClient } from '@/lib/rate-api';
import { isMissingRpcError } from '@/server/rate/request-auth';
import { rateLimitExceededResponse } from '@/server/rate/api-handler';
import { createLogger } from '@/lib/logger';
import {
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('server.extension-observations');

/**
 * ExtensionObservation v1 ingest (DOS/Rate#1606, M2 of
 * Docs/Proposals/2026-10-28-extension-data-source.md). An opted-in install
 * gets a pseudonymous submitter id and sends observations into the
 * quarantine table, through the narrow RPCs of
 * Docs/Proposals/2026-11-04-dos-me-extension-observations.sql. Nothing
 * reaches public prices; Rate-Services verifies (M3).
 *
 * Off until the table exists: every route answers 404 unless
 * RATE_EXTENSION_OBSERVATIONS is "1", and then makes no database call.
 * Writes also need two server secrets: RATE_EXTENSION_INGEST_KEY, which the
 * RPCs check so nobody can call them around this route, and
 * RATE_NETWORK_HASH_SALT for the per-network limits.
 */

const BASE_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Rate-Extension-Version',
  'Cache-Control': 'no-store',
  Vary: 'Origin',
  'X-Content-Type-Options': 'nosniff',
};

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const STRICT_ERROR_STATUS_RE = /^(?:0|[1-5]\d{2})$/;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const OUTAGE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  0, 401, 403, 408, 429,
]);
const MAX_SAFE_COPY_DEPTH = 6;
const MAX_SAFE_ARRAY_LENGTH = 10_000;
const MAX_SAFE_OBJECT_KEYS = 500;
const MAX_HEADER_VALUE_LENGTH = 2_048;
const MAX_PROTO_CHAIN_HOPS = 16;

const envelopeMappedStatusErrors = new WeakSet<ObservationRpcError>();

function safeIsInstanceOf<T>(
  value: unknown,
  ctor: abstract new (...args: never[]) => T
): value is T {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function safeHasOwn(target: object, key: PropertyKey): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(target, key);
  } catch {
    return false;
  }
}

function safeObjectKeys(target: object): string[] {
  try {
    return Object.keys(target);
  } catch {
    return [];
  }
}

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) || UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  );
}

function hasOwnProtoKey(target: object): boolean {
  const keys = Reflect.ownKeys(target);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === '__proto__') {
      return true;
    }
  }
  return Object.hasOwn(target, '__proto__');
}

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    return !hasOwnProtoKey(value);
  } catch {
    return false;
  }
}

function safeIsAccessibleErrorObject(
  value: unknown
): value is Record<string, unknown> | Error {
  if (safeIsAccessiblePlainRecord(value)) {
    return true;
  }
  if (!safeIsInstanceOf(value, Error)) {
    return false;
  }
  try {
    return !hasOwnProtoKey(value);
  } catch {
    return false;
  }
}

type OwnPropRead =
  | { readonly state: 'present'; readonly value: unknown }
  | { readonly state: 'absent' }
  | { readonly state: 'threw' };

function readOwnPropState(record: object, key: string): OwnPropRead {
  if (isUnsafeObjectKey(key)) return { state: 'absent' };
  try {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (desc === undefined) {
      return { state: 'absent' };
    }
    const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
    const hasGetter =
      Object.prototype.hasOwnProperty.call(desc, 'get') &&
      typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { state: 'threw' };
    }
    return {
      state: 'present',
      value: (record as Record<string, unknown>)[key],
    };
  } catch {
    return { state: 'threw' };
  }
}

function tryReadOwnProp(
  record: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const read = readOwnPropState(record, key);
  return read.state === 'present'
    ? { ok: true, value: read.value }
    : { ok: false };
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  const read = tryReadOwnProp(record, key);
  return read.ok ? read.value : undefined;
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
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

function truncateUtf16Safe(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function denseArrayElements(value: unknown): unknown[] {
  if (!safeIsArray(value)) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (
    let i = 0;
    i < keys.length && out.length < MAX_SAFE_ARRAY_LENGTH;
    i += 1
  ) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > 0xffff_fffe) continue;
    try {
      out.push(value[idx]);
    } catch {
      // Skip throwing element getters or revoked proxies.
    }
  }
  return out;
}

function copySafeOwnValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_SAFE_COPY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const out: unknown[] = [];
      for (const item of denseArrayElements(value)) {
        const copied = copySafeOwnValue(item, depth + 1, seen);
        if (copied !== undefined) {
          out.push(copied);
        }
      }
      return out;
    }
    if (isPlainRecord(value)) {
      const entries = new Map<string, unknown>();
      const keys = safeObjectKeys(value);
      for (
        let i = 0;
        i < keys.length && entries.size < MAX_SAFE_OBJECT_KEYS;
        i += 1
      ) {
        const key = keys[i]!;
        if (isUnsafeObjectKey(key)) continue;
        const read = tryReadOwnProp(value, key);
        if (!read.ok) continue;
        const copied = copySafeOwnValue(read.value, depth + 1, seen);
        if (copied !== undefined) {
          entries.set(key, copied);
        }
      }
      return Object.fromEntries(entries);
    }
    return undefined;
  } finally {
    seen.delete(value);
  }
}

function copySafeOwnRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const copied = copySafeOwnValue(record, 0);
  return isPlainRecord(copied) ? copied : {};
}

function readEnvString(key: string): string | undefined {
  if (typeof process === 'undefined' || process === null) {
    return undefined;
  }
  try {
    const env: unknown = process.env;
    if (typeof env !== 'object' || env === null || safeIsArray(env)) {
      return undefined;
    }
    if (!safeHasOwn(env, key)) {
      return undefined;
    }
    const value = (env as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function readRequestHeader(request: unknown, headerName: string): string {
  if (safeIsInstanceOf(request, Request)) {
    try {
      const headers: unknown = request.headers;
      if (safeIsInstanceOf(headers, Headers)) {
        const value = headers.get(headerName);
        return typeof value === 'string'
          ? truncateUtf16Safe(value, MAX_HEADER_VALUE_LENGTH)
          : '';
      }
    } catch {
      return '';
    }
    return '';
  }
  if (!isPlainRecord(request)) {
    return '';
  }
  const headers = ownProp(request, 'headers');
  if (safeIsInstanceOf(headers, Headers)) {
    try {
      const value = headers.get(headerName);
      return typeof value === 'string'
        ? truncateUtf16Safe(value, MAX_HEADER_VALUE_LENGTH)
        : '';
    } catch {
      return '';
    }
  }
  if (!isPlainRecord(headers)) {
    return '';
  }
  const getter = ownProp(headers, 'get');
  if (typeof getter === 'function') {
    try {
      const value: unknown = getter.call(headers, headerName);
      return typeof value === 'string'
        ? truncateUtf16Safe(value, MAX_HEADER_VALUE_LENGTH)
        : '';
    } catch {
      return '';
    }
  }
  const targetLower = headerName.toLowerCase();
  for (const key of safeObjectKeys(headers)) {
    if (isUnsafeObjectKey(key)) continue;
    if (key.toLowerCase() !== targetLower) continue;
    const value = ownProp(headers, key);
    if (typeof value === 'string') {
      return truncateUtf16Safe(value, MAX_HEADER_VALUE_LENGTH);
    }
  }
  return '';
}

/** Browser-extension origins: the only browser callers these routes serve. */
const EXTENSION_ORIGIN_RE =
  /^(?:chrome-extension|moz-extension|extension):\/\/[a-z0-9-]{1,64}$/i;

/**
 * The response headers for a request: CORS only for an extension origin.
 * Callers without an Origin (the extension's service worker sends one;
 * server tools send none) get no CORS header at all.
 */
export function observationHeaders(
  request?: Request | null,
  extra?: Readonly<Record<string, unknown>> | null
): Record<string, string> {
  const entries = new Map<string, string>(Object.entries(BASE_HEADERS));
  const origin = readRequestHeader(request, 'origin').trim();
  if (
    origin &&
    !hasLoneSurrogate(origin) &&
    !/[\s\p{Cc}]/u.test(origin) &&
    EXTENSION_ORIGIN_RE.test(origin)
  ) {
    entries.set('Access-Control-Allow-Origin', origin);
  }
  if (isPlainRecord(extra)) {
    for (const key of safeObjectKeys(extra)) {
      if (isUnsafeObjectKey(key) || !SAFE_HEADER_NAME_RE.test(key)) {
        continue;
      }
      const value = ownProp(extra, key);
      if (
        typeof value !== 'string' ||
        value.length > MAX_HEADER_VALUE_LENGTH ||
        hasLoneSurrogate(value)
      ) {
        continue;
      }
      if (
        /[\r\n\0]/u.test(value) ||
        /[\p{Cc}]/u.test(value.replaceAll('\t', ''))
      ) {
        continue;
      }
      entries.set(key, value);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * A web page's request: any http(s) Origin. Refused, so a site the user
 * visits cannot register ids or send observations from the user's network.
 */
export function isWebPageOrigin(request?: Request | null): boolean {
  const origin = readRequestHeader(request, 'origin')
    .replace(/\p{Cc}+/gu, '')
    .trim();
  return /^https?:\/\//i.test(origin);
}

export function isJsonRequest(request?: Request | null): boolean {
  const contentType = readRequestHeader(request, 'content-type')
    .replace(/\p{Cc}+/gu, '')
    .trim();
  return /^application\/json\b/i.test(contentType);
}

export function isExtensionObservationsEnabled(): boolean {
  return readEnvString('RATE_EXTENSION_OBSERVATIONS') === '1';
}

/**
 * The per-network limits need the salt, and the RPCs need the ingest key;
 * writes are refused until both are set.
 */
export function hasNetworkHashSalt(
  salt: unknown = readEnvString('RATE_NETWORK_HASH_SALT')
): boolean {
  return typeof salt === 'string' && salt.length >= 16;
}

export function ingestKey(
  key: unknown = readEnvString('RATE_EXTENSION_INGEST_KEY')
): string | null {
  return typeof key === 'string' && key.length >= 32 ? key : null;
}

export function observationResponse(
  request: Request | null,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, unknown>> | null
): NextResponse {
  const safeStatus =
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 599 &&
    !NULL_BODY_STATUSES.has(status)
      ? status
      : 500;
  const safeBody = isPlainRecord(body)
    ? copySafeOwnRecord(body)
    : { ok: false };
  return NextResponse.json(safeBody, {
    status: safeStatus,
    headers: observationHeaders(request, extraHeaders),
  });
}

export const notEnabledResponse = (request: Request | null = null) =>
  observationResponse(request, 404, {
    ok: false,
    code: 'NOT_ENABLED',
    error: 'Extension observations are not enabled.',
  });

export const unavailableResponse = (request: Request | null = null) =>
  observationResponse(request, 503, {
    ok: false,
    code: 'OBSERVATIONS_UNAVAILABLE',
    error: 'Extension observations are not available yet.',
  });

export const webPageRefusedResponse = (request: Request | null = null) =>
  observationResponse(request, 403, {
    ok: false,
    code: 'CROSS_SITE',
    error: 'Web pages cannot call this endpoint.',
  });

export const notJsonResponse = (request: Request | null = null) =>
  observationResponse(request, 415, {
    ok: false,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    error: 'Send Content-Type: application/json.',
  });

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSubmitterId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length === 36 && UUID_RE.test(raw)
    ? raw.toLowerCase()
    : null;
}

/**
 * The network range of an IP: the /24 of IPv4 (also IPv4-mapped IPv6), the
 * /48 of IPv6; null for anything else (no address, a placeholder, a
 * malformed value).
 */
export function networkPrefixOf(ip: unknown): string | null {
  if (typeof ip !== 'string' || ip.length === 0 || ip.length > 45) {
    return null;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(
    mapped?.[1] ?? ip
  );
  if (v4) {
    const parts = v4.slice(1, 5).map(Number);
    if (parts.some((p) => p > 255)) return null;
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (!/^[0-9a-f:]{2,39}$/i.test(ip) || !ip.includes(':')) return null;
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return `${groups
    .slice(0, 3)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/48`;
}

/**
 * HMAC-SHA256 of the network range with RATE_NETWORK_HASH_SALT, as lowercase
 * hex: lets Rate-Services tell independent submitters apart without the raw
 * IP ever being stored. An address that gives no range shares one "unknown"
 * bucket, so the per-network limits still hold. Null only without a salt of
 * at least 16 characters.
 */
export function networkHashFor(
  ip: unknown,
  salt: unknown = readEnvString('RATE_NETWORK_HASH_SALT')
): string | null {
  if (typeof salt !== 'string' || !hasNetworkHashSalt(salt)) return null;
  const prefix = networkPrefixOf(ip) ?? 'unknown';
  return createHmac('sha256', salt).update(prefix).digest('hex');
}

const ALLOWED_OBSERVATION_RPCS = new Set([
  'register_extension_submitter',
  'submit_extension_observation',
  'delete_extension_submitter',
]);

export type ObservationRpcName =
  | 'register_extension_submitter'
  | 'submit_extension_observation'
  | 'delete_extension_submitter';

export interface ObservationRpcError {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
  status?: number;
}

export interface ObservationRpcResult {
  data: unknown;
  error: ObservationRpcError | null;
}

export interface LooseRpcClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => PromiseLike<{
    data: unknown;
    error: ObservationRpcError | null;
    status?: number;
  }>;
}

function parseEnvelopeHttpStatus(rawStatus: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (rawStatus === undefined) {
    return { ok: true, status: null };
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    Object.is(rawStatus, -0) ||
    !Number.isInteger(rawStatus)
  ) {
    return { ok: false, status: null };
  }
  if (rawStatus === 0 || (rawStatus >= 100 && rawStatus <= 599)) {
    return { ok: true, status: rawStatus };
  }
  return { ok: false, status: null };
}

function parseRpcErrorStatus(rawStatus: unknown): {
  readonly ok: boolean;
  readonly status?: number;
} {
  if (rawStatus === undefined) {
    return { ok: true };
  }
  if (typeof rawStatus === 'number') {
    if (
      !Number.isFinite(rawStatus) ||
      Object.is(rawStatus, -0) ||
      !Number.isInteger(rawStatus)
    ) {
      return { ok: false };
    }
    if (rawStatus === 0 || (rawStatus >= 100 && rawStatus <= 599)) {
      return { ok: true, status: rawStatus };
    }
    return { ok: false };
  }
  if (typeof rawStatus === 'string') {
    if (!STRICT_ERROR_STATUS_RE.test(rawStatus)) {
      return { ok: false };
    }
    return { ok: true, status: Number(rawStatus) };
  }
  return { ok: false };
}

function isNestedOrDirectOutageStatus(status: number): boolean {
  return (
    status < 400 ||
    OUTAGE_HTTP_STATUSES.has(status) ||
    (status >= 500 && status <= 599)
  );
}

/**
 * PostgREST maps a narrow set of deliberate RPC SQLSTATEs to HTTP statuses
 * that overlap with outage/auth statuses:
 * - `54000` (program_limit_exceeded) -> HTTP 500
 * - `P0002` with `details === 'submitter_id'` (unknown submitter) -> HTTP 500
 * - `42501` with `details === 'ingest_key'` (refused ingest key) -> HTTP 401 (anon) / 403 (authenticated)
 * Only these exact outer-envelope pairs (with no nested `error.status`) are
 * preserved for semantic SQLSTATE mapping; all other 401/403/500 responses and
 * any nested `error.status` outage fail closed to 502 PERSIST_FAILED.
 */
function isAllowedOuterMappedSqlstate(
  envelopeStatus: number,
  code: string | undefined,
  details: string | undefined
): boolean {
  if (envelopeStatus === 500) {
    return code === '54000' || (code === 'P0002' && details === 'submitter_id');
  }
  if (envelopeStatus === 401 || envelopeStatus === 403) {
    return code === '42501' && details === 'ingest_key';
  }
  return false;
}

function validateObservationRpcStatus(
  envelopeStatus: number | null
): ObservationRpcError | null {
  if (envelopeStatus === null) {
    return null;
  }
  if (envelopeStatus < 200 || envelopeStatus >= 300) {
    return {
      code: 'RPC_BAD_STATUS',
      message: 'Observation RPC returned an unsuccessful status.',
      status: envelopeStatus,
    };
  }
  // All three observation RPCs return data (uuid, jsonb object, or integer count).
  // Reject 204/205 unconditionally: @supabase/postgrest-js also rewrites an
  // upstream HTTP 404 with an empty body into status 204 with error: null.
  if (envelopeStatus === 204 || envelopeStatus === 205) {
    return {
      code: 'RPC_BAD_STATUS',
      message: 'Observation RPC returned an empty status.',
      status: envelopeStatus,
    };
  }
  return null;
}

function resolveClientRpcMethod(
  value: unknown
):
  | ((fn: string, args?: Record<string, unknown>) => PromiseLike<unknown>)
  | null {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return null;
  }
  try {
    if (safeHasOwn(value, 'rpc')) {
      const candidate = (value as Record<string, unknown>).rpc;
      return typeof candidate === 'function'
        ? (candidate as (
            fn: string,
            args?: Record<string, unknown>
          ) => PromiseLike<unknown>)
        : null;
    }
    let cur: object | null = Object.getPrototypeOf(value);
    let hops = 0;
    while (cur && cur !== Object.prototype && hops < MAX_PROTO_CHAIN_HOPS) {
      hops += 1;
      const hasClassConstructor =
        safeHasOwn(cur, 'constructor') &&
        typeof (cur as Record<string, unknown>).constructor === 'function' &&
        (cur as Record<string, unknown>).constructor !== Object;
      if (hasClassConstructor && safeHasOwn(cur, 'rpc')) {
        const candidate = (cur as Record<string, unknown>).rpc;
        return typeof candidate === 'function'
          ? (candidate as (
              fn: string,
              args?: Record<string, unknown>
            ) => PromiseLike<unknown>)
          : null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function extractSafeRpcError(rawError: unknown): ObservationRpcError | null {
  if (!safeIsAccessibleErrorObject(rawError)) {
    return null;
  }
  const codeRead = readOwnPropState(rawError, 'code');
  const messageRead = readOwnPropState(rawError, 'message');
  const detailsRead = readOwnPropState(rawError, 'details');
  const hintRead = readOwnPropState(rawError, 'hint');
  const statusRead = readOwnPropState(rawError, 'status');
  if (
    codeRead.state === 'threw' ||
    messageRead.state === 'threw' ||
    detailsRead.state === 'threw' ||
    hintRead.state === 'threw' ||
    statusRead.state === 'threw'
  ) {
    return null;
  }
  const out: ObservationRpcError = {};
  if (codeRead.state === 'present' && typeof codeRead.value === 'string') {
    const cleanCode = truncateUtf16Safe(
      sanitizeLoneSurrogates(codeRead.value.replace(/\p{Cc}+/gu, '')).trim(),
      64
    );
    if (cleanCode) setOwnProperty(out, 'code', cleanCode);
  }
  if (
    messageRead.state === 'present' &&
    typeof messageRead.value === 'string'
  ) {
    const cleanMessage = truncateUtf16Safe(
      sanitizeLoneSurrogates(
        messageRead.value.replace(/\p{Cc}+/gu, ' ')
      ).trim(),
      500
    );
    if (cleanMessage) setOwnProperty(out, 'message', cleanMessage);
  }
  if (
    detailsRead.state === 'present' &&
    typeof detailsRead.value === 'string'
  ) {
    setOwnProperty(
      out,
      'details',
      truncateUtf16Safe(sanitizeLoneSurrogates(detailsRead.value), 256)
    );
  }
  if (hintRead.state === 'present' && typeof hintRead.value === 'string') {
    const cleanHint = truncateUtf16Safe(
      sanitizeLoneSurrogates(hintRead.value.replace(/\p{Cc}+/gu, ' ')).trim(),
      256
    );
    if (cleanHint) setOwnProperty(out, 'hint', cleanHint);
  }
  if (statusRead.state === 'present' && statusRead.value !== undefined) {
    const parsedStatus = parseRpcErrorStatus(statusRead.value);
    if (!parsedStatus.ok) {
      return null;
    }
    if (parsedStatus.status !== undefined) {
      setOwnProperty(out, 'status', parsedStatus.status);
    }
  }
  return out;
}

/** Calls one of the M2 RPCs as anon; their types land with the migration. */
export async function callObservationRpc(
  fn: ObservationRpcName,
  args?: Record<string, unknown>,
  client?: LooseRpcClient | null
): Promise<ObservationRpcResult> {
  if (typeof fn !== 'string' || !ALLOWED_OBSERVATION_RPCS.has(fn)) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC',
        message: 'Unsupported observation RPC.',
      },
    };
  }
  if (args !== undefined && !isPlainRecord(args)) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_PARAMS',
        message: 'Invalid observation RPC parameters.',
      },
    };
  }
  const safeArgs = args === undefined ? undefined : copySafeOwnRecord(args);

  let resolvedClient: unknown;
  if (client !== undefined) {
    resolvedClient = client;
  } else {
    try {
      resolvedClient = getRateClient();
    } catch {
      return {
        data: null,
        error: {
          code: 'RPC_CLIENT_UNAVAILABLE',
          message: 'Observation RPC client is unavailable.',
        },
      };
    }
  }

  const rpcMethod = resolveClientRpcMethod(resolvedClient);
  if (!rpcMethod) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_CLIENT',
        message: 'Observation RPC client is unavailable.',
      },
    };
  }

  let rawResult: unknown;
  try {
    rawResult =
      safeArgs === undefined
        ? await rpcMethod.call(resolvedClient, fn)
        : await rpcMethod.call(resolvedClient, fn, safeArgs);
  } catch {
    return {
      data: null,
      error: {
        code: 'RPC_CALL_FAILED',
        message: 'Observation RPC call failed.',
      },
    };
  }

  if (!safeIsAccessiblePlainRecord(rawResult)) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_RESPONSE',
        message: 'Invalid observation RPC response.',
      },
    };
  }

  const errorRead = readOwnPropState(rawResult, 'error');
  const dataRead = readOwnPropState(rawResult, 'data');
  const statusRead = readOwnPropState(rawResult, 'status');
  if (
    errorRead.state === 'threw' ||
    dataRead.state === 'threw' ||
    statusRead.state === 'threw'
  ) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_RESPONSE',
        message: 'Invalid observation RPC response.',
      },
    };
  }

  const rawError = errorRead.state === 'present' ? errorRead.value : undefined;
  const rawStatus =
    statusRead.state === 'present' ? statusRead.value : undefined;

  const parsedEnvelopeStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedEnvelopeStatus.ok) {
    return {
      data: null,
      error: {
        code: 'RPC_BAD_STATUS',
        message: 'Invalid observation RPC status.',
      },
    };
  }
  const envelopeStatus = parsedEnvelopeStatus.status;

  if (rawError !== undefined && rawError !== null) {
    const safeError = extractSafeRpcError(rawError);
    if (!safeError) {
      return {
        data: null,
        error: {
          code: 'INVALID_RPC_ERROR',
          message: 'Invalid observation RPC error.',
        },
      };
    }
    const rawNestedStatus = ownProp(
      safeError as Record<string, unknown>,
      'status'
    );
    const nestedStatus =
      typeof rawNestedStatus === 'number' ? rawNestedStatus : undefined;
    const rawSafeCode = ownProp(safeError as Record<string, unknown>, 'code');
    const safeCode = typeof rawSafeCode === 'string' ? rawSafeCode : undefined;
    const rawSafeDetails = ownProp(
      safeError as Record<string, unknown>,
      'details'
    );
    const safeDetails =
      typeof rawSafeDetails === 'string' ? rawSafeDetails : undefined;

    if (
      nestedStatus !== undefined &&
      isNestedOrDirectOutageStatus(nestedStatus)
    ) {
      return {
        data: null,
        error: {
          code: 'RPC_BAD_STATUS',
          message: 'Observation RPC returned an unsuccessful status.',
          status: nestedStatus,
        },
      };
    }

    if (
      envelopeStatus !== null &&
      isAllowedOuterMappedSqlstate(envelopeStatus, safeCode, safeDetails) &&
      nestedStatus === undefined
    ) {
      setOwnProperty(safeError, 'status', envelopeStatus);
      envelopeMappedStatusErrors.add(safeError);
      return {
        data: null,
        error: safeError,
      };
    }

    if (
      envelopeStatus !== null &&
      isNestedOrDirectOutageStatus(envelopeStatus)
    ) {
      return {
        data: null,
        error: {
          code: 'RPC_BAD_STATUS',
          message: 'Observation RPC returned an unsuccessful status.',
          status: envelopeStatus,
        },
      };
    }

    if (nestedStatus === undefined && envelopeStatus !== null) {
      setOwnProperty(safeError, 'status', envelopeStatus);
    }
    return {
      data: null,
      error: safeError,
    };
  }

  const statusError = validateObservationRpcStatus(envelopeStatus);
  if (statusError) {
    return {
      data: null,
      error: statusError,
    };
  }

  if (dataRead.state !== 'present' || dataRead.value === undefined) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_RESPONSE',
        message: 'Invalid observation RPC response.',
      },
    };
  }

  const safeData = copySafeOwnValue(dataRead.value) ?? null;
  return {
    data: safeData,
    error: null,
  };
}

/**
 * An RPC failure as an answer: never a success, never the raw message. The
 * code is logged (not the message, which can carry input).
 */
export function rpcFailureResponse(
  request: Request | null,
  error?: ObservationRpcError | null
): NextResponse {
  const safeError = extractSafeRpcError(error);
  const rawCode = safeError
    ? ownProp(safeError as Record<string, unknown>, 'code')
    : undefined;
  const rawDetails = safeError
    ? ownProp(safeError as Record<string, unknown>, 'details')
    : undefined;
  const rawStatus = safeError
    ? ownProp(safeError as Record<string, unknown>, 'status')
    : undefined;
  const code = typeof rawCode === 'string' ? rawCode : null;
  const details = typeof rawDetails === 'string' ? rawDetails : null;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  log.warn('extension observation rpc refused', {
    code: code ? truncateUtf16Safe(code, 16) : null,
  });
  const isAllowedEnvelopeMappedError =
    status !== undefined &&
    error !== null &&
    error !== undefined &&
    typeof error === 'object' &&
    envelopeMappedStatusErrors.has(error) &&
    isAllowedOuterMappedSqlstate(
      status,
      code ?? undefined,
      details ?? undefined
    );
  if (
    !safeError ||
    (status !== undefined &&
      isNestedOrDirectOutageStatus(status) &&
      !isAllowedEnvelopeMappedError)
  ) {
    return observationResponse(request, 502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not store the observation.',
    });
  }
  if (isMissingRpcError(safeError)) return unavailableResponse(request);
  if (code === '54000') {
    // The per-submitter and per-network limits are hourly; the global
    // register brake (DETAIL "submitter") is per minute. The exact DB cap
    // lives in Postgres/DOS-Me, so omit RateLimit-* instead of fabricating 60.
    return rateLimitExceededResponse(
      'Too many requests; try again later.',
      observationHeaders(request),
      details === 'submitter' ? 60 : 3600,
      { omitRateLimitHeaders: true }
    );
  }
  if (code === 'P0002') {
    return observationResponse(request, 404, {
      ok: false,
      code: 'UNKNOWN_SUBMITTER',
      error: 'Unknown submitter.',
    });
  }
  if (code === '42501') {
    // The ingest key was refused: a server configuration problem.
    return unavailableResponse(request);
  }
  if (code === '22023') {
    const field =
      details !== null && /^[a-z_]{1,32}(?:\.[a-z_]{1,32})?$/.test(details)
        ? details
        : null;
    return observationResponse(request, 400, {
      ok: false,
      code: 'INVALID_OBSERVATION',
      error: 'The observation was refused.',
      field,
    });
  }
  return observationResponse(request, 502, {
    ok: false,
    code: 'PERSIST_FAILED',
    error: 'Could not store the observation.',
  });
}

/** The answer to a preflight: 404 while the routes are off. */
export function observationOptions(request?: Request | null): Response {
  if (!isExtensionObservationsEnabled()) {
    return notEnabledResponse(request ?? null);
  }
  return new Response(null, {
    status: 204,
    headers: observationHeaders(request),
  });
}
