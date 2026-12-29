import { NextRequest, NextResponse } from 'next/server';
import {
  ADMIN_BUSINESS_TRANSITION_STATUSES,
  ADMIN_LISTING_TRANSITION_STATUSES,
  LISTING_MODERATION_NOTE_MAX,
  isBusinessListingStatus,
  isBusinessVerificationStatus,
  type AdminBusinessTransitionStatus,
  type AdminListingTransitionStatus,
  type BusinessListingStatus,
  type BusinessVerificationStatus,
} from '@/lib/business-directory';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  buildBusinessApiResponseHeaders,
  getBusinessesAdminClient,
  listAdminBusinessListings,
  listAdminBusinesses,
  moderateAdminBusiness,
  moderateAdminBusinessListing,
  verifyBusinessAdminSecret,
} from '@/server/rate/businesses';
import {
  isValidUuid,
  sanitizePlacePhotoText,
} from '@/server/rate/place-photos';

const log = createLogger('api.admin.businesses');

const METHODS = 'GET, PATCH, OPTIONS';
const MAX_PATCH_BODY_BYTES = 8_192;
const MAX_REQUEST_URL_LENGTH = 2_048;
const MAX_QUERY_PARAMS = 32;
const MAX_ENTITY_LENGTH = 32;
const MAX_STATUS_LENGTH = 64;
const MAX_ID_LENGTH = 64;
const MAX_LIMIT_PARAM_LENGTH = 16;
const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const MAX_REVIEWED_BY_LENGTH = 120;
const MAX_SERVICE_ROWS = 500;
const MAX_ERROR_MESSAGE_LENGTH = 240;

const STRICT_INT_RE = /^-?\d+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;

// DOS/Rate#4098, DOS/Rate#5531: every exported handler runs inside a top-level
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

function safeOwnProp(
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
  const built = buildBusinessApiResponseHeaders(request, METHODS);
  const headers: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
  };
  if (isStrictPlainRecord(built) && isStrictPlainRecord(built.headers)) {
    for (const key of Object.keys(built.headers)) {
      if (isUnsafeKey(key)) continue;
      const prop = safeOwnProp(built.headers, key);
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
  const origin =
    isStrictPlainRecord(built) && typeof built.origin === 'string'
      ? built.origin
      : null;
  const originAllowed =
    isStrictPlainRecord(built) && built.originAllowed === true;
  return { headers, origin, originAllowed };
}

function originNotAllowedResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
    { status: 403, headers }
  );
}

function invalidBodyResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
    { status: 400, headers }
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
      if (searchParams !== undefined && searchParams !== null) {
        if (
          typeof searchParams === 'object' &&
          typeof (searchParams as URLSearchParams).entries === 'function'
        ) {
          return copyBoundedSearchParams(searchParams as URLSearchParams);
        }
        return { ok: false };
      }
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

function sanitizeBoundedText(raw: string, maxLen: number): string | null {
  const cleaned = sanitizePlacePhotoText(raw, maxLen + 2);
  const safe = sliceUtf16Safe(cleaned, maxLen).trim();
  return safe.length > 0 ? safe : null;
}

function normalizeServiceError(
  result: Record<string, unknown>,
  fallbackError: string,
  fallbackCode: string,
  fallbackStatus = 503
): NormalizedServiceError {
  const statusProp = safeOwnProp(result, 'status');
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

  const status = validStatus ?? fallbackStatus;

  const errorProp = safeOwnProp(result, 'error');
  const rawError =
    errorProp.ok && errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = rawError || fallbackError;

  const codeProp = safeOwnProp(result, 'code');
  let code = fallbackCode;
  let exactSchemaCode = false;
  if (
    codeProp.ok &&
    codeProp.present &&
    typeof codeProp.value === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(codeProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(codeProp.value)
  ) {
    if (codeProp.value === 'schema_unavailable') {
      exactSchemaCode = true;
    }
    const trimmedCode = codeProp.value.trim();
    if (SAFE_ERROR_CODE_RE.test(trimmedCode)) {
      code = trimmedCode;
    }
  }

  return {
    status,
    exactSchemaUnavailable: validStatus === 503 && exactSchemaCode,
    error,
    code,
  };
}

function extractSafeRecordArray(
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
      rawLen > MAX_SERVICE_ROWS
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  const rows: Record<string, unknown>[] = [];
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
    rows.push(entry);
  }
  return rows;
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

  const secretCheck = verifyBusinessAdminSecret(request);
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
  const sp = queryResult.params;

  const rawEntityParam = sp.get('entity');
  if (
    rawEntityParam !== null &&
    (rawEntityParam.length > MAX_ENTITY_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawEntityParam) ||
      HAS_LONE_SURROGATE_RE.test(rawEntityParam))
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "businesses" or "listings".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }
  const entity = rawEntityParam?.trim() || 'businesses';
  if (entity !== 'businesses' && entity !== 'listings') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "businesses" or "listings".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }

  const limit = parseLimitParam(sp.get('limit'));

  const rawStatusParam = sp.get('status');
  if (
    rawStatusParam !== null &&
    (rawStatusParam.length > MAX_STATUS_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawStatusParam) ||
      HAS_LONE_SURROGATE_RE.test(rawStatusParam))
  ) {
    return NextResponse.json(
      {
        ok: false,
        error:
          entity === 'businesses'
            ? 'Invalid business status filter. Must be unverified, pending, verified, suspended, or revoked.'
            : 'Invalid listing status filter. Must be draft, pending_review, approved, rejected, or archived.',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }
  const rawStatus = rawStatusParam?.trim() ?? '';

  let businessStatusFilter: BusinessVerificationStatus | null = null;
  let listingStatusFilter: BusinessListingStatus | null = null;

  if (entity === 'businesses') {
    if (rawStatus) {
      if (!isBusinessVerificationStatus(rawStatus)) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Invalid business status filter. Must be unverified, pending, verified, suspended, or revoked.',
            code: 'INVALID_STATUS',
          },
          { status: 400, headers }
        );
      }
      businessStatusFilter = rawStatus;
    }
  } else if (rawStatus) {
    if (!isBusinessListingStatus(rawStatus)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid listing status filter. Must be draft, pending_review, approved, rejected, or archived.',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }
    listingStatusFilter = rawStatus;
  }

  const adminClient = getBusinessesAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: true,
        data: entity === 'businesses' ? { businesses: [] } : { listings: [] },
      },
      { status: 200, headers }
    );
  }

  try {
    if (entity === 'businesses') {
      const rawResult: unknown = await listAdminBusinesses(adminClient, {
        status: businessStatusFilter,
        limit,
      });
      if (!isStrictPlainRecord(rawResult)) {
        safeLogError('malformed response from listAdminBusinesses');
        return NextResponse.json(
          {
            ok: false,
            error: 'Failed to list businesses.',
            code: 'ADMIN_BUSINESSES_QUERY_FAILED',
          },
          { status: 503, headers }
        );
      }

      const okProp = safeOwnProp(rawResult, 'ok');
      if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
        safeLogError('missing or invalid ok flag from listAdminBusinesses');
        return NextResponse.json(
          {
            ok: false,
            error: 'Failed to list businesses.',
            code: 'ADMIN_BUSINESSES_QUERY_FAILED',
          },
          { status: 503, headers }
        );
      }

      if (!okProp.value) {
        const errResult = normalizeServiceError(
          rawResult,
          'Failed to list businesses.',
          'ADMIN_BUSINESSES_QUERY_FAILED'
        );
        if (errResult.exactSchemaUnavailable) {
          return NextResponse.json(
            { ok: true, data: { businesses: [] } },
            { status: 200, headers }
          );
        }
        return NextResponse.json(
          { ok: false, error: errResult.error, code: errResult.code },
          { status: errResult.status, headers }
        );
      }

      const businessesProp = safeOwnProp(rawResult, 'businesses');
      const businesses =
        businessesProp.ok && businessesProp.present
          ? extractSafeRecordArray(businessesProp.value)
          : null;
      if (!businesses) {
        safeLogError('invalid businesses payload from listAdminBusinesses');
        return NextResponse.json(
          {
            ok: false,
            error: 'Failed to list businesses.',
            code: 'ADMIN_BUSINESSES_QUERY_FAILED',
          },
          { status: 503, headers }
        );
      }

      return NextResponse.json(
        { ok: true, data: { businesses } },
        { status: 200, headers }
      );
    }

    const rawResult: unknown = await listAdminBusinessListings(adminClient, {
      status: listingStatusFilter,
      limit,
    });
    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from listAdminBusinessListings');
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to list business listings.',
          code: 'ADMIN_LISTINGS_QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError('missing or invalid ok flag from listAdminBusinessListings');
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to list business listings.',
          code: 'ADMIN_LISTINGS_QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Failed to list business listings.',
        'ADMIN_LISTINGS_QUERY_FAILED'
      );
      if (errResult.exactSchemaUnavailable) {
        return NextResponse.json(
          { ok: true, data: { listings: [] } },
          { status: 200, headers }
        );
      }
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const listingsProp = safeOwnProp(rawResult, 'listings');
    const listings =
      listingsProp.ok && listingsProp.present
        ? extractSafeRecordArray(listingsProp.value)
        : null;
    if (!listings) {
      safeLogError('invalid listings payload from listAdminBusinessListings');
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to list business listings.',
          code: 'ADMIN_LISTINGS_QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { listings } },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error listing admin businesses',
      { entity },
      error
    );
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

async function handlePatch(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }

  const secretCheck = verifyBusinessAdminSecret(request);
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
    return invalidBodyResponse(headers);
  }

  const entityProp = safeOwnProp(payload, 'entity');
  if (!entityProp.ok) {
    return invalidBodyResponse(headers);
  }
  if (
    !entityProp.present ||
    typeof entityProp.value !== 'string' ||
    entityProp.value.length > MAX_ENTITY_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(entityProp.value) ||
    HAS_LONE_SURROGATE_RE.test(entityProp.value)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "business" or "listing".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }
  const entity = entityProp.value.trim();
  if (entity !== 'business' && entity !== 'listing') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "business" or "listing".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }

  const reviewedByProp = safeOwnProp(payload, 'reviewed_by');
  if (!reviewedByProp.ok) {
    return invalidBodyResponse(headers);
  }
  let reviewedBy: string | null = null;
  if (
    reviewedByProp.present &&
    reviewedByProp.value !== undefined &&
    reviewedByProp.value !== null
  ) {
    if (typeof reviewedByProp.value !== 'string') {
      return invalidBodyResponse(headers);
    }
    reviewedBy = sanitizeBoundedText(
      reviewedByProp.value,
      MAX_REVIEWED_BY_LENGTH
    );
  }

  if (entity === 'business') {
    const statusProp = safeOwnProp(payload, 'status');
    if (!statusProp.ok) {
      return invalidBodyResponse(headers);
    }
    if (
      !statusProp.present ||
      typeof statusProp.value !== 'string' ||
      statusProp.value.length > MAX_STATUS_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(statusProp.value) ||
      HAS_LONE_SURROGATE_RE.test(statusProp.value)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid status. Must be "verified", "suspended", or "revoked".',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }
    const status = statusProp.value.trim();
    if (
      !(ADMIN_BUSINESS_TRANSITION_STATUSES as readonly string[]).includes(
        status
      )
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid status. Must be "verified", "suspended", or "revoked".',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }

    const businessIdProp = safeOwnProp(payload, 'business_id');
    if (!businessIdProp.ok) {
      return invalidBodyResponse(headers);
    }
    if (
      !businessIdProp.present ||
      typeof businessIdProp.value !== 'string' ||
      businessIdProp.value.length > MAX_ID_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(businessIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(businessIdProp.value) ||
      !isValidUuid(businessIdProp.value.trim())
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business_id.',
          code: 'INVALID_BUSINESS_ID',
        },
        { status: 400, headers }
      );
    }
    const businessId = businessIdProp.value.trim();

    const verifyDomainProp = safeOwnProp(payload, 'verify_domain');
    if (!verifyDomainProp.ok) {
      return invalidBodyResponse(headers);
    }
    let verifyDomain = false;
    if (verifyDomainProp.present && verifyDomainProp.value !== undefined) {
      if (typeof verifyDomainProp.value !== 'boolean') {
        return invalidBodyResponse(headers);
      }
      verifyDomain = verifyDomainProp.value;
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business moderation service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    try {
      const rawResult: unknown = await moderateAdminBusiness(adminClient, {
        businessId,
        status: status as AdminBusinessTransitionStatus,
        verifyDomain,
        reviewedBy,
      });

      if (!isStrictPlainRecord(rawResult)) {
        safeLogError('malformed response from moderateAdminBusiness', {
          businessId,
          status,
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not update business verification status.',
            code: 'ADMIN_BUSINESS_MODERATE_FAILED',
          },
          { status: 503, headers }
        );
      }

      const okProp = safeOwnProp(rawResult, 'ok');
      if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
        safeLogError('missing or invalid ok flag from moderateAdminBusiness', {
          businessId,
          status,
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not update business verification status.',
            code: 'ADMIN_BUSINESS_MODERATE_FAILED',
          },
          { status: 503, headers }
        );
      }

      if (!okProp.value) {
        const errResult = normalizeServiceError(
          rawResult,
          'Could not update business verification status.',
          'ADMIN_BUSINESS_MODERATE_FAILED'
        );
        return NextResponse.json(
          { ok: false, error: errResult.error, code: errResult.code },
          { status: errResult.status, headers }
        );
      }

      const businessProp = safeOwnProp(rawResult, 'business');
      if (
        !businessProp.ok ||
        !businessProp.present ||
        !isStrictPlainRecord(businessProp.value)
      ) {
        safeLogError('invalid business payload from moderateAdminBusiness', {
          businessId,
          status,
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not update business verification status.',
            code: 'ADMIN_BUSINESS_MODERATE_FAILED',
          },
          { status: 503, headers }
        );
      }

      return NextResponse.json(
        { ok: true, data: { business: businessProp.value } },
        { status: 200, headers }
      );
    } catch (error) {
      safeLogError(
        'unexpected error moderating business entity',
        { entity, businessId, status },
        error
      );
      return NextResponse.json(
        { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
        { status: 500, headers }
      );
    }
  }

  const statusProp = safeOwnProp(payload, 'status');
  if (!statusProp.ok) {
    return invalidBodyResponse(headers);
  }
  if (
    !statusProp.present ||
    typeof statusProp.value !== 'string' ||
    statusProp.value.length > MAX_STATUS_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(statusProp.value) ||
    HAS_LONE_SURROGATE_RE.test(statusProp.value)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid status. Must be "approved", "rejected", or "archived".',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }
  const status = statusProp.value.trim();
  if (
    !(ADMIN_LISTING_TRANSITION_STATUSES as readonly string[]).includes(status)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid status. Must be "approved", "rejected", or "archived".',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }

  const listingIdProp = safeOwnProp(payload, 'listing_id');
  if (!listingIdProp.ok) {
    return invalidBodyResponse(headers);
  }
  if (
    !listingIdProp.present ||
    typeof listingIdProp.value !== 'string' ||
    listingIdProp.value.length > MAX_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(listingIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(listingIdProp.value) ||
    !isValidUuid(listingIdProp.value.trim())
  ) {
    return NextResponse.json(
      { ok: false, error: 'Invalid listing_id.', code: 'INVALID_LISTING_ID' },
      { status: 400, headers }
    );
  }
  const listingId = listingIdProp.value.trim();

  const moderationNoteProp = safeOwnProp(payload, 'moderation_note');
  if (!moderationNoteProp.ok) {
    return invalidBodyResponse(headers);
  }
  let moderationNote: string | null | undefined;
  if (!moderationNoteProp.present || moderationNoteProp.value === undefined) {
    moderationNote = undefined;
  } else if (moderationNoteProp.value === null) {
    moderationNote = null;
  } else if (typeof moderationNoteProp.value === 'string') {
    moderationNote = sanitizeBoundedText(
      moderationNoteProp.value,
      LISTING_MODERATION_NOTE_MAX
    );
  } else {
    return invalidBodyResponse(headers);
  }

  const itemIdProp = safeOwnProp(payload, 'item_id');
  if (!itemIdProp.ok) {
    return invalidBodyResponse(headers);
  }
  let itemId: string | null = null;
  if (
    itemIdProp.present &&
    itemIdProp.value !== undefined &&
    itemIdProp.value !== null
  ) {
    if (typeof itemIdProp.value !== 'string') {
      return invalidBodyResponse(headers);
    }
    if (
      itemIdProp.value.length > MAX_ID_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(itemIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(itemIdProp.value)
    ) {
      return NextResponse.json(
        { ok: false, error: 'Invalid item_id.', code: 'INVALID_ITEM_ID' },
        { status: 400, headers }
      );
    }
    const trimmedItemId = itemIdProp.value.trim();
    if (trimmedItemId) {
      if (!isValidUuid(trimmedItemId)) {
        return NextResponse.json(
          { ok: false, error: 'Invalid item_id.', code: 'INVALID_ITEM_ID' },
          { status: 400, headers }
        );
      }
      itemId = trimmedItemId;
    }
  }

  const adminClient = getBusinessesAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Business moderation service is not configured yet.',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }

  try {
    const rawResult: unknown = await moderateAdminBusinessListing(adminClient, {
      listingId,
      status: status as AdminListingTransitionStatus,
      moderationNote,
      itemId,
      reviewedBy,
    });

    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from moderateAdminBusinessListing', {
        listingId,
        status,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate business listing.',
          code: 'ADMIN_LISTING_MODERATE_FAILED',
        },
        { status: 503, headers }
      );
    }

    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError(
        'missing or invalid ok flag from moderateAdminBusinessListing',
        { listingId, status }
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate business listing.',
          code: 'ADMIN_LISTING_MODERATE_FAILED',
        },
        { status: 503, headers }
      );
    }

    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Could not moderate business listing.',
        'ADMIN_LISTING_MODERATE_FAILED'
      );
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const listingProp = safeOwnProp(rawResult, 'listing');
    if (
      !listingProp.ok ||
      !listingProp.present ||
      !isStrictPlainRecord(listingProp.value)
    ) {
      safeLogError(
        'invalid listing payload from moderateAdminBusinessListing',
        { listingId, status }
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate business listing.',
          code: 'ADMIN_LISTING_MODERATE_FAILED',
        },
        { status: 503, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { listing: listingProp.value } },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error moderating business entity',
      { entity, listingId, status },
      error
    );
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin businesses OPTIONS',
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
      'unexpected error handling admin businesses GET',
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
      'unexpected error handling admin businesses PATCH',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}
