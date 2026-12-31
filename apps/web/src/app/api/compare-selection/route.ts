import { NextRequest, NextResponse } from 'next/server';
import {
  getRequestedComparisonStrict,
  parseCompareSlugs,
} from '@/server/rate/compare-selection';
import { getMasterProductCategorySlug } from '@/server/rate';
import { getItemSlugsForResult } from '@/server/rate/item-directory';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { withCompareWorkspaceProductDto } from '@/lib/compare-candidate-dto';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import { safeIsError } from '@/lib/client-guards';

// Server-resolved multi-way comparison selection fetched on demand by the
// canonical ISR /compare hub when visitors open ?slugs= (including legacy
// @variant tokens, variant.<token> hints, bare aliases, and Item slugs)
// (DOS/Rate#7080). Mirrors the former /compare SSR resolver identically.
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
const MAX_HINT_PARAMS = 16;
const MAX_HINT_KEY_LENGTH = 264;
const MAX_HINT_VALUE_LENGTH = 256;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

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
      'Invalid compare selection request',
      undefined,
      NO_STORE_HEADERS
    );
  }

  const rawSlugs = parseBoundedStringParam(searchParams.get('slugs'), 2_048);
  const requestedSlugs = parseCompareSlugs(rawSlugs ?? undefined);
  if (requestedSlugs.length === 0) {
    return jsonApiError(
      400,
      'Missing compare slugs',
      undefined,
      NO_STORE_HEADERS
    );
  }

  const locale = normalizeRateLocale(
    parseBoundedStringParam(searchParams.get('locale'), 8)
  );

  // Forward bounded variant.<token> hints to getRequestedComparison so legacy
  // pinned links resolve to the exact retail master row.
  const queryParams: Record<string, string> = Object.create(null);
  queryParams.slugs = requestedSlugs.join(',');
  let hintCount = 0;
  for (const [key, value] of searchParams.entries()) {
    if (hintCount >= MAX_HINT_PARAMS) break;
    if (
      !key.startsWith('variant.') ||
      key.length > MAX_HINT_KEY_LENGTH ||
      UNSAFE_KEYS.has(key)
    ) {
      continue;
    }
    const bounded = parseBoundedStringParam(value, MAX_HINT_VALUE_LENGTH);
    if (!bounded) continue;
    queryParams[key] = bounded;
    hintCount += 1;
  }

  try {
    const { products, resolvedSelection } = await getRequestedComparisonStrict(
      requestedSlugs,
      queryParams
    );

    const itemSlugsResult =
      products.length > 0
        ? await getItemSlugsForResult(
            products.map((p) => p.slug),
            resolvedSelection
          )
        : { slugs: null, degraded: false };
    if (itemSlugsResult.degraded) {
      return jsonApiError(
        503,
        'Compare selection is temporarily unavailable',
        undefined,
        NO_STORE_HEADERS
      );
    }

    const formattedProducts = products.map((p) =>
      withCompareWorkspaceProductDto(
        withFormattedDisplayName(p, locale, {
          categorySlug: getMasterProductCategorySlug(p),
        })
      )
    );

    return NextResponse.json(
      {
        ok: true,
        products: formattedProducts,
        itemSlugBySlug: itemSlugsResult.slugs,
      },
      {
        status: 200,
        headers: CACHE_HEADERS,
      }
    );
  } catch (err) {
    return jsonApiError(
      503,
      'Compare selection is unavailable',
      safeIsError(err) ? err : undefined,
      NO_STORE_HEADERS
    );
  }
}
