import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import { normalizeCommunitySocialUrl } from '@/lib/social-signals';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import { isPlainRecord } from '@/lib/client-guards';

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
    };

function safeCheckIsArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function safeReadOwnProp(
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

function safeIsAccessibleRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const arrCheck = safeCheckIsArray(value);
  if (!arrCheck.ok || arrCheck.isArray) return false;
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeIsAccessibleArray(value: unknown): boolean {
  const arrCheck = safeCheckIsArray(value);
  if (!arrCheck.ok || !arrCheck.isArray) return false;
  try {
    const len = (value as unknown[]).length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0;
  } catch {
    return false;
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

function readOwnErrorCode(error: unknown): string | null {
  if (!safeIsAccessibleRecord(error)) {
    return null;
  }
  const prop = safeReadOwnProp(error as object, 'code');
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return null;
  }
  const trimmed = prop.value.trim();
  return trimmed.length > 0 ? trimmed : null;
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
): Promise<SocialLinkEnvelopeValidation<unknown[]>>;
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
  SocialLinkEnvelopeValidation<unknown[] | Record<string, unknown> | null>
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
): SocialLinkEnvelopeValidation<unknown[]>;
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
): SocialLinkEnvelopeValidation<unknown[] | Record<string, unknown> | null> {
  if (!raw || typeof raw !== 'object') {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      outage: true,
    };
  }
  const rawArrCheck = safeCheckIsArray(raw);
  if (!rawArrCheck.ok || rawArrCheck.isArray) {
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

  if (status === 204) {
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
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
    return {
      ok: false,
      error: hasError
        ? rawError
        : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      outage: true,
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
    if (!safeIsAccessibleRecord(rawError)) {
      return {
        ok: false,
        error: rawError,
        status,
        outage: true,
      };
    }
    const code = readOwnErrorCode(rawError);
    return {
      ok: false,
      error: rawError,
      status,
      outage: isTransientPgErrorCode(code),
    };
  }

  if (status !== null && (status < 200 || status >= 300)) {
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
    if (!safeIsAccessibleArray(dataProp.value)) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        outage: true,
      };
    }
    return {
      ok: true,
      data: dataProp.value as unknown[],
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
    if (!safeIsAccessibleRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        outage: true,
      };
    }
    return {
      ok: true,
      data: dataProp.value as Record<string, unknown>,
      status,
    };
  }

  if (!safeIsAccessibleRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error('Expected object data in PostgREST response envelope.'),
      status,
      outage: true,
    };
  }
  return {
    ok: true,
    data: dataProp.value as Record<string, unknown>,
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
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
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

    return NextResponse.json(
      { ok: true, data: { submissions: envelope.data } },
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

    if (!isPlainRecord(bodyResult.value)) {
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

      return NextResponse.json(
        { ok: true, data: retractEnvelope.data },
        { status: 200, headers }
      );
    }

    const rawUrlField = Object.prototype.hasOwnProperty.call(body, 'url')
      ? body.url
      : undefined;
    const rawUrl = typeof rawUrlField === 'string' ? rawUrlField : '';
    const normalized = normalizeCommunitySocialUrl(rawUrl);
    if (!normalized) {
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
      // (non-outage), while keeping proxy/gateway 502/503/504/0 and thrown outages as 503.
      const isAllowedQuotaStatus =
        insertEnvelope.status === 500 ||
        insertEnvelope.status === 400 ||
        (insertEnvelope.status === null && !insertEnvelope.outage);
      if (code === '54000' && isAllowedQuotaStatus) {
        return ensurePrivateNoStore(
          rateLimitExceededResponse(
            'Daily submission limit reached (10 per 24h)',
            headers,
            3600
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

    return NextResponse.json(
      { ok: true, data: { submission: insertEnvelope.data } },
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
