import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isPlainRecord } from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PLACE_PHOTO_STORAGE_BUCKET,
  buildPlacePhotoPublicUrl,
} from '@/lib/place-photo-urls';
import { BoundedSlidingWindowRateLimiter } from './api-handler';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from './request-auth';

export const PLACE_PHOTO_SOURCES = ['review', 'owner'] as const;
export type PlacePhotoSource = (typeof PLACE_PHOTO_SOURCES)[number];

export const PLACE_PHOTO_STATUSES = [
  'pending',
  'approved',
  'rejected',
] as const;
export type PlacePhotoStatus = (typeof PLACE_PHOTO_STATUSES)[number];

export const PLACE_PHOTO_REPORT_REASONS = [
  'inappropriate',
  'wrong_place',
  'copyright',
  'privacy',
  'spam',
] as const;
export type PlacePhotoReportReason =
  (typeof PLACE_PHOTO_REPORT_REASONS)[number];

export const PLACE_PHOTO_REPORT_NOTE_MAX = 280;
export const PLACE_PHOTO_MODERATION_REASON_MAX = 500;
export const PLACE_PHOTO_BUCKET = PLACE_PHOTO_STORAGE_BUCKET;
export const PLACE_PHOTO_UPLOAD_RATE_LIMIT = 20;
export const PLACE_PHOTO_UPLOAD_WINDOW_SECONDS = 600;
export const PLACE_PHOTO_REPORT_RATE_LIMIT = 15;
export const PLACE_PHOTO_REPORT_WINDOW_SECONDS = 600;

const UUID_RE =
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
const BEARER_PREFIX_RE = /^Bearer\s+/i;
const WHITESPACE_RE = /\s/;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export interface PlacePhotoApiItem {
  readonly id: string;
  readonly place_id: string;
  readonly place_title?: string | null;
  readonly place_slug?: string | null;
  readonly uploader_display_name: string;
  readonly source: PlacePhotoSource;
  readonly review_id: string | null;
  readonly url: string;
  readonly thumb_url: string;
  readonly width: number;
  readonly height: number;
  readonly status: PlacePhotoStatus;
  readonly is_primary: boolean;
  readonly created_at: string;
  readonly is_own?: boolean;
  readonly moderation_reason?: string | null;
  readonly report_count?: number;
}

export interface PlaceSummary {
  readonly place_title: string | null;
  readonly place_slug: string | null;
}

export interface BatchLookupPlaceSummariesOptions {
  readonly timeoutMs?: number;
}

const placeLookupLog = createLogger('server.place-lookup');
const PLACE_LOOKUP_CHUNK_SIZE = 100;
const DEFAULT_PLACE_LOOKUP_TIMEOUT_MS = 2500;

function sanitizeCatalogMetadataText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
  const cleaned = noSurrogates.replace(CONTROL_CHARS_GLOBAL_RE, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Batch-resolve place title and slug from `rate.master_products` (by place_id)
 * or `rate.items` (by item_id) using deduplicated chunked `in(...)` queries
 * (a single query for up to 100 unique IDs) guarded by a bounded timeout.
 * Soft lookup errors, timeouts, or missing rows never throw; callers fall back to nulls.
 */
export async function batchLookupPlaceSummaries(
  client: PlacePhotosAdminClient,
  table: 'master_products' | 'items',
  ids: readonly string[],
  options?: BatchLookupPlaceSummariesOptions
): Promise<Map<string, PlaceSummary>> {
  const summaries = new Map<string, PlaceSummary>();
  const seenLower = new Set<string>();
  const uniqueIds: string[] = [];

  for (const rawId of ids) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim();
    if (!isValidUuid(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    uniqueIds.push(key);
  }

  if (uniqueIds.length === 0) {
    return summaries;
  }

  const requestedTimeout = options?.timeoutMs;
  const timeoutMs =
    typeof requestedTimeout === 'number' &&
    Number.isFinite(requestedTimeout) &&
    requestedTimeout > 0
      ? requestedTimeout
      : DEFAULT_PLACE_LOOKUP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  for (let i = 0; i < uniqueIds.length; i += PLACE_LOOKUP_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + PLACE_LOOKUP_CHUNK_SIZE);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      placeLookupLog.warn(
        'timed out while enriching admin queue with place metadata',
        {
          table,
          idCount: chunk.length,
          timeoutMs,
        }
      );
      break;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const controller = new AbortController();
      const baseQuery = client
        .schema('rate')
        .from(table)
        .select('id, name, slug')
        .in('id', chunk);

      const queryWithAbort =
        baseQuery &&
        typeof (baseQuery as { abortSignal?: unknown }).abortSignal ===
          'function'
          ? (
              baseQuery as {
                abortSignal: (signal: AbortSignal) => typeof baseQuery;
              }
            ).abortSignal(controller.signal)
          : baseQuery;

      const queryPromise = Promise.resolve(queryWithAbort).then(
        (res) => ({ kind: 'result' as const, res }),
        (error: unknown) => ({ kind: 'error' as const, error })
      );

      const timeoutPromise = new Promise<{ readonly kind: 'timeout' }>(
        (resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ kind: 'timeout' });
          }, remainingMs);
        }
      );

      const outcome = await Promise.race([queryPromise, timeoutPromise]);

      if (outcome.kind === 'timeout') {
        placeLookupLog.warn(
          'timed out while enriching admin queue with place metadata',
          {
            table,
            idCount: chunk.length,
            timeoutMs,
          }
        );
        break;
      }

      if (outcome.kind === 'error') {
        placeLookupLog.warn(
          'unexpected error while enriching admin queue with place metadata',
          {
            table,
            idCount: chunk.length,
            error: serializeError(outcome.error),
          }
        );
        continue;
      }

      const envelope = validatePlacePhotoPostgrestEnvelope(outcome.res, {
        expectArray: true,
      });
      if (!envelope.ok) {
        placeLookupLog.warn(
          'soft lookup failed while enriching admin queue with place metadata',
          {
            table,
            idCount: chunk.length,
            ...(envelope.status !== null ? { status: envelope.status } : {}),
            error: serializeError(envelope.error),
          }
        );
        continue;
      }

      for (const raw of envelope.data) {
        if (!isSafePlainRecord(raw)) continue;
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        if (!id) continue;

        summaries.set(id.toLowerCase(), {
          place_title: sanitizeCatalogMetadataText(raw.name),
          place_slug: sanitizeCatalogMetadataText(raw.slug),
        });
      }
    } catch (error) {
      placeLookupLog.warn(
        'unexpected error while enriching admin queue with place metadata',
        {
          table,
          idCount: chunk.length,
          error: serializeError(error),
        }
      );
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  return summaries;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function sanitizePlacePhotoText(value: string, maxLen: number): string {
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
  return noSurrogates
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .trim()
    .slice(0, maxLen);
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

export function buildPlacePhotosResponseHeaders(
  request: NextRequest,
  methods: string
): {
  headers: Record<string, string>;
  origin: string | null;
  originAllowed: boolean;
} {
  const rawOrigin = request.headers.get('origin');
  const origin = rawOrigin ? sanitizePlacePhotoText(rawOrigin, 256) : null;
  const originAllowed = origin === null || isAllowedOrigin(origin);

  const headers: Record<string, string> = {
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  };

  if (origin !== null && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = methods;
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Rate-Moderation-Secret, X-Rate-Revalidate-Token';
  }

  return { headers, origin, originAllowed };
}

function isValidSecretFormat(token: string): boolean {
  return (
    token.length > 0 &&
    token.length <= 512 &&
    !WHITESPACE_RE.test(token) &&
    !CONTROL_CHARS_RE.test(token) &&
    !HAS_LONE_SURROGATE_RE.test(token)
  );
}

function extractAdminToken(request: NextRequest): string | null {
  const modHeader = request.headers.get('x-rate-moderation-secret')?.trim();
  if (modHeader && isValidSecretFormat(modHeader)) return modHeader;

  const revHeader = request.headers.get('x-rate-revalidate-token')?.trim();
  if (revHeader && isValidSecretFormat(revHeader)) return revHeader;

  const authHeader = request.headers.get('authorization')?.trim();
  if (authHeader && BEARER_PREFIX_RE.test(authHeader)) {
    const bearer = authHeader.replace(BEARER_PREFIX_RE, '').trim();
    if (isValidSecretFormat(bearer)) return bearer;
  }
  return null;
}

export function verifyPlacePhotoAdminSecret(request: NextRequest): {
  configured: boolean;
  authorized: boolean;
} {
  const expected =
    process.env.RATE_MODERATION_ADMIN_SECRET?.trim() ||
    process.env.RATE_REVALIDATE_SECRET?.trim() ||
    '';
  if (!expected || !isValidSecretFormat(expected)) {
    return { configured: false, authorized: false };
  }
  const provided = extractAdminToken(request);
  if (!provided) {
    return { configured: true, authorized: false };
  }
  const digestA = createHash('sha256').update(provided).digest();
  const digestB = createHash('sha256').update(expected).digest();
  return {
    configured: true,
    authorized: timingSafeEqual(digestA, digestB),
  };
}

export function isLegacyApiKeyDisabledError(error: unknown): boolean {
  if (typeof error === 'string') {
    return error.toLowerCase().includes('legacy api keys are disabled');
  }
  if (!error || typeof error !== 'object') return false;
  try {
    const rawMsg = (error as Record<string, unknown>).message;
    const msg = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';
    return msg.includes('legacy api keys are disabled');
  } catch {
    return false;
  }
}

const SCHEMA_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  '42P01',
  '42703',
  'PGRST205',
  'PGRST204',
  'PGRST202',
]);

export type PlacePhotoPostgrestEnvelopeValidation<
  TData,
  TCount extends number | null = number | null,
> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly count: TCount;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx: boolean;
    };

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function validatePlainRecordArray(
  raw: unknown
):
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false } {
  const arrCheck = safeCheckEnvelopeArray(raw);
  if (!arrCheck.ok || !arrCheck.isArray) {
    return { ok: false };
  }
  const arr = raw as readonly unknown[];
  let length: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false };
    }
    length = rawLen;
  } catch {
    return { ok: false };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(arr, key);
      entry = present ? arr[i] : undefined;
    } catch {
      return { ok: false };
    }
    if (!present || !isSafePlainRecord(entry)) {
      return { ok: false };
    }
    rows.push(entry);
  }
  return { ok: true, rows };
}

function safeReadOwnEnvelopeProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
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
    const trimmed = raw.trim();
    if (trimmed === '0') {
      return { ok: true, status: 0 };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function parseEnvelopeCount(
  present: boolean,
  value: unknown,
  required: true
): { readonly ok: true; readonly count: number } | { readonly ok: false };
function parseEnvelopeCount(
  present: boolean,
  value: unknown,
  required: false
):
  { readonly ok: true; readonly count: number | null } | { readonly ok: false };
function parseEnvelopeCount(
  present: boolean,
  value: unknown,
  required: boolean
):
  | { readonly ok: true; readonly count: number | null }
  | { readonly ok: false } {
  if (!present || value === null || value === undefined) {
    return required ? { ok: false } : { ok: true, count: null };
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false };
  }
  return { ok: true, count: Object.is(value, -0) ? 0 : value };
}

function parseSchemaCheckStatus(
  raw: unknown
):
  | { readonly valid: true; readonly status: number | null }
  | { readonly valid: false } {
  if (raw === undefined || raw === null) {
    return { valid: true, status: null };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { valid: false };
    }
    return { valid: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0' || trimmed === '-0') {
      return { valid: false };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed < 100 || parsed >= 600) {
        return { valid: false };
      }
      return { valid: true, status: parsed };
    }
  }
  return { valid: true, status: null };
}

function isNonSchemaHttpStatus(status: number): boolean {
  return (
    status === 0 ||
    status < 200 ||
    status === 204 ||
    status === 205 ||
    (status >= 300 && status < 400) ||
    status === 429 ||
    status >= 500
  );
}

function hasSchemaUnavailableSignature(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errArrCheck = safeCheckEnvelopeArray(error);
  if (!errArrCheck.ok) return true;
  if (errArrCheck.isArray) return false;
  try {
    const rec = error as Record<string, unknown>;
    const rawCode = rec.code;
    const code =
      typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    if (code.length > 0) {
      return SCHEMA_UNAVAILABLE_CODES.has(code);
    }
    const parsedErrStatus = parseSchemaCheckStatus(rec.status);
    if (parsedErrStatus.valid && parsedErrStatus.status === 404) {
      return true;
    }
    const rawMsg = rec.message;
    const msg = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';
    return (
      msg.includes('could not find the table') ||
      msg.includes('could not find the function') ||
      ((msg.includes('relation') ||
        msg.includes('table') ||
        msg.includes('column') ||
        msg.includes('function')) &&
        msg.includes('does not exist'))
    );
  } catch {
    return true;
  }
}

/**
 * Self-contained PostgREST envelope validator for place-photo queries.
 * Rejects non-plain envelopes and rows, unreadable/throwing getters, revoked
 * proxies, sparse arrays, invalid or non-finite HTTP statuses (including `-0`),
 * transport-failure `status: 0` (even when `error` is null), HTTP `1xx`
 * (`< 200`), HTTP `205` Reset Content, HTTP `3xx` (`300-399`), HTTP >= 500
 * (even when `error` is null), HTTP 204 empty-body responses on
 * read/returning/count queries or error-bearing void writes, HTTP 429
 * rate-limit outages, non-null `error`, error-less non-2xx statuses, invalid
 * `count` values, and unexpected `data` shapes.
 */
export function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: true }
): PlacePhotoPostgrestEnvelopeValidation<unknown[]>;
export function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: false }
): PlacePhotoPostgrestEnvelopeValidation<Record<string, unknown> | null>;
export function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: null }
): PlacePhotoPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
>;
export function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectCount: true }
): PlacePhotoPostgrestEnvelopeValidation<null, number>;
export function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  options:
    { readonly expectArray: boolean | null } | { readonly expectCount: true }
): PlacePhotoPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null,
  number | null
> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (!dataProp.present && !errorProp.present && !countProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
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
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;
  const isExpectCount =
    'expectCount' in options && options.expectCount === true;
  const expectArray = 'expectArray' in options ? options.expectArray : null;

  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 0) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && status < 200) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 204 && (isExpectCount || expectArray !== null || hasError)) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && status >= 300 && status < 400) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 429) {
    return {
      ok: false,
      error:
        hasError && !hasSchemaUnavailableSignature(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    return {
      ok: false,
      error: rawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  if (status !== null && (status < 200 || status >= 300)) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
  }

  if (isExpectCount) {
    const parsedCount = parseEnvelopeCount(
      countProp.present,
      countProp.value,
      true
    );
    if (!parsedCount.ok) {
      return {
        ok: false,
        error: new Error('Invalid count in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (dataProp.present && dataProp.value !== null) {
      const validatedCountRows = validatePlainRecordArray(dataProp.value);
      if (!validatedCountRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Unexpected data shape in PostgREST count envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
    }
    return {
      ok: true,
      data: null,
      count: parsedCount.count,
      status,
    };
  }

  const parsedCount = parseEnvelopeCount(
    countProp.present,
    countProp.value,
    false
  );
  if (!parsedCount.ok) {
    return {
      ok: false,
      error: new Error('Invalid count in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }
  const count = parsedCount.count;

  if (!dataProp.present) {
    // Allow `{ error: null }` on void writes (`expectArray: null`), which
    // PostgREST / supabase-js mocks may emit without a `data` key.
    if (expectArray === null && errorProp.present) {
      return {
        ok: true,
        data: null,
        count,
        status,
      };
    }
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (expectArray === true) {
    const validatedRows = validatePlainRecordArray(dataProp.value);
    if (!validatedRows.ok) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: validatedRows.rows,
      count,
      status,
    };
  }

  if (dataProp.value === null) {
    return {
      ok: true,
      data: null,
      count,
      status,
    };
  }

  if (expectArray === null) {
    const arrayCheck = safeCheckEnvelopeArray(dataProp.value);
    if (!arrayCheck.ok) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (arrayCheck.isArray) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Expected array of plain records in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: validatedRows.rows,
        count,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      count,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected object or null data in PostgREST response envelope.'
      ),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    count,
    status,
  };
}

function hasOutageErrorStatus(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  let rawStatus: unknown;
  try {
    rawStatus = (error as Record<string, unknown>).status;
  } catch {
    return true;
  }
  if (rawStatus === undefined || rawStatus === null) {
    return false;
  }
  if (typeof rawStatus === 'number') {
    return (
      Object.is(rawStatus, -0) ||
      !Number.isInteger(rawStatus) ||
      isNonSchemaHttpStatus(rawStatus)
    );
  }
  if (typeof rawStatus === 'string') {
    const trimmed = rawStatus.trim();
    if (trimmed === '0' || trimmed === '-0') {
      return true;
    }
    if (/^\d{3}$/.test(trimmed)) {
      return isNonSchemaHttpStatus(Number(trimmed));
    }
  }
  return false;
}

function isPlacePhotoEnvelopeOutageFailure(
  envelope: Extract<
    PlacePhotoPostgrestEnvelopeValidation<unknown, number | null>,
    { readonly ok: false }
  >
): boolean {
  return (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    envelope.status === 0 ||
    envelope.status === 204 ||
    envelope.status === 205 ||
    envelope.status === 429 ||
    (envelope.status !== null &&
      (!Number.isFinite(envelope.status) ||
        envelope.status < 200 ||
        (envelope.status >= 300 && envelope.status < 400) ||
        envelope.status >= 500)) ||
    hasOutageErrorStatus(envelope.error)
  );
}

export function isSchemaUnavailablePlacePhotoFailure(
  envelope: Extract<
    PlacePhotoPostgrestEnvelopeValidation<unknown, number | null>,
    { readonly ok: false }
  >
): boolean {
  if (isPlacePhotoEnvelopeOutageFailure(envelope)) {
    return false;
  }
  return isSchemaUnavailableError(envelope.error, envelope.status);
}

export function placePhotoPostgrestFailureStatus(
  envelope: Extract<
    PlacePhotoPostgrestEnvelopeValidation<unknown, number | null>,
    { readonly ok: false }
  >
): 500 | 503 {
  if (isPlacePhotoEnvelopeOutageFailure(envelope)) {
    return 503;
  }
  return 500;
}

export function isSchemaUnavailableError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object') return false;
  const errArrCheck = safeCheckEnvelopeArray(error);
  if (!errArrCheck.ok || errArrCheck.isArray) return false;

  let errStatusRaw: unknown;
  let rawCode: unknown;
  let rawMsg: unknown;
  try {
    const rec = error as Record<string, unknown>;
    errStatusRaw = rec.status;
    rawCode = rec.code;
    rawMsg = rec.message;
  } catch {
    return false;
  }

  const parsedErrStatus = parseSchemaCheckStatus(errStatusRaw);
  const parsedResStatus = parseSchemaCheckStatus(responseStatus);
  if (!parsedErrStatus.valid || !parsedResStatus.valid) {
    return false;
  }
  if (
    (parsedErrStatus.status !== null &&
      isNonSchemaHttpStatus(parsedErrStatus.status)) ||
    (parsedResStatus.status !== null &&
      isNonSchemaHttpStatus(parsedResStatus.status))
  ) {
    return false;
  }

  const effectiveStatus = parsedErrStatus.status ?? parsedResStatus.status ?? 0;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (code.length > 0) {
    return SCHEMA_UNAVAILABLE_CODES.has(code);
  }
  if (effectiveStatus === 404) {
    return true;
  }
  const msg = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';
  return (
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    ((msg.includes('relation') ||
      msg.includes('table') ||
      msg.includes('column') ||
      msg.includes('function')) &&
      msg.includes('does not exist'))
  );
}

export function resolveUploaderDisplayName(user: {
  user_metadata?: Record<string, unknown> | null;
  email?: string | null;
}): string {
  const meta = user.user_metadata;
  if (meta && typeof meta === 'object') {
    for (const key of ['display_name', 'full_name', 'name']) {
      const candidate = meta[key];
      if (typeof candidate === 'string') {
        const cleaned = sanitizePlacePhotoText(candidate, 80);
        if (cleaned) return cleaned;
      }
    }
  }
  if (typeof user.email === 'string' && user.email.includes('@')) {
    const localPart = sanitizePlacePhotoText(
      user.email.slice(0, user.email.indexOf('@')),
      40
    );
    if (localPart) return localPart;
  }
  return 'Rate Member';
}

export function toPlacePhotoApiItem(
  raw: Record<string, unknown>,
  options?: {
    viewerUserId?: string | null;
    includeModeration?: boolean;
  }
): PlacePhotoApiItem | null {
  const id = typeof raw.id === 'string' ? raw.id : '';
  const placeId = typeof raw.place_id === 'string' ? raw.place_id : '';
  const storagePath =
    typeof raw.storage_path === 'string' ? raw.storage_path : '';
  const thumbPath =
    typeof raw.thumb_storage_path === 'string'
      ? raw.thumb_storage_path
      : storagePath;
  const source =
    raw.source === 'owner' || raw.source === 'review' ? raw.source : 'review';
  const status =
    raw.status === 'pending' ||
    raw.status === 'approved' ||
    raw.status === 'rejected'
      ? raw.status
      : null;

  if (!id || !placeId || !storagePath || !status) return null;

  const url = buildPlacePhotoPublicUrl(storagePath);
  const thumbUrl = buildPlacePhotoPublicUrl(thumbPath) ?? url;
  if (!url || !thumbUrl) return null;

  const uploaderId =
    typeof raw.uploader_id === 'string' ? raw.uploader_id : null;
  const isOwn = Boolean(
    options?.viewerUserId && uploaderId && uploaderId === options.viewerUserId
  );

  const item: PlacePhotoApiItem = {
    id,
    place_id: placeId,
    uploader_display_name:
      typeof raw.uploader_display_name === 'string' &&
      raw.uploader_display_name.trim()
        ? sanitizePlacePhotoText(raw.uploader_display_name, 80)
        : 'Rate Member',
    source,
    review_id: typeof raw.review_id === 'string' ? raw.review_id : null,
    url,
    thumb_url: thumbUrl,
    width:
      typeof raw.width === 'number' && Number.isFinite(raw.width)
        ? raw.width
        : 0,
    height:
      typeof raw.height === 'number' && Number.isFinite(raw.height)
        ? raw.height
        : 0,
    status,
    is_primary: raw.is_primary === true,
    created_at:
      typeof raw.created_at === 'string'
        ? raw.created_at
        : new Date(0).toISOString(),
    ...(options?.viewerUserId ? { is_own: isOwn } : {}),
    ...(options?.includeModeration || isOwn
      ? {
          moderation_reason:
            typeof raw.moderation_reason === 'string'
              ? raw.moderation_reason
              : null,
        }
      : {}),
    ...(options?.includeModeration
      ? {
          report_count:
            typeof raw.report_count === 'number' &&
            Number.isFinite(raw.report_count)
              ? raw.report_count
              : 0,
        }
      : {}),
  };

  return item;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PlacePhotosAdminClient = SupabaseClient<any, any, any>;

export interface PlacePhotosTestOverrides {
  adminClient?: PlacePhotosAdminClient | null;
  readClient?: PlacePhotosAdminClient | null;
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
}

let testOverrides: PlacePhotosTestOverrides | null = null;
let cachedAdminClient: PlacePhotosAdminClient | null = null;
let cachedReadClient: PlacePhotosAdminClient | null = null;

function createUploadLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: PLACE_PHOTO_UPLOAD_WINDOW_SECONDS * 1_000,
    maxRequests: PLACE_PHOTO_UPLOAD_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createReportLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: PLACE_PHOTO_REPORT_WINDOW_SECONDS * 1_000,
    maxRequests: PLACE_PHOTO_REPORT_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

let uploadRateLimiter = createUploadLimiter();
let reportRateLimiter = createReportLimiter();

export function checkPlacePhotoUploadRateLimit(userId: string): {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = uploadRateLimiter.check(`place-photo-upload:${userId}`);
  return {
    allowed: result.allowed,
    limit: result.limit,
    remaining: result.remaining,
    resetSeconds: result.resetSeconds,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: PLACE_PHOTO_UPLOAD_WINDOW_SECONDS,
  };
}

export function checkPlacePhotoReportRateLimit(userId: string): {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = reportRateLimiter.check(`place-photo-report:${userId}`);
  return {
    allowed: result.allowed,
    limit: result.limit,
    remaining: result.remaining,
    resetSeconds: result.resetSeconds,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: PLACE_PHOTO_REPORT_WINDOW_SECONDS,
  };
}

export function resetPlacePhotoRateLimitersForTests(): void {
  uploadRateLimiter = createUploadLimiter();
  reportRateLimiter = createReportLimiter();
}

export function setPlacePhotosTestOverrides(
  overrides: PlacePhotosTestOverrides | null
): void {
  testOverrides = overrides;
}

export function resetPlacePhotosTestOverrides(): void {
  testOverrides = null;
  cachedAdminClient = null;
  cachedReadClient = null;
}

export function getPlacePhotosReadClient(): PlacePhotosAdminClient | null {
  if (testOverrides && 'readClient' in testOverrides) {
    return testOverrides.readClient ?? null;
  }
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  if (cachedReadClient) return cachedReadClient;

  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim();

  if (!supabaseUrl || !anonKey) {
    return null;
  }

  cachedReadClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedReadClient;
}

export function getPlacePhotosAdminClient(options?: {
  allowProcessEnv?: boolean;
}): PlacePhotosAdminClient | null {
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  if (options?.allowProcessEnv === false) {
    return null;
  }
  if (cachedAdminClient) return cachedAdminClient;

  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  // Production Vercel metados/rate was migrated from the disabled legacy service-role key
  // to SUPABASE_SECRET_KEY (repo convention #957).
  // eslint-disable-next-line no-restricted-syntax -- Server-only place-photos Storage upload/moderation and business_claims writes (owner approved 2026-12-11)
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!supabaseUrl || !secretKey) {
    return null;
  }

  cachedAdminClient = createClient(supabaseUrl, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedAdminClient;
}

function isValidAuthEnvelopeResponse(value: unknown): value is NextResponse {
  if (!value || typeof value !== 'object') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function buildSanitizedAuthFailureHeaders(
  headers?: Record<string, string>
): Record<string, string> {
  const safeHeaders: Record<string, string> = {};
  if (isSafePlainRecord(headers)) {
    try {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === '__proto__' ||
          lower === 'constructor' ||
          lower === 'prototype' ||
          lower === 'cache-control'
        ) {
          continue;
        }
        if (typeof value === 'string') {
          safeHeaders[key] = value;
        }
      }
    } catch {
      // Ignore throwing header entries and preserve private no-store fallback.
    }
  }
  safeHeaders['Cache-Control'] = 'private, no-store';
  return safeHeaders;
}

function normalizePlacePhotoAuthResult(
  raw: unknown,
  headers?: Record<string, string>
): AuthenticatedRateRequest | RejectedRateRequest {
  const unavailable = (): RejectedRateRequest => ({
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        error: 'Authentication service is temporarily unavailable.',
        code: 'AUTH_UNAVAILABLE',
      },
      {
        status: 503,
        headers: buildSanitizedAuthFailureHeaders(headers),
      }
    ),
  });

  if (!isSafePlainRecord(raw)) {
    return unavailable();
  }

  const okProp = safeReadOwnEnvelopeProp(raw, 'ok');
  if (!okProp.ok || typeof okProp.value !== 'boolean') {
    return unavailable();
  }

  if (okProp.value === true) {
    const userIdProp = safeReadOwnEnvelopeProp(raw, 'userId');
    if (
      !userIdProp.ok ||
      typeof userIdProp.value !== 'string' ||
      userIdProp.value.trim().length === 0
    ) {
      return unavailable();
    }
    const emailProp = safeReadOwnEnvelopeProp(raw, 'email');
    if (
      !emailProp.ok ||
      (emailProp.present &&
        emailProp.value !== null &&
        emailProp.value !== undefined &&
        typeof emailProp.value !== 'string')
    ) {
      return unavailable();
    }
    const userProp = safeReadOwnEnvelopeProp(raw, 'user');
    if (
      !userProp.ok ||
      (userProp.present &&
        userProp.value !== null &&
        userProp.value !== undefined &&
        !isSafePlainRecord(userProp.value))
    ) {
      return unavailable();
    }
    const rateClientProp = safeReadOwnEnvelopeProp(raw, 'rateClient');
    if (!rateClientProp.ok) {
      return unavailable();
    }
    return {
      ok: true,
      userId: userIdProp.value.trim(),
      email: typeof emailProp.value === 'string' ? emailProp.value : null,
      user: userProp.value as AuthenticatedRateRequest['user'],
      rateClient:
        rateClientProp.value as AuthenticatedRateRequest['rateClient'],
    };
  }

  const responseProp = safeReadOwnEnvelopeProp(raw, 'response');
  if (!responseProp.ok || !isValidAuthEnvelopeResponse(responseProp.value)) {
    return unavailable();
  }
  return {
    ok: false,
    response: responseProp.value,
  };
}

function buildAuthInternalErrorRejection(
  headers?: Record<string, string>
): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      {
        status: 500,
        headers: buildSanitizedAuthFailureHeaders(headers),
      }
    ),
  };
}

export async function authenticatePlacePhotoUser(
  request: Request,
  action: string,
  headers?: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  let rawResult: unknown;
  try {
    rawResult = testOverrides?.authenticate
      ? await testOverrides.authenticate(request, action, headers)
      : await authenticateRateRequest(request, action, headers);
  } catch {
    placeLookupLog.warn('authenticatePlacePhotoUser auth provider threw', {
      action,
    });
    return buildAuthInternalErrorRejection(headers);
  }
  return normalizePlacePhotoAuthResult(rawResult, headers);
}

export async function tryAuthenticateOptionalPlacePhotoUser(
  request: NextRequest,
  headers?: Record<string, string>
): Promise<AuthenticatedRateRequest | null> {
  const hasAuthHeader = Boolean(request.headers.get('authorization')?.trim());
  const hasCookie = Boolean(request.headers.get('cookie')?.trim());
  if (!hasAuthHeader && !hasCookie) {
    return null;
  }
  const result = await authenticatePlacePhotoUser(
    request,
    'view own place photos',
    headers
  );
  if (!isSafePlainRecord(result)) {
    return null;
  }
  const okProp = safeReadOwnEnvelopeProp(result, 'ok');
  return okProp.ok && okProp.value === true
    ? (result as AuthenticatedRateRequest)
    : null;
}

export async function resolvePlaceItemId(
  client: PlacePhotosAdminClient,
  placeId: string
): Promise<string> {
  try {
    const envelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('master_products')
        .select('item_id')
        .eq('id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );
    if (
      envelope.ok &&
      envelope.data &&
      typeof envelope.data.item_id === 'string' &&
      isValidUuid(envelope.data.item_id)
    ) {
      return envelope.data.item_id.trim();
    }
  } catch {
    // Fall back to placeId if lookup fails.
  }
  return placeId;
}

export type PlaceOwnerVerificationResult =
  | { readonly ok: true; readonly isOwner: boolean }
  | {
      readonly ok: false;
      readonly status: 500 | 503;
      readonly code: string;
      readonly error: string;
    };

export async function verifyVerifiedPlaceOwner(
  client: PlacePhotosAdminClient,
  placeId: string,
  userId: string
): Promise<PlaceOwnerVerificationResult> {
  try {
    const mpEnvelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('master_products')
        .select('item_id')
        .eq('id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );
    if (!mpEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(mpEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Master products schema is not available yet',
        };
      }
      placeLookupLog.error(
        'failed to resolve place item_id for owner verification',
        {
          placeId,
          ...(mpEnvelope.status !== null ? { status: mpEnvelope.status } : {}),
          error: serializeError(mpEnvelope.error),
        }
      );
      return {
        ok: false,
        status: placePhotoPostgrestFailureStatus(mpEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not verify place ownership.',
      };
    }

    const resolvedItemId =
      mpEnvelope.data &&
      typeof mpEnvelope.data.item_id === 'string' &&
      isValidUuid(mpEnvelope.data.item_id)
        ? mpEnvelope.data.item_id.trim()
        : placeId;

    const claimsEnvelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select('id')
        .eq('item_id', resolvedItemId)
        .eq('claimant_user_id', userId)
        .eq('status', 'verified')
        .limit(1),
      { expectArray: true }
    );
    if (!claimsEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(claimsEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      placeLookupLog.error('failed to verify business owner claim', {
        placeId,
        resolvedItemId,
        ...(claimsEnvelope.status !== null
          ? { status: claimsEnvelope.status }
          : {}),
        error: serializeError(claimsEnvelope.error),
      });
      return {
        ok: false,
        status: placePhotoPostgrestFailureStatus(claimsEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not verify place ownership.',
      };
    }

    return { ok: true, isOwner: claimsEnvelope.data.length > 0 };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    placeLookupLog.error('unexpected error verifying place owner', {
      placeId,
      error: serializeError(error),
    });
    return {
      ok: false,
      status: 500,
      code: 'QUERY_FAILED',
      error: 'Could not verify place ownership.',
    };
  }
}

export async function isVerifiedPlaceOwner(
  client: PlacePhotosAdminClient,
  placeId: string,
  userId: string
): Promise<boolean> {
  const result = await verifyVerifiedPlaceOwner(client, placeId, userId);
  return result.ok && result.isOwner;
}

function matchesUuid(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string') return false;
  const normalizedCandidate = candidate.trim().toLowerCase();
  const normalizedExpected = expected.trim().toLowerCase();
  return (
    normalizedCandidate.length > 0 && normalizedCandidate === normalizedExpected
  );
}

async function lookupPlaceItemIdStrict(
  client: PlacePhotosAdminClient,
  placeId: string,
  reviewId: string
): Promise<
  | { readonly ok: true; readonly itemId: string | null }
  | {
      readonly ok: false;
      readonly status: 500 | 503;
      readonly code: string;
      readonly error: string;
      readonly transientOutage?: boolean;
    }
> {
  const envelope = validatePlacePhotoPostgrestEnvelope(
    await client
      .schema('rate')
      .from('master_products')
      .select('item_id')
      .eq('id', placeId)
      .maybeSingle(),
    { expectArray: false }
  );

  if (!envelope.ok) {
    if (isSchemaUnavailablePlacePhotoFailure(envelope)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Master products schema is not available yet',
      };
    }
    const transientOutage = placePhotoPostgrestFailureStatus(envelope) === 503;
    placeLookupLog.error(
      'failed to resolve place item_id for review verification',
      {
        placeId,
        reviewId,
        ...(envelope.status !== null ? { status: envelope.status } : {}),
        error: serializeError(envelope.error),
      }
    );
    return {
      ok: false,
      status: 500,
      code: 'REVIEW_VERIFICATION_FAILED',
      error: 'Could not verify review place.',
      ...(transientOutage ? { transientOutage: true } : {}),
    };
  }

  const itemId =
    envelope.data &&
    typeof envelope.data.item_id === 'string' &&
    isValidUuid(envelope.data.item_id)
      ? envelope.data.item_id.trim()
      : null;

  return { ok: true, itemId };
}

export async function verifyReviewForPlaceAndAuthor(
  client: PlacePhotosAdminClient,
  placeId: string,
  reviewId: string,
  userId: string
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 403 | 404 | 500 | 503;
      readonly code: string;
      readonly error: string;
      readonly transientOutage?: boolean;
    }
> {
  try {
    const reviewEnvelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('reviews')
        .select('id, item_id, product_id')
        .eq('id', reviewId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!reviewEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(reviewEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Reviews schema is not available yet',
        };
      }
      const transientOutage =
        placePhotoPostgrestFailureStatus(reviewEnvelope) === 503;
      placeLookupLog.error(
        'failed to load review for place photo verification',
        {
          placeId,
          reviewId,
          ...(reviewEnvelope.status !== null
            ? { status: reviewEnvelope.status }
            : {}),
          error: serializeError(reviewEnvelope.error),
        }
      );
      return {
        ok: false,
        status: 500,
        code: 'REVIEW_VERIFICATION_FAILED',
        error: 'Could not verify review.',
        ...(transientOutage ? { transientOutage: true } : {}),
      };
    }

    const review = reviewEnvelope.data;
    if (!review) {
      return {
        ok: false,
        status: 404,
        code: 'REVIEW_NOT_FOUND',
        error: 'Review not found.',
      };
    }

    const placeItemLookup = await lookupPlaceItemIdStrict(
      client,
      placeId,
      reviewId
    );
    if (!placeItemLookup.ok) {
      return placeItemLookup;
    }
    const resolvedItemId = placeItemLookup.itemId;

    let belongsToPlace =
      (resolvedItemId !== null &&
        matchesUuid(review.item_id, resolvedItemId)) ||
      matchesUuid(review.product_id, placeId);

    if (
      !belongsToPlace &&
      typeof review.product_id === 'string' &&
      isValidUuid(review.product_id)
    ) {
      const reviewProductId = review.product_id.trim();
      const productEnvelope = validatePlacePhotoPostgrestEnvelope(
        await client
          .schema('rate')
          .from('products')
          .select('cluster_id, item_id')
          .eq('id', reviewProductId)
          .maybeSingle(),
        { expectArray: false }
      );

      if (!productEnvelope.ok) {
        if (isSchemaUnavailablePlacePhotoFailure(productEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Products schema is not available yet',
          };
        }
        const transientOutage =
          placePhotoPostgrestFailureStatus(productEnvelope) === 503;
        placeLookupLog.error(
          'failed to resolve product cluster for review verification',
          {
            placeId,
            reviewId,
            productId: reviewProductId,
            ...(productEnvelope.status !== null
              ? { status: productEnvelope.status }
              : {}),
            error: serializeError(productEnvelope.error),
          }
        );
        return {
          ok: false,
          status: 500,
          code: 'REVIEW_VERIFICATION_FAILED',
          error: 'Could not verify review place.',
          ...(transientOutage ? { transientOutage: true } : {}),
        };
      }

      const productRow = productEnvelope.data;
      if (
        productRow &&
        (matchesUuid(productRow.cluster_id, placeId) ||
          (resolvedItemId !== null &&
            matchesUuid(productRow.item_id, resolvedItemId)))
      ) {
        belongsToPlace = true;
      }
    }

    if (!belongsToPlace) {
      return {
        ok: false,
        status: 404,
        code: 'REVIEW_PLACE_MISMATCH',
        error: 'Review does not belong to this place.',
      };
    }

    const authorEnvelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('review_authors')
        .select('author_user_id')
        .eq('review_id', reviewId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!authorEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(authorEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Review authors schema is not available yet',
        };
      }
      const transientOutage =
        placePhotoPostgrestFailureStatus(authorEnvelope) === 503;
      placeLookupLog.error('failed to verify review author', {
        placeId,
        reviewId,
        ...(authorEnvelope.status !== null
          ? { status: authorEnvelope.status }
          : {}),
        error: serializeError(authorEnvelope.error),
      });
      return {
        ok: false,
        status: 500,
        code: 'REVIEW_VERIFICATION_FAILED',
        error: 'Could not verify review ownership.',
        ...(transientOutage ? { transientOutage: true } : {}),
      };
    }

    const authorRow = authorEnvelope.data;
    if (!authorRow || !matchesUuid(authorRow.author_user_id, userId)) {
      return {
        ok: false,
        status: 403,
        code: 'REVIEW_AUTHOR_FORBIDDEN',
        error: 'You can only attach photos to your own review.',
      };
    }

    return { ok: true };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Reviews schema is not available yet',
      };
    }
    placeLookupLog.error('unexpected error verifying review for place photo', {
      placeId,
      reviewId,
      error: serializeError(error),
    });
    return {
      ok: false,
      status: 500,
      code: 'REVIEW_VERIFICATION_FAILED',
      error: 'Could not verify review ownership.',
    };
  }
}

export async function checkPlaceExists(
  client: PlacePhotosAdminClient,
  placeId: string
): Promise<{
  exists: boolean;
  schemaUnavailable: boolean;
  lookupFailed?: boolean;
}> {
  try {
    const envelope = validatePlacePhotoPostgrestEnvelope(
      await client
        .schema('rate')
        .from('place_details')
        .select('master_id')
        .eq('master_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );
    if (!envelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(envelope)) {
        return {
          exists: false,
          schemaUnavailable: true,
        };
      }
      placeLookupLog.error('failed to verify place existence', {
        placeId,
        ...(envelope.status !== null ? { status: envelope.status } : {}),
        error: serializeError(envelope.error),
      });
      return {
        exists: false,
        schemaUnavailable: false,
        lookupFailed: true,
      };
    }
    return { exists: Boolean(envelope.data), schemaUnavailable: false };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        exists: false,
        schemaUnavailable: true,
      };
    }
    placeLookupLog.error('unexpected error verifying place existence', {
      placeId,
      error: serializeError(error),
    });
    return {
      exists: false,
      schemaUnavailable: false,
      lookupFailed: true,
    };
  }
}
