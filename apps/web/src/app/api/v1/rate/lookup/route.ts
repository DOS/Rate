import { NextRequest, NextResponse } from 'next/server';
import {
  computeProductRadarSignal,
  getCachedInspectProductOrShopUrl,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  PUBLIC_API_CORS_HEADERS,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  inspectRateLimiter,
  jsonApiError,
  withPublicReviewRisk,
  parseBoundedStringParam,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';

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
 * GET /api/v1/rate/lookup?q=<url_or_keyword>
 * Unified Lookup & URL Inspector API for Rate.vn Homepage, Web Client, and Browser Extension MV3.
 * Parses Shopee / Lazada / Tiki URLs or search keywords and returns matched Master Product,
 * Live Offers, Fake Discount Analysis, JReviews Authenticity Summary, and Merchant Dual Risk Score.
 */
export async function GET(request: NextRequest) {
  try {
    if (!inspectRateLimiter.allow(extractClientRateLimitKey(request.headers))) {
      return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS);
    }
    const sp = request.nextUrl.searchParams;
    const locale = parseApiDisplayLocale(request);
    const rawQuery = parseBoundedStringParam(
      sp.get('q') || sp.get('url'),
      1024
    );

    if (!rawQuery) {
      return jsonApiError(
        400,
        'Missing query parameter ?q= or ?url=',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const result = await getCachedInspectProductOrShopUrl(rawQuery);
    const masterCategorySlug = result.masterProduct
      ? getMasterProductCategorySlug(result.masterProduct)
      : null;
    const masterProduct = result.masterProduct
      ? withApiDisplayName(
          applyCategorySpecTemplate(masterCategorySlug, result.masterProduct),
          locale,
          { categorySlug: masterCategorySlug }
        )
      : null;
    const suggestions = result.suggestions.map((p) => {
      const categorySlug = getMasterProductCategorySlug(p);
      return withApiDisplayName(
        applyCategorySpecTemplate(categorySlug, p),
        locale,
        { categorySlug }
      );
    });
    const radarSignal = masterProduct
      ? computeProductRadarSignal(masterProduct, result.allOffers)
      : null;

    return NextResponse.json(
      {
        ok: true,
        data: {
          ...result,
          masterProduct,
          suggestions,
          // A seller with no analysed review has no review risk (#1376).
          matchedOffer: result.matchedOffer
            ? withPublicOfferReviewRisk(result.matchedOffer)
            : null,
          allOffers: result.allOffers.map(withPublicOfferReviewRisk),
          merchantProfile: result.merchantProfile
            ? withPublicReviewRisk(result.merchantProfile)
            : null,
          radarSignal,
        },
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to lookup product or shop URL',
      error,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
