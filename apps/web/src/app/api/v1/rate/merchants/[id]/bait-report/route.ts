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
import { isPlainRecord } from '@/lib/client-guards';

const log = createLogger('api.merchants.bait-report');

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
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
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
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeReadOwnField(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object' || UNSAFE_KEYS.has(key)) {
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

function sanitizeReportRow(raw: unknown): MerchantBaitReportRow | null {
  if (!isPlainRecord(raw)) return null;
  const id = safeGetOwn(raw, 'id');
  const merchantId = safeGetOwn(raw, 'merchant_id');
  const productId = safeGetOwn(raw, 'product_id');
  const reason = safeGetOwn(raw, 'reason');
  const status = safeGetOwn(raw, 'status');
  const updatedAt = safeGetOwn(raw, 'updated_at');
  if (
    typeof id !== 'string' ||
    typeof merchantId !== 'string' ||
    typeof reason !== 'string' ||
    !REASON_SET.has(reason) ||
    (status !== 'active' && status !== 'retracted' && status !== 'dismissed') ||
    typeof updatedAt !== 'string'
  ) {
    return null;
  }
  const listed = safeGetOwn(raw, 'listed_price_vnd');
  const quoted = safeGetOwn(raw, 'quoted_price_vnd');
  return {
    id,
    merchant_id: merchantId,
    product_id: typeof productId === 'string' ? productId : null,
    reason: reason as BaitReportReason,
    listed_price_vnd:
      typeof listed === 'number' && Number.isFinite(listed) ? listed : null,
    quoted_price_vnd:
      typeof quoted === 'number' && Number.isFinite(quoted) ? quoted : null,
    status,
    updated_at: updatedAt,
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
    return NextResponse.json(
      { ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' },
      { status: 401, headers }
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
                maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
              };
              is: (
                col: string,
                val: null
              ) => {
                maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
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

    const { data, error } = parsedProductId.value
      ? await baseQuery.eq('product_id', parsedProductId.value).maybeSingle()
      : await baseQuery.is('product_id', null).maybeSingle();

    if (error) {
      return NextResponse.json(
        {
          ok: false,
          error: sanitizePublicApiError(error, 'Failed to read bait report'),
        },
        { status: 400, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { report: sanitizeReportRow(data) } },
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
    return NextResponse.json(
      { ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' },
      { status: 401, headers }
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

    const findExisting = async (): Promise<{
      data: MerchantBaitReportRow | null;
      error: unknown;
    }> => {
      const q = table
        .select(
          'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
        )
        .eq('merchant_id', merchantId)
        .eq('reporter_id', auth.userId);
      const res = productId
        ? await q.eq('product_id', productId).maybeSingle()
        : await q.is('product_id', null).maybeSingle();
      return { data: sanitizeReportRow(res.data), error: res.error };
    };

    const existingRes = await findExisting();
    if (existingRes.error) {
      return NextResponse.json(
        {
          ok: false,
          error: sanitizePublicApiError(
            existingRes.error,
            'Failed to check existing bait report'
          ),
        },
        { status: 400, headers }
      );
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
    let writeError: unknown = null;
    let changed = true;

    if (action === 'retract') {
      if (!existing || existing.status === 'retracted') {
        changed = false;
        savedRow = existing;
      } else {
        const res = await table
          .update({ status: 'retracted' })
          .eq('id', existing.id)
          .eq('reporter_id', auth.userId)
          .neq('status', 'dismissed')
          .select(
            'id, merchant_id, product_id, reason, listed_price_vnd, quoted_price_vnd, status, updated_at'
          )
          .maybeSingle();
        writeError = res.error;
        savedRow = sanitizeReportRow(res.data);
      }
    } else if (existing) {
      const res = await table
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
        .maybeSingle();
      writeError = res.error;
      savedRow = sanitizeReportRow(res.data);
    } else {
      const insertRes = await table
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
        .maybeSingle();

      // Handle concurrent duplicate insert race (23505) by updating the existing row once.
      if (
        insertRes.error &&
        safeReadOwnField(insertRes.error, 'code') === '23505'
      ) {
        const retryExisting = await findExisting();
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
          const retryUpdate = await table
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
            .maybeSingle();
          writeError = retryUpdate.error;
          savedRow = sanitizeReportRow(retryUpdate.data);
        } else {
          writeError = insertRes.error;
        }
      } else {
        writeError = insertRes.error;
        savedRow = sanitizeReportRow(insertRes.data);
      }
    }

    if (writeError) {
      const errCode = safeReadOwnField(writeError, 'code');
      const errMsg = safeReadOwnField(writeError, 'message');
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
      if (errCode === '54000') {
        return rateLimitExceededResponse(
          'Rate limit exceeded (maximum 10 merchant bait reports per 24 hours)',
          headers,
          BAIT_REPORT_WINDOW_SECONDS,
          {
            limit: BAIT_REPORT_RATE_LIMIT,
            resetSeconds: BAIT_REPORT_WINDOW_SECONDS,
          }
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
        code: typeof errCode === 'string' ? errCode : undefined,
        message: typeof errMsg === 'string' ? sanitizeText(errMsg) : undefined,
      });
      return NextResponse.json(
        {
          ok: false,
          error: sanitizePublicApiError(
            writeError,
            'Failed to save merchant bait report'
          ),
          code: 'REPORT_REJECTED',
        },
        { status: 400, headers }
      );
    }

    if (!writeError && changed && !savedRow) {
      const latest = await findExisting();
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
