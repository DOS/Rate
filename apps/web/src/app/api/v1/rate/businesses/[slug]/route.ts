import { NextRequest, NextResponse } from 'next/server';
import {
  buildBusinessApiResponseHeaders,
  getPublicBusinessDetail,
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

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { headers } = buildBusinessApiResponseHeaders(request, METHODS, {
    publicCache: true,
  });
  const { slug } = await context.params;
  const rawSlug = typeof slug === 'string' ? slug.trim() : '';
  if (!rawSlug || rawSlug.length > 255) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid business slug or domain',
        code: 'INVALID_SLUG',
      },
      { status: 400, headers }
    );
  }

  const detail = await getPublicBusinessDetail(rawSlug);
  if (!detail) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Verified business not found',
        code: 'BUSINESS_NOT_FOUND',
      },
      { status: 404, headers }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      data: detail,
    },
    { status: 200, headers }
  );
}
