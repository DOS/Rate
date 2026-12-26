import { NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  EXPERT_CLAIM_RATE_LIMIT,
  EXPERT_CLAIM_WINDOW_SECONDS,
  authenticateReviewerClaimUser,
  checkExpertClaimRateLimit,
  initiateExpertClaim,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';

const log = createLogger('api.reviewers.claim');
const MAX_CLAIM_BODY_BYTES = 8_192;

const CLAIM_ROUTE_HEADERS: Record<string, string> = Object.freeze({
  ...PUBLIC_API_CORS_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    EXPERT_CLAIM_RATE_LIMIT,
    EXPERT_CLAIM_WINDOW_SECONDS
  ),
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

async function resolveReviewerSlugParam(
  context: { params: Promise<{ slug: string }> } | undefined
): Promise<
  { readonly ok: true; readonly slug: string } | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      return { ok: false };
    }
    const rawSlug = Object.prototype.hasOwnProperty.call(resolved, 'slug')
      ? (resolved as Record<string, unknown>).slug
      : undefined;
    const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
    if (!isValidReviewerSlug(slug)) {
      return { ok: false };
    }
    return { ok: true, slug };
  } catch {
    return { ok: false };
  }
}

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CLAIM_ROUTE_HEADERS,
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  let slug = '';
  let responseHeaders: Record<string, string> = CLAIM_ROUTE_HEADERS;

  try {
    const paramsResult = await resolveReviewerSlugParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        {
          ok: false,
          code: 'INVALID_SLUG',
          error: 'Invalid reviewer profile slug',
        },
        { status: 400, headers: responseHeaders }
      );
    }
    slug = paramsResult.slug;

    const auth = await authenticateReviewerClaimUser(
      request,
      'claim an expert profile',
      responseHeaders
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkExpertClaimRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many expert claim attempts. Please wait before submitting again.',
          responseHeaders,
          limit.retryAfterSeconds,
          limit
        )
      );
    }
    responseHeaders = {
      ...CLAIM_ROUTE_HEADERS,
      ...buildRateLimitHeaders(limit),
    };

    const body = await readBoundedJsonBody(request, MAX_CLAIM_BODY_BYTES);
    if (body.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(responseHeaders));
    }

    const result = await initiateExpertClaim(
      { userId: auth.userId },
      slug,
      body.value
    );
    return NextResponse.json(result, {
      status: result.status,
      headers: responseHeaders,
    });
  } catch (error) {
    log.error('unexpected error initiating expert claim', {
      slug: slug || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers: responseHeaders }
    );
  }
}
