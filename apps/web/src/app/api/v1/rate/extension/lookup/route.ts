import { NextRequest, NextResponse } from 'next/server';
import {
  productRatingScore5,
  resolveListingPriceCurrency,
  resolveStoredRatingScore,
} from '@/lib/rate-domain';
import {
  EXTENSION_CAPABILITY_MATRIX,
  lookupExtensionProduct,
} from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  jsonApiError,
  parseBoundedStringParam,
  parseOptionalVndPriceParam,
  withPublicReviewRisk,
  withPublicOfferReviewRisk,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale, withApiDisplayName } from '../../display-name';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Rate-Extension-Version',
};

const ERROR_HEADERS = {
  ...CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const lookupRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 2_000,
});

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/extension/lookup
 * Fast-Path Read-Only Lookup for Rate Browser Extension MV3 (Two-Speed Hybrid Architecture v2).
 * Query parameters:
 * - platform: shopee | lazada | tiki | tiktok | cellphones | tgdd | fptshop | hoangha | didongviet | phongvu | dienmayxanh | topzone | gearvn | nguyenkim | shopdunk | hacom | clickbuy | viettelstore | pico | mediamart | memoryzone | anphatpc
 * - externalId: platform item ID or shopId_itemId
 * - shopId: platform shop ID
 * - url: product URL (automatically canonicalized, stripping tracking params)
 * - title: product title on page
 * - selectedVariant: selected SKU / storage tier label on DOM (e.g. "256GB")
 * - price: observed current price in VND
 * - originalPrice: observed strikethrough price in VND
 * - mode: 'pill' (lightweight summary for Shadow DOM badge) | 'full' (complete history & reviews for Side Panel)
 */
export async function GET(request: NextRequest) {
  try {
    const clientIp = extractClientRateLimitKey(request.headers);
    if (!lookupRateLimiter.allow(clientIp)) {
      // The same 429 as /lookup and /inspect (DOS/Rate#1377).
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 lookup requests per minute.',
        ERROR_HEADERS
      );
    }

    const sp = request.nextUrl.searchParams;
    const locale = parseApiDisplayLocale(request);
    const platform = parseBoundedStringParam(sp.get('platform'), 32);
    const externalId = parseBoundedStringParam(sp.get('externalId'), 128);
    const shopId = parseBoundedStringParam(sp.get('shopId'), 120);
    const url = parseBoundedStringParam(sp.get('url'), 1024);
    const title = parseBoundedStringParam(sp.get('title'), 320);
    const selectedVariant = parseBoundedStringParam(
      sp.get('selectedVariant') ?? sp.get('skuText'),
      160
    );
    const mode = sp.get('mode') === 'pill' ? 'pill' : 'full';

    if (!url && !title && !externalId) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'At least one of ?url=, ?title=, or ?externalId= must be provided.',
          capabilities: EXTENSION_CAPABILITY_MATRIX,
        },
        { status: 400, headers: ERROR_HEADERS }
      );
    }

    const categoryParam = parseBoundedStringParam(
      sp.get('category') ?? sp.get('categorySlug'),
      64
    );
    const currencyParam = parseBoundedStringParam(sp.get('currency'), 16);
    const resolvedParamCurrency = resolveListingPriceCurrency({
      categorySlug: categoryParam,
      currency: currencyParam,
    });
    const price = parseOptionalVndPriceParam(
      sp.get('price'),
      undefined,
      resolvedParamCurrency
    );
    const originalPrice = parseOptionalVndPriceParam(
      sp.get('originalPrice'),
      undefined,
      resolvedParamCurrency
    );

    const result = await lookupExtensionProduct({
      platform,
      externalId,
      shopId,
      url,
      title,
      selectedVariant,
      categorySlug: categoryParam,
      currency: currencyParam,
      price,
      originalPrice,
      mode,
    });

    return NextResponse.json(
      {
        ok: true,
        data: {
          ...result,
          masterProduct: result.masterProduct
            ? withApiDisplayName(
                {
                  ...result.masterProduct,
                  rating_score:
                    resolveStoredRatingScore(result.masterProduct) || null,
                  rating_score_5: productRatingScore5(result.masterProduct),
                },
                locale,
                { categorySlug: result.categorySlug }
              )
            : null,
          ...(result.item
            ? {
                item: withApiDisplayName(result.item, locale, {
                  categorySlug: result.categorySlug,
                }),
              }
            : {}),
          // A seller with no analysed review has no review risk (#1258,
          // #1376), on the store card and on every offer alike.
          matchedOffer: result.matchedOffer
            ? withPublicOfferReviewRisk(result.matchedOffer)
            : null,
          allOffers: result.allOffers.map(withPublicOfferReviewRisk),
          topCheaperOffers: result.topCheaperOffers.map(
            withPublicOfferReviewRisk
          ),
          merchantProfile: result.merchantProfile
            ? withPublicReviewRisk(result.merchantProfile)
            : null,
        },
      },
      {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to lookup extension product',
      error,
      ERROR_HEADERS
    );
  }
}
