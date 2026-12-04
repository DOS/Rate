import { NextResponse } from 'next/server';
import { loadItemSizePanel } from '@/server/rate/item-page';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../../display-name';

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

// Cached via `withRateDataCache` inside `loadItemSizePanel` and edge
// `Cache-Control` (5 min fresh, 10 min stale-while-revalidate). Dynamic route
// execution allows `OPTIONS()` preflight without Next.js ISR prerender
// rejecting non-GET handlers (#1285, #1811).
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

type RouteContext = { params: Promise<{ slug: string }> };

/**
 * GET /api/v1/rate/item-size/{variant slug}
 * One size of an Item page, loaded when the size is picked on an Item with
 * many sizes (DOS/Rate#1285): its price strip data, history and offers. Only
 * while `RATE_ITEM_MODEL` is on; 404 otherwise.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const locale = parseApiDisplayLocale(request);
    const { slug } = await context.params;
    const cleanSlug = (slug ?? '').trim();
    if (
      !cleanSlug ||
      cleanSlug.length > 120 ||
      !/^[a-zA-Z0-9._-]+$/.test(cleanSlug)
    ) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        ERROR_HEADERS
      );
    }
    const data = await loadItemSizePanel(cleanSlug);
    if (!data) {
      return NextResponse.json(
        { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
        { status: 404, headers: ERROR_HEADERS }
      );
    }
    const displayName =
      data.product.display_names?.[locale] ?? data.product.name;
    return NextResponse.json(
      {
        ok: true,
        // A seller with no analysed review has no review risk (#1376).
        data: {
          ...data,
          product: {
            ...data.product,
            display_name: displayName,
          },
          offers: data.offers.map(withPublicOfferReviewRisk),
        },
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (error) {
    return jsonApiError(500, 'Failed to load the size', error, ERROR_HEADERS);
  }
}
