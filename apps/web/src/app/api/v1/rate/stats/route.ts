import { NextResponse } from 'next/server';
import { resolveRecentReviewProductTitle } from '@/lib/rate-api';
import { getCachedRatePlatformStats } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../display-name';

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/stats
 * Returns live Rate.vn platform telemetry, category counts, and recent AI-audited buyer reviews.
 */
export async function GET(request?: Request) {
  try {
    const locale = request ? parseApiDisplayLocale(request) : 'vi';
    const stats = await getCachedRatePlatformStats();
    const localizedStats = {
      ...stats,
      recentReviewsSample: stats.recentReviewsSample.map((rev) => ({
        ...rev,
        product_display_name: resolveRecentReviewProductTitle(rev, locale),
      })),
    };

    return NextResponse.json(
      {
        ok: true,
        data: localizedStats,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch platform stats',
      error,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
