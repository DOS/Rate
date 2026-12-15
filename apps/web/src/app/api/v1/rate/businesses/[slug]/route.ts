import { NextRequest, NextResponse } from 'next/server';
import {
  buildBusinessApiResponseHeaders,
  getPublicBusinessDetailResult,
} from '@/server/rate/businesses';

const METHODS = 'GET, OPTIONS';

async function resolveSlugParam(
  context: { params: Promise<{ slug: string }> } | undefined | null
): Promise<string> {
  try {
    const paramsPromise = context?.params;
    if (!paramsPromise) return '';
    const resolved = await paramsPromise;
    if (
      resolved === null ||
      typeof resolved !== 'object' ||
      Array.isArray(resolved)
    ) {
      return '';
    }
    const rawSlug = Object.prototype.hasOwnProperty.call(resolved, 'slug')
      ? (resolved as Record<string, unknown>).slug
      : undefined;
    return typeof rawSlug === 'string' ? rawSlug.trim() : '';
  } catch {
    return '';
  }
}

export async function OPTIONS(request: NextRequest) {
  let errorHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };

  try {
    const { headers, origin, originAllowed } = buildBusinessApiResponseHeaders(
      request,
      METHODS,
      { publicCache: false }
    );
    errorHeaders = { ...headers, 'Cache-Control': 'no-store' };
    if (origin !== null && !originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    delete headers['Cache-Control'];
    return new NextResponse(null, { status: 204, headers });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      { status: 500, headers: errorHeaders }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  let errorHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };

  try {
    errorHeaders = buildBusinessApiResponseHeaders(request, METHODS, {
      publicCache: false,
    }).headers;

    const rawSlug = await resolveSlugParam(context);
    if (!rawSlug || rawSlug.length > 255) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business slug or domain',
          code: 'INVALID_SLUG',
        },
        { status: 400, headers: errorHeaders }
      );
    }

    const result = await getPublicBusinessDetailResult(rawSlug);
    if (result.status === 'invalid_slug') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business slug or domain',
          code: 'INVALID_SLUG',
        },
        { status: 400, headers: errorHeaders }
      );
    }

    if (result.status === 'degraded') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business directory is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: errorHeaders }
      );
    }

    if (result.status === 'not_found') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Verified business not found',
          code: 'BUSINESS_NOT_FOUND',
        },
        { status: 404, headers: errorHeaders }
      );
    }

    const responseHeaders = result.degraded
      ? errorHeaders
      : buildBusinessApiResponseHeaders(request, METHODS, {
          publicCache: true,
        }).headers;

    return NextResponse.json(
      {
        ok: true,
        data: result.detail,
      },
      { status: 200, headers: responseHeaders }
    );
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      { status: 500, headers: errorHeaders }
    );
  }
}
