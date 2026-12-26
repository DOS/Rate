import { NextRequest, NextResponse } from 'next/server';
import {
  isBusinessType,
  parseBusinessRoleFilters,
  type BusinessType,
} from '@/lib/business-directory';
import {
  buildBusinessApiResponseHeaders,
  listPublicBusinesses,
} from '@/server/rate/businesses';

const METHODS = 'GET, OPTIONS';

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

export async function GET(request: NextRequest) {
  let errorHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };

  try {
    errorHeaders = buildBusinessApiResponseHeaders(request, METHODS, {
      publicCache: false,
    }).headers;

    const sp = request.nextUrl.searchParams;
    const q = sp.get('q')?.trim() ?? '';
    const rawType = sp.get('type')?.trim() ?? '';

    let type: BusinessType | null = null;
    if (rawType) {
      if (!isBusinessType(rawType)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid business type filter',
            code: 'INVALID_TYPE',
          },
          { status: 400, headers: errorHeaders }
        );
      }
      type = rawType;
    }

    const parsedRoles = parseBusinessRoleFilters(sp);
    if (!parsedRoles.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business role filter',
          code: 'INVALID_ROLE',
        },
        { status: 400, headers: errorHeaders }
      );
    }
    const roles = parsedRoles.roles.length > 0 ? parsedRoles.roles : null;

    const parsedLimit = Number.parseInt(sp.get('limit') ?? '24', 10);
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(parsedLimit, 50))
      : 24;

    const parsedOffset = Number.parseInt(sp.get('offset') ?? '0', 10);
    const offset = Number.isFinite(parsedOffset)
      ? Math.max(0, parsedOffset)
      : 0;

    const result = await listPublicBusinesses({
      q: q || null,
      type,
      roles,
      limit,
      offset,
    });

    const isDegraded = result.degraded === true;
    const responseHeaders = isDegraded
      ? errorHeaders
      : buildBusinessApiResponseHeaders(request, METHODS, {
          publicCache: true,
        }).headers;

    return NextResponse.json(
      {
        ok: true,
        data: {
          businesses: result.businesses,
          total: result.total,
          limit,
          offset,
          ...(isDegraded ? { degraded: true } : {}),
        },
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
