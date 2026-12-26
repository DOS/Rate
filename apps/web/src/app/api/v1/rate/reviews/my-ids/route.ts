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
import {
  appendItem,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.reviews.my-ids');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const MAX_RPC_ROWS = MY_REVIEW_IDS_MAX_IDS * 2;
const TRANSIENT_RPC_STATUSES: ReadonlySet<number> = new Set([0, 429, 503, 504]);

type OwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

type ValidatedRpcArrayEnvelope =
  | { readonly ok: true; readonly data: readonly unknown[] }
  | {
      readonly ok: false;
      readonly kind: 'malformed';
      readonly error: Error;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'transient';
      readonly error: unknown;
      readonly status: number;
    }
  | {
      readonly ok: false;
      readonly kind: 'rpc_error';
      readonly error: unknown;
      readonly status: number | null;
    };

function readOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
): OwnPropRead {
  if (UNSAFE_KEYS.has(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, status: null };
  }
  if (Object.is(raw, -0)) {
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

function readErrorTransientStatus(error: unknown): number | null {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return null;
  }
  try {
    if (!Object.hasOwn(error, 'status')) {
      return null;
    }
    const parsed = parseEnvelopeHttpStatus(
      (error as Record<string, unknown>).status
    );
    return parsed.ok &&
      parsed.status !== null &&
      TRANSIENT_RPC_STATUSES.has(parsed.status)
      ? parsed.status
      : null;
  } catch {
    return null;
  }
}

function isReadableArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    const len = value.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function validateRpcArrayEnvelope(raw: unknown): ValidatedRpcArrayEnvelope {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error('Malformed PostgREST RPC response envelope'),
      status: null,
    };
  }

  const dataProp = readOwnEnvelopeProp(raw, 'data');
  const errorProp = readOwnEnvelopeProp(raw, 'error');
  const statusProp = readOwnEnvelopeProp(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error('Unreadable PostgREST RPC response envelope'),
      status: null,
    };
  }

  if (!dataProp.present || !errorProp.present) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error(
        'PostgREST RPC response envelope missing required data or error property'
      ),
      status: null,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error('Invalid PostgREST RPC response HTTP status'),
      status: null,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (status !== null && TRANSIENT_RPC_STATUSES.has(status)) {
    return {
      ok: false,
      kind: 'transient',
      error: hasError
        ? rawError
        : new Error(`PostgREST RPC transient outage (HTTP ${status})`),
      status,
    };
  }

  if (hasError) {
    if (status === null) {
      const errorTransientStatus = readErrorTransientStatus(rawError);
      if (errorTransientStatus !== null) {
        return {
          ok: false,
          kind: 'transient',
          error: rawError,
          status: errorTransientStatus,
        };
      }
    }
    return {
      ok: false,
      kind: 'rpc_error',
      error: rawError,
      status,
    };
  }

  if (status !== null && (status === 204 || status < 200 || status >= 300)) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error(`PostgREST RPC unexpected HTTP status ${status}`),
      status,
    };
  }

  if (!isReadableArray(dataProp.value)) {
    return {
      ok: false,
      kind: 'malformed',
      error: new Error('PostgREST RPC response data is not an array'),
      status,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
  };
}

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
      return NextResponse.json(emptyPayload, {
        status: 200,
        headers: MY_IDS_HEADERS,
      });
    }

    const rpcResult = await auth.rateClient.rpc('my_review_ids', {
      p_review_ids: ids,
    });
    const envelope = validateRpcArrayEnvelope(rpcResult);

    if (!envelope.ok) {
      if (envelope.kind === 'transient') {
        log.error('my_review_ids transient outage', {
          status: envelope.status,
          error: safeSerializeCaughtError(envelope.error),
        });
        return fail(
          503,
          'REVIEW_OWNERSHIP_UNAVAILABLE',
          'Review ownership check unavailable'
        );
      }
      if (envelope.kind === 'rpc_error') {
        if (isMissingRpcError(envelope.error as { code?: string })) {
          return fail(
            503,
            'REVIEW_OWNERSHIP_UNAVAILABLE',
            'Review ownership check unavailable'
          );
        }
        if (
          envelope.status === null ||
          (envelope.status >= 400 && envelope.status < 500)
        ) {
          const rejection = mapRpcRejection(
            envelope.error as { code?: string },
            MY_IDS_REJECTIONS
          );
          if (rejection) {
            return fail(rejection.status, rejection.code, rejection.error);
          }
        }
      }
      log.error('my_review_ids failed', {
        ...(envelope.status !== null ? { status: envelope.status } : {}),
        error: safeSerializeCaughtError(envelope.error),
      });
      return fail(502, 'READ_FAILED', 'Could not verify review ownership');
    }

    const asked = new Set<string>(ids);
    const ownedSet = new Set<string>();
    const rows = denseArrayItems<unknown>(envelope.data, MAX_RPC_ROWS);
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
    return NextResponse.json(payload, { status: 200, headers: MY_IDS_HEADERS });
  } catch (error) {
    log.error('POST failed', { error: safeSerializeCaughtError(error) });
    return fail(500, 'INTERNAL_ERROR', 'Could not verify review ownership');
  }
}
