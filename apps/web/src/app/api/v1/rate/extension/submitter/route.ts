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
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.extension.submitter');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_BODY_DEPTH = 6;
const MAX_BODY_KEYS = 64;
const MAX_BODY_ARRAY_ITEMS = 128;

function safeIsRequest(value: unknown): value is Request {
  try {
    return value instanceof Request;
  } catch {
    return false;
  }
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key) || isUnsafeKey(sanitizeLoneSurrogates(key))) {
    return undefined;
  }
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
    if (
      typeof key === 'string' &&
      !isUnsafeKey(key) &&
      !isUnsafeKey(sanitizeLoneSurrogates(key))
    ) {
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
      if (isUnsafeKey(cleanKey)) continue;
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
  const rateLimit = registerLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many requests; try again in a minute.',
      observationHeaders(safeReq),
      rateLimit.resetSeconds,
      {
        limit: rateLimit.limit,
        resetSeconds: rateLimit.resetSeconds,
        windowSeconds: 60,
      }
    );
  }
  try {
    const rpcResult = await callObservationRpc('register_extension_submitter', {
      p_ingest_key: key,
      p_network_hash: networkHashFor(clientIp),
    });
    if (!isPlainRecord(rpcResult)) {
      return rpcFailureResponse(safeReq, {});
    }
    const rpcError = safeGetOwn(rpcResult, 'error');
    if (rpcError !== undefined && rpcError !== null) {
      return rpcFailureResponse(
        safeReq,
        isPlainRecord(rpcError) ? rpcError : {}
      );
    }
    const rawData = safeGetOwn(rpcResult, 'data');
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
  const clientIp = safeExtractClientIp(safeReq);
  const rateLimit = deleteLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many requests; try again in a minute.',
      observationHeaders(safeReq),
      rateLimit.resetSeconds,
      {
        limit: rateLimit.limit,
        resetSeconds: rateLimit.resetSeconds,
        windowSeconds: 60,
      }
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
    if (!isPlainRecord(rpcResult)) {
      return rpcFailureResponse(safeReq, {});
    }
    const rpcError = safeGetOwn(rpcResult, 'error');
    if (rpcError !== undefined && rpcError !== null) {
      return rpcFailureResponse(
        safeReq,
        isPlainRecord(rpcError) ? rpcError : {}
      );
    }
    const rawData = safeGetOwn(rpcResult, 'data');
    if (
      typeof rawData !== 'number' ||
      !Number.isInteger(rawData) ||
      Object.is(rawData, -0) ||
      rawData < 0
    ) {
      return observationResponse(safeReq, 502, {
        ok: false,
        code: 'PERSIST_FAILED',
        error: 'Could not delete the submitter.',
      });
    }
    return observationResponse(safeReq, 200, { ok: true });
  } catch (err) {
    log.error('delete_extension_submitter failed', {
      error: safeSerializeCaughtError(err),
    });
    return rpcFailureResponse(safeReq, {});
  }
}
