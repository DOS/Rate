import { NextResponse } from 'next/server';
import { getCrossPlatformDealRadar } from '../../../../../server/rate/deals';
import type { CanonicalCategorySlug } from '../../../../../lib/rate-api';
import {
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../../../../../lib/rate-domain-core';
import { localizedDealProductName } from '@/lib/product-display-title';
import {
  PUBLIC_API_CORS_HEADERS,
  SUPPORTED_PLATFORM_SLUGS,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../display-name';

const VALID_CATEGORIES = new Set<CanonicalCategorySlug>([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'supplements',
  'cosmetics',
  'mother-baby',
  'monitors',
  'cameras',
  'vps-hosting',
]);

const VALID_PLATFORMS = SUPPORTED_PLATFORM_SLUGS;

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

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const locale = parseApiDisplayLocale(request);
    const rawCat = (
      parseBoundedStringParam(
        searchParams.get('category') || searchParams.get('cat'),
        32
      ) || 'all'
    )
      .trim()
      .toLowerCase();
    const categorySlug: CanonicalCategorySlug | 'all' =
      VALID_CATEGORIES.has(rawCat as CanonicalCategorySlug) ||
      isPlaceCategorySlug(rawCat) ||
      isOrganizationCategorySlug(rawCat)
        ? (rawCat as CanonicalCategorySlug)
        : 'all';

    const rawPlatform = (
      parseBoundedStringParam(searchParams.get('platform'), 32) || 'all'
    )
      .trim()
      .toLowerCase();
    const platform = VALID_PLATFORMS.has(rawPlatform) ? rawPlatform : 'all';

    const limit = parseBoundedIntParam(searchParams.get('limit'), 12, 1, 50);

    const radar = await getCrossPlatformDealRadar({
      categorySlug,
      platform,
      limit,
    });
    const attachDisplayName = <
      T extends {
        readonly productName: string;
        readonly displayNames?: Partial<Record<'vi' | 'en' | 'cs', string>>;
      },
    >(
      item: T
    ): T & { display_name: string } => ({
      ...item,
      display_name: localizedDealProductName(item, locale),
    });

    return NextResponse.json(
      {
        ok: true,
        data: {
          ...radar,
          genuineDeals: radar.genuineDeals.map(attachDisplayName),
          fakeSaleTraps: radar.fakeSaleTraps.map(attachDisplayName),
          priceSpreadLeaders: radar.priceSpreadLeaders.map(attachDisplayName),
        },
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300',
        },
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to load Cross-Platform Deal Radar',
      err,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
