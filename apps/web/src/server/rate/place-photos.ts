import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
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

      const { data, error } = outcome.res;
      if (error) {
        placeLookupLog.warn(
          'soft lookup failed while enriching admin queue with place metadata',
          {
            table,
            idCount: chunk.length,
            error: serializeError(error),
          }
        );
        continue;
      }

      for (const raw of Array.isArray(data) ? data : []) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        if (!id) continue;

        summaries.set(id.toLowerCase(), {
          place_title: sanitizeCatalogMetadataText(rec.name),
          place_slug: sanitizeCatalogMetadataText(rec.slug),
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
  const msg =
    typeof error === 'string'
      ? error.toLowerCase()
      : error &&
          typeof error === 'object' &&
          typeof (error as Record<string, unknown>).message === 'string'
        ? ((error as Record<string, unknown>).message as string).toLowerCase()
        : '';
  return msg.includes('legacy api keys are disabled');
}

const SCHEMA_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  '42P01',
  '42703',
  'PGRST205',
  'PGRST204',
  'PGRST202',
]);

function safeReadProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isHttp5xxStatus(status: unknown): boolean {
  return typeof status === 'number' && Number.isFinite(status) && status >= 500;
}

export function isSchemaUnavailableError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object') return false;
  const errStatus = safeReadProp(error, 'status');
  const errNum =
    typeof errStatus === 'number' && Number.isFinite(errStatus) ? errStatus : 0;
  const resNum =
    typeof responseStatus === 'number' && Number.isFinite(responseStatus)
      ? responseStatus
      : 0;
  if (errNum >= 500 || resNum >= 500) {
    return false;
  }
  const effectiveStatus = errNum > 0 ? errNum : resNum;
  const rawCode = safeReadProp(error, 'code');
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (code.length > 0) {
    return SCHEMA_UNAVAILABLE_CODES.has(code);
  }
  if (effectiveStatus === 404) {
    return true;
  }
  const rawMsg = safeReadProp(error, 'message');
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
    windowMs: 10 * 60_000,
    maxRequests: 20,
    maxBuckets: 5_000,
  });
}

function createReportLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 10 * 60_000,
    maxRequests: 15,
    maxBuckets: 5_000,
  });
}

let uploadRateLimiter = createUploadLimiter();
let reportRateLimiter = createReportLimiter();

export function checkPlacePhotoUploadRateLimit(userId: string): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  return {
    allowed: uploadRateLimiter.allow(`place-photo-upload:${userId}`),
    retryAfterSeconds: 60,
  };
}

export function checkPlacePhotoReportRateLimit(userId: string): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  return {
    allowed: reportRateLimiter.allow(`place-photo-report:${userId}`),
    retryAfterSeconds: 60,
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

export async function authenticatePlacePhotoUser(
  request: Request,
  action: string,
  headers: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  if (testOverrides?.authenticate) {
    return testOverrides.authenticate(request, action, headers);
  }
  return authenticateRateRequest(request, action, headers);
}

export async function tryAuthenticateOptionalPlacePhotoUser(
  request: NextRequest,
  headers: Record<string, string>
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
  return result.ok ? result : null;
}

export async function resolvePlaceItemId(
  client: PlacePhotosAdminClient,
  placeId: string
): Promise<string> {
  try {
    const { data, error } = await client
      .schema('rate')
      .from('master_products')
      .select('item_id')
      .eq('id', placeId)
      .maybeSingle();
    if (
      !error &&
      data &&
      typeof data.item_id === 'string' &&
      isValidUuid(data.item_id)
    ) {
      return data.item_id.trim();
    }
  } catch {
    // Fall back to placeId if lookup fails.
  }
  return placeId;
}

export async function isVerifiedPlaceOwner(
  client: PlacePhotosAdminClient,
  placeId: string,
  userId: string
): Promise<boolean> {
  try {
    const resolvedItemId = await resolvePlaceItemId(client, placeId);
    const { data, error } = await client
      .schema('rate')
      .from('business_claims')
      .select('id')
      .eq('item_id', resolvedItemId)
      .eq('claimant_user_id', userId)
      .eq('status', 'verified')
      .limit(1);
    if (error || !Array.isArray(data) || data.length === 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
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
    }
> {
  const { data, error, status } = await client
    .schema('rate')
    .from('master_products')
    .select('item_id')
    .eq('id', placeId)
    .maybeSingle();

  if (error || isHttp5xxStatus(status)) {
    if (error && isSchemaUnavailableError(error, status)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Master products schema is not available yet',
      };
    }
    placeLookupLog.error(
      'failed to resolve place item_id for review verification',
      {
        placeId,
        reviewId,
        ...(isHttp5xxStatus(status) ? { status } : {}),
        error: serializeError(error ?? new Error(`HTTP ${status}`)),
      }
    );
    return {
      ok: false,
      status: 500,
      code: 'REVIEW_VERIFICATION_FAILED',
      error: 'Could not verify review place.',
    };
  }

  const itemId =
    data && typeof data.item_id === 'string' && isValidUuid(data.item_id)
      ? data.item_id.trim()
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
    }
> {
  try {
    const {
      data: review,
      error: reviewError,
      status: reviewStatus,
    } = await client
      .schema('rate')
      .from('reviews')
      .select('id, item_id, product_id')
      .eq('id', reviewId)
      .maybeSingle();

    if (reviewError || isHttp5xxStatus(reviewStatus)) {
      if (reviewError && isSchemaUnavailableError(reviewError, reviewStatus)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Reviews schema is not available yet',
        };
      }
      placeLookupLog.error(
        'failed to load review for place photo verification',
        {
          placeId,
          reviewId,
          ...(isHttp5xxStatus(reviewStatus) ? { status: reviewStatus } : {}),
          error: serializeError(
            reviewError ?? new Error(`HTTP ${reviewStatus}`)
          ),
        }
      );
      return {
        ok: false,
        status: 500,
        code: 'REVIEW_VERIFICATION_FAILED',
        error: 'Could not verify review.',
      };
    }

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
      const {
        data: productRow,
        error: productError,
        status: productStatus,
      } = await client
        .schema('rate')
        .from('products')
        .select('cluster_id, item_id')
        .eq('id', reviewProductId)
        .maybeSingle();

      if (productError || isHttp5xxStatus(productStatus)) {
        if (
          productError &&
          isSchemaUnavailableError(productError, productStatus)
        ) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Products schema is not available yet',
          };
        }
        placeLookupLog.error(
          'failed to resolve product cluster for review verification',
          {
            placeId,
            reviewId,
            productId: reviewProductId,
            ...(isHttp5xxStatus(productStatus)
              ? { status: productStatus }
              : {}),
            error: serializeError(
              productError ?? new Error(`HTTP ${productStatus}`)
            ),
          }
        );
        return {
          ok: false,
          status: 500,
          code: 'REVIEW_VERIFICATION_FAILED',
          error: 'Could not verify review place.',
        };
      }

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

    const {
      data: authorRow,
      error: authorError,
      status: authorStatus,
    } = await client
      .schema('rate')
      .from('review_authors')
      .select('author_user_id')
      .eq('review_id', reviewId)
      .maybeSingle();

    if (authorError || isHttp5xxStatus(authorStatus)) {
      if (authorError && isSchemaUnavailableError(authorError, authorStatus)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Review authors schema is not available yet',
        };
      }
      placeLookupLog.error('failed to verify review author', {
        placeId,
        reviewId,
        ...(isHttp5xxStatus(authorStatus) ? { status: authorStatus } : {}),
        error: serializeError(authorError ?? new Error(`HTTP ${authorStatus}`)),
      });
      return {
        ok: false,
        status: 500,
        code: 'REVIEW_VERIFICATION_FAILED',
        error: 'Could not verify review ownership.',
      };
    }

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
    const { data, error, status } = await client
      .schema('rate')
      .from('place_details')
      .select('master_id')
      .eq('master_id', placeId)
      .maybeSingle();
    if (error || isHttp5xxStatus(status)) {
      if (error && isSchemaUnavailableError(error, status)) {
        return {
          exists: false,
          schemaUnavailable: true,
        };
      }
      placeLookupLog.error('failed to verify place existence', {
        placeId,
        ...(isHttp5xxStatus(status) ? { status } : {}),
        error: serializeError(error ?? new Error(`HTTP ${status}`)),
      });
      return {
        exists: false,
        schemaUnavailable: false,
        lookupFailed: true,
      };
    }
    return { exists: Boolean(data), schemaUnavailable: false };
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
