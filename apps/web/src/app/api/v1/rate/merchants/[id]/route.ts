import { NextResponse } from 'next/server';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { resolveMerchantReviewProductTitle } from '@/lib/rate-api';
import { getCachedMerchantProfileById } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../../display-name';

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

type RouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * GET /api/v1/rate/merchants/[id]
 * Returns detailed Merchant Trust Profile, Dual Risk Breakdown, Listings with Fake Discount verdicts,
 * and recent buyer reviews with AI flags.
 * Accepts optional `?locale=vi|en|cs` (defaults to `vi`) to attach additive `display_name`
 * on each listing's `master_product` and `product_display_name` on each entry in `recent_reviews`
 * without mutating cached profile data or raw `name` / `product_title`.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const locale = parseApiDisplayLocale(request);
    const { id } = await context.params;
    const cleanId = (id ?? '').trim();
    if (
      !cleanId ||
      cleanId.length > 120 ||
      !/^[a-zA-Z0-9._-]+$/.test(cleanId)
    ) {
      return jsonApiError(
        400,
        'Invalid merchant identifier',
        undefined,
        ERROR_HEADERS
      );
    }

    const profile = await getCachedMerchantProfileById(cleanId);

    if (!profile) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Merchant not found',
          code: 'NOT_FOUND',
        },
        { status: 404, headers: ERROR_HEADERS }
      );
    }

    const publicProfile = withPublicReviewRisk(profile);
    const localizedProfile = {
      ...publicProfile,
      listings: publicProfile.listings.map((listing) => {
        const mp = listing.master_product;
        if (!mp) {
          return listing;
        }
        const displayName =
          mp.display_names?.[locale] ||
          formatProductDisplayTitle(
            { name: mp.name, brand: mp.brand },
            locale,
            { categorySlug: mp.category_slug }
          );
        return {
          ...listing,
          master_product: {
            ...mp,
            display_name: displayName,
          },
        };
      }),
      recent_reviews: publicProfile.recent_reviews.map((rev) => ({
        ...rev,
        product_display_name: resolveMerchantReviewProductTitle(rev, locale),
      })),
    };

    return NextResponse.json(
      {
        ok: true,
        data: localizedProfile,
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
      'Failed to fetch merchant profile',
      error,
      ERROR_HEADERS
    );
  }
}
