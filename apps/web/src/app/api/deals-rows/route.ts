import { NextRequest, NextResponse } from 'next/server';
import {
  getCachedMasterProducts,
  getMasterProductCategorySlug,
  groupCatalogRowsByItemWithStatus,
} from '@/server/rate';
import {
  parseDealsRowCategory,
  restoreStandingVariantMaxPrice,
} from '@/server/rate/deals-rows';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { withDealRow } from '@/lib/hero-products';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import { slimDealsProductForClient } from '@/components/deals/deals-client-payload';
import { safeIsError } from '@/lib/client-guards';

// Category-scoped /deals catalog rows fetched on demand when visitors open or
// switch to a ?cat= deep link outside the canonical ISR global top-100 payload
// (DOS/Rate#7075). Applies the same standing-variant max_price correction and
// client slimming as /deals SSR.
export const revalidate = 300;

const CACHE_HEADERS = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
};

const NO_STORE_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const MAX_URL_LENGTH = 4_096;

function safeExtractSearchParams(req: NextRequest): URLSearchParams | null {
  try {
    const rawUrl = req.url;
    if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) {
      return null;
    }
    return new URL(rawUrl, 'https://rate.vn').searchParams;
  } catch {
    return null;
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function GET(req: NextRequest) {
  const searchParams = safeExtractSearchParams(req);
  if (!searchParams) {
    return jsonApiError(
      400,
      'Unknown deals category',
      undefined,
      NO_STORE_HEADERS
    );
  }
  const category = parseDealsRowCategory(
    parseBoundedStringParam(searchParams.get('category'), 32)
  );
  if (!category) {
    return jsonApiError(
      400,
      'Unknown deals category',
      undefined,
      NO_STORE_HEADERS
    );
  }
  const locale = normalizeRateLocale(
    parseBoundedStringParam(searchParams.get('locale'), 8)
  );

  try {
    const rawRows = await getCachedMasterProducts({
      categorySlug: category,
      limit: 100,
      minPrice: 1,
      sort: 'merchants_desc',
    });
    const grouping =
      rawRows.length > 0
        ? await groupCatalogRowsByItemWithStatus(rawRows)
        : { rows: [], itemModelActive: true, degraded: false };
    if (grouping.degraded) {
      return jsonApiError(
        503,
        'Deals rows are temporarily unavailable',
        undefined,
        NO_STORE_HEADERS
      );
    }
    const dealCatalogRows = restoreStandingVariantMaxPrice(
      rawRows,
      grouping.rows
    );
    const slimRows = dealCatalogRows.map((p) =>
      slimDealsProductForClient(
        withDealRow(
          withFormattedDisplayName(p, locale, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        )
      )
    );
    return NextResponse.json(
      {
        category,
        rows: slimRows,
      },
      {
        status: 200,
        headers: CACHE_HEADERS,
      }
    );
  } catch (err) {
    return jsonApiError(
      503,
      'Deals rows are unavailable',
      safeIsError(err) ? err : undefined,
      NO_STORE_HEADERS
    );
  }
}
