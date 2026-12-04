import { NextRequest, NextResponse } from 'next/server';
import {
  buildLeaderboardCategoryPayload,
  getLeaderboardCategoryProducts,
  getLeaderboardFilteredCounts,
  parseLeaderboardCategory,
} from '@/server/rate/leaderboard-rows';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';

// The rows of one leaderboard tab, loaded when the user opens it instead of
// shipping the top 100 of all 32 categories in the cached page
// (DOS/Rate#2229). Same rows, order and slimming as the page's first tab.
export const revalidate = 60;

const CACHE_HEADERS = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
};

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

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const category = parseLeaderboardCategory(
    parseBoundedStringParam(searchParams.get('category'), 32)
  );
  if (!category) {
    return jsonApiError(
      400,
      'Unknown leaderboard category',
      undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
  const locale = normalizeRateLocale(
    parseBoundedStringParam(searchParams.get('locale'), 8)
  );
  try {
    const [products, filteredCounts] = await Promise.all([
      getLeaderboardCategoryProducts(category),
      getLeaderboardFilteredCounts(),
    ]);
    return NextResponse.json(
      buildLeaderboardCategoryPayload(
        category,
        products,
        locale,
        filteredCounts
      ),
      { headers: CACHE_HEADERS }
    );
  } catch {
    return jsonApiError(
      503,
      'Leaderboard rows are unavailable',
      undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
