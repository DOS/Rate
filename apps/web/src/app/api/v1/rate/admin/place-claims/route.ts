import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_CLAIM_REVIEWED_BY_MAX,
  PLACE_CLAIM_REVIEW_NOTE_MAX,
  PLACE_CLAIM_REVIEW_STATUSES,
  PLACE_CLAIM_STATUSES,
  buildPlaceClaimsResponseHeaders,
  getPlaceClaimsAdminClient,
  listAdminPlaceClaims,
  reviewAdminPlaceClaim,
  verifyPlaceClaimAdminSecret,
  type PlaceClaimReviewStatus,
  type PlaceClaimStatus,
} from '@/server/rate/place-claims';
import {
  isValidUuid,
  sanitizePlacePhotoText,
} from '@/server/rate/place-photos';

const log = createLogger('api.admin.place-claims');

const ALLOWED_METHODS = 'GET, PATCH, OPTIONS';
const MAX_PATCH_BODY_BYTES = 8_192;
const MAX_REQUEST_URL_LENGTH = 2_048;
const MAX_QUERY_PARAMS = 32;
const MAX_STATUS_LENGTH = 64;
const MAX_CLAIM_ID_LENGTH = 64;
const MAX_LIMIT_PARAM_LENGTH = 16;
const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const MAX_SERVICE_CLAIMS = 500;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const LIST_CLAIMS_TIMEOUT_MS = 10_000;
const REVIEW_CLAIM_TIMEOUT_MS = 15_000;

const STRICT_INT_RE = /^-?\d+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;

// DOS/Rate#4098, DOS/Rate#5519: every exported handler runs inside a top-level
// try/catch so an unexpected throw (header building, params, auth, body read or
// DB client) returns a sanitized 500 with `Cache-Control: private, no-store`
// and `X-Content-Type-Options: nosniff`, never a raw error message or a
// cacheable framework error page.
const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

type SearchParamsResult =
  | { readonly ok: true; readonly params: URLSearchParams }
  | { readonly ok: false };

type UpstreamCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly timedOut: true }
  | { readonly ok: false; readonly timedOut: false; readonly error: unknown };

interface NormalizedServiceError {
  readonly status: number;
  readonly exactSchemaUnavailable: boolean;
  readonly error: string;
  readonly code: string;
}

function safeLogError(
  message: string,
  meta?: Record<string, unknown>,
  rawError?: unknown
): void {
  try {
    const payload =
      rawError !== undefined
        ? { ...meta, error: serializeError(rawError) }
        : meta;
    log.error(message, payload);
  } catch {
    // Ignore logger failure on adversarial error objects.
  }
}

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase());
}

function safeHasUnsafeOwnKey(value: object): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !safeHasUnsafeOwnKey(value);
}

function readOwnPropSafe(
  record: Record<string, unknown>,
  key: string
): SafePropRead {
  if (isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(record) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function internalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: { ...FALLBACK_NO_STORE_HEADERS } }
  );
}

function ensurePrivateNoStore<T extends Response>(response: T): Response {
  try {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  } catch {
    try {
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', 'private, no-store');
      headers.set('X-Content-Type-Options', 'nosniff');
      const status =
        typeof response.status === 'number' &&
        Number.isSafeInteger(response.status) &&
        response.status >= 200 &&
        response.status <= 599
          ? response.status
          : 500;
      const body =
        status === 204 || status === 205 || status === 304
          ? null
          : response.body;
      return new NextResponse(body, { status, headers });
    } catch {
      return internalErrorResponse();
    }
  }
}

function buildRouteResponseHeaders(request: NextRequest): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  const built = buildPlaceClaimsResponseHeaders(request, ALLOWED_METHODS);
  const headers: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
  };
  if (isStrictPlainRecord(built.headers)) {
    for (const key of Object.keys(built.headers)) {
      if (isUnsafeKey(key)) continue;
      const prop = readOwnPropSafe(built.headers, key);
      if (prop.ok && prop.present && typeof prop.value === 'string') {
        headers[key] = prop.value;
      }
    }
  }
  headers['Cache-Control'] = 'private, no-store';
  headers['X-Content-Type-Options'] = 'nosniff';
  if (!Object.hasOwn(headers, 'Vary')) {
    headers.Vary = 'Origin';
  }
  return {
    headers,
    origin: typeof built.origin === 'string' ? built.origin : null,
    originAllowed: built.originAllowed === true,
  };
}

function originNotAllowedResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
    { status: 403, headers }
  );
}

function copyBoundedSearchParams(
  rawParams: URLSearchParams
): SearchParamsResult {
  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    for (const [key, value] of rawParams.entries()) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { ok: false };
      }
      if (typeof key !== 'string' || typeof value !== 'string') {
        return { ok: false };
      }
      totalChars += key.length + value.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { ok: false };
      }
      clean.append(key, value);
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, params: clean };
}

function extractBoundedSearchParams(
  request: NextRequest | Request
): SearchParamsResult {
  let urlThrew = false;
  let rawUrl: string | null = null;
  try {
    const candidateUrl = (request as { url?: unknown }).url;
    if (candidateUrl !== undefined && candidateUrl !== null) {
      if (typeof candidateUrl !== 'string') {
        return { ok: false };
      }
      if (
        candidateUrl.length > MAX_REQUEST_URL_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(candidateUrl) ||
        HAS_LONE_SURROGATE_RE.test(candidateUrl)
      ) {
        return { ok: false };
      }
      rawUrl = candidateUrl;
    }
  } catch {
    urlThrew = true;
  }

  let nextUrlThrew = false;
  try {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined && nextUrl !== null) {
      if (typeof nextUrl !== 'object') {
        return { ok: false };
      }
      const href = (nextUrl as { href?: unknown }).href;
      if (typeof href === 'string') {
        if (
          href.length > MAX_REQUEST_URL_LENGTH ||
          HAS_CONTROL_CHAR_RE.test(href) ||
          HAS_LONE_SURROGATE_RE.test(href)
        ) {
          return { ok: false };
        }
      }
      const searchParams = (nextUrl as { searchParams?: unknown }).searchParams;
      if (
        searchParams &&
        typeof searchParams === 'object' &&
        typeof (searchParams as URLSearchParams).entries === 'function'
      ) {
        return copyBoundedSearchParams(searchParams as URLSearchParams);
      }
      return { ok: false };
    }
  } catch {
    nextUrlThrew = true;
  }

  if (rawUrl !== null) {
    if (rawUrl.length === 0) {
      return { ok: true, params: new URLSearchParams() };
    }
    try {
      const parsed = new URL(rawUrl, 'https://rate.vn');
      return copyBoundedSearchParams(parsed.searchParams);
    } catch {
      return { ok: false };
    }
  }

  if (urlThrew || nextUrlThrew) {
    return { ok: false };
  }

  return { ok: true, params: new URLSearchParams() };
}

function parseLimitParam(raw: string | null): number {
  if (
    raw === null ||
    raw.length > MAX_LIMIT_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return DEFAULT_LIMIT;
  }
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return DEFAULT_LIMIT;
  }
  return Math.max(MIN_LIMIT, Math.min(parsed, MAX_LIMIT));
}

function parseOptionalBoundedStringField(
  record: Record<string, unknown>,
  key: string,
  maxLength: number
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  const prop = readOwnPropSafe(record, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === undefined || prop.value === null) {
    return { ok: true, value: null };
  }
  if (typeof prop.value !== 'string') {
    return { ok: false };
  }
  if (
    prop.value.length > maxLength ||
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value)
  ) {
    return { ok: false };
  }
  const trimmed = prop.value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  return {
    ok: true,
    value: sanitizePlacePhotoText(trimmed, maxLength),
  };
}

async function runWithTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number
): Promise<UpstreamCallResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  return new Promise<UpstreamCallResult<T>>((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, timedOut: true });
    }, timeoutMs);

    let promise: Promise<T>;
    try {
      promise = Promise.resolve(work());
    } catch (error) {
      if (!settled) {
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve({ ok: false, timedOut: false, error });
      }
      return;
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve({ ok: false, timedOut: false, error });
      }
    );
  });
}

function normalizeServiceError(
  result: Record<string, unknown>,
  fallbackError: string,
  fallbackCode: string
): NormalizedServiceError {
  const statusProp = readOwnPropSafe(result, 'status');
  const validStatus =
    statusProp.ok &&
    statusProp.present &&
    typeof statusProp.value === 'number' &&
    !Object.is(statusProp.value, -0) &&
    Number.isSafeInteger(statusProp.value) &&
    statusProp.value >= 400 &&
    statusProp.value <= 599
      ? statusProp.value
      : null;

  const status = validStatus ?? 503;

  const errorProp = readOwnPropSafe(result, 'error');
  const rawError =
    errorProp.ok && errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = rawError || fallbackError;

  const codeProp = readOwnPropSafe(result, 'code');
  let code = fallbackCode;
  let exactRawCode: string | null = null;
  if (
    codeProp.ok &&
    codeProp.present &&
    typeof codeProp.value === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(codeProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(codeProp.value)
  ) {
    const trimmedCode = codeProp.value.trim();
    if (SAFE_ERROR_CODE_RE.test(trimmedCode)) {
      code = trimmedCode;
      exactRawCode = trimmedCode;
    }
  }

  return {
    status,
    exactSchemaUnavailable:
      validStatus === 503 && exactRawCode === 'schema_unavailable',
    error,
    code,
  };
}

function extractSafeClaimsArray(
  value: unknown
): Record<string, unknown>[] | null {
  if (!safeIsArray(value) || safeHasUnsafeOwnKey(value)) return null;
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_SERVICE_CLAIMS
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  const claims: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(value, String(i));
      entry = present ? value[i] : undefined;
    } catch {
      return null;
    }
    if (!present || !isStrictPlainRecord(entry)) {
      return null;
    }
    claims.push(entry);
  }
  return claims;
}

async function handleOptions(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }
  return new NextResponse(null, { status: 204, headers });
}

async function handleGet(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }

  const secretCheck = verifyPlaceClaimAdminSecret(request);
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }

  const queryResult = extractBoundedSearchParams(request);
  if (!queryResult.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid query parameters',
        code: 'INVALID_QUERY',
      },
      { status: 400, headers }
    );
  }

  const rawStatusParam = queryResult.params.get('status');
  let statusFilter: PlaceClaimStatus | null = null;
  if (rawStatusParam !== null) {
    if (
      rawStatusParam.length > MAX_STATUS_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawStatusParam) ||
      HAS_LONE_SURROGATE_RE.test(rawStatusParam)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid status filter. Must be "pending", "verified", "rejected", or "revoked".',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }
    const trimmedStatus = rawStatusParam.trim();
    if (trimmedStatus !== '') {
      if (!PLACE_CLAIM_STATUSES.includes(trimmedStatus as PlaceClaimStatus)) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Invalid status filter. Must be "pending", "verified", "rejected", or "revoked".',
            code: 'INVALID_STATUS',
          },
          { status: 400, headers }
        );
      }
      statusFilter = trimmedStatus as PlaceClaimStatus;
    }
  }

  const limit = parseLimitParam(queryResult.params.get('limit'));

  const adminClient = getPlaceClaimsAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      { ok: true, data: { claims: [] } },
      { status: 200, headers }
    );
  }

  const outcome = await runWithTimeout(
    () =>
      listAdminPlaceClaims(adminClient, {
        status: statusFilter,
        limit,
      }),
    LIST_CLAIMS_TIMEOUT_MS
  );

  if (!outcome.ok) {
    if (outcome.timedOut) {
      safeLogError('timed out querying business claims queue', {
        status: statusFilter,
        limit,
        timeoutMs: LIST_CLAIMS_TIMEOUT_MS,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service timed out',
          code: 'UPSTREAM_TIMEOUT',
        },
        { status: 503, headers }
      );
    }
    safeLogError(
      'unexpected error querying business claims queue',
      { status: statusFilter, limit },
      outcome.error
    );
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }

  const rawResult: unknown = outcome.value;
  if (!isStrictPlainRecord(rawResult)) {
    safeLogError('malformed response from listAdminPlaceClaims');
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not load business claims',
        code: 'QUERY_FAILED',
      },
      { status: 503, headers }
    );
  }

  const okProp = readOwnPropSafe(rawResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    safeLogError('missing or invalid ok flag from listAdminPlaceClaims');
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not load business claims',
        code: 'QUERY_FAILED',
      },
      { status: 503, headers }
    );
  }

  if (!okProp.value) {
    const errResult = normalizeServiceError(
      rawResult,
      'Could not load business claims',
      'QUERY_FAILED'
    );
    if (errResult.exactSchemaUnavailable) {
      return NextResponse.json(
        { ok: true, data: { claims: [] } },
        { status: 200, headers }
      );
    }
    safeLogError('failed to query business claims queue', {
      code: errResult.code,
      status: errResult.status,
    });
    return NextResponse.json(
      { ok: false, error: errResult.error, code: errResult.code },
      { status: errResult.status, headers }
    );
  }

  const claimsProp = readOwnPropSafe(rawResult, 'claims');
  const claims =
    claimsProp.ok && claimsProp.present
      ? extractSafeClaimsArray(claimsProp.value)
      : null;
  if (!claims) {
    safeLogError('invalid claims payload from listAdminPlaceClaims');
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not load business claims',
        code: 'QUERY_FAILED',
      },
      { status: 503, headers }
    );
  }

  return NextResponse.json(
    { ok: true, data: { claims } },
    { status: 200, headers }
  );
}

async function handlePatch(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }

  const secretCheck = verifyPlaceClaimAdminSecret(request);
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }

  const bodyResult = await readBoundedJsonBody(request, MAX_PATCH_BODY_BYTES);
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const payload = bodyResult.value;
  if (!isStrictPlainRecord(payload)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
      { status: 400, headers }
    );
  }

  const claimIdProp = readOwnPropSafe(payload, 'claim_id');
  if (
    !claimIdProp.ok ||
    !claimIdProp.present ||
    typeof claimIdProp.value !== 'string' ||
    claimIdProp.value.length > MAX_CLAIM_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(claimIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(claimIdProp.value)
  ) {
    return NextResponse.json(
      { ok: false, error: 'Invalid claim_id', code: 'INVALID_CLAIM_ID' },
      { status: 400, headers }
    );
  }
  const claimId = claimIdProp.value.trim();
  if (!isValidUuid(claimId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid claim_id', code: 'INVALID_CLAIM_ID' },
      { status: 400, headers }
    );
  }

  const statusProp = readOwnPropSafe(payload, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'string' ||
    statusProp.value.length > MAX_STATUS_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(statusProp.value) ||
    HAS_LONE_SURROGATE_RE.test(statusProp.value)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid status. Must be "verified", "rejected", or "revoked".',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }
  const status = statusProp.value.trim();
  if (!PLACE_CLAIM_REVIEW_STATUSES.includes(status as PlaceClaimReviewStatus)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid status. Must be "verified", "rejected", or "revoked".',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }

  const reviewedByResult = parseOptionalBoundedStringField(
    payload,
    'reviewed_by',
    PLACE_CLAIM_REVIEWED_BY_MAX
  );
  if (!reviewedByResult.ok) {
    return NextResponse.json(
      { ok: false, error: 'Invalid reviewed_by', code: 'INVALID_REVIEWED_BY' },
      { status: 400, headers }
    );
  }

  const noteResult = parseOptionalBoundedStringField(
    payload,
    'note',
    PLACE_CLAIM_REVIEW_NOTE_MAX
  );
  if (!noteResult.ok) {
    return NextResponse.json(
      { ok: false, error: 'Invalid note', code: 'INVALID_NOTE' },
      { status: 400, headers }
    );
  }

  const adminClient = getPlaceClaimsAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Business claims service is not configured',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }

  const outcome = await runWithTimeout(
    () =>
      reviewAdminPlaceClaim(adminClient, {
        claimId,
        status: status as PlaceClaimReviewStatus,
        reviewedBy: reviewedByResult.value,
        note: noteResult.value,
      }),
    REVIEW_CLAIM_TIMEOUT_MS
  );

  if (!outcome.ok) {
    if (outcome.timedOut) {
      safeLogError('timed out reviewing place claim', {
        claimId,
        status,
        timeoutMs: REVIEW_CLAIM_TIMEOUT_MS,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service timed out',
          code: 'UPSTREAM_TIMEOUT',
        },
        { status: 503, headers }
      );
    }
    safeLogError(
      'unexpected error reviewing place claim',
      { claimId, status },
      outcome.error
    );
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }

  const rawResult: unknown = outcome.value;
  if (!isStrictPlainRecord(rawResult)) {
    safeLogError('malformed response from reviewAdminPlaceClaim', {
      claimId,
      status,
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not update business claim',
        code: 'UPDATE_FAILED',
      },
      { status: 503, headers }
    );
  }

  const okProp = readOwnPropSafe(rawResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    safeLogError('missing or invalid ok flag from reviewAdminPlaceClaim', {
      claimId,
      status,
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not update business claim',
        code: 'UPDATE_FAILED',
      },
      { status: 503, headers }
    );
  }

  if (!okProp.value) {
    const errResult = normalizeServiceError(
      rawResult,
      'Could not update business claim',
      'UPDATE_FAILED'
    );
    return NextResponse.json(
      { ok: false, error: errResult.error, code: errResult.code },
      { status: errResult.status, headers }
    );
  }

  const claimProp = readOwnPropSafe(rawResult, 'claim');
  if (
    !claimProp.ok ||
    !claimProp.present ||
    !isStrictPlainRecord(claimProp.value)
  ) {
    safeLogError('invalid claim payload from reviewAdminPlaceClaim', {
      claimId,
      status,
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not update business claim',
        code: 'UPDATE_FAILED',
      },
      { status: 503, headers }
    );
  }

  return NextResponse.json(
    { ok: true, data: { claim: claimProp.value } },
    { status: 200, headers }
  );
}

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place claims OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleGet(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place claims GET',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handlePatch(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place claims PATCH',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}
