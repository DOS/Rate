import { NextRequest, NextResponse } from 'next/server';
import { isBusinessType, type BusinessType } from '@/lib/business-directory';
import {
  buildBusinessApiResponseHeaders,
  listPublicBusinesses,
} from '@/server/rate/businesses';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildBusinessApiResponseHeaders(
    request,
    METHODS,
    { publicCache: true }
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function GET(request: NextRequest) {
  const { headers } = buildBusinessApiResponseHeaders(request, METHODS, {
    publicCache: true,
  });

  const sp = request.nextUrl.searchParams;
  const q = sp.get('q')?.trim() ?? '';
  const rawType = sp.get('type')?.trim() ?? '';
  const rawRole = sp.get('role')?.trim() ?? '';

  let type: BusinessType | null = null;
  if (rawType) {
    if (!isBusinessType(rawType)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business type filter',
          code: 'INVALID_TYPE',
        },
        { status: 400, headers }
      );
    }
    type = rawType;
  }

  let role: BusinessType | null = null;
  if (rawRole) {
    if (!isBusinessType(rawRole)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business role filter',
          code: 'INVALID_ROLE',
        },
        { status: 400, headers }
      );
    }
    role = rawRole;
  }

  const parsedLimit = Number.parseInt(sp.get('limit') ?? '24', 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(parsedLimit, 50))
    : 24;

  const parsedOffset = Number.parseInt(sp.get('offset') ?? '0', 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

  const result = await listPublicBusinesses({
    q: q || null,
    type,
    role,
    limit,
    offset,
  });

  return NextResponse.json(
    {
      ok: true,
      data: {
        businesses: result.businesses,
        total: result.total,
        limit,
        offset,
      },
    },
    { status: 200, headers }
  );
}
