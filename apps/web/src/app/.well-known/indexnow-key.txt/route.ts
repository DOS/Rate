import { NextResponse } from 'next/server';
import { getConfiguredIndexNowKey } from '@/lib/indexnow';

export const dynamic = 'force-dynamic';

/**
 * IndexNow host key verification endpoint (DOS/Rate#4506).
 * Serves the exact `INDEXNOW_KEY` at `https://rate.vn/.well-known/indexnow-key.txt`
 * (declared via `keyLocation` in IndexNow payloads), and returns 404 when
 * `INDEXNOW_KEY` is unset or invalid so no secrets or arbitrary responses leak.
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
