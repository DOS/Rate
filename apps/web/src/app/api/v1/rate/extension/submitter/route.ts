import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  callObservationRpc,
  hasNetworkHashSalt,
  ingestKey,
  isExtensionObservationsEnabled,
  isJsonRequest,
  isWebPageOrigin,
  networkHashFor,
  notEnabledResponse,
  notJsonResponse,
  observationHeaders,
  observationOptions,
  observationResponse,
  parseSubmitterId,
  rpcFailureResponse,
  unavailableResponse,
  webPageRefusedResponse,
} from '@/server/rate/extension-observations';
import { createLogger, serializeError } from '@/lib/logger';

const log = createLogger('api.extension.submitter');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_BODY_DEPTH = 6;
const MAX_BODY_KEYS = 64;
const MAX_BODY_ARRAY_ITEMS = 128;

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

function safeIsRequest(value: unknown): value is Request {
  try {
    return value instanceof Request;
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

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_BODY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    const len = safeArrayLength(value);
    const out: unknown[] = [];
    if (len === 0) return out;
    let ownKeys: string[];
    try {
      ownKeys = Object.getOwnPropertyNames(value);
    } catch {
      return out;
    }
    const indices: number[] = [];
    for (let i = 0; i < ownKeys.length; i += 1) {
      const k = ownKeys[i];
      if (typeof k === 'string' && isArrayIndexKey(k, len)) {
        appendItem(indices, Number.parseInt(k, 10));
      }
    }
    indices.sort((a, b) => a - b);
    const limit = Math.min(indices.length, MAX_BODY_ARRAY_ITEMS);
    for (let i = 0; i < limit; i += 1) {
      const idx = indices[i];
      if (idx === undefined) continue;
      let entry: unknown;
      try {
        entry = value[idx];
      } catch {
        continue;
      }
      appendItem(out, sanitizeJsonValue(entry, depth + 1));
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out = Object.create(null) as Record<string, unknown>;
    const limit = Math.min(keys.length, MAX_BODY_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (UNSAFE_KEYS.has(cleanKey)) continue;
      let prop: unknown;
      try {
        prop = value[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }

  return undefined;
}

function safeObservationRequest(request: unknown): Request | null {
  if (!safeIsRequest(request)) return null;
  try {
    const headers: unknown = request.headers;
    if (!(headers instanceof Headers)) return null;
    // Touch common header reads inside try/catch to catch hostile proxies or getters
    headers.get('origin');
    headers.get('content-type');
    return request;
  } catch {
    return null;
  }
}

function safeExtractClientIp(request: Request): string {
  let headers: Headers;
  try {
    headers = request.headers;
  } catch {
    return 'unknown';
  }
  const rawKey = extractClientRateLimitKey(headers);
  return typeof rawKey === 'string'
    ? sanitizeLoneSurrogates(rawKey)
    : 'unknown';
}

function safeSerializeCaughtError(err: unknown): unknown {
  try {
    return serializeError(safeIsError(err) ? err : String(err));
  } catch {
    return { message: 'Unexpected extension submitter error' };
  }
}

// Best-effort per-instance brakes; the RPCs hold the real limits.
const registerLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 10,
  maxBuckets: 2_000,
});
const deleteLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 10,
  maxBuckets: 2_000,
});

export function OPTIONS(request: Request) {
  return observationOptions(safeObservationRequest(request));
}

/**
 * POST /api/v1/rate/extension/submitter: a new pseudonymous submitter id for
 * an install that opted in (DOS/Rate#1606). No body; the server creates the
 * id and records when, and the RPC limits new ids per network.
 */
export async function POST(request: Request) {
  const safeReq = safeObservationRequest(request);
  if (!isExtensionObservationsEnabled()) return notEnabledResponse(safeReq);
  if (!safeReq) return rpcFailureResponse(null, {});
  if (isWebPageOrigin(safeReq)) return webPageRefusedResponse(safeReq);
  const key = ingestKey();
  if (!key || !hasNetworkHashSalt()) return unavailableResponse(safeReq);
  const clientIp = safeExtractClientIp(safeReq);
  if (!registerLimiter.allow(clientIp)) {
    return rateLimitExceededResponse(
      'Too many requests; try again in a minute.',
      observationHeaders(safeReq)
    );
  }
  try {
    const rpcResult = await callObservationRpc('register_extension_submitter', {
      p_ingest_key: key,
      p_network_hash: networkHashFor(clientIp),
    });
    const rpcError = isPlainRecord(rpcResult)
      ? safeGetOwn(rpcResult, 'error')
      : undefined;
    if (rpcError) {
      return rpcFailureResponse(
        safeReq,
        isPlainRecord(rpcError) ? rpcError : {}
      );
    }
    const rawData = isPlainRecord(rpcResult)
      ? safeGetOwn(rpcResult, 'data')
      : undefined;
    const cleanData =
      typeof rawData === 'string' ? sanitizeLoneSurrogates(rawData) : rawData;
    const submitterId = parseSubmitterId(cleanData);
    if (!submitterId) {
      return observationResponse(safeReq, 502, {
        ok: false,
        code: 'PERSIST_FAILED',
        error: 'Could not create a submitter id.',
      });
    }
    return observationResponse(safeReq, 200, { ok: true, submitterId });
  } catch (err) {
    log.error('register_extension_submitter failed', {
      error: safeSerializeCaughtError(err),
    });
    return rpcFailureResponse(safeReq, {});
  }
}

/**
 * DELETE /api/v1/rate/extension/submitter { submitterId }: deletes the
 * submitter and every observation it sent (the data subject's right to
 * erasure). The answer is the same whether or not the id existed.
 */
export async function DELETE(request: Request) {
  const safeReq = safeObservationRequest(request);
  if (!isExtensionObservationsEnabled()) return notEnabledResponse(safeReq);
  if (!safeReq) return notJsonResponse(null);
  if (isWebPageOrigin(safeReq)) return webPageRefusedResponse(safeReq);
  if (!isJsonRequest(safeReq)) return notJsonResponse(safeReq);
  if (!deleteLimiter.allow(safeExtractClientIp(safeReq))) {
    return rateLimitExceededResponse(
      'Too many requests; try again in a minute.',
      observationHeaders(safeReq)
    );
  }
  const body = await readBoundedJsonBody(safeReq, 1024);
  if (isPlainRecord(body) && safeGetOwn(body, 'tooLarge') === true) {
    return payloadTooLargeResponse(observationHeaders(safeReq));
  }
  const rawBodyValue = isPlainRecord(body)
    ? safeGetOwn(body, 'value')
    : undefined;
  const sanitizedBody = sanitizeJsonValue(rawBodyValue);
  const rawSubmitterId = isPlainRecord(sanitizedBody)
    ? safeGetOwn(sanitizedBody, 'submitterId')
    : undefined;
  const submitterId = parseSubmitterId(rawSubmitterId);
  if (!submitterId) {
    return observationResponse(safeReq, 400, {
      ok: false,
      code: 'INVALID_SUBMITTER',
      error: 'Provide submitterId as a uuid.',
    });
  }
  try {
    const rpcResult = await callObservationRpc('delete_extension_submitter', {
      p_submitter_id: submitterId,
    });
    const rpcError = isPlainRecord(rpcResult)
      ? safeGetOwn(rpcResult, 'error')
      : undefined;
    if (rpcError) {
      return rpcFailureResponse(
        safeReq,
        isPlainRecord(rpcError) ? rpcError : {}
      );
    }
    return observationResponse(safeReq, 200, { ok: true });
  } catch (err) {
    log.error('delete_extension_submitter failed', {
      error: safeSerializeCaughtError(err),
    });
    return rpcFailureResponse(safeReq, {});
  }
}
