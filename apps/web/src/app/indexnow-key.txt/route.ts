import { NextResponse } from 'next/server';
import { getConfiguredIndexNowKey } from '@/lib/indexnow';

export const dynamic = 'force-dynamic';

/**
 * IndexNow root-level host key verification endpoint (DOS/Rate#4506).
 * Served at the site root (`https://rate.vn/indexnow-key.txt`) and declared
 * via `keyLocation` so IndexNow authorizes submissions across the entire
 * `https://rate.vn/` host (a subdirectory key file would only authorize URLs
 * under that subdirectory). Returns 404 when `INDEXNOW_KEY` is unset or
 * invalid so no secrets or arbitrary responses leak.
 */
export async function GET() {
  const key = getConfiguredIndexNowKey();
  if (!key) {
    return new NextResponse('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return new NextResponse(key, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
