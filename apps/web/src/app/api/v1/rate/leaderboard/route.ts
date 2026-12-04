import { NextRequest, NextResponse } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  computeProductRadarSignal,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProducts,
  getMasterProductCategorySlug,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import type { MerchantOffer } from '@/lib/rate-api';
import { isNonRetailCategoryOrEntity } from '@/lib/rate-domain';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import {
  categoryCriteriaForSlug,
  displayedScore5,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  normalizeLeaderboardPriceSegment,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { parseApiDisplayLocale } from '../display-name';

export const revalidate = 60;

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
  try {
    const { searchParams } = new URL(req.url);
    const locale = parseApiDisplayLocale(req);
    const rawCat = (
      parseBoundedStringParam(
        searchParams.get('category') || searchParams.get('cat'),
        32
      ) || 'smartphones'
    )
      .toLowerCase()
      .trim();
    const category =
      rawCat === 'all' ? 'all' : normalizeLeaderboardCategory(rawCat);
    const criterion = normalizeLeaderboardCriterion(
      searchParams.get('criterion')
    );
    const priceSegment = normalizeLeaderboardPriceSegment(
      searchParams.get('price')
    );
    const brand =
      parseBoundedStringParam(searchParams.get('brand'), 64) || 'all';
    const query = parseBoundedStringParam(searchParams.get('q'), 160) || '';
    const limit = parseBoundedIntParam(searchParams.get('limit'), 20, 1, 50);

    // Brand, price segment, query and the criterion ranking all run on this
    // list, so it must be the whole category, not its 100 best-rated models
    // (DOS/Rate#473). 500 is getMasterProducts' cap.
    const [allProducts, filteredReviewCounts] = await Promise.all([
      getCachedMasterProducts({
        categorySlug: category,
        limit: 500,
        sort: 'rating_desc',
      }),
      // A failed count read shows no blocked count (still true) instead of
      // failing the whole ranking (DOS/Rate#1139).
      getCachedFilteredReviewCountsByMaster().catch(
        () => ({}) as Record<string, number>
      ),
    ]);

    const scopedProducts = allProducts.map((p) =>
      applyCategorySpecTemplate(getMasterProductCategorySlug(p), p)
    );

    const ranked = rankMasterProductsForLeaderboard(scopedProducts, {
      category,
      criterion,
      priceSegment,
      brand,
      query,
      filteredReviewCounts,
    });

    const pageRanked = ranked.slice(0, limit);
    const retailMasterIds = pageRanked
      .filter(
        (r) =>
          !isNonRetailCategoryOrEntity(r.categorySlug, r.product.entity_type)
      )
      .map((r) => r.product.id);
    const offersByMasterId =
      retailMasterIds.length > 0
        ? await getMasterProductOffersBatch(retailMasterIds)
        : new Map<string, MerchantOffer[]>();

    const items = pageRanked.map((r) => {
      const isNonRetail = isNonRetailCategoryOrEntity(
        r.categorySlug,
        r.product.entity_type
      );
      const offers = isNonRetail
        ? []
        : (offersByMasterId.get(r.product.id) ?? []);
      const rawSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(r.product, offers);
      return {
        rank: r.rank,
        slug: r.slug,
        name: r.name,
        display_name: formatProductDisplayTitle(r.product, locale, {
          categorySlug: r.categorySlug,
        }),
        brand: r.brand,
        model: r.model,
        category: r.categorySlug,
        product_url: r.productHref,
        thumbnail: r.thumbnail,
        active_criterion: criterion,
        active_score_5: r.activeScore5,
        active_score_10: r.activeScore10,
        combined_score_5: r.combinedScore5,
        user_score_5: r.userScore5,
        rating_score_5: displayedScore5(r.userScore5) || null,
        expert_score_10: r.expertScore10,
        authentic_review_count: r.authenticReviewCount,
        filtered_noise_review_count: r.filteredNoiseReviewCount,
        criteria_scores: r.criteria,
        category_criteria_scores: r.categoryCriteria,
        category_criteria_keys: [...categoryCriteriaForSlug(r.categorySlug)],
        min_price: r.minPrice,
        max_price: r.maxPrice,
        merchant_count: r.merchantCount,
        key_specs: r.product.key_specs || {},
        deal_radar: radarExportFields(rawSignal),
        radar_signal: radarExportFields(rawSignal),
      };
    });

    const compareCategory =
      category === 'all' ? items[0]?.category || 'smartphones' : category;
    const seenCompareItemIds = new Set<string>();
    const top3Slugs = pageRanked
      .slice(0, 3)
      .filter((r) => {
        if (category === 'all' && r.categorySlug !== compareCategory) {
          return false;
        }
        const rawItemId = (r.product as { item_id?: unknown }).item_id;
        const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
        if (itemId) {
          if (seenCompareItemIds.has(itemId)) return false;
          seenCompareItemIds.add(itemId);
        }
        return Boolean(r.slug);
      })
      .map((r) => r.slug);
    const compareTop3Url =
      top3Slugs.length >= 2
        ? `/compare?cat=${compareCategory}&slugs=${top3Slugs.map(encodeURIComponent).join(',')}`
        : null;

    const directory =
      category === 'all'
        ? 'all'
        : getCategoryFilterSchema(category).directorySlug;

    const payload = {
      directory,
      category,
      criterion,
      price_segment: priceSegment,
      brand,
      category_criteria_keys:
        category === 'all' ? null : [...categoryCriteriaForSlug(category)],
      total_matched: ranked.length,
      returned_count: items.length,
      compare_top_3_url: compareTop3Url,
      podium_top_3: items.slice(0, 3),
      items,
    };

    return NextResponse.json(
      {
        ok: true,
        ...payload,
        data: payload,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to compute JReviews leaderboard ranking',
      err,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
