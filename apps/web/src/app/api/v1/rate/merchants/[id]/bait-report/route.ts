import { revalidateTag } from 'next/cache';
import { NextRequest, NextResponse } from 'next/server';
import {
  BAIT_REPORT_REASONS,
  type BaitReportReason,
} from '@/lib/merchant-bait-signals';
import { createLogger, serializeError } from '@/lib/logger';
import {
  BoundedSlidingWindowRateLimiter,
  buildPublicPolicyRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  sanitizePublicApiError,
} from '@/server/rate/api-handler';
import { RATE_CACHE_TAGS, merchantCacheTag } from '@/server/rate/cache-tags';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
} from '@/lib/client-guards';

const log = createLogger('api.merchants.bait-report');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

// DOS/Rate#4098: every exported handler runs inside a top-level try/catch so an
// unexpected throw (header building, params, auth, body read or DB client)
// returns a sanitized 500 with `Cache-Control: private, no-store`, never a raw
// error message or a cacheable framework error page.
const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  });

function ensurePrivateNoStore<T extends Response>(response: T): T {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function applyBaitReportHeaders(
  response: NextResponse,
  headers: Record<string, string>,
  hasAllowedOrigin: boolean
): NextResponse {
  if (!hasAllowedOrigin) {
    response.headers.delete('Access-Control-Allow-Origin');
    response.headers.delete('Access-Control-Allow-Credentials');
    response.headers.delete('Access-Control-Allow-Methods');
    response.headers.delete('Access-Control-Allow-Headers');
    response.headers.delete('Access-Control-Max-Age');
  }
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Vary', 'Origin');
  return response;
}

function serviceUnavailableResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: 'Merchant bait report service is temporarily unavailable',
      code: 'SERVICE_UNAVAILABLE',
    },
    { status: 503, headers }
  );
}

type BaitReportEnvelopeValidation<TData> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly outage: boolean;
      readonly errorStatusOutage?: boolean;
    };

type BaitReportRowQueryResult =
  | {
      readonly ok: true;
      readonly data: MerchantBaitReportRow | null;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly outage: boolean;
      readonly errorStatusOutage?: boolean;
    };

const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const STRICT_HTTP_STATUS_STRING_RE = /^ *(?:0|[1-5]\d{2}) *$/;

function safeReadOwnProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const hasValue = Object.hasOwn(desc, 'value');
    const hasGetter =
      Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: hasValue ? desc.value : (obj as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function hasUnsafeOwnKeyOrWriteOnlyAccessor(value: object): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return true;
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) {
        return true;
      }
      const hasValue = Object.hasOwn(desc, 'value');
      const hasGetter =
        Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
      if (!hasValue && !hasGetter) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return !hasUnsafeOwnKeyOrWriteOnlyAccessor(value);
}

function isSafeErrorRecord(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  if (!isPlainRecord(value) && !safeIsError(value)) {
    return false;
  }
  return !hasUnsafeOwnKeyOrWriteOnlyAccessor(value);
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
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
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw) ||
      !STRICT_HTTP_STATUS_STRING_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(raw.trim()) };
  }
  return { ok: false, status: null };
}

function isActionableNestedErrorHttpStatus(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429
  );
}

function isSuccessEnvelopeHttpStatus(
  status: number | null,
  operation: 'read' | 'write'
): boolean {
  if (status === null) {
    return true;
  }
  if (operation === 'read') {
    return status === 200;
  }
  return status === 200 || status === 201;
}

function readOwnErrorCode(error: unknown): string | null {
  if (!isSafeErrorRecord(error)) {
    return null;
  }
  const prop = safeReadOwnProp(error, 'code');
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return null;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value)
  ) {
    return null;
  }
  const trimmed = prop.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOwnErrorMessage(error: unknown): string | null {
  if (!isSafeErrorRecord(error)) {
    return null;
  }
  const prop = safeReadOwnProp(error, 'message');
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return null;
  }
  return prop.value;
}

function isTransientPgErrorCode(code: string | null): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return (
    upper.startsWith('PGRST00') ||
    upper.startsWith('08') ||
    upper.startsWith('53') ||
    upper.startsWith('57') ||
    upper.startsWith('58')
  );
}

function validateBaitReportPostgrestEnvelope(
  raw: unknown,
  options: {
    readonly expectData: 'nullable-object';
    readonly operation: 'read' | 'write';
  }
): BaitReportEnvelopeValidation<Record<string, unknown> | null> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      outage: true,
      errorStatusOutage: true,
    };
  }

  const statusProp = safeReadOwnProp(raw, 'status');
  const errorProp = safeReadOwnProp(raw, 'error');
  const dataProp = safeReadOwnProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      outage: true,
      errorStatusOutage: true,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      outage: true,
      errorStatusOutage: true,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;

  if (status === 0) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (status === 204 || status === 205) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (status === 401 || status === 408 || status === 429) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (status !== null && status >= 500) {
    let errorStatusOutage = status !== 500;
    if (hasError) {
      if (!isSafeErrorRecord(rawError)) {
        errorStatusOutage = true;
      } else {
        const codeProp = safeReadOwnProp(rawError, 'code');
        const messageProp = safeReadOwnProp(rawError, 'message');
        const errorStatusProp = safeReadOwnProp(rawError, 'status');
        if (!codeProp.ok || !messageProp.ok || !errorStatusProp.ok) {
          errorStatusOutage = true;
        } else if (errorStatusProp.present) {
          const parsedErrorStatus = parseEnvelopeHttpStatus(
            errorStatusProp.value
          );
          if (!parsedErrorStatus.ok || parsedErrorStatus.status !== null) {
            errorStatusOutage = true;
          }
        }
      }
    }
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
      ...(errorStatusOutage ? { errorStatusOutage: true } : {}),
    };
  }

  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (hasError) {
    if (status !== null && status >= 200 && status < 300) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
        errorStatusOutage: true,
      };
    }
    if (!isSafeErrorRecord(rawError)) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
        errorStatusOutage: true,
      };
    }
    const codeProp = safeReadOwnProp(rawError, 'code');
    const messageProp = safeReadOwnProp(rawError, 'message');
    const errorStatusProp = safeReadOwnProp(rawError, 'status');
    if (!codeProp.ok || !messageProp.ok || !errorStatusProp.ok) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
        errorStatusOutage: true,
      };
    }
    let effectiveStatus = status;
    if (errorStatusProp.present) {
      const parsedErrorStatus = parseEnvelopeHttpStatus(errorStatusProp.value);
      if (!parsedErrorStatus.ok) {
        return {
          ok: false,
          error: rawError,
          status,
          outage: true,
          errorStatusOutage: true,
        };
      }
      if (parsedErrorStatus.status !== null) {
        if (!isActionableNestedErrorHttpStatus(parsedErrorStatus.status)) {
          return {
            ok: false,
            error: rawError,
            status: status ?? parsedErrorStatus.status,
            outage: true,
            errorStatusOutage: true,
          };
        }
        if (effectiveStatus === null) {
          effectiveStatus = parsedErrorStatus.status;
        }
      }
    }
    const code = readOwnErrorCode(rawError);
    return {
      ok: false,
      error: rawError,
      status: effectiveStatus,
      outage: isTransientPgErrorCode(code),
    };
  }

  if (!isSuccessEnvelopeHttpStatus(status, options.operation)) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (!dataProp.present) {
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      outage: true,
      errorStatusOutage: true,
    };
  }

  if (options.expectData === 'nullable-object') {
    if (dataProp.value === null) {
      return {
        ok: true,
        data: null,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected plain object or null data in PostgREST response envelope.'
        ),
        status,
        outage: true,
        errorStatusOutage: true,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      status,
    };
  }

  return {
    ok: false,
    error: new Error('Unsupported PostgREST response expectation.'),
    status,
    outage: true,
    errorStatusOutage: true,
  };
}

async function executeBaitReportQuery(
  query: PromiseLike<unknown>,
  options: {
    readonly expectData: 'nullable-object';
    readonly operation: 'read' | 'write';
  }
): Promise<BaitReportEnvelopeValidation<Record<string, unknown> | null>> {
  let raw: unknown;
  try {
    raw = await query;
  } catch (error) {
    return {
      ok: false,
      error,
      status: null,
      outage: true,
      errorStatusOutage: true,
    };
  }
  return validateBaitReportPostgrestEnvelope(raw, options);
}

async function executeBaitReportRowQuery(
  query: PromiseLike<unknown>,
  options: {
    readonly operation: 'read' | 'write';
    readonly expectedMerchantId: string;
    readonly expectedProductId: string | null;
  }
): Promise<BaitReportRowQueryResult> {
  const envelope = await executeBaitReportQuery(query, {
    expectData: 'nullable-object',
    operation: options.operation,
  });
  if (!envelope.ok) {
    return envelope;
  }
  if (envelope.data === null) {
    return { ok: true, data: null, status: envelope.status };
  }
  const row = sanitizeReportRow(
    envelope.data,
    options.expectedMerchantId,
    options.expectedProductId
  );
  if (!row) {
    return {
      ok: false,
      error: new Error('Malformed merchant_bait_reports row payload.'),
      status: envelope.status,
      outage: true,
      errorStatusOutage: true,
    };
  }
  return { ok: true, data: row, status: envelope.status };
}

function internalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: { ...FALLBACK_NO_STORE_HEADERS } }
  );
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const ALLOWED_PROD_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'https://rate.vn',
  'https://www.rate.vn',
]);
const ALLOWED_DEV_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);
const REASON_SET: ReadonlySet<string> = new Set(BAIT_REPORT_REASONS);
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;

const MAX_PRICE_VND = 10_000_000_000;
const MAX_NOTE_LENGTH = 280;
const MIN_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BAIT_REPORT_RATE_LIMIT = 10;
const BAIT_REPORT_WINDOW_SECONDS = 86_400;

const revalidationLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 6,
  maxBuckets: 5_000,
});

function sanitizeText(value: string): string {
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
  return noSurrogates.replace(CONTROL_CHARS_GLOBAL_RE, ' ').trim();
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeReadOwnField(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object' || isUnsafeKey(key)) {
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

function isAllowedOrigin(origin: string): boolean {
  if (ALLOWED_PROD_WEB_ORIGINS.has(origin)) return true;
  if (
    process.env.NODE_ENV !== 'production' &&
    ALLOWED_DEV_WEB_ORIGINS.has(origin)
  ) {
    return true;
  }
  return CHROME_EXTENSION_ORIGIN_RE.test(origin);
}

function buildResponseHeaders(request: NextRequest): {
  headers: Record<string, string>;
  origin: string | null;
  originAllowed: boolean;
  isExtensionOrigin: boolean;
} {
  const rawOrigin = request.headers.get('origin');
  const origin = rawOrigin ? sanitizeText(rawOrigin) : null;
  const originAllowed = origin === null || isAllowedOrigin(origin);
  const isExtensionOrigin =
    origin !== null && CHROME_EXTENSION_ORIGIN_RE.test(origin);

  const headers: Record<string, string> = {
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  };

  if (origin !== null && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Rate-Extension-Version';
  }

  return { headers, origin, originAllowed, isExtensionOrigin };
}

function isValidTimestamp(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = sanitizeText(raw);
  if (!cleaned || cleaned.length > 64) return false;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) && ms > 0;
}

function evaluateBaitReporterEligibility(user: unknown): {
  eligible: boolean;
  reason?: string;
} {
  if (user === null || typeof user !== 'object' || Array.isArray(user)) {
    return {
      eligible: false,
      reason: 'Account must be at least 7 days old to report merchants.',
    };
  }
  try {
    Object.getPrototypeOf(user);
  } catch {
    return {
      eligible: false,
      reason: 'Account must be at least 7 days old to report merchants.',
    };
  }

  const isAnonymous = safeReadOwnField(user, 'is_anonymous');
  const emailConfirmedAt = safeReadOwnField(user, 'email_confirmed_at');
  const phoneConfirmedAt = safeReadOwnField(user, 'phone_confirmed_at');
  const createdAt = safeReadOwnField(user, 'created_at');

  if (isAnonymous === true) {
    return {
      eligible: false,
      reason: 'Anonymous accounts cannot report merchants.',
    };
  }
  if (
    !isValidTimestamp(emailConfirmedAt) &&
    !isValidTimestamp(phoneConfirmedAt)
  ) {
    return {
      eligible: false,
      reason: 'Verified email or phone number is required to report merchants.',
    };
  }
  const cleanedCreatedAt =
    typeof createdAt === 'string' ? sanitizeText(createdAt) : '';
  const createdMs =
    cleanedCreatedAt && cleanedCreatedAt.length <= 64
      ? Date.parse(cleanedCreatedAt)
      : Number.NaN;
  if (!Number.isFinite(createdMs) || createdMs <= 0) {
    return {
      eligible: false,
      reason: 'Account must be at least 7 days old to report merchants.',
    };
  }
  if (Date.now() - createdMs < MIN_ACCOUNT_AGE_MS) {
    return {
      eligible: false,
      reason: 'Account must be at least 7 days old to report merchants.',
    };
  }
  return { eligible: true };
}

function parseOptionalPriceVnd(raw: unknown): {
  valid: boolean;
  value: number | null;
} {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: null };
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d{1,11}$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (
    !Number.isFinite(num) ||
    !Number.isInteger(num) ||
    num <= 0 ||
    num > MAX_PRICE_VND
  ) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num };
}

function parseOptionalUuid(raw: unknown): {
  valid: boolean;
  value: string | null;
} {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') return { valid: false, value: null };
  const cleaned = sanitizeText(raw);
  if (!UUID_REGEX.test(cleaned)) return { valid: false, value: null };
  return { valid: true, value: cleaned };
}

interface MerchantBaitReportRow {
  id: string;
  merchant_id: string;
  product_id: string | null;
  reason: BaitReportReason;
  listed_price_vnd: number | null;
  quoted_price_vnd: number | null;
  status: 'active' | 'retracted' | 'dismissed';
  updated_at: string;
}

function parseValidatedRowPriceVnd(
  row: Record<string, unknown>,
  key: 'listed_price_vnd' | 'quoted_price_vnd'
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false } {
  const prop = safeReadOwnProp(row, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === null) {
    return { ok: true, value: null };
  }
  if (
    typeof prop.value !== 'number' ||
    Object.is(prop.value, -0) ||
    !Number.isSafeInteger(prop.value) ||
    prop.value < 0 ||
    prop.value > MAX_PRICE_VND
  ) {
    return { ok: false };
  }
  return { ok: true, value: prop.value };
}

function readCleanOwnUuid(
  row: Record<string, unknown>,
  key: 'id' | 'merchant_id' | 'product_id',
  required: boolean
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  const prop = safeReadOwnProp(row, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === null) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (typeof prop.value !== 'string') {
    return { ok: false };
  }
  if (
    prop.value.length === 0 ||
    prop.value.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value) ||
    !UUID_REGEX.test(prop.value)
  ) {
    return { ok: false };
  }
  return { ok: true, value: prop.value };
}

function sanitizeReportRow(
  raw: unknown,
  expectedMerchantId: string,
  expectedProductId?: string | null
): MerchantBaitReportRow | null {
  if (!isSafePlainRecord(raw)) return null;

  const idProp = readCleanOwnUuid(raw, 'id', true);
  if (!idProp.ok || idProp.value === null) return null;

  const merchantIdProp = readCleanOwnUuid(raw, 'merchant_id', true);
  if (
    !merchantIdProp.ok ||
    merchantIdProp.value === null ||
    merchantIdProp.value.toLowerCase() !== expectedMerchantId.toLowerCase()
  ) {
    return null;
  }

  const productIdProp = readCleanOwnUuid(raw, 'product_id', false);
  if (!productIdProp.ok) return null;
  if (expectedProductId !== undefined) {
    if (expectedProductId === null) {
      if (productIdProp.value !== null) return null;
    } else if (
      productIdProp.value === null ||
      productIdProp.value.toLowerCase() !== expectedProductId.toLowerCase()
    ) {
      return null;
    }
  }

  const reasonProp = safeReadOwnProp(raw, 'reason');
  if (
    !reasonProp.ok ||
    !reasonProp.present ||
    typeof reasonProp.value !== 'string' ||
    !REASON_SET.has(reasonProp.value)
  ) {
    return null;
  }

  const statusProp = safeReadOwnProp(raw, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    (statusProp.value !== 'active' &&
      statusProp.value !== 'retracted' &&
      statusProp.value !== 'dismissed')
  ) {
    return null;
  }

  const updatedAtProp = safeReadOwnProp(raw, 'updated_at');
  if (
    !updatedAtProp.ok ||
    !updatedAtProp.present ||
    typeof updatedAtProp.value !== 'string' ||
    updatedAtProp.value.length === 0 ||
    updatedAtProp.value.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(updatedAtProp.value) ||
    HAS_LONE_SURROGATE_RE.test(updatedAtProp.value)
  ) {
    return null;
  }
  const trimmedUpdatedAt = updatedAtProp.value.trim();
  if (trimmedUpdatedAt.length === 0) return null;
  const updatedAtMs = Date.parse(trimmedUpdatedAt);
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
    return null;
  }

  const listedProp = parseValidatedRowPriceVnd(raw, 'listed_price_vnd');
  if (!listedProp.ok) return null;

  const quotedProp = parseValidatedRowPriceVnd(raw, 'quoted_price_vnd');
  if (!quotedProp.ok) return null;

  return {
    id: idProp.value,
    merchant_id: merchantIdProp.value,
    product_id: productIdProp.value,
    reason: reasonProp.value as BaitReportReason,
    listed_price_vnd: listedProp.value,
    quoted_price_vnd: quotedProp.value,
    status: statusProp.value,
    updated_at: trimmedUpdatedAt,
  };
}

/**
 * Resolves and validates the `[id]` route param without ever throwing: a
 * rejected, missing or malformed `context.params` yields null (400
 * INVALID_MERCHANT_ID) instead of an unhandled rejection (DOS/Rate#4098).
 */
async function resolveMerchantIdParam(
  context: { params: Promise<{ id: string }> } | undefined
): Promise<string | null> {
  try {
    const resolved: unknown = await context?.params;
    const raw = safeReadOwnField(resolved, 'id');
    const merchantId = typeof raw === 'string' ? sanitizeText(raw) : '';
    return UUID_REGEX.test(merchantId) ? merchantId : null;
  } catch {
    return null;
  }
}

async function handleOptions(request: NextRequest) {
  const { headers, origin, originAllowed } = buildResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return new NextResponse(null, { status: 403, headers });
  }
  return new NextResponse(null, { status: 204, headers });
}

async function handleGet(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { headers, origin, originAllowed, isExtensionOrigin } =
    buildResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  if (isExtensionOrigin) {
    const extVersion = request.headers.get('x-rate-extension-version');
    if (
      !extVersion ||
      sanitizeText(extVersion).length === 0 ||
      extVersion.length > 32
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Extension version header is required',
          code: 'MISSING_EXTENSION_HEADER',
        },
        { status: 400, headers }
      );
    }
  }

  const merchantId = await resolveMerchantIdParam(context);
  if (merchantId === null) {
    return NextResponse.json(
      { ok: false, error: 'Invalid merchant ID', code: 'INVALID_MERCHANT_ID' },
      { status: 400, headers }
    );
  }

  const rawProductId = request.nextUrl.searchParams.get('productId');
  const parsedProductId = parseOptionalUuid(rawProductId);
  if (!parsedProductId.valid) {
    return NextResponse.json(
      { ok: false, error: 'Invalid product ID', code: 'INVALID_PRODUCT_ID' },
      { status: 400, headers }
    );
  }

  const auth = await authenticateRateRequest(
    request,
    'read merchant bait report',
    headers
  );
  if (!auth.ok) {
    return applyBaitReportHeaders(
      auth.response,
      headers,
      Boolean(origin && originAllowed)
    );
  }

  try {
    const baseQuery = (
      auth.rateClient.from('merchant_bait_reports' as never) as unknown as {
        select: (cols: string) => {
          eq: (
            col: string,
            val: string
          ) => {
            eq: (
              col: string,
              val: string
            ) => {
              eq: (
                col: string,
                val: string
              ) => {
                maybeSingle: () => PromiseLike<unknown>;
              };
              is: (
                col: string,
                val: null
              ) => {
                maybeSingle: () => PromiseLike<unknown>;
              };
            };
          };
        };
      }
    )
      .select(
        'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
      )
      .eq('merchant_id', merchantId)
      .eq('reporter_id', auth.userId);

    const queryRes = await executeBaitReportRowQuery(
      parsedProductId.value
        ? baseQuery.eq('product_id', parsedProductId.value).maybeSingle()
        : baseQuery.is('product_id', null).maybeSingle(),
      {
        operation: 'read',
        expectedMerchantId: merchantId,
        expectedProductId: parsedProductId.value,
      }
    );

    if (!queryRes.ok) {
      log.warn('bait-report GET failed', {
        merchantId,
        ...(queryRes.status !== null ? { status: queryRes.status } : {}),
        error: serializeError(queryRes.error),
      });
      return serviceUnavailableResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { report: queryRes.data } },
      { status: 200, headers }
    );
  } catch (err) {
    log.warn('bait-report GET failed', { error: serializeError(err) });
    return NextResponse.json(
      { ok: false, error: 'Failed to read bait report' },
      { status: 500, headers }
    );
  }
}

async function handlePost(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const {
    headers: baseHeaders,
    origin,
    originAllowed,
    isExtensionOrigin,
  } = buildResponseHeaders(request);
  const headers: Record<string, string> = {
    ...baseHeaders,
    ...buildPublicPolicyRateLimitHeaders(
      BAIT_REPORT_RATE_LIMIT,
      BAIT_REPORT_WINDOW_SECONDS
    ),
    'Access-Control-Expose-Headers':
      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
  };
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  if (isExtensionOrigin) {
    const extVersion = request.headers.get('x-rate-extension-version');
    if (
      !extVersion ||
      sanitizeText(extVersion).length === 0 ||
      extVersion.length > 32
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Extension version header is required',
          code: 'MISSING_EXTENSION_HEADER',
        },
        { status: 400, headers }
      );
    }
  }

  const merchantId = await resolveMerchantIdParam(context);
  if (merchantId === null) {
    return NextResponse.json(
      { ok: false, error: 'Invalid merchant ID', code: 'INVALID_MERCHANT_ID' },
      { status: 400, headers }
    );
  }

  const auth = await authenticateRateRequest(
    request,
    'submit merchant bait report',
    headers
  );
  if (!auth.ok) {
    return applyBaitReportHeaders(
      auth.response,
      headers,
      Boolean(origin && originAllowed)
    );
  }

  let bodyResult: { tooLarge: true } | { tooLarge: false; value: unknown };
  try {
    bodyResult = await readBoundedJsonBody(request, 8_192);
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Invalid JSON body', code: 'INVALID_JSON' },
      { status: 400, headers }
    );
  }
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const rawBody = bodyResult.value;
  if (!isPlainRecord(rawBody)) {
    return NextResponse.json(
      { ok: false, error: 'JSON object body required', code: 'INVALID_BODY' },
      { status: 400, headers }
    );
  }

  const rawAction = safeGetOwn(rawBody, 'action');
  const action =
    rawAction === undefined || rawAction === null ? 'report' : rawAction;
  if (action !== 'report' && action !== 'retract') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid action; expected "report" or "retract"',
        code: 'INVALID_ACTION',
      },
      { status: 400, headers }
    );
  }

  const parsedProductId = parseOptionalUuid(safeGetOwn(rawBody, 'productId'));
  if (!parsedProductId.valid) {
    return NextResponse.json(
      { ok: false, error: 'Invalid productId', code: 'INVALID_PRODUCT_ID' },
      { status: 400, headers }
    );
  }
  const productId = parsedProductId.value;

  // Validate report-specific fields and account eligibility (retraction stays open to every signed-in user).
  let reason: BaitReportReason = 'messaged_out_of_stock';
  let listedPriceVnd: number | null = null;
  let quotedPriceVnd: number | null = null;
  let note: string | null = null;

  if (action === 'report') {
    const rawReason = safeGetOwn(rawBody, 'reason');
    if (typeof rawReason !== 'string' || !REASON_SET.has(rawReason)) {
      return NextResponse.json(
        {
          ok: false,
          error: `Invalid reason; expected one of [${BAIT_REPORT_REASONS.join(', ')}]`,
          code: 'INVALID_REASON',
        },
        { status: 400, headers }
      );
    }
    reason = rawReason as BaitReportReason;

    const parsedListed = parseOptionalPriceVnd(
      safeGetOwn(rawBody, 'listedPriceVnd')
    );
    if (!parsedListed.valid) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid listedPriceVnd',
          code: 'INVALID_LISTED_PRICE',
        },
        { status: 400, headers }
      );
    }
    listedPriceVnd = parsedListed.value;

    const parsedQuoted = parseOptionalPriceVnd(
      safeGetOwn(rawBody, 'quotedPriceVnd')
    );
    if (!parsedQuoted.valid) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid quotedPriceVnd',
          code: 'INVALID_QUOTED_PRICE',
        },
        { status: 400, headers }
      );
    }
    quotedPriceVnd =
      reason === 'quoted_higher_price' ? parsedQuoted.value : null;

    const rawNote = safeGetOwn(rawBody, 'note');
    if (rawNote !== undefined && rawNote !== null) {
      if (typeof rawNote !== 'string') {
        return NextResponse.json(
          { ok: false, error: 'Invalid note', code: 'INVALID_NOTE' },
          { status: 400, headers }
        );
      }
      const cleanedNote = sanitizeText(rawNote);
      if (cleanedNote.length > MAX_NOTE_LENGTH) {
        return NextResponse.json(
          {
            ok: false,
            error: `Note must be at most ${MAX_NOTE_LENGTH} characters`,
            code: 'NOTE_TOO_LONG',
          },
          { status: 400, headers }
        );
      }
      note = cleanedNote.length > 0 ? cleanedNote : null;
    }

    const eligibility = evaluateBaitReporterEligibility(auth.user);
    if (!eligibility.eligible) {
      return NextResponse.json(
        {
          ok: false,
          error:
            eligibility.reason ||
            'Account is not eligible to report merchants.',
          code: 'REPORTER_NOT_ELIGIBLE',
        },
        { status: 403, headers }
      );
    }
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table = auth.rateClient.from('merchant_bait_reports' as never) as any;

    const findExisting = async (): Promise<BaitReportRowQueryResult> => {
      const q = table
        .select(
          'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
        )
        .eq('merchant_id', merchantId)
        .eq('reporter_id', auth.userId);
      return executeBaitReportRowQuery(
        productId
          ? q.eq('product_id', productId).maybeSingle()
          : q.is('product_id', null).maybeSingle(),
        {
          operation: 'read',
          expectedMerchantId: merchantId,
          expectedProductId: productId,
        }
      );
    };

    const existingRes = await findExisting();
    if (!existingRes.ok) {
      log.warn('bait-report lookup failed', {
        merchantId,
        ...(existingRes.status !== null ? { status: existingRes.status } : {}),
        error: serializeError(existingRes.error),
      });
      return serviceUnavailableResponse(headers);
    }
    const existing = existingRes.data;

    if (existing && existing.status === 'dismissed') {
      return NextResponse.json(
        {
          ok: false,
          error:
            'This report was dismissed by moderation and cannot be modified.',
          code: 'REPORT_DISMISSED',
        },
        { status: 403, headers }
      );
    }

    let savedRow: MerchantBaitReportRow | null = null;
    let writeResult: BaitReportRowQueryResult | null = null;
    let changed = true;

    if (action === 'retract') {
      if (!existing || existing.status === 'retracted') {
        changed = false;
        savedRow = existing;
      } else {
        writeResult = await executeBaitReportRowQuery(
          table
            .update({ status: 'retracted' })
            .eq('id', existing.id)
            .eq('reporter_id', auth.userId)
            .neq('status', 'dismissed')
            .select(
              'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
            )
            .maybeSingle(),
          {
            operation: 'write',
            expectedMerchantId: merchantId,
            expectedProductId: productId,
          }
        );
      }
    } else if (existing) {
      writeResult = await executeBaitReportRowQuery(
        table
          .update({
            reason,
            listed_price_vnd: listedPriceVnd,
            quoted_price_vnd: quotedPriceVnd,
            note,
            status: 'active',
          })
          .eq('id', existing.id)
          .eq('reporter_id', auth.userId)
          .neq('status', 'dismissed')
          .select(
            'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
          )
          .maybeSingle(),
        {
          operation: 'write',
          expectedMerchantId: merchantId,
          expectedProductId: productId,
        }
      );
    } else {
      const insertRes = await executeBaitReportRowQuery(
        table
          .insert({
            merchant_id: merchantId,
            product_id: productId,
            reporter_id: auth.userId,
            reason,
            listed_price_vnd: listedPriceVnd,
            quoted_price_vnd: quotedPriceVnd,
            note,
            status: 'active',
          })
          .select(
            'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
          )
          .maybeSingle(),
        {
          operation: 'write',
          expectedMerchantId: merchantId,
          expectedProductId: productId,
        }
      );

      // Handle concurrent duplicate insert race (23505) by updating the existing row once.
      if (
        !insertRes.ok &&
        !insertRes.outage &&
        readOwnErrorCode(insertRes.error) === '23505'
      ) {
        const retryExisting = await findExisting();
        if (!retryExisting.ok) {
          log.warn('bait-report retry lookup failed', {
            merchantId,
            ...(retryExisting.status !== null
              ? { status: retryExisting.status }
              : {}),
            error: serializeError(retryExisting.error),
          });
          return serviceUnavailableResponse(headers);
        }
        if (retryExisting.data && retryExisting.data.status === 'dismissed') {
          return NextResponse.json(
            {
              ok: false,
              error:
                'This report was dismissed by moderation and cannot be modified.',
              code: 'REPORT_DISMISSED',
            },
            { status: 403, headers }
          );
        }
        if (retryExisting.data) {
          writeResult = await executeBaitReportRowQuery(
            table
              .update({
                reason,
                listed_price_vnd: listedPriceVnd,
                quoted_price_vnd: quotedPriceVnd,
                note,
                status: 'active',
              })
              .eq('id', retryExisting.data.id)
              .eq('reporter_id', auth.userId)
              .neq('status', 'dismissed')
              .select(
                'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
              )
              .maybeSingle(),
            {
              operation: 'write',
              expectedMerchantId: merchantId,
              expectedProductId: productId,
            }
          );
        } else {
          writeResult = insertRes;
        }
      } else {
        writeResult = insertRes;
      }
    }

    if (writeResult && !writeResult.ok) {
      const errCode = readOwnErrorCode(writeResult.error);
      const errMsg = readOwnErrorMessage(writeResult.error);
      // PostgREST maps Postgres SQLSTATE 54000 (program_limit_exceeded) to HTTP 500.
      // Preserve 429 for own SQLSTATE 54000 on HTTP 500, HTTP 400, or omitted status
      // (non-outage), while keeping proxy/gateway 502/503/504/0, error.status outages,
      // and thrown outages as 503.
      const isAllowedQuotaStatus =
        !writeResult.errorStatusOutage &&
        (writeResult.status === 500 ||
          writeResult.status === 400 ||
          (writeResult.status === null && !writeResult.outage));
      if (errCode === '54000' && isAllowedQuotaStatus) {
        return ensurePrivateNoStore(
          rateLimitExceededResponse(
            'Rate limit exceeded (maximum 10 merchant bait reports per 24 hours)',
            headers,
            BAIT_REPORT_WINDOW_SECONDS,
            {
              limit: BAIT_REPORT_RATE_LIMIT,
              resetSeconds: BAIT_REPORT_WINDOW_SECONDS,
              windowSeconds: BAIT_REPORT_WINDOW_SECONDS,
            }
          )
        );
      }
      if (writeResult.outage) {
        log.warn('bait-report write outage', {
          merchantId,
          ...(writeResult.status !== null
            ? { status: writeResult.status }
            : {}),
          error: serializeError(writeResult.error),
        });
        return serviceUnavailableResponse(headers);
      }
      if (errCode === '42501') {
        const isDismissed =
          typeof errMsg === 'string' && errMsg.includes('dismissed');
        return NextResponse.json(
          {
            ok: false,
            error: isDismissed
              ? 'This report was dismissed by moderation and cannot be modified.'
              : 'Account is not eligible to report merchants.',
            code: isDismissed ? 'REPORT_DISMISSED' : 'REPORTER_NOT_ELIGIBLE',
          },
          { status: 403, headers }
        );
      }
      if (errCode === '22023') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Product does not belong to this merchant',
            code: 'INVALID_PRODUCT_MERCHANT',
          },
          { status: 400, headers }
        );
      }
      if (errCode === '23503') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Merchant or product not found',
            code: 'MERCHANT_NOT_FOUND',
          },
          { status: 404, headers }
        );
      }
      log.warn('bait-report write rejected', {
        code: errCode ?? undefined,
        message: errMsg !== null ? sanitizeText(errMsg) : undefined,
      });
      return NextResponse.json(
        {
          ok: false,
          error: sanitizePublicApiError(
            writeResult.error,
            'Failed to save merchant bait report'
          ),
          code: 'REPORT_REJECTED',
        },
        { status: 400, headers }
      );
    }

    if (writeResult && writeResult.ok) {
      savedRow = writeResult.data;
    }

    if (changed && !savedRow) {
      const latest = await findExisting();
      if (!latest.ok) {
        log.warn('bait-report post-write lookup failed', {
          merchantId,
          ...(latest.status !== null ? { status: latest.status } : {}),
          error: serializeError(latest.error),
        });
        return serviceUnavailableResponse(headers);
      }
      if (latest.data && latest.data.status === 'dismissed') {
        return NextResponse.json(
          {
            ok: false,
            error:
              'This report was dismissed by moderation and cannot be modified.',
            code: 'REPORT_DISMISSED',
          },
          { status: 403, headers }
        );
      }
      return NextResponse.json(
        {
          ok: false,
          error: 'Report state changed concurrently; please retry.',
          code: 'REPORT_CONFLICT',
        },
        { status: 409, headers }
      );
    }

    if (changed && revalidationLimiter.allow(auth.userId)) {
      const tags = [merchantCacheTag(merchantId), RATE_CACHE_TAGS.MERCHANTS];
      for (let i = 0; i < tags.length; i += 1) {
        const tag = tags[i];
        if (!tag) continue;
        try {
          revalidateTag(tag, 'max');
        } catch {
          // Ignore revalidation errors outside Next.js request lifecycle (e.g. unit tests).
        }
      }
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          report: savedRow,
          status: action === 'retract' ? 'retracted' : 'active',
          changed,
        },
      },
      { status: 200, headers }
    );
  } catch (err) {
    log.warn('bait-report POST failed', { error: serializeError(err) });
    return NextResponse.json(
      { ok: false, error: 'Failed to save merchant bait report' },
      { status: 500, headers }
    );
  }
}

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    log.error('unexpected error handling merchant bait report OPTIONS', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return ensurePrivateNoStore(await handleGet(request, context));
  } catch (error) {
    log.error('unexpected error handling merchant bait report GET', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return ensurePrivateNoStore(await handlePost(request, context));
  } catch (error) {
    log.error('unexpected error handling merchant bait report POST', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}
