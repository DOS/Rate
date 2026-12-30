import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  normalizeCommunitySocialUrl,
  SOCIAL_SOURCE_PLATFORMS,
} from '@/lib/social-signals';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import {
  appendItem,
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';

const log = createLogger('api.products.social-link');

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
const MIN_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const STRICT_HTTP_STATUS_STRING_RE = /^ *(?:0|[1-5]\d{2}) *$/;
const ROW_STATUS_RE = /^[a-z][a-z0-9_-]{0,63}$/i;
const VALID_SOCIAL_PLATFORMS: ReadonlySet<string> = new Set(
  SOCIAL_SOURCE_PLATFORMS
);
const MAX_SUBMISSION_ROWS = 100;
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function applySocialLinkHeaders(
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
      error: 'Social link service is temporarily unavailable',
      code: 'SERVICE_UNAVAILABLE',
    },
    { status: 503, headers }
  );
}

type SocialLinkEnvelopeValidation<TData> =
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

interface ValidatedSocialLinkSubmissionRow {
  readonly id: string;
  readonly source_platform: string;
  readonly canonical_url: string;
  readonly status: string;
  readonly created_at?: string;
}

interface ValidatedSocialLinkRetractRow {
  readonly id: string;
  readonly status: string;
}

function safeCheckIsArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase());
}

function hasUnsafeOwnStringKey(value: object): boolean {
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

function safeReadOwnProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isUnsafeKey(key)) {
    return { ok: false };
  }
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
      value: (obj as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return !hasUnsafeOwnStringKey(value);
}

function safeIsAccessibleErrorRecord(value: unknown): value is object {
  if (!value || typeof value !== 'object') return false;
  const arrCheck = safeCheckIsArray(value);
  if (!arrCheck.ok || arrCheck.isArray) return false;
  try {
    if (
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof RegExp
    ) {
      return false;
    }
    return !hasUnsafeOwnStringKey(value);
  } catch {
    return false;
  }
}

function extractDensePlainRecordArray(
  value: unknown
): Record<string, unknown>[] | null {
  if (!safeIsArray(value)) {
    return null;
  }
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return null;
    }
  } catch {
    return null;
  }
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_SUBMISSION_ROWS
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isUnsafeKey(key)) {
      return null;
    }
  }
  let enumerableKeys: string[];
  try {
    enumerableKeys = Object.keys(value);
  } catch {
    return null;
  }
  // Reject sparse arrays and non-enumerable index slots before probing indices.
  if (enumerableKeys.length < len) {
    return null;
  }
  let indexCount = 0;
  for (let i = 0; i < enumerableKeys.length; i += 1) {
    const key = enumerableKeys[i]!;
    if (ARRAY_INDEX_RE.test(key)) {
      const idx = Number(key);
      if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
        indexCount += 1;
      }
    }
  }
  if (indexCount !== len) {
    return null;
  }
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc) {
        return null;
      }
      const hasValue = Object.hasOwn(desc, 'value');
      const hasGetter =
        Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
      if (!hasValue && !hasGetter) {
        return null;
      }
      const item: unknown = value[i];
      if (!isSafePlainRecord(item)) {
        return null;
      }
      appendItem(records, item);
    } catch {
      return null;
    }
  }
  return records;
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

function isActionableErrorHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}

function isSuccessEnvelopeHttpStatus(status: number | null): boolean {
  if (status === null) {
    return true;
  }
  return status >= 200 && status < 300 && status !== 204 && status !== 205;
}

function readOwnErrorCode(error: unknown): string | null {
  if (!safeIsAccessibleErrorRecord(error)) {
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

function readCleanOwnString(
  row: Record<string, unknown>,
  key: string,
  maxLen: number
):
  | { readonly ok: true; readonly present: boolean; readonly value: string }
  | { readonly ok: false } {
  const prop = safeReadOwnProp(row, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present) {
    return { ok: true, present: false, value: '' };
  }
  if (typeof prop.value !== 'string') {
    return { ok: false };
  }
  if (
    prop.value.length === 0 ||
    prop.value.length > maxLen ||
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value)
  ) {
    return { ok: false };
  }
  const trimmed = prop.value.trim();
  if (trimmed.length === 0) {
    return { ok: false };
  }
  return { ok: true, present: true, value: trimmed };
}

function validateSubmissionRow(
  row: Record<string, unknown>
): ValidatedSocialLinkSubmissionRow | null {
  const idProp = readCleanOwnString(row, 'id', 64);
  if (!idProp.ok || !idProp.present || !UUID_REGEX.test(idProp.value)) {
    return null;
  }
  const statusProp = readCleanOwnString(row, 'status', 64);
  if (
    !statusProp.ok ||
    !statusProp.present ||
    !ROW_STATUS_RE.test(statusProp.value)
  ) {
    return null;
  }
  const platformProp = readCleanOwnString(row, 'source_platform', 64);
  if (
    !platformProp.ok ||
    !platformProp.present ||
    !VALID_SOCIAL_PLATFORMS.has(platformProp.value)
  ) {
    return null;
  }
  const urlProp = readCleanOwnString(row, 'canonical_url', 2048);
  if (!urlProp.ok || !urlProp.present) {
    return null;
  }
  const safeUrl = safeExternalHttpUrl(urlProp.value, 2048);
  if (!safeUrl || !safeUrl.startsWith('https://')) {
    return null;
  }
  const createdAtProp = readCleanOwnString(row, 'created_at', 64);
  if (!createdAtProp.ok) {
    return null;
  }
  if (
    createdAtProp.present &&
    !Number.isFinite(Date.parse(createdAtProp.value))
  ) {
    return null;
  }
  return {
    id: idProp.value,
    source_platform: platformProp.value,
    canonical_url: urlProp.value,
    status: statusProp.value,
    ...(createdAtProp.present ? { created_at: createdAtProp.value } : {}),
  };
}

function validateSubmissionRows(
  rows: readonly Record<string, unknown>[]
): ValidatedSocialLinkSubmissionRow[] | null {
  const validated: ValidatedSocialLinkSubmissionRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = validateSubmissionRow(rows[i]!);
    if (!row) {
      return null;
    }
    appendItem(validated, row);
  }
  return validated;
}

function validateRetractRow(
  row: Record<string, unknown>,
  expectedSubmissionId: string
): ValidatedSocialLinkRetractRow | null {
  const idProp = readCleanOwnString(row, 'id', 64);
  if (
    !idProp.ok ||
    !idProp.present ||
    !UUID_REGEX.test(idProp.value) ||
    idProp.value.toLowerCase() !== expectedSubmissionId.toLowerCase()
  ) {
    return null;
  }
  const statusProp = readCleanOwnString(row, 'status', 64);
  if (!statusProp.ok || !statusProp.present || statusProp.value !== 'removed') {
    return null;
  }
  return {
    id: idProp.value,
    status: statusProp.value,
  };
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

async function executeSocialLinkQuery(
  query: PromiseLike<unknown>,
  options: { readonly expectData: 'array' }
): Promise<SocialLinkEnvelopeValidation<Record<string, unknown>[]>>;
async function executeSocialLinkQuery(
  query: PromiseLike<unknown>,
  options: { readonly expectData: 'object' }
): Promise<SocialLinkEnvelopeValidation<Record<string, unknown>>>;
async function executeSocialLinkQuery(
  query: PromiseLike<unknown>,
  options: { readonly expectData: 'nullable-object' }
): Promise<SocialLinkEnvelopeValidation<Record<string, unknown> | null>>;
async function executeSocialLinkQuery(
  query: PromiseLike<unknown>,
  options: { readonly expectData: 'array' | 'object' | 'nullable-object' }
): Promise<
  SocialLinkEnvelopeValidation<
    Record<string, unknown>[] | Record<string, unknown> | null
  >
> {
  let raw: unknown;
  try {
    raw = await query;
  } catch (error) {
    return {
      ok: false,
      error,
      status: null,
      outage: true,
    };
  }
  if (options.expectData === 'array') {
    return validateSocialLinkPostgrestEnvelope(raw, { expectData: 'array' });
  }
  if (options.expectData === 'object') {
    return validateSocialLinkPostgrestEnvelope(raw, { expectData: 'object' });
  }
  return validateSocialLinkPostgrestEnvelope(raw, {
    expectData: 'nullable-object',
  });
}

function validateSocialLinkPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'array' }
): SocialLinkEnvelopeValidation<Record<string, unknown>[]>;
function validateSocialLinkPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'object' }
): SocialLinkEnvelopeValidation<Record<string, unknown>>;
function validateSocialLinkPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'nullable-object' }
): SocialLinkEnvelopeValidation<Record<string, unknown> | null>;
function validateSocialLinkPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'array' | 'object' | 'nullable-object' }
): SocialLinkEnvelopeValidation<
  Record<string, unknown>[] | Record<string, unknown> | null
> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      outage: true,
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
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      outage: true,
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
    };
  }

  if (status === 429) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      outage: true,
    };
  }

  if (status !== null && status >= 500) {
    let errorStatusOutage = false;
    if (hasError) {
      if (!safeIsAccessibleErrorRecord(rawError)) {
        errorStatusOutage = true;
      } else {
        const errorStatusProp = safeReadOwnProp(rawError, 'status');
        if (!errorStatusProp.ok) {
          errorStatusOutage = true;
        } else if (errorStatusProp.present) {
          const parsedErrorStatus = parseEnvelopeHttpStatus(
            errorStatusProp.value
          );
          if (
            !parsedErrorStatus.ok ||
            (parsedErrorStatus.status !== null &&
              parsedErrorStatus.status !== status)
          ) {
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
    };
  }

  if (hasError) {
    if (status !== null && status >= 200 && status < 300) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
      };
    }
    if (!safeIsAccessibleErrorRecord(rawError)) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
      };
    }
    const errorStatusProp = safeReadOwnProp(rawError, 'status');
    if (!errorStatusProp.ok) {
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
        if (!isActionableErrorHttpStatus(parsedErrorStatus.status)) {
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

  if (!isSuccessEnvelopeHttpStatus(status)) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
    };
  }

  if (!dataProp.present) {
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      outage: true,
    };
  }

  if (options.expectData === 'array') {
    const records = extractDensePlainRecordArray(dataProp.value);
    if (!records) {
      return {
        ok: false,
        error: new Error(
          'Expected dense plain record array data in PostgREST response envelope.'
        ),
        status,
        outage: true,
      };
    }
    return {
      ok: true,
      data: records,
      status,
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
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected plain object data in PostgREST response envelope.'
      ),
      status,
      outage: true,
    };
  }
  return {
    ok: true,
    data: dataProp.value,
    status,
  };
}

async function resolveProductIdParam(
  context: { params: Promise<{ slug: string }> } | undefined
): Promise<
  { readonly ok: true; readonly masterId: string } | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!isSafePlainRecord(resolved)) {
      return { ok: false };
    }
    const rawSlug = Object.prototype.hasOwnProperty.call(resolved, 'slug')
      ? (resolved as Record<string, unknown>).slug
      : undefined;
    const masterId = typeof rawSlug === 'string' ? rawSlug.trim() : '';
    if (!UUID_REGEX.test(masterId)) {
      return { ok: false };
    }
    return { ok: true, masterId };
  } catch {
    return { ok: false };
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
  const origin = rawOrigin ? rawOrigin.trim() : null;
  const originAllowed = origin === null || isAllowedOrigin(origin);
  const isExtensionOrigin =
    origin !== null && CHROME_EXTENSION_ORIGIN_RE.test(origin);

  const headers: Record<string, string> = {
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  };

  if (origin && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Rate-Extension-Version';
    headers['Access-Control-Max-Age'] = '600';
  }

  return { headers, origin, originAllowed, isExtensionOrigin };
}

function evaluateEligibility(user: Record<string, unknown>): string | null {
  if (user.is_anonymous === true) return 'ACCOUNT_ANONYMOUS';
  const confirmedAt =
    (typeof user.email_confirmed_at === 'string' &&
      user.email_confirmed_at.trim()) ||
    (typeof user.phone_confirmed_at === 'string' &&
      user.phone_confirmed_at.trim()) ||
    (typeof user.confirmed_at === 'string' && user.confirmed_at.trim()) ||
    '';
  if (!confirmedAt || !Number.isFinite(Date.parse(confirmedAt))) {
    return 'ACCOUNT_UNCONFIRMED';
  }
  const createdAt =
    typeof user.created_at === 'string' ? Date.parse(user.created_at) : NaN;
  if (
    !Number.isFinite(createdAt) ||
    Date.now() - createdAt < MIN_ACCOUNT_AGE_MS
  ) {
    return 'ACCOUNT_TOO_NEW';
  }
  return null;
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildResponseHeaders(request);
    headers = cors.headers;
    if (cors.origin && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'FORBIDDEN_ORIGIN' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (err) {
    log.error('social_link_options_error', {
      error: serializeError(err),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let masterId = '';

  try {
    const cors = buildResponseHeaders(request);
    headers = cors.headers;

    if (cors.origin && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'FORBIDDEN_ORIGIN' },
        { status: 403, headers }
      );
    }
    if (
      cors.isExtensionOrigin &&
      !request.headers.get('x-rate-extension-version')?.trim()
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Missing extension version header',
          code: 'FORBIDDEN_ORIGIN',
        },
        { status: 403, headers }
      );
    }

    const paramsResult = await resolveProductIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid product id', code: 'INVALID_ID' },
        { status: 400, headers }
      );
    }
    masterId = paramsResult.masterId;

    const auth = await authenticateRateRequest(
      request,
      'view your social review submissions',
      headers
    );
    if (!auth.ok) {
      return applySocialLinkHeaders(
        auth.response,
        headers,
        Boolean(cors.origin && cors.originAllowed)
      );
    }

    const envelope = await executeSocialLinkQuery(
      auth.rateClient
        .from('social_reviews' as never)
        .select('id, source_platform, canonical_url, status, created_at')
        .eq('master_product_id', masterId)
        .eq('submitted_by', auth.user.id)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(10),
      { expectData: 'array' }
    );
    if (!envelope.ok) {
      log.warn('social_link_get_failed', {
        masterId,
        ...(envelope.status !== null ? { status: envelope.status } : {}),
        error: serializeError(envelope.error),
      });
      return serviceUnavailableResponse(headers);
    }

    const validatedSubmissions = validateSubmissionRows(envelope.data);
    if (!validatedSubmissions) {
      log.warn('social_link_get_malformed_row', {
        masterId,
        ...(envelope.status !== null ? { status: envelope.status } : {}),
      });
      return serviceUnavailableResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { submissions: validatedSubmissions } },
      { status: 200, headers }
    );
  } catch (err) {
    log.error('social_link_get_error', {
      masterId: masterId || undefined,
      error: serializeError(err),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let masterId = '';

  try {
    const cors = buildResponseHeaders(request);
    headers = cors.headers;

    if (cors.origin && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'FORBIDDEN_ORIGIN' },
        { status: 403, headers }
      );
    }
    if (
      cors.isExtensionOrigin &&
      !request.headers.get('x-rate-extension-version')?.trim()
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Missing extension version header',
          code: 'FORBIDDEN_ORIGIN',
        },
        { status: 403, headers }
      );
    }

    const paramsResult = await resolveProductIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid product id', code: 'INVALID_ID' },
        { status: 400, headers }
      );
    }
    masterId = paramsResult.masterId;

    const auth = await authenticateRateRequest(
      request,
      'submit a community social review link',
      headers
    );
    if (!auth.ok) {
      return applySocialLinkHeaders(
        auth.response,
        headers,
        Boolean(cors.origin && cors.originAllowed)
      );
    }

    const eligibilityErr = evaluateEligibility(
      auth.user as unknown as Record<string, unknown>
    );
    if (eligibilityErr) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Account is not eligible to submit community review links',
          code: eligibilityErr,
        },
        { status: 403, headers }
      );
    }

    const bodyResult = await readBoundedJsonBody(request, 8 * 1024);
    if (bodyResult.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers));
    }

    if (!isSafePlainRecord(bodyResult.value)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Body must be a JSON object',
          code: 'INVALID_BODY',
        },
        { status: 400, headers }
      );
    }

    const body = bodyResult.value;
    const rawAction =
      Object.prototype.hasOwnProperty.call(body, 'action') &&
      body.action !== undefined
        ? body.action
        : 'submit';
    if (rawAction !== 'submit' && rawAction !== 'retract') {
      return NextResponse.json(
        { ok: false, error: 'Invalid action', code: 'INVALID_ACTION' },
        { status: 400, headers }
      );
    }
    const action = rawAction;

    if (action === 'retract') {
      const rawSubmissionId = Object.prototype.hasOwnProperty.call(
        body,
        'submission_id'
      )
        ? body.submission_id
        : undefined;
      const submissionId =
        typeof rawSubmissionId === 'string' ? rawSubmissionId.trim() : '';
      if (!UUID_REGEX.test(submissionId)) {
        return NextResponse.json(
          { ok: false, error: 'Invalid submission_id', code: 'INVALID_ID' },
          { status: 400, headers }
        );
      }

      const retractEnvelope = await executeSocialLinkQuery(
        auth.rateClient
          .from('social_reviews' as never)
          .update({ status: 'removed' } as never)
          .eq('id', submissionId)
          .eq('master_product_id', masterId)
          .eq('submitted_by', auth.user.id)
          .eq('status', 'pending')
          .select('id, status')
          .maybeSingle(),
        { expectData: 'nullable-object' }
      );
      if (!retractEnvelope.ok) {
        if (retractEnvelope.outage) {
          log.warn('social_link_retract_outage', {
            masterId,
            submissionId,
            ...(retractEnvelope.status !== null
              ? { status: retractEnvelope.status }
              : {}),
            error: serializeError(retractEnvelope.error),
          });
          return serviceUnavailableResponse(headers);
        }
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not retract submission',
            code: 'RETRACT_FAILED',
          },
          { status: 409, headers }
        );
      }
      if (!retractEnvelope.data) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Pending submission not found',
            code: 'NOT_FOUND',
          },
          { status: 404, headers }
        );
      }

      const validatedRetract = validateRetractRow(
        retractEnvelope.data,
        submissionId
      );
      if (!validatedRetract) {
        log.warn('social_link_retract_malformed_row', {
          masterId,
          submissionId,
          ...(retractEnvelope.status !== null
            ? { status: retractEnvelope.status }
            : {}),
        });
        return serviceUnavailableResponse(headers);
      }

      return NextResponse.json(
        { ok: true, data: validatedRetract },
        { status: 200, headers }
      );
    }

    const rawUrlField = Object.prototype.hasOwnProperty.call(body, 'url')
      ? body.url
      : undefined;
    const rawUrl = typeof rawUrlField === 'string' ? rawUrlField : '';
    const normalized = normalizeCommunitySocialUrl(rawUrl);
    const safeCanonicalUrl = normalized
      ? safeExternalHttpUrl(normalized.canonicalUrl, 2048)
      : null;
    if (
      !normalized ||
      !safeCanonicalUrl ||
      !safeCanonicalUrl.startsWith('https://')
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'URL must be a public HTTPS link from YouTube, Tinh Te, Voz, Reddit, Otofun, Facebook, TikTok, or Threads',
          code: 'INVALID_URL',
        },
        { status: 400, headers }
      );
    }

    const urlHash = createHash('sha256')
      .update(normalized.canonicalUrl)
      .digest('hex');

    const insertEnvelope = await executeSocialLinkQuery(
      auth.rateClient
        .from('social_reviews' as never)
        .insert({
          master_product_id: masterId,
          source_platform: normalized.sourcePlatform,
          source_kind: 'community_link',
          canonical_url: normalized.canonicalUrl,
          url_hash: urlHash,
          submitted_by: auth.user.id,
          status: 'pending',
        } as never)
        .select('id, source_platform, canonical_url, status, created_at')
        .single(),
      { expectData: 'object' }
    );
    if (!insertEnvelope.ok) {
      const code = readOwnErrorCode(insertEnvelope.error);
      // PostgREST maps Postgres SQLSTATE 54000 (program_limit_exceeded) to HTTP 500.
      // Preserve 429 for own SQLSTATE 54000 on HTTP 500, HTTP 400, or omitted status
      // (non-outage), while keeping proxy/gateway 502/503/504/0, error.status outages,
      // and thrown outages as 503.
      const isAllowedQuotaStatus =
        !insertEnvelope.errorStatusOutage &&
        (insertEnvelope.status === 500 ||
          insertEnvelope.status === 400 ||
          (insertEnvelope.status === null && !insertEnvelope.outage));
      if (code === '54000' && isAllowedQuotaStatus) {
        return ensurePrivateNoStore(
          rateLimitExceededResponse(
            'Daily submission limit reached (10 per 24h)',
            headers,
            86_400,
            { limit: 10, windowSeconds: 86_400 }
          )
        );
      }
      if (insertEnvelope.outage) {
        log.warn('social_link_insert_outage', {
          masterId,
          ...(insertEnvelope.status !== null
            ? { status: insertEnvelope.status }
            : {}),
          error: serializeError(insertEnvelope.error),
        });
        return serviceUnavailableResponse(headers);
      }
      if (code === '23505') {
        return NextResponse.json(
          {
            ok: false,
            error: 'This link has already been submitted for this product',
            code: 'DUPLICATE_LINK',
          },
          { status: 409, headers }
        );
      }
      if (code === '42501') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Account is not eligible to submit community review links',
            code: 'ACCOUNT_INELIGIBLE',
          },
          { status: 403, headers }
        );
      }
      log.warn('social_link_insert_failed', {
        masterId,
        ...(insertEnvelope.status !== null
          ? { status: insertEnvelope.status }
          : {}),
        error: serializeError(insertEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to submit review link',
          code: 'SUBMIT_FAILED',
        },
        { status: 400, headers }
      );
    }

    const validatedSubmission = validateSubmissionRow(insertEnvelope.data);
    if (!validatedSubmission) {
      log.warn('social_link_insert_malformed_row', {
        masterId,
        ...(insertEnvelope.status !== null
          ? { status: insertEnvelope.status }
          : {}),
      });
      return serviceUnavailableResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { submission: validatedSubmission } },
      { status: 201, headers }
    );
  } catch (err) {
    log.error('social_link_post_error', {
      masterId: masterId || undefined,
      error: serializeError(err),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
