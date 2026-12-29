import { parseExtensionObservationV1 } from '@repo/shared-data/rules';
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

const log = createLogger('api.extension.observation');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 128;
const MAX_BODY_ARRAY_ITEMS = 256;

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
    return { message: 'Unexpected extension observation error' };
  }
}

// Best-effort per-instance brake; the RPC holds the per-submitter and
// per-network limits.
const observationLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 2_000,
});

export function OPTIONS(request: Request) {
  return observationOptions(safeObservationRequest(request));
}

/**
 * POST /api/v1/rate/extension/observation { submitterId, observation }
 * (DOS/Rate#1606). The observation must be an ExtensionObservation v1; it is
 * stored in the quarantine, never as a public price. The raw IP is not sent
 * on: only a salted hash of its network range goes to the RPC.
 */
export async function POST(request: Request) {
  const safeReq = safeObservationRequest(request);
  if (!isExtensionObservationsEnabled()) return notEnabledResponse(safeReq);
  if (!safeReq) return notJsonResponse(null);
  if (isWebPageOrigin(safeReq)) return webPageRefusedResponse(safeReq);
  if (!isJsonRequest(safeReq)) return notJsonResponse(safeReq);
  const key = ingestKey();
  if (!key || !hasNetworkHashSalt()) return unavailableResponse(safeReq);
  const clientIp = safeExtractClientIp(safeReq);
  const rateLimit = observationLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many observations; try again in a minute.',
      observationHeaders(safeReq),
      rateLimit.resetSeconds,
      {
        limit: rateLimit.limit,
        resetSeconds: rateLimit.resetSeconds,
        windowSeconds: 60,
      }
    );
  }
  const body = await readBoundedJsonBody(safeReq, 8 * 1024);
  if (isPlainRecord(body) && safeGetOwn(body, 'tooLarge') === true) {
    return payloadTooLargeResponse(observationHeaders(safeReq));
  }
  const rawBodyValue = isPlainRecord(body)
    ? safeGetOwn(body, 'value')
    : undefined;
  const sanitizedBody = sanitizeJsonValue(rawBodyValue);
  const raw = isPlainRecord(sanitizedBody) ? sanitizedBody : {};
  const submitterId = parseSubmitterId(safeGetOwn(raw, 'submitterId'));
  if (!submitterId) {
    return observationResponse(safeReq, 400, {
      ok: false,
      code: 'INVALID_SUBMITTER',
      error: 'Provide submitterId as a uuid.',
    });
  }
  const parsed = parseExtensionObservationV1(safeGetOwn(raw, 'observation'));
  if (!parsed.ok) {
    return observationResponse(safeReq, 400, {
      ok: false,
      code: 'INVALID_OBSERVATION',
      error: 'The observation was refused.',
      field: parsed.field,
    });
  }
  try {
    const rpcResult = await callObservationRpc('submit_extension_observation', {
      p_ingest_key: key,
      p_submitter_id: submitterId,
      p_observation: parsed.value,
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
    if (!isPlainRecord(rawData)) {
      return observationResponse(safeReq, 502, {
        ok: false,
        code: 'PERSIST_FAILED',
        error: 'Could not store the observation.',
      });
    }
    const storedStatus = safeGetOwn(rawData, 'status');
    return observationResponse(safeReq, 200, {
      ok: true,
      status: storedStatus === 'quarantined' ? 'quarantined' : 'received',
    });
  } catch (err) {
    log.error('submit_extension_observation failed', {
      error: safeSerializeCaughtError(err),
    });
    return rpcFailureResponse(safeReq, {});
  }
}
