import { NextRequest, NextResponse } from 'next/server';
import {
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-api';
import {
  getCachedInspectProductOrShopUrl,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  canonicalizeProductUrl,
  evaluateInspectListingVerdict,
} from '@/server/rate/extension';
import {
  PUBLIC_API_CORS_HEADERS,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  inspectRateLimiter,
  jsonApiError,
  withPublicReviewRisk,
  parseBoundedStringParam,
  parseOptionalVndPriceParam,
  resolveInspectObservedPrices,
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
 * GET /api/v1/rate/inspect?q=<url_or_keyword>
 * Deep URL & Fake Discount Audit API v1 endpoint.
 * Combines getCachedInspectProductOrShopUrl with 5-level evidence-based price verdict
 * and accessory gatekeeper check.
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

    const inspection = await getCachedInspectProductOrShopUrl(rawQuery);
    const masterCategorySlug = inspection.masterProduct
      ? getMasterProductCategorySlug(inspection.masterProduct)
      : undefined;
    const masterProduct = inspection.masterProduct
      ? withApiDisplayName(
          applyCategorySpecTemplate(
            masterCategorySlug!,
            inspection.masterProduct
          ),
          locale,
          { categorySlug: masterCategorySlug }
        )
      : null;
    const inspectCurrency = resolveListingPriceCurrency({
      categorySlug: masterCategorySlug,
      currency: sp.get('currency') ?? inspection.matchedOffer?.currency,
      master: masterProduct ?? undefined,
      offers: inspection.allOffers,
    });
    const queryPrice = parseOptionalVndPriceParam(
      sp.get('price'),
      undefined,
      inspectCurrency
    );
    const queryOriginalPrice = parseOptionalVndPriceParam(
      sp.get('originalPrice'),
      undefined,
      inspectCurrency
    );
    const suggestions = inspection.suggestions.map((p) => {
      const categorySlug = getMasterProductCategorySlug(p);
      return withApiDisplayName(
        applyCategorySpecTemplate(categorySlug, p),
        locale,
        { categorySlug }
      );
    });
    const canonicalUrl = canonicalizeProductUrl(rawQuery);
    const { observedPrice, observedOriginalPrice } =
      resolveInspectObservedPrices({
        queryPrice,
        queryOriginalPrice,
        matchedOfferPriceCurrent: inspection.matchedOffer?.price_current,
        matchedOfferPriceOriginal: inspection.matchedOffer?.price_original,
        masterMinPrice: masterProduct?.min_price,
        currency: inspectCurrency,
        categorySlug: masterCategorySlug,
        maxVnd: MAX_VALID_VND_PRICE,
      });

    const { gatekeeper, priceVerdict } = evaluateInspectListingVerdict({
      inspection,
      masterProduct,
      categorySlug: masterCategorySlug,
      currency: inspectCurrency,
      url: canonicalUrl || rawQuery,
      fallbackTitle: rawQuery,
      queryPrice,
      observedPrice,
      observedOriginalPrice,
    });
    const radarSignal = masterProduct
      ? computeProductRadarSignal(masterProduct, inspection.allOffers)
      : null;

    return NextResponse.json(
      {
        ok: true,
        data: {
          ...inspection,
          masterProduct,
          suggestions,
          // A seller with no analysed review has no review risk (#1376).
          matchedOffer: inspection.matchedOffer
            ? withPublicOfferReviewRisk(inspection.matchedOffer)
            : null,
          allOffers: inspection.allOffers.map(withPublicOfferReviewRisk),
          merchantProfile: inspection.merchantProfile
            ? withPublicReviewRisk(inspection.merchantProfile)
            : null,
          canonicalUrl,
          gatekeeper,
          priceVerdict,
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
      'Failed to inspect URL or query',
      error,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
