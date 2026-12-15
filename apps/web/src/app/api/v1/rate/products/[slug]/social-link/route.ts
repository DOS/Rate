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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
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
      return NextResponse.json(
        {
          ok: false,
          error: 'Authentication required',
          code: 'AUTH_REQUIRED',
        },
        { status: 401, headers }
      );
    }

    const { data, error } = await auth.rateClient
      .from('social_reviews' as never)
      .select('id, source_platform, canonical_url, status, created_at')
      .eq('master_product_id', masterId)
      .eq('submitted_by', auth.user.id)
      .order('created_at', { ascending: false })
      .limit(10);

    if (error) {
      log.warn('social_link_get_failed', {
        masterId,
        error: serializeError(error),
      });
      return NextResponse.json(
        { ok: true, data: { submissions: [] } },
        { status: 200, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { submissions: data ?? [] } },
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
      return NextResponse.json(
        {
          ok: false,
          error: 'Authentication required',
          code: 'AUTH_REQUIRED',
        },
        { status: 401, headers }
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

      const { data, error } = await auth.rateClient
        .from('social_reviews' as never)
        .update({ status: 'removed' } as never)
        .eq('id', submissionId)
        .eq('master_product_id', masterId)
        .eq('submitted_by', auth.user.id)
        .eq('status', 'pending')
        .select('id, status')
        .maybeSingle();

      if (error) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not retract submission',
            code: 'RETRACT_FAILED',
          },
          { status: 409, headers }
        );
      }
      if (!data) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Pending submission not found',
            code: 'NOT_FOUND',
          },
          { status: 404, headers }
        );
      }

      return NextResponse.json({ ok: true, data }, { status: 200, headers });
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

    const { data, error } = await auth.rateClient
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
      .single();

    if (error) {
      const code = (error as { code?: string }).code;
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
      if (code === '54000') {
        return ensurePrivateNoStore(
          rateLimitExceededResponse(
            'Daily submission limit reached (10 per 24h)',
            headers,
            3600
          )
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
        error: serializeError(error),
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
      { ok: true, data: { submission: data } },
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
