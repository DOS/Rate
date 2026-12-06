import { NextRequest, NextResponse } from 'next/server';
import {
  computeProductRadarSignal,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProductBySlug,
  getCachedMasterPlaceDetail,
  getCachedMasterProductOffers,
  getCrossPlatformDealRadar,
  getMasterProductHref,
} from '@/server/rate';
import {
  ItemModelUnavailableError,
  type RateItemVariant,
} from '@/lib/rate-api';
import { freshItemGroupStats } from '@/lib/item-page';
import { parseOgVersusPair } from '@/lib/seo';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  extractClientRateLimitKey,
  jsonApiError,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { resolveVersusPlan } from '@/server/rate/item-compare';
import { canonicalVersusOrder, inPairOrder } from '@/lib/item-compare';
import { EMPTY_RADAR_SIGNAL, isMultiPlatformFloor } from '@/lib/deal-radar';
import {
  freshMarketStats,
  isOfferCurrent,
  productMarketStats,
} from '@/lib/product-market-stats';
import {
  getMasterProductCategorySlug,
  isNonRetailCategoryOrEntity,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { withScoringSpecs } from '@/lib/hero-products';
import {
  formatProductDisplayTitle,
  localizedDealProductName,
} from '@/lib/product-display-title';
import { toFormatLocale } from '@/lib/locale-format';
import {
  PERSONA_WEIGHTS,
  computeVersusWeightedResult,
  versusCategoryCriteriaHeadToHead,
} from '@/lib/versus-score';
import {
  executeComboCartOptimization,
  type ComboCartApiPlan,
} from '@/server/rate/combo-cart';
import { formatPlaceLocationDisplay } from '@/lib/place-details';
import {
  hasDrawableOgName,
  parseOgTruthCardQuery,
  renderOgTruthCardHttpResponse,
  resolveOgEntityType,
  type ComboTruthCardData,
  type ComboTruthCardPlanSummary,
  type DealsTruthCardData,
  type OgTruthCardData,
  type ParsedOgTruthCardQuery,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';

export const runtime = 'nodejs';

export const ogTruthCardRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

export interface OgTruthCardResolvers {
  readonly resolveProduct: (
    slug: string,
    variant?: string | null,
    locale?: string | null
  ) => Promise<ProductTruthCardData | null>;
  readonly resolveVersus: (
    pair: readonly [string, string],
    locale?: string | null
  ) => Promise<VersusTruthCardData | null>;
  readonly resolveDeals: (
    locale?: string | null
  ) => Promise<DealsTruthCardData>;
  readonly resolveCombo?: (
    query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
  ) => Promise<ComboTruthCardData | null>;
  readonly rateLimiter?: BoundedSlidingWindowRateLimiter;
}

function pickDefaultItemVariant(
  variants: readonly RateItemVariant[],
  defaultId: string | null | undefined
): RateItemVariant | undefined {
  return (
    variants.find((v) => v.id === defaultId && v.min_price > 0) ??
    variants.find((v) => v.min_price > 0) ??
    variants.find((v) => v.id === defaultId) ??
    variants[0]
  );
}

/** Each size's product and offers from the 180 s caches the Item page shares. */
const readItemSize = async (variant: RateItemVariant) => {
  const product = await getCachedMasterProductBySlug(variant.slug);
  if (!product) return null;
  return { product, offers: await getCachedMasterProductOffers(product.id) };
};

export async function defaultResolveProductTruthCard(
  slug: string,
  variantKey?: string | null,
  locale?: string | null
): Promise<ProductTruthCardData | null> {
  const lowerSlug = slug.toLowerCase();
  let displaySlug = lowerSlug;
  let displayNameOverride: string | null = null;
  let itemGroupStats: {
    minPrice: number;
    maxPrice: number;
    sellerCount: number;
  } | null = null;
  let product = null;
  let resolvedViaItemModel = false;

  try {
    const exactRes = await getCachedCatalogSlugResolution(slug);
    const resolution =
      exactRes ??
      (slug !== lowerSlug
        ? await getCachedCatalogSlugResolution(lowerSlug)
        : null);
    if (resolution?.kind === 'item') {
      resolvedViaItemModel = true;
      const variants = await getCachedItemVariants(resolution.item);
      if (variantKey) {
        const explicitVar = variants.find((v) => v.variant_key === variantKey);
        if (!explicitVar) {
          return null;
        }
        product = await getCachedMasterProductBySlug(explicitVar.slug);
        if (product) {
          displaySlug = product.slug;
        }
      } else {
        const picked = pickDefaultItemVariant(
          variants,
          resolution.item.default_variant_id
        );
        if (picked) {
          product = await getCachedMasterProductBySlug(picked.slug);
          if (product) {
            displaySlug = resolution.item.slug;
            displayNameOverride = resolution.item.name || null;
            if (variants.length > 1) {
              itemGroupStats = await freshItemGroupStats(
                variants,
                readItemSize
              );
            }
          }
        }
      }
    } else if (resolution?.kind === 'variant') {
      resolvedViaItemModel = true;
      product = await getCachedMasterProductBySlug(resolution.variant.slug);
      if (product) {
        displaySlug = resolution.variant.slug;
      } else {
        const variants = await getCachedItemVariants(resolution.item);
        const fallbackVar = pickDefaultItemVariant(
          variants,
          resolution.item.default_variant_id
        );
        if (fallbackVar) {
          product = await getCachedMasterProductBySlug(fallbackVar.slug);
          if (product) {
            displaySlug = resolution.item.slug || product.slug;
            displayNameOverride = resolution.item.name || null;
            if (variants.length > 1) {
              itemGroupStats = await freshItemGroupStats(
                variants,
                readItemSize
              );
            }
          }
        }
      }
    }
  } catch (err) {
    if (!(err instanceof ItemModelUnavailableError)) {
      throw err;
    }
  }

  if (!resolvedViaItemModel) {
    if (variantKey) {
      return null;
    }
    product = await getCachedMasterProductBySlug(slug);
    if (product) {
      displaySlug = product.slug;
    }
  }

  if (!product) {
    return null;
  }

  const [filteredCounts, categorySlugById] = await Promise.all([
    getCachedFilteredReviewCountsByMaster().catch(
      (): Record<string, number> => ({})
    ),
    getCachedCategorySlugById().catch(() => new Map<string, string>()),
  ]);

  const href = getMasterProductHref(product, categorySlugById);
  const categoryPath = href.split('/').slice(0, 2).join('/') || '/smartphones';
  const productCategorySlug = categoryPath.replace(/^\/+/, '');
  const entityType = resolveOgEntityType(
    product.entity_type,
    productCategorySlug
  );
  const isNonRetail = isNonRetailCategoryOrEntity(
    productCategorySlug,
    entityType
  );
  const offers = isNonRetail
    ? []
    : await getCachedMasterProductOffers(product.id);

  // Without offers last observed longer ago than their platform's threshold
  // (DOS/Rate#2531), for a single product and for each size of an Item group
  // (#2599).
  const marketStats =
    itemGroupStats ?? freshMarketStats(productMarketStats(product), offers);
  const inStockOffers = offers.filter((o) => isOfferCurrent(o));
  const radarSignal = isNonRetail
    ? EMPTY_RADAR_SIGNAL
    : computeProductRadarSignal(product, inStockOffers);

  const userScore5 = resolveCompareEffectiveUserRating(product);
  const expertScore10 = resolveCompareExpertRating10(product);
  const authenticReviews = resolveMasterAuthenticReviewsCount(product);
  const rawFilteredCount =
    filteredCounts instanceof Map
      ? filteredCounts.get(product.id)
      : filteredCounts &&
          typeof filteredCounts === 'object' &&
          Object.hasOwn(filteredCounts, product.id)
        ? (filteredCounts as Record<string, number>)[product.id]
        : 0;
  const filteredReviews = Math.max(
    0,
    Math.floor(Number(rawFilteredCount ?? 0) || 0)
  );

  const radarKind =
    radarSignal.verdict === 'genuine_deal'
      ? isMultiPlatformFloor(radarSignal.genuineDeal)
        ? 'multi_platform_floor'
        : 'below_median'
      : radarSignal.verdict === 'fake_sale_trap'
        ? 'fake_sale_trap'
        : 'verified';

  const currency = resolveListingPriceCurrency({
    categorySlug: productCategorySlug,
    master: product,
    offers,
  });

  const cardName = formatProductDisplayTitle(
    { ...product, name: displayNameOverride || product.name },
    locale,
    { categorySlug: productCategorySlug }
  );

  return {
    type: 'product',
    slug: displaySlug,
    categoryPath,
    entityType,
    currency,
    name: cardName,
    brand: product.brand,
    locationLabel: await lazyPlaceLocationLabel(
      product,
      entityType,
      cardName,
      locale
    ),
    minPriceVnd: isNonRetail ? 0 : marketStats.minPrice,
    maxPriceVnd: isNonRetail ? 0 : marketStats.maxPrice,
    sellerCount: isNonRetail ? 0 : marketStats.sellerCount,
    userScore5,
    expertScore10,
    authenticReviews,
    filteredReviews,
    radarKind: isNonRetail ? 'verified' : radarKind,
    savingsPct: isNonRetail ? 0 : radarSignal.savingsPct,
    fakeMarkupPct: isNonRetail ? 0 : radarSignal.fakeMarkupPct,
    hasFakeSaleTrap: isNonRetail ? false : radarSignal.fakeSaleTrap !== null,
  };
}

function resolveMasterAuthenticReviewsCount(product: {
  authentic_review_count?: number | null;
  total_reviews?: number | null;
}): number {
  return Math.max(
    0,
    Math.floor(
      Number(product.authentic_review_count ?? product.total_reviews ?? 0) || 0
    )
  );
}

export async function defaultResolveVersusTruthCard(
  pair: readonly [string, string],
  locale?: string | null
): Promise<VersusTruthCardData | null> {
  let effectivePlan = await resolveVersusPlan(pair[0], pair[1]);
  if (effectivePlan?.kind === 'redirect') {
    const redirectedVersus = effectivePlan.to
      .split('?')[0]!
      .replace(/^\/compare\//, '');
    const redirectPair = parseOgVersusPair(redirectedVersus, 120, true);
    if (!redirectPair) {
      return null;
    }
    effectivePlan = await resolveVersusPlan(redirectPair[0], redirectPair[1]);
  }
  if (effectivePlan && effectivePlan.kind !== 'render') {
    return null;
  }

  let resolvedPair: [string, string];
  let canonicalVersusSlug: string;

  if (effectivePlan?.kind === 'render') {
    resolvedPair = [effectivePlan.slugA, effectivePlan.slugB];
    canonicalVersusSlug = effectivePlan.canonical.replace(/^\/compare\//, '');
  } else {
    resolvedPair = canonicalVersusOrder(
      pair[0].toLowerCase(),
      pair[1].toLowerCase()
    );
    canonicalVersusSlug = `${resolvedPair[0]}-vs-${resolvedPair[1]}`;
  }

  const [compared, categorySlugById] = await Promise.all([
    getCachedCompareMasterProducts(resolvedPair.join(',')),
    getCachedCategorySlugById().catch(() => new Map<string, string>()),
  ]);
  const [prodA, prodB] = inPairOrder(compared, resolvedPair);
  if (!prodA || !prodB) {
    return null;
  }

  const catA = getMasterProductCategorySlug(prodA, categorySlugById);
  const catB = getMasterProductCategorySlug(prodB, categorySlugById);
  const scoredInputA = withScoringSpecs(prodA);
  const scoredInputB = withScoringSpecs(prodB);
  const scoreA = scoreMasterProductForLeaderboard(
    {
      ...scoredInputA,
      metadata: { ...scoredInputA.metadata, category_slug: catA },
    },
    'combined'
  );
  const scoreB = scoreMasterProductForLeaderboard(
    {
      ...scoredInputB,
      metadata: { ...scoredInputB.metadata, category_slug: catB },
    },
    'combined'
  );
  const overall = computeVersusWeightedResult(
    scoreA,
    scoreB,
    PERSONA_WEIGHTS.default,
    'default'
  );
  const criteriaRows = versusCategoryCriteriaHeadToHead(scoreA, scoreB);
  const winsA = criteriaRows.filter((r) => r.winner === 'A').length;
  const winsB = criteriaRows.filter((r) => r.winner === 'B').length;
  const statsA = productMarketStats(prodA);
  const statsB = productMarketStats(prodB);
  const entityTypeA = resolveOgEntityType(prodA.entity_type, catA);
  const entityTypeB = resolveOgEntityType(prodB.entity_type, catB);

  const nameA = formatProductDisplayTitle(prodA, locale, {
    categorySlug: catA,
  });
  const nameB = formatProductDisplayTitle(prodB, locale, {
    categorySlug: catB,
  });

  return {
    type: 'versus',
    versusSlug: canonicalVersusSlug,
    itemA: {
      slug: prodA.slug,
      categoryPath: `/${catA}`,
      entityType: entityTypeA,
      currency: resolveListingPriceCurrency({
        categorySlug: catA,
        master: prodA,
      }),
      name: nameA,
      brand: prodA.brand,
      locationLabel: await lazyPlaceLocationLabel(
        prodA,
        entityTypeA,
        nameA,
        locale
      ),
      score5: overall.finalA,
      minPriceVnd: entityTypeA === 'organization' ? 0 : statsA.minPrice,
      sellerCount: entityTypeA === 'organization' ? 0 : statsA.sellerCount,
      criterionWins: winsA,
      authenticReviews: resolveMasterAuthenticReviewsCount(prodA),
      expertScore10: resolveCompareExpertRating10(prodA),
    },
    itemB: {
      slug: prodB.slug,
      categoryPath: `/${catB}`,
      entityType: entityTypeB,
      currency: resolveListingPriceCurrency({
        categorySlug: catB,
        master: prodB,
      }),
      name: nameB,
      brand: prodB.brand,
      locationLabel: await lazyPlaceLocationLabel(
        prodB,
        entityTypeB,
        nameB,
        locale
      ),
      score5: overall.finalB,
      minPriceVnd: entityTypeB === 'organization' ? 0 : statsB.minPrice,
      sellerCount: entityTypeB === 'organization' ? 0 : statsB.sellerCount,
      criterionWins: winsB,
      authenticReviews: resolveMasterAuthenticReviewsCount(prodB),
      expertScore10: resolveCompareExpertRating10(prodB),
    },
    winnerSide: overall.tie ? 'tie' : overall.winnerSide,
    scoreDelta: overall.delta,
  };
}

/**
 * District and city of a place whose name the card cannot draw (a CJK-only name,
 * DOS/Rate#3060), so the card can tell it from other places of its category. Read only in
 * that rare case; a failed or empty read gives `undefined`.
 */
async function lazyPlaceLocationLabel(
  product: { readonly id: string },
  entityType: string | null | undefined,
  name: string,
  locale: string | null | undefined
): Promise<string | undefined> {
  if (entityType !== 'place' || hasDrawableOgName(name)) return undefined;
  try {
    const detail = await getCachedMasterPlaceDetail(product.id);
    return (
      formatPlaceLocationDisplay(
        detail?.district_code,
        detail?.province_code,
        locale
      ) ?? undefined
    );
  } catch {
    return undefined;
  }
}

async function defaultResolveDealsTruthCard(
  locale?: string | null
): Promise<DealsTruthCardData> {
  const radar = await getCrossPlatformDealRadar({
    categorySlug: 'all',
    limit: 50,
  });

  return {
    type: 'deals',
    genuineDealCount: radar.genuineDeals.length,
    fakeSaleTrapCount: radar.fakeSaleTraps.length,
    totalOffersAnalyzed: radar.totalOffersAnalyzed,
    totalClustersAnalyzed: radar.totalClustersAnalyzed,
    topDeals: radar.genuineDeals.slice(0, 4).map((deal) => ({
      name: localizedDealProductName(deal, locale),
      categorySlug: deal.categorySlug,
      categoryPath: `/${deal.categorySlug}`,
      currency:
        deal.currency ??
        resolveListingPriceCurrency({ categorySlug: deal.categorySlug }),
      minPriceVnd: deal.priceCurrent,
      savingsPct: deal.savingsVsMedianPct,
      offerCount: deal.marketOfferCount,
    })),
  };
}

function toComboPlanSummary(
  plan: ComboCartApiPlan | null
): ComboTruthCardPlanSummary | null {
  if (!plan) return null;
  return {
    distinctStoreCount: plan.distinctStoreCount,
    itemsSubtotalVnd: plan.itemsSubtotalVnd,
    shippingVnd: plan.shippingVnd,
    totalVnd: plan.totalVnd,
    allOfficial: plan.allOfficial,
    avgTrustScore: plan.avgTrustScore,
    verifiedSafeStoreCount: plan.storeGroups.filter(
      (g) => g.trustBadge?.verifiedSafe === true
    ).length,
    storeNames: plan.storeGroups.map((g) => g.merchantName).filter(Boolean),
  };
}

export async function defaultResolveComboTruthCard(
  query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
): Promise<ComboTruthCardData | null> {
  const res = await executeComboCartOptimization({
    items: [...query.items],
    officialOnly: query.officialOnly,
    minTrust: query.minTrust,
    maxStores: query.maxStores,
    shippingVnd: query.shippingVnd,
    locale: toFormatLocale(query.locale),
  });
  if (!res.ok) {
    return null;
  }
  const foundItems = res.data.items.filter((item) => item.found);
  if (foundItems.length < 2 || res.data.missingSlugs.length > 0) {
    return null;
  }
  return {
    type: 'combo',
    items: foundItems.map((item) => ({
      slug: item.requestedSlug,
      name: item.display_name || item.name,
    })),
    query: {
      officialOnly: res.data.query.officialOnly,
      minTrust: res.data.query.minTrust,
      maxStores: res.data.query.maxStores,
      shippingVnd: res.data.query.shippingVnd,
    },
    singleStoreBest: toComboPlanSummary(res.data.singleStoreBest),
    multiStoreOptimal: toComboPlanSummary(res.data.multiStoreOptimal),
    savingsVsSingleStoreVnd: res.data.savingsVsSingleStoreVnd,
    savingsVsSingleStorePct: res.data.savingsVsSingleStorePct,
    snapshotTimestampIso: new Date().toISOString(),
  };
}

const DEFAULT_RESOLVERS: OgTruthCardResolvers = {
  resolveProduct: defaultResolveProductTruthCard,
  resolveVersus: defaultResolveVersusTruthCard,
  resolveDeals: defaultResolveDealsTruthCard,
  resolveCombo: defaultResolveComboTruthCard,
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function handleOgTruthCardRequest(
  request: NextRequest,
  resolvers: OgTruthCardResolvers = DEFAULT_RESOLVERS
): Promise<Response> {
  const limiter = resolvers.rateLimiter ?? ogTruthCardRateLimiter;
  const clientKey = extractClientRateLimitKey(request.headers);
  if (!limiter.allow(clientKey)) {
    return rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 60 OG card renders per minute.',
      {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'no-store',
      },
      60
    );
  }

  const parsed = parseOgTruthCardQuery(
    request.nextUrl.searchParams,
    request.nextUrl.search
  );
  if (!parsed) {
    return jsonApiError(
      400,
      'Invalid or unsupported OG truth card query parameters.',
      undefined,
      { 'Cache-Control': 'no-store' }
    );
  }

  try {
    let cardData: OgTruthCardData | null = null;
    if (parsed.type === 'product') {
      cardData = await resolvers.resolveProduct(
        parsed.slug,
        parsed.variant,
        parsed.locale
      );
    } else if (parsed.type === 'versus') {
      cardData = await resolvers.resolveVersus(parsed.pair, parsed.locale);
    } else if (parsed.type === 'combo') {
      const resolveCombo =
        resolvers.resolveCombo ?? defaultResolveComboTruthCard;
      cardData = await resolveCombo(parsed);
    } else {
      cardData = await resolvers.resolveDeals(parsed.locale);
    }

    if (!cardData) {
      return jsonApiError(
        404,
        'Catalog entity not found for OG truth card.',
        undefined,
        { 'Cache-Control': 'public, max-age=0, s-maxage=60' }
      );
    }

    return await renderOgTruthCardHttpResponse(cardData, {
      format: parsed.format,
      locale: parsed.locale,
      download: parsed.download,
      extraHeaders: PUBLIC_API_CORS_HEADERS,
    });
  } catch {
    return jsonApiError(500, 'Failed to generate OG truth card.', undefined, {
      'Cache-Control': 'no-store',
    });
  }
}

export async function GET(request: NextRequest): Promise<Response> {
  return handleOgTruthCardRequest(request, DEFAULT_RESOLVERS);
}
