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
const ERROR_HTTP_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type OwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

type ErrorTransientStatusRead =
  | {
      readonly ok: true;
      readonly transientStatus: number | null;
      readonly errorStatus: number | null;
    }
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
      readonly errorStatus: number | null;
    };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function readOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
): OwnPropRead {
  if (isUnsafeKey(key) || isUnsafeKey(sanitizeLoneSurrogates(key))) {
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

function parseErrorHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    return parseEnvelopeHttpStatus(raw);
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    const trimmed = raw.trim();
    if (!ERROR_HTTP_STATUS_STR_RE.test(trimmed)) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(trimmed) };
  }
  return { ok: false, status: null };
}

function readErrorTransientStatus(error: unknown): ErrorTransientStatusRead {
  if (error === null || typeof error !== 'object') {
    return { ok: true, transientStatus: null, errorStatus: null };
  }
  let isArr: boolean;
  try {
    isArr = Array.isArray(error);
  } catch {
    return { ok: false };
  }
  if (isArr) {
    return { ok: true, transientStatus: null, errorStatus: null };
  }
  try {
    if (!Object.hasOwn(error, 'status')) {
      return { ok: true, transientStatus: null, errorStatus: null };
    }
    const parsed = parseErrorHttpStatus(
      (error as Record<string, unknown>).status
    );
    if (!parsed.ok) {
      return { ok: false };
    }
    if (parsed.status !== null && TRANSIENT_RPC_STATUSES.has(parsed.status)) {
      return {
        ok: true,
        transientStatus: parsed.status,
        errorStatus: parsed.status,
      };
    }
    return {
      ok: true,
      transientStatus: null,
      errorStatus: parsed.status,
    };
  } catch {
    return { ok: false };
  }
}

function isClient4xxRpcErrorStatus(
  status: number | null,
  errorStatus: number | null
): boolean {
  const outerOk =
    status === null ||
    (status >= 400 && status < 500 && !TRANSIENT_RPC_STATUSES.has(status));
  const errorOk =
    errorStatus === null ||
    (errorStatus >= 400 &&
      errorStatus < 500 &&
      !TRANSIENT_RPC_STATUSES.has(errorStatus));
  return outerOk && errorOk;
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
    const errorStatusRead = readErrorTransientStatus(rawError);
    if (!errorStatusRead.ok) {
      return {
        ok: false,
        kind: 'malformed',
        error: new Error('Unreadable PostgREST RPC error status'),
        status,
      };
    }
    if (errorStatusRead.transientStatus !== null) {
      return {
        ok: false,
        kind: 'transient',
        error: rawError,
        status: errorStatusRead.transientStatus,
      };
    }
    return {
      ok: false,
      kind: 'rpc_error',
      error: rawError,
      status,
      errorStatus: errorStatusRead.errorStatus,
    };
  }

  if (
    status !== null &&
    (status === 204 || status === 205 || status < 200 || status >= 300)
  ) {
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
  if (
    isUnsafeKey(key) ||
    isUnsafeKey(sanitizeLoneSurrogates(key)) ||
    obj === null ||
    typeof obj !== 'object'
  ) {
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

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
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
      return ensurePrivateNoStore(payloadTooLargeResponse(MY_IDS_HEADERS));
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
    if (!auth.ok) return ensurePrivateNoStore(auth.response);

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
      if (
        envelope.kind === 'rpc_error' &&
        isClient4xxRpcErrorStatus(envelope.status, envelope.errorStatus)
      ) {
        if (isMissingRpcError(envelope.error as { code?: string })) {
          return fail(
            503,
            'REVIEW_OWNERSHIP_UNAVAILABLE',
            'Review ownership check unavailable'
          );
        }
        const rejection = mapRpcRejection(
          envelope.error as { code?: string },
          MY_IDS_REJECTIONS
        );
        if (rejection) {
          return fail(rejection.status, rejection.code, rejection.error);
        }
      }
      const logStatus =
        envelope.status ??
        (envelope.kind === 'rpc_error' ? envelope.errorStatus : null);
      log.error('my_review_ids failed', {
        ...(logStatus !== null ? { status: logStatus } : {}),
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
