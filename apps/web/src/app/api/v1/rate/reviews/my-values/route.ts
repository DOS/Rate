import { NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateRateRequest,
  isMissingRpcError,
} from '@/server/rate/request-auth';
import { createLogger, serializeError } from '@/lib/logger';
import { parseMyReviewValue, parseReviewIds } from '@/lib/review-value-display';

const log = createLogger('api.reviews.my-values');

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

const MAX_RPC_ROWS = 200;
const MAX_SANITIZE_DEPTH = 4;
const MAX_SANITIZE_KEYS = 64;
const MAX_SANITIZE_ARRAY_ITEMS = 64;

// The answer belongs to one signed-in writer: never cached, never shared.
const MY_VALUES_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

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

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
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
  const limit = Math.min(rawKeys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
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

function denseArrayItems<T>(input: unknown, maxItems: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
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
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const items = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const sanitized = sanitizeJsonValue(items[i], depth + 1);
      if (sanitized !== undefined) {
        appendItem(out, sanitized);
      }
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    const keys = safeOwnRecordKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      const sanitized = sanitizeJsonValue(safeGetOwn(value, key), depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, sanitizeLoneSurrogates(key), sanitized);
      }
    }
    return out;
  }
  return undefined;
}

function safeSerializeCaughtError(error: unknown): Record<string, unknown> {
  if (safeIsError(error)) {
    try {
      return serializeError(error);
    } catch {
      return { message: 'Error serialization failed' };
    }
  }
  if (isPlainRecord(error)) {
    try {
      return serializeError(error);
    } catch {
      return { message: 'Unexpected error object' };
    }
  }
  if (
    typeof error === 'string' ||
    typeof error === 'number' ||
    typeof error === 'boolean'
  ) {
    try {
      return serializeError(error);
    } catch {
      return { message: 'Unexpected primitive error' };
    }
  }
  return { message: 'Unexpected error' };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: MY_VALUES_HEADERS });
}

function fail(status: number, code: string, error: string) {
  const payload: Record<string, unknown> = {};
  setOwnProperty(payload, 'ok', false);
  setOwnProperty(payload, 'error', error);
  setOwnProperty(payload, 'code', code);
  return NextResponse.json(payload, { status, headers: MY_VALUES_HEADERS });
}

/**
 * POST { ids: uuid[] }: the value score and gaps of the caller's own reviews
 * among `ids` (DOS/Rate#1547, D7). It calls rate.my_review_values with the
 * caller's JWT, so the database answers only for reviews they wrote; other
 * ids are left out of the answer.
 */
export async function POST(request: Request) {
  try {
    const body = await readBoundedJsonBody(request, 8 * 1024);
    if (!isPlainRecord(body)) {
      return fail(400, 'INVALID_IDS', 'Provide ids: up to 100 review uuids');
    }
    if (safeGetOwn(body, 'tooLarge') === true) {
      return payloadTooLargeResponse(MY_VALUES_HEADERS);
    }
    const bodyValue = safeGetOwn(body, 'value');
    const rawIds = isPlainRecord(bodyValue)
      ? safeGetOwn(bodyValue, 'ids')
      : undefined;
    const ids = parseReviewIds(rawIds);
    if (!ids) {
      return fail(400, 'INVALID_IDS', 'Provide ids: up to 100 review uuids');
    }

    const auth = await authenticateRateRequest(
      request,
      'read your review values',
      MY_VALUES_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (ids.length === 0) {
      const emptyPayload: Record<string, unknown> = {};
      setOwnProperty(emptyPayload, 'ok', true);
      setOwnProperty(emptyPayload, 'values', []);
      return NextResponse.json(emptyPayload, { headers: MY_VALUES_HEADERS });
    }

    const rpcResult = await auth.rateClient.rpc('my_review_values', {
      p_review_ids: ids,
    });
    const rpcData = isPlainRecord(rpcResult)
      ? safeGetOwn(rpcResult, 'data')
      : undefined;
    const rpcError = isPlainRecord(rpcResult)
      ? safeGetOwn(rpcResult, 'error')
      : undefined;

    if (rpcError) {
      if (isMissingRpcError(rpcError)) {
        return fail(
          503,
          'REVIEW_VALUES_UNAVAILABLE',
          'Review values unavailable'
        );
      }
      log.error('my_review_values failed', {
        error: safeSerializeCaughtError(rpcError),
      });
      return fail(502, 'READ_FAILED', 'Could not read review values');
    }

    const asked = new Set<string>(ids);
    const values: Record<string, unknown>[] = [];
    const rows = denseArrayItems<unknown>(rpcData, MAX_RPC_ROWS);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row)) continue;
      const rawReviewId = safeGetOwn(row, 'review_id');
      const id =
        typeof rawReviewId === 'string'
          ? sanitizeLoneSurrogates(rawReviewId).toLowerCase()
          : '';
      if (!id || !asked.has(id)) continue;
      const value = parseMyReviewValue(
        safeGetOwn(row, 'value_score'),
        safeGetOwn(row, 'value_breakdown')
      );
      if (!value) continue;
      const sanitizedValue = sanitizeJsonValue(value, 0);
      if (!isPlainRecord(sanitizedValue)) continue;
      const item: Record<string, unknown> = {};
      setOwnProperty(item, 'id', id);
      const keys = safeOwnRecordKeys(sanitizedValue);
      for (let j = 0; j < keys.length; j += 1) {
        const key = keys[j];
        if (!key || key === 'id') continue;
        setOwnProperty(item, key, safeGetOwn(sanitizedValue, key));
      }
      appendItem(values, item);
    }

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'values', values);
    return NextResponse.json(payload, { headers: MY_VALUES_HEADERS });
  } catch (error) {
    log.error('POST failed', { error: safeSerializeCaughtError(error) });
    return fail(500, 'INTERNAL_ERROR', 'Could not read review values');
  }
}
