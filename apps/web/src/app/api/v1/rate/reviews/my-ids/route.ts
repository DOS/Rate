import { NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateRateRequest,
  isMissingRpcError,
  mapRpcRejection,
  type RpcRejection,
} from '@/server/rate/request-auth';
import { createLogger, serializeError } from '@/lib/logger';
import {
  MY_REVIEW_IDS_MAX_IDS,
  parseReviewIds,
} from '@/lib/review-value-display';

const log = createLogger('api.reviews.my-ids');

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

const MAX_RPC_ROWS = MY_REVIEW_IDS_MAX_IDS * 2;

// Ownership answers belong to the signed-in caller only: never cached or shared.
const MY_IDS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

const MY_IDS_REJECTIONS: Record<string, RpcRejection> = Object.assign(
  Object.create(null) as Record<string, RpcRejection>,
  {
    '42501': {
      status: 403,
      code: 'FORBIDDEN',
      error:
        'Bạn cần đăng nhập bằng tài khoản thật để kiểm tra quyền đánh giá.',
    },
    '22023': {
      status: 400,
      code: 'INVALID_IDS',
      error: 'Provide ids: up to 200 review uuids',
    },
  }
);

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
  return new NextResponse(null, { status: 204, headers: MY_IDS_HEADERS });
}

function fail(status: number, code: string, error: string) {
  const payload: Record<string, unknown> = {};
  setOwnProperty(payload, 'ok', false);
  setOwnProperty(payload, 'error', error);
  setOwnProperty(payload, 'code', code);
  return NextResponse.json(payload, { status, headers: MY_IDS_HEADERS });
}

/**
 * POST { ids: uuid[] }: returns the subset of `ids` authored by the signed-in
 * user (`origin = 'community'`) via `rate.my_review_ids` using the caller's JWT.
 * Never exposes other users' identities or unowned review IDs.
 */
export async function POST(request: Request) {
  try {
    const body = await readBoundedJsonBody(request, 16 * 1024);
    if (!isPlainRecord(body)) {
      return fail(400, 'INVALID_IDS', 'Provide ids: up to 200 review uuids');
    }
    if (safeGetOwn(body, 'tooLarge') === true) {
      return payloadTooLargeResponse(MY_IDS_HEADERS);
    }
    const bodyValue = safeGetOwn(body, 'value');
    const rawIds = isPlainRecord(bodyValue)
      ? safeGetOwn(bodyValue, 'ids')
      : undefined;
    const ids = parseReviewIds(rawIds, MY_REVIEW_IDS_MAX_IDS);
    if (!ids) {
      return fail(400, 'INVALID_IDS', 'Provide ids: up to 200 review uuids');
    }

    const auth = await authenticateRateRequest(
      request,
      'check your review ownership',
      MY_IDS_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (ids.length === 0) {
      const emptyPayload: Record<string, unknown> = {};
      setOwnProperty(emptyPayload, 'ok', true);
      setOwnProperty(emptyPayload, 'ids', []);
      return NextResponse.json(emptyPayload, { headers: MY_IDS_HEADERS });
    }

    const rpcResult = await auth.rateClient.rpc('my_review_ids', {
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
          'REVIEW_OWNERSHIP_UNAVAILABLE',
          'Review ownership check unavailable'
        );
      }
      const rejection = mapRpcRejection(rpcError, MY_IDS_REJECTIONS);
      if (rejection) {
        return fail(rejection.status, rejection.code, rejection.error);
      }
      log.error('my_review_ids failed', {
        error: safeSerializeCaughtError(rpcError),
      });
      return fail(502, 'READ_FAILED', 'Could not verify review ownership');
    }

    const asked = new Set<string>(ids);
    const ownedSet = new Set<string>();
    const rows = denseArrayItems<unknown>(rpcData, MAX_RPC_ROWS);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row)) continue;
      const rawReviewId = safeGetOwn(row, 'review_id');
      const id =
        typeof rawReviewId === 'string'
          ? sanitizeLoneSurrogates(rawReviewId).toLowerCase()
          : '';
      if (id && asked.has(id)) {
        ownedSet.add(id);
      }
    }

    const ownedIds: string[] = [];
    for (const ownedId of ownedSet) {
      appendItem(ownedIds, ownedId);
    }

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'ids', ownedIds);
    return NextResponse.json(payload, { headers: MY_IDS_HEADERS });
  } catch (error) {
    log.error('POST failed', { error: safeSerializeCaughtError(error) });
    return fail(500, 'INTERNAL_ERROR', 'Could not verify review ownership');
  }
}
