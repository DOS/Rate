import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getRateClient } from '@/lib/rate-api';
import { isMissingRpcError } from '@/server/rate/request-auth';
import { rateLimitExceededResponse } from '@/server/rate/api-handler';
import { createLogger } from '@/lib/logger';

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
};

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const MAX_SAFE_COPY_DEPTH = 6;
const MAX_SAFE_ARRAY_LENGTH = 10_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) || UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  );
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function denseArrayElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const limit = Math.min(value.length, MAX_SAFE_ARRAY_LENGTH);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    if (hasOwnIndex(value, i)) {
      out.push(value[i]);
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
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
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
      for (const key of Object.keys(value)) {
        if (isUnsafeObjectKey(key)) continue;
        const copied = copySafeOwnValue(ownProp(value, key), depth + 1, seen);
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
  const env: unknown = process.env;
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(env, key)) {
    return undefined;
  }
  const value = (env as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function readRequestHeader(request: unknown, headerName: string): string {
  if (request instanceof Request) {
    const headers: unknown = request.headers;
    if (headers instanceof Headers) {
      const value = headers.get(headerName);
      return typeof value === 'string' ? value : '';
    }
    return '';
  }
  if (!isPlainRecord(request)) {
    return '';
  }
  const headers = ownProp(request, 'headers');
  if (headers instanceof Headers) {
    const value = headers.get(headerName);
    return typeof value === 'string' ? value : '';
  }
  if (!isPlainRecord(headers)) {
    return '';
  }
  const getter = ownProp(headers, 'get');
  if (typeof getter === 'function') {
    try {
      const value: unknown = getter.call(headers, headerName);
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }
  const targetLower = headerName.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (isUnsafeObjectKey(key)) continue;
    if (key.toLowerCase() !== targetLower) continue;
    const value = ownProp(headers, key);
    if (typeof value === 'string') {
      return value;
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
    !/[\s\p{Cc}]/u.test(origin) &&
    EXTENSION_ORIGIN_RE.test(origin)
  ) {
    entries.set('Access-Control-Allow-Origin', origin);
  }
  if (isPlainRecord(extra)) {
    for (const key of Object.keys(extra)) {
      if (isUnsafeObjectKey(key) || !SAFE_HEADER_NAME_RE.test(key)) {
        continue;
      }
      const value = ownProp(extra, key);
      if (typeof value !== 'string') continue;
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
  }>;
}

function resolveClientRpcMethod(
  value: unknown
):
  | ((fn: string, args?: Record<string, unknown>) => PromiseLike<unknown>)
  | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'rpc')) {
    const candidate = (value as Record<string, unknown>).rpc;
    return typeof candidate === 'function'
      ? (candidate as (
          fn: string,
          args?: Record<string, unknown>
        ) => PromiseLike<unknown>)
      : null;
  }
  let cur: object | null = Object.getPrototypeOf(value);
  while (cur && cur !== Object.prototype) {
    const hasClassConstructor =
      Object.prototype.hasOwnProperty.call(cur, 'constructor') &&
      typeof (cur as Record<string, unknown>).constructor === 'function' &&
      (cur as Record<string, unknown>).constructor !== Object;
    if (
      hasClassConstructor &&
      Object.prototype.hasOwnProperty.call(cur, 'rpc')
    ) {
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
  return null;
}

function extractSafeRpcError(rawError: unknown): ObservationRpcError | null {
  if (!isPlainRecord(rawError) && !(rawError instanceof Error)) {
    return null;
  }
  const source = rawError as unknown as Record<string, unknown>;
  const out: ObservationRpcError = {};
  const rawCode = ownProp(source, 'code');
  if (typeof rawCode === 'string') {
    const cleanCode = rawCode
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 64);
    if (cleanCode) out.code = cleanCode;
  }
  const rawMessage = ownProp(source, 'message');
  if (typeof rawMessage === 'string') {
    const cleanMessage = rawMessage
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    if (cleanMessage) out.message = cleanMessage;
  }
  const rawDetails = ownProp(source, 'details');
  if (typeof rawDetails === 'string') {
    out.details = rawDetails.slice(0, 256);
  }
  const rawHint = ownProp(source, 'hint');
  if (typeof rawHint === 'string') {
    const cleanHint = rawHint
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 256);
    if (cleanHint) out.hint = cleanHint;
  }
  const rawStatus = ownProp(source, 'status');
  if (typeof rawStatus === 'number' && Number.isFinite(rawStatus)) {
    out.status = Math.trunc(rawStatus);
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

  if (!isPlainRecord(rawResult)) {
    return {
      data: null,
      error: {
        code: 'INVALID_RPC_RESPONSE',
        message: 'Invalid observation RPC response.',
      },
    };
  }

  const rawError = ownProp(rawResult, 'error');
  const rawData = ownProp(rawResult, 'data');

  if (rawError !== undefined && rawError !== null) {
    const safeError = extractSafeRpcError(rawError);
    return {
      data: null,
      error: safeError ?? {
        code: 'INVALID_RPC_ERROR',
        message: 'Invalid observation RPC error.',
      },
    };
  }

  const safeData =
    rawData === undefined ? null : (copySafeOwnValue(rawData) ?? null);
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
  const code = typeof rawCode === 'string' ? rawCode : null;
  const details = typeof rawDetails === 'string' ? rawDetails : null;
  log.warn('extension observation rpc refused', {
    code: code ? code.slice(0, 16) : null,
  });
  if (isMissingRpcError(safeError)) return unavailableResponse(request);
  if (code === '54000') {
    // The per-submitter and per-network limits are hourly; the global
    // register brake (DETAIL "submitter") is per minute.
    return rateLimitExceededResponse(
      'Too many requests; try again later.',
      observationHeaders(request),
      details === 'submitter' ? 60 : 3600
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
