import { NextRequest, NextResponse } from 'next/server';
import {
  computeProductRadarSignal,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProductBySlug,
  getCachedMasterPlaceDetail,
  getCachedMasterProductOffers,
  getMasterProductHref,
} from '@/server/rate';
import { getCrossPlatformDealRadarWithStatus } from '@/server/rate/deals';
import {
  ItemModelUnavailableError,
  type RateItemVariant,
} from '@/lib/rate-api';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import { freshItemGroupStats } from '@/lib/item-page';
import { isValidOgSlug, parseOgVersusPair } from '@/lib/seo';
import {
  isValidPublicBusinessSlug,
  normalizeBusinessDomain,
} from '@/lib/business-directory';
import {
  getBusinessesReadClient,
  getPublicBusinessDetailResult,
  getPublicBusinessOrganizationRatingResult,
} from '@/server/rate/businesses';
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
  type BusinessTruthCardData,
  type ComboTruthCardData,
  type ComboTruthCardPlanSummary,
  type DealsTruthCardData,
  type OgTruthCardData,
  type ParsedOgTruthCardQuery,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

export const runtime = 'nodejs';

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LEADING_SLASHES_RE = /^\/+/;
const COMPARE_PREFIX_RE = /^\/compare\//;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeIsItemModelUnavailableError(value: unknown): boolean {
  try {
    return value instanceof ItemModelUnavailableError;
  } catch {
    return false;
  }
}

function safeIsRateLimiter(
  value: unknown
): value is BoundedSlidingWindowRateLimiter {
  try {
    return value instanceof BoundedSlidingWindowRateLimiter;
  } catch {
    return false;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function collectDenseArrayItems<T>(value: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(value)) return out;
  const len = safeArrayLength(value);
  if (len === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit =
    typeof maxItems === 'number' &&
    Number.isSafeInteger(maxItems) &&
    maxItems >= 0
      ? maxItems
      : indices.length;
  for (let i = 0; i < indices.length && out.length < limit; i += 1) {
    try {
      appendItem(out, value[indices[i]!] as T);
    } catch {
      // Skip throwing element getters.
    }
  }
  return out;
}

function readOwnProperty(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function safeFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return normalizeZero(value);
}

function safeNonNegativeInt(value: unknown): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : 0;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return normalizeZero(Math.floor(num));
}

function sanitizePlainRecord(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      setOwnProperty(out, key, raw[key]);
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

export const ogTruthCardRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

type BusinessTruthCardResolution =
  | {
      readonly status: 'ok';
      readonly card: BusinessTruthCardData;
      readonly degraded?: boolean;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'degraded' };

export interface ProductTruthCardResolution {
  readonly card: ProductTruthCardData | null;
  readonly degraded: boolean;
}

export interface VersusTruthCardResolution {
  readonly card: VersusTruthCardData | null;
  readonly degraded: boolean;
}

export interface DealsTruthCardResolution {
  readonly card: DealsTruthCardData;
  readonly degraded: boolean;
}

export interface ComboTruthCardResolution {
  readonly card: ComboTruthCardData | null;
  readonly degraded: boolean;
}

export interface OgTruthCardResolvers {
  readonly resolveProduct: (
    slug: string,
    variant?: string | null,
    locale?: string | null
  ) => Promise<ProductTruthCardData | ProductTruthCardResolution | null>;
  readonly resolveVersus: (
    pair: readonly [string, string],
    locale?: string | null
  ) => Promise<VersusTruthCardData | VersusTruthCardResolution | null>;
  readonly resolveDeals: (
    locale?: string | null
  ) => Promise<DealsTruthCardData | DealsTruthCardResolution>;
  readonly resolveCombo?: (
    query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
  ) => Promise<ComboTruthCardData | ComboTruthCardResolution | null>;
  readonly resolveBusiness?: (
    slug: string,
    locale?: string | null
  ) => Promise<BusinessTruthCardData | BusinessTruthCardResolution | null>;
  readonly rateLimiter?: BoundedSlidingWindowRateLimiter;
}

function pickDefaultItemVariant(
  variants: readonly RateItemVariant[],
  defaultId: string | null | undefined
): RateItemVariant | undefined {
  const dense = collectDenseArrayItems<RateItemVariant>(variants);
  let defaultWithPrice: RateItemVariant | undefined;
  let firstWithPrice: RateItemVariant | undefined;
  let defaultAny: RateItemVariant | undefined;
  for (let i = 0; i < dense.length; i += 1) {
    const v = dense[i];
    if (!v || !isPlainRecord(v)) continue;
    const minPrice = safeFiniteNumber(readOwnProperty(v, 'min_price'), 0);
    const id = readOwnProperty(v, 'id');
    const isDefault =
      defaultId !== null && defaultId !== undefined && id === defaultId;
    if (isDefault && minPrice > 0 && !defaultWithPrice) {
      defaultWithPrice = v;
    }
    if (minPrice > 0 && !firstWithPrice) {
      firstWithPrice = v;
    }
    if (isDefault && !defaultAny) {
      defaultAny = v;
    }
  }
  return defaultWithPrice ?? firstWithPrice ?? defaultAny ?? dense[0];
}

/** Each size's product and offers from the 180 s caches the Item page shares. */
const readItemSize = async (variant: RateItemVariant) => {
  const product = await getCachedMasterProductBySlug(variant.slug);
  if (!product) return null;
  return { product, offers: await getCachedMasterProductOffers(product.id) };
};

async function defaultResolveProductTruthCardWithStatus(
  slug: string,
  variantKey?: string | null,
  locale?: string | null
): Promise<ProductTruthCardResolution> {
  const cleanSlug =
    typeof slug === 'string' ? sanitizeLoneSurrogates(slug) : '';
  if (!cleanSlug) return { card: null, degraded: false };
  const cleanVariantKey =
    typeof variantKey === 'string'
      ? sanitizeLoneSurrogates(variantKey)
      : variantKey;
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;

  const lowerSlug = cleanSlug.toLowerCase();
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
    const exactRes = await getCachedCatalogSlugResolution(cleanSlug);
    const resolution =
      exactRes ??
      (cleanSlug !== lowerSlug
        ? await getCachedCatalogSlugResolution(lowerSlug)
        : null);
    if (resolution?.kind === 'item') {
      resolvedViaItemModel = true;
      const variants = collectDenseArrayItems<RateItemVariant>(
        await getCachedItemVariants(resolution.item)
      );
      if (cleanVariantKey) {
        let explicitVar: RateItemVariant | undefined;
        for (let i = 0; i < variants.length; i += 1) {
          const v = variants[i];
          if (v && readOwnProperty(v, 'variant_key') === cleanVariantKey) {
            explicitVar = v;
            break;
          }
        }
        if (!explicitVar) {
          return { card: null, degraded: false };
        }
        product = await getCachedMasterProductBySlug(explicitVar.slug);
        if (product) {
          displaySlug = sanitizeLoneSurrogates(product.slug);
        }
      } else {
        const picked = pickDefaultItemVariant(
          variants,
          resolution.item.default_variant_id
        );
        if (picked) {
          product = await getCachedMasterProductBySlug(picked.slug);
          if (product) {
            displaySlug = sanitizeLoneSurrogates(resolution.item.slug);
            displayNameOverride = resolution.item.name
              ? sanitizeLoneSurrogates(resolution.item.name)
              : null;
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
        displaySlug = sanitizeLoneSurrogates(resolution.variant.slug);
      } else {
        const variants = collectDenseArrayItems<RateItemVariant>(
          await getCachedItemVariants(resolution.item)
        );
        const fallbackVar = pickDefaultItemVariant(
          variants,
          resolution.item.default_variant_id
        );
        if (fallbackVar) {
          product = await getCachedMasterProductBySlug(fallbackVar.slug);
          if (product) {
            displaySlug = sanitizeLoneSurrogates(
              resolution.item.slug || product.slug
            );
            displayNameOverride = resolution.item.name
              ? sanitizeLoneSurrogates(resolution.item.name)
              : null;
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
    if (!safeIsItemModelUnavailableError(err)) {
      throw err;
    }
  }

  if (!resolvedViaItemModel) {
    if (cleanVariantKey) {
      return { card: null, degraded: false };
    }
    product = await getCachedMasterProductBySlug(cleanSlug);
    if (product) {
      displaySlug = sanitizeLoneSurrogates(product.slug);
    }
  }

  if (!product) {
    return { card: null, degraded: false };
  }

  let degraded = false;
  const [filteredCounts, categorySlugById] = await Promise.all([
    getCachedFilteredReviewCountsByMaster().catch(
      (): Record<string, number> => {
        degraded = true;
        return {};
      }
    ),
    getCachedCategorySlugById().catch(() => {
      degraded = true;
      return new Map<string, string>();
    }),
  ]);

  const href = getMasterProductHref(product, categorySlugById);
  const categoryPath = href.split('/').slice(0, 2).join('/') || '/smartphones';
  const productCategorySlug = categoryPath.replace(LEADING_SLASHES_RE, '');
  const entityType = resolveOgEntityType(
    product.entity_type,
    productCategorySlug
  );
  const isNonRetail = isNonRetailCategoryOrEntity(
    productCategorySlug,
    entityType
  );
  const rawOffers = isNonRetail
    ? []
    : await getCachedMasterProductOffers(product.id);
  const offers = collectDenseArrayItems<(typeof rawOffers)[number]>(rawOffers);

  // Without offers last observed longer ago than their platform's threshold
  // (DOS/Rate#2531), for a single product and for each size of an Item group
  // (#2599).
  const marketStats =
    itemGroupStats ?? freshMarketStats(productMarketStats(product), offers);
  const inStockOffers: typeof offers = [];
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    if (offer && isOfferCurrent(offer)) {
      appendItem(inStockOffers, offer);
    }
  }
  const radarSignal = isNonRetail
    ? EMPTY_RADAR_SIGNAL
    : computeProductRadarSignal(product, inStockOffers);

  const userScore5 = resolveCompareEffectiveUserRating(product);
  const expertScore10 = resolveCompareExpertRating10(product);
  const authenticReviews = resolveMasterAuthenticReviewsCount(product);
  const rawFilteredCount = safeIsMap(filteredCounts)
    ? filteredCounts.get(product.id)
    : readOwnProperty(filteredCounts, product.id);
  const filteredReviews = safeNonNegativeInt(rawFilteredCount);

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

  const cardName = sanitizeLoneSurrogates(
    formatProductDisplayTitle(
      { ...product, name: displayNameOverride || product.name },
      cleanLocale,
      { categorySlug: productCategorySlug }
    )
  );
  const safeBrand =
    typeof product.brand === 'string'
      ? sanitizeLoneSurrogates(product.brand)
      : product.brand;

  const locationRes = await lazyPlaceLocationLabel(
    product,
    entityType,
    cardName,
    cleanLocale
  );
  if (locationRes.degraded) {
    degraded = true;
  }

  return {
    card: {
      type: 'product',
      slug: displaySlug,
      categoryPath: sanitizeLoneSurrogates(categoryPath),
      entityType,
      currency,
      name: cardName,
      brand: safeBrand,
      locationLabel: locationRes.label,
      minPriceVnd: isNonRetail ? 0 : safeFiniteNumber(marketStats.minPrice, 0),
      maxPriceVnd: isNonRetail ? 0 : safeFiniteNumber(marketStats.maxPrice, 0),
      sellerCount: isNonRetail
        ? 0
        : safeNonNegativeInt(marketStats.sellerCount),
      userScore5:
        typeof userScore5 === 'number' && Number.isFinite(userScore5)
          ? normalizeZero(userScore5)
          : userScore5,
      expertScore10,
      isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(product),
      authenticReviews,
      filteredReviews,
      radarKind: isNonRetail ? 'verified' : radarKind,
      savingsPct: isNonRetail ? 0 : safeFiniteNumber(radarSignal.savingsPct, 0),
      fakeMarkupPct: isNonRetail
        ? 0
        : safeFiniteNumber(radarSignal.fakeMarkupPct, 0),
      hasFakeSaleTrap: isNonRetail ? false : radarSignal.fakeSaleTrap !== null,
    },
    degraded,
  };
}

export async function defaultResolveProductTruthCard(
  slug: string,
  variantKey?: string | null,
  locale?: string | null
): Promise<ProductTruthCardData | null> {
  const { card } = await defaultResolveProductTruthCardWithStatus(
    slug,
    variantKey,
    locale
  );
  return card;
}

function resolveMasterAuthenticReviewsCount(product: {
  authentic_review_count?: number | null;
  total_reviews?: number | null;
}): number {
  const authentic = readOwnProperty(product, 'authentic_review_count');
  const total = readOwnProperty(product, 'total_reviews');
  return safeNonNegativeInt(authentic ?? total ?? 0);
}

async function defaultResolveVersusTruthCardWithStatus(
  pair: readonly [string, string],
  locale?: string | null
): Promise<VersusTruthCardResolution> {
  const densePair = collectDenseArrayItems<string>(pair, 2);
  if (
    densePair.length < 2 ||
    typeof densePair[0] !== 'string' ||
    typeof densePair[1] !== 'string'
  ) {
    return { card: null, degraded: false };
  }
  const cleanPairA = sanitizeLoneSurrogates(densePair[0]);
  const cleanPairB = sanitizeLoneSurrogates(densePair[1]);
  if (!cleanPairA || !cleanPairB) return { card: null, degraded: false };
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;

  let effectivePlan = await resolveVersusPlan(cleanPairA, cleanPairB);
  if (effectivePlan?.kind === 'redirect') {
    const redirectedVersus = sanitizeLoneSurrogates(effectivePlan.to)
      .split('?')[0]!
      .replace(COMPARE_PREFIX_RE, '');
    const redirectPair = parseOgVersusPair(redirectedVersus, 120, true);
    if (!redirectPair) {
      return { card: null, degraded: false };
    }
    effectivePlan = await resolveVersusPlan(redirectPair[0], redirectPair[1]);
  }
  if (effectivePlan && effectivePlan.kind !== 'render') {
    return { card: null, degraded: false };
  }

  let resolvedPair: [string, string];
  let canonicalVersusSlug: string;

  if (effectivePlan?.kind === 'render') {
    resolvedPair = [
      sanitizeLoneSurrogates(effectivePlan.slugA),
      sanitizeLoneSurrogates(effectivePlan.slugB),
    ];
    canonicalVersusSlug = sanitizeLoneSurrogates(
      effectivePlan.canonical
    ).replace(COMPARE_PREFIX_RE, '');
  } else {
    resolvedPair = canonicalVersusOrder(
      cleanPairA.toLowerCase(),
      cleanPairB.toLowerCase()
    );
    canonicalVersusSlug = `${resolvedPair[0]}-vs-${resolvedPair[1]}`;
  }

  let degraded = false;
  const [rawCompared, categorySlugById] = await Promise.all([
    getCachedCompareMasterProducts(resolvedPair.join(',')),
    getCachedCategorySlugById().catch(() => {
      degraded = true;
      return new Map<string, string>();
    }),
  ]);
  const compared =
    collectDenseArrayItems<(typeof rawCompared)[number]>(rawCompared);
  const [prodA, prodB] = inPairOrder(compared, resolvedPair);
  if (!prodA || !prodB) {
    return { card: null, degraded: false };
  }

  const catA = getMasterProductCategorySlug(prodA, categorySlugById);
  const catB = getMasterProductCategorySlug(prodB, categorySlugById);
  const scoredInputA = withScoringSpecs(prodA);
  const scoredInputB = withScoringSpecs(prodB);
  const metadataA = sanitizePlainRecord(scoredInputA.metadata);
  setOwnProperty(metadataA, 'category_slug', catA);
  const metadataB = sanitizePlainRecord(scoredInputB.metadata);
  setOwnProperty(metadataB, 'category_slug', catB);
  const scoreA = scoreMasterProductForLeaderboard(
    {
      ...scoredInputA,
      metadata: metadataA,
    },
    'combined'
  );
  const scoreB = scoreMasterProductForLeaderboard(
    {
      ...scoredInputB,
      metadata: metadataB,
    },
    'combined'
  );
  const overall = computeVersusWeightedResult(
    scoreA,
    scoreB,
    PERSONA_WEIGHTS.default,
    'default'
  );
  const criteriaRows = collectDenseArrayItems<
    ReturnType<typeof versusCategoryCriteriaHeadToHead>[number]
  >(versusCategoryCriteriaHeadToHead(scoreA, scoreB));
  let winsA = 0;
  let winsB = 0;
  for (let i = 0; i < criteriaRows.length; i += 1) {
    const row = criteriaRows[i];
    if (row?.winner === 'A') winsA += 1;
    else if (row?.winner === 'B') winsB += 1;
  }
  const statsA = productMarketStats(prodA);
  const statsB = productMarketStats(prodB);
  const entityTypeA = resolveOgEntityType(prodA.entity_type, catA);
  const entityTypeB = resolveOgEntityType(prodB.entity_type, catB);

  const nameA = sanitizeLoneSurrogates(
    formatProductDisplayTitle(prodA, cleanLocale, {
      categorySlug: catA,
    })
  );
  const nameB = sanitizeLoneSurrogates(
    formatProductDisplayTitle(prodB, cleanLocale, {
      categorySlug: catB,
    })
  );

  const [locationResA, locationResB] = await Promise.all([
    lazyPlaceLocationLabel(prodA, entityTypeA, nameA, cleanLocale),
    lazyPlaceLocationLabel(prodB, entityTypeB, nameB, cleanLocale),
  ]);
  if (locationResA.degraded || locationResB.degraded) {
    degraded = true;
  }

  return {
    card: {
      type: 'versus',
      versusSlug: canonicalVersusSlug,
      itemA: {
        slug: sanitizeLoneSurrogates(prodA.slug),
        categoryPath: `/${catA}`,
        entityType: entityTypeA,
        currency: resolveListingPriceCurrency({
          categorySlug: catA,
          master: prodA,
        }),
        name: nameA,
        brand:
          typeof prodA.brand === 'string'
            ? sanitizeLoneSurrogates(prodA.brand)
            : prodA.brand,
        locationLabel: locationResA.label,
        score5: safeFiniteNumber(overall.finalA, 0),
        minPriceVnd:
          entityTypeA === 'organization'
            ? 0
            : safeFiniteNumber(statsA.minPrice, 0),
        sellerCount:
          entityTypeA === 'organization'
            ? 0
            : safeNonNegativeInt(statsA.sellerCount),
        criterionWins: winsA,
        authenticReviews: resolveMasterAuthenticReviewsCount(prodA),
        expertScore10: resolveCompareExpertRating10(prodA),
        isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(prodA),
      },
      itemB: {
        slug: sanitizeLoneSurrogates(prodB.slug),
        categoryPath: `/${catB}`,
        entityType: entityTypeB,
        currency: resolveListingPriceCurrency({
          categorySlug: catB,
          master: prodB,
        }),
        name: nameB,
        brand:
          typeof prodB.brand === 'string'
            ? sanitizeLoneSurrogates(prodB.brand)
            : prodB.brand,
        locationLabel: locationResB.label,
        score5: safeFiniteNumber(overall.finalB, 0),
        minPriceVnd:
          entityTypeB === 'organization'
            ? 0
            : safeFiniteNumber(statsB.minPrice, 0),
        sellerCount:
          entityTypeB === 'organization'
            ? 0
            : safeNonNegativeInt(statsB.sellerCount),
        criterionWins: winsB,
        authenticReviews: resolveMasterAuthenticReviewsCount(prodB),
        expertScore10: resolveCompareExpertRating10(prodB),
        isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(prodB),
      },
      winnerSide: overall.tie ? 'tie' : overall.winnerSide,
      scoreDelta:
        typeof overall.delta === 'string'
          ? sanitizeLoneSurrogates(overall.delta)
          : overall.delta,
    },
    degraded,
  };
}

export async function defaultResolveVersusTruthCard(
  pair: readonly [string, string],
  locale?: string | null
): Promise<VersusTruthCardData | null> {
  const { card } = await defaultResolveVersusTruthCardWithStatus(pair, locale);
  return card;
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
): Promise<{ readonly label: string | undefined; readonly degraded: boolean }> {
  if (entityType !== 'place' || hasDrawableOgName(name)) {
    return { label: undefined, degraded: false };
  }
  try {
    const detail = await getCachedMasterPlaceDetail(product.id);
    const formatted = formatPlaceLocationDisplay(
      detail?.district_code,
      detail?.province_code,
      locale
    );
    return {
      label:
        typeof formatted === 'string'
          ? sanitizeLoneSurrogates(formatted)
          : undefined,
      degraded: false,
    };
  } catch {
    return { label: undefined, degraded: true };
  }
}

async function defaultResolveDealsTruthCardWithStatus(
  locale?: string | null
): Promise<DealsTruthCardResolution> {
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;
  const radarResult = await getCrossPlatformDealRadarWithStatus({
    categorySlug: 'all',
    limit: 50,
  });
  const radar = isPlainRecord(radarResult)
    ? (readOwnProperty(radarResult, 'radar') as typeof radarResult.radar)
    : radarResult.radar;
  const degraded =
    !isPlainRecord(radarResult) ||
    readOwnProperty(radarResult, 'degraded') === true ||
    readOwnProperty(radarResult, 'categoryMapDegraded') === true ||
    readOwnProperty(radarResult, 'itemLinksDegraded') === true;

  const genuineDeals = collectDenseArrayItems<
    (typeof radar.genuineDeals)[number]
  >(radar.genuineDeals);
  const fakeSaleTraps = collectDenseArrayItems<
    (typeof radar.fakeSaleTraps)[number]
  >(radar.fakeSaleTraps);
  const topDeals: Array<DealsTruthCardData['topDeals'][number]> = [];
  for (let i = 0; i < genuineDeals.length && topDeals.length < 4; i += 1) {
    const deal = genuineDeals[i];
    if (!deal) continue;
    const categorySlug = sanitizeLoneSurrogates(deal.categorySlug);
    appendItem(topDeals, {
      name: sanitizeLoneSurrogates(localizedDealProductName(deal, cleanLocale)),
      categorySlug,
      categoryPath: `/${categorySlug}`,
      currency: deal.currency ?? resolveListingPriceCurrency({ categorySlug }),
      minPriceVnd: safeFiniteNumber(deal.priceCurrent, 0),
      savingsPct: safeFiniteNumber(deal.savingsVsMedianPct, 0),
      offerCount: safeNonNegativeInt(deal.marketOfferCount),
    });
  }

  return {
    card: {
      type: 'deals',
      genuineDealCount: genuineDeals.length,
      fakeSaleTrapCount: fakeSaleTraps.length,
      totalOffersAnalyzed: safeNonNegativeInt(radar.totalOffersAnalyzed),
      totalClustersAnalyzed: safeNonNegativeInt(radar.totalClustersAnalyzed),
      topDeals,
    },
    degraded,
  };
}

function toComboPlanSummary(
  plan: ComboCartApiPlan | null
): ComboTruthCardPlanSummary | null {
  if (!plan || !isPlainRecord(plan)) return null;
  const groups = collectDenseArrayItems<
    ComboCartApiPlan['storeGroups'][number]
  >(readOwnProperty(plan, 'storeGroups'));
  let verifiedSafeStoreCount = 0;
  const storeNames: string[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    if (!g || !isPlainRecord(g)) continue;
    const trustBadge = readOwnProperty(g, 'trustBadge');
    if (readOwnProperty(trustBadge, 'verifiedSafe') === true) {
      verifiedSafeStoreCount += 1;
    }
    const merchantName = readOwnProperty(g, 'merchantName');
    if (typeof merchantName === 'string' && merchantName.length > 0) {
      const cleanName = sanitizeLoneSurrogates(merchantName);
      if (cleanName.length > 0) {
        appendItem(storeNames, cleanName);
      }
    }
  }
  return {
    distinctStoreCount: safeNonNegativeInt(
      readOwnProperty(plan, 'distinctStoreCount')
    ),
    itemsSubtotalVnd: safeFiniteNumber(
      readOwnProperty(plan, 'itemsSubtotalVnd'),
      0
    ),
    shippingVnd: safeFiniteNumber(readOwnProperty(plan, 'shippingVnd'), 0),
    totalVnd: safeFiniteNumber(readOwnProperty(plan, 'totalVnd'), 0),
    allOfficial: readOwnProperty(plan, 'allOfficial') === true,
    avgTrustScore: safeFiniteNumber(readOwnProperty(plan, 'avgTrustScore'), 0),
    verifiedSafeStoreCount,
    storeNames,
  };
}

async function defaultResolveComboTruthCardWithStatus(
  query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
): Promise<ComboTruthCardResolution> {
  const queryItems = collectDenseArrayItems<string>(query.items);
  const res = await executeComboCartOptimization({
    items: queryItems,
    officialOnly: query.officialOnly,
    minTrust: query.minTrust,
    maxStores: query.maxStores,
    shippingVnd: query.shippingVnd,
    locale: toFormatLocale(query.locale),
  });
  const degraded = readOwnProperty(res, 'degraded') === true;
  if (!isPlainRecord(res) || !res.ok || readOwnProperty(res, 'ok') !== true) {
    return { card: null, degraded };
  }
  const allItems = collectDenseArrayItems<(typeof res.data.items)[number]>(
    res.data.items
  );
  const foundItems: Array<{ slug: string; name: string }> = [];
  for (let i = 0; i < allItems.length; i += 1) {
    const item = allItems[i];
    if (item && item.found) {
      appendItem(foundItems, {
        slug: sanitizeLoneSurrogates(item.requestedSlug),
        name: sanitizeLoneSurrogates(item.display_name || item.name),
      });
    }
  }
  const missingSlugs = collectDenseArrayItems<string>(res.data.missingSlugs);
  if (foundItems.length < 2 || missingSlugs.length > 0) {
    return { card: null, degraded };
  }
  return {
    card: {
      type: 'combo',
      items: foundItems,
      query: {
        officialOnly: res.data.query.officialOnly,
        minTrust: safeFiniteNumber(res.data.query.minTrust, 0),
        maxStores: safeNonNegativeInt(res.data.query.maxStores),
        shippingVnd: safeFiniteNumber(res.data.query.shippingVnd, 0),
      },
      singleStoreBest: toComboPlanSummary(res.data.singleStoreBest),
      multiStoreOptimal: toComboPlanSummary(res.data.multiStoreOptimal),
      savingsVsSingleStoreVnd: safeFiniteNumber(
        res.data.savingsVsSingleStoreVnd,
        0
      ),
      savingsVsSingleStorePct: safeFiniteNumber(
        res.data.savingsVsSingleStorePct,
        0
      ),
      snapshotTimestampIso: new Date().toISOString(),
    },
    degraded,
  };
}

export async function defaultResolveComboTruthCard(
  query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
): Promise<ComboTruthCardData | null> {
  const { card } = await defaultResolveComboTruthCardWithStatus(query);
  return card;
}

const BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT = 100;

function parseOgQueryHttpStatus(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      return Number(trimmed);
    }
  }
  return 0;
}

async function countApprovedBusinessListingsExact(
  businessId: string
): Promise<number | null> {
  const readClient = getBusinessesReadClient();
  if (!readClient || !businessId) {
    return null;
  }
  try {
    const rawRes: unknown = await readClient
      .schema('rate')
      .from('business_listings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId)
      .eq('status', 'approved');
    if (!rawRes || typeof rawRes !== 'object' || safeIsArray(rawRes)) {
      return null;
    }
    const hasCount = Object.hasOwn(rawRes, 'count');
    const hasError = Object.hasOwn(rawRes, 'error');
    const hasData = Object.hasOwn(rawRes, 'data');
    if (!hasCount && !hasError && !hasData) {
      return null;
    }
    const rec = rawRes as Record<string, unknown>;
    const error = hasError ? rec.error : undefined;
    if (error) {
      return null;
    }
    const rawStatus = Object.hasOwn(rawRes, 'status') ? rec.status : undefined;
    if (parseOgQueryHttpStatus(rawStatus) >= 500) {
      return null;
    }
    const count = hasCount ? rec.count : undefined;
    if (
      typeof count === 'number' &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      return normalizeZero(count);
    }
  } catch {
    // Fall back to capped indicator when exact count cannot be queried.
  }
  return null;
}

async function defaultResolveBusinessTruthCard(
  slug: string,
  _locale?: string | null
): Promise<BusinessTruthCardResolution> {
  const cleanSlug =
    typeof slug === 'string'
      ? sanitizeLoneSurrogates(slug).trim().toLowerCase()
      : '';
  if (!isValidPublicBusinessSlug(cleanSlug) || !isValidOgSlug(cleanSlug, 120)) {
    return { status: 'not_found' };
  }

  const detailResult = await getPublicBusinessDetailResult(cleanSlug);
  if (detailResult.status === 'degraded') {
    return { status: 'degraded' };
  }
  if (
    detailResult.status !== 'ok' ||
    detailResult.detail.business.verification_status !== 'verified'
  ) {
    return { status: 'not_found' };
  }

  const { business, listings } = detailResult.detail;
  const canonicalSlug = sanitizeLoneSurrogates(business.slug)
    .trim()
    .toLowerCase();
  if (
    !isValidPublicBusinessSlug(canonicalSlug) ||
    !isValidOgSlug(canonicalSlug, 120)
  ) {
    return { status: 'not_found' };
  }

  const baseApprovedCount = Math.max(
    safeNonNegativeInt(business.approved_listing_count),
    safeArrayLength(listings)
  );
  const mayHitDetailPageCap =
    safeArrayLength(listings) >= BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT &&
    baseApprovedCount <= BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT;

  const [orgRatingResult, exactApprovedCount] = await Promise.all([
    getPublicBusinessOrganizationRatingResult(business).catch(() => ({
      rating: null,
      degraded: true,
    })),
    mayHitDetailPageCap
      ? countApprovedBusinessListingsExact(business.id)
      : Promise.resolve(null),
  ]);

  const organizationRating = orgRatingResult.rating;
  const rawRatingValue = organizationRating?.ratingValue;
  const rawReviewCount = organizationRating?.reviewCount;
  const hasValidRating =
    typeof rawRatingValue === 'number' &&
    Number.isFinite(rawRatingValue) &&
    rawRatingValue >= 1 &&
    rawRatingValue <= 5 &&
    typeof rawReviewCount === 'number' &&
    Number.isSafeInteger(rawReviewCount) &&
    rawReviewCount > 0;

  const approvedListingCount =
    exactApprovedCount !== null
      ? Math.max(baseApprovedCount, exactApprovedCount)
      : baseApprovedCount;
  const approvedListingCountCapped =
    mayHitDetailPageCap && exactApprovedCount === null;
  const degraded =
    readOwnProperty(detailResult, 'degraded') === true ||
    readOwnProperty(orgRatingResult, 'degraded') === true ||
    approvedListingCountCapped;

  const safeDomain =
    typeof business.primary_domain === 'string'
      ? normalizeBusinessDomain(sanitizeLoneSurrogates(business.primary_domain))
      : null;

  const rawCountry =
    typeof business.country_code === 'string'
      ? sanitizeLoneSurrogates(business.country_code).trim().toUpperCase()
      : '';
  const safeCountryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'VN';

  const isDomainVerified =
    typeof business.domain_verified_at === 'string' &&
    business.domain_verified_at.trim().length > 0 &&
    Number.isFinite(Date.parse(business.domain_verified_at.trim()));

  return {
    status: 'ok',
    card: {
      type: 'business',
      slug: canonicalSlug,
      name: sanitizeLoneSurrogates(business.name),
      primaryDomain: safeDomain,
      primaryType: business.primary_type,
      countryCode: safeCountryCode,
      isDomainVerified,
      approvedListingCount,
      approvedListingCountCapped,
      ratingValue5: hasValidRating ? normalizeZero(rawRatingValue) : null,
      reviewCount: hasValidRating ? normalizeZero(rawReviewCount) : 0,
    },
    ...(degraded ? { degraded: true } : {}),
  };
}

function unwrapTruthCardResolution<T extends OgTruthCardData>(
  res: T | { readonly card: T | null; readonly degraded?: boolean } | null
): { readonly card: T | null; readonly degraded: boolean } {
  if (isPlainRecord(res)) {
    let hasCard = false;
    try {
      hasCard = Object.hasOwn(res, 'card');
    } catch {
      hasCard = false;
    }
    if (hasCard) {
      return {
        card: (readOwnProperty(res, 'card') as T | null) ?? null,
        degraded: readOwnProperty(res, 'degraded') === true,
      };
    }
  }
  return {
    card: (res as T | null) ?? null,
    degraded: false,
  };
}

const DEFAULT_RESOLVERS: OgTruthCardResolvers = {
  resolveProduct: defaultResolveProductTruthCardWithStatus,
  resolveVersus: defaultResolveVersusTruthCardWithStatus,
  resolveDeals: defaultResolveDealsTruthCardWithStatus,
  resolveCombo: defaultResolveComboTruthCardWithStatus,
  resolveBusiness: defaultResolveBusinessTruthCard,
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
  const safeResolvers = isPlainRecord(resolvers)
    ? resolvers
    : DEFAULT_RESOLVERS;
  const customLimiter = readOwnProperty(safeResolvers, 'rateLimiter');
  const limiter = safeIsRateLimiter(customLimiter)
    ? customLimiter
    : ogTruthCardRateLimiter;
  const clientKey = sanitizeLoneSurrogates(
    extractClientRateLimitKey(request.headers)
  );
  if (!limiter.allow(clientKey)) {
    return rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 60 OG card renders per minute.',
      {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      },
      60
    );
  }

  let parsed: ParsedOgTruthCardQuery | null = null;
  try {
    const rawSearch = request.nextUrl.search;
    if (!HAS_LONE_SURROGATE_RE.test(rawSearch)) {
      parsed = parseOgTruthCardQuery(request.nextUrl.searchParams, rawSearch);
    }
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return jsonApiError(
      400,
      'Invalid or unsupported OG truth card query parameters.',
      undefined,
      {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      }
    );
  }

  try {
    let cardData: OgTruthCardData | null = null;
    let cardCacheControl: string | undefined;
    if (parsed.type === 'product') {
      const resolveProduct =
        (readOwnProperty(
          safeResolvers,
          'resolveProduct'
        ) as OgTruthCardResolvers['resolveProduct']) ??
        defaultResolveProductTruthCardWithStatus;
      const resolvedProduct = unwrapTruthCardResolution(
        await resolveProduct(parsed.slug, parsed.variant, parsed.locale)
      );
      cardData = resolvedProduct.card;
      if (resolvedProduct.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'versus') {
      const resolveVersus =
        (readOwnProperty(
          safeResolvers,
          'resolveVersus'
        ) as OgTruthCardResolvers['resolveVersus']) ??
        defaultResolveVersusTruthCardWithStatus;
      const resolvedVersus = unwrapTruthCardResolution(
        await resolveVersus(parsed.pair, parsed.locale)
      );
      cardData = resolvedVersus.card;
      if (resolvedVersus.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'combo') {
      const resolveCombo =
        (readOwnProperty(
          safeResolvers,
          'resolveCombo'
        ) as OgTruthCardResolvers['resolveCombo']) ??
        defaultResolveComboTruthCardWithStatus;
      const resolvedCombo = unwrapTruthCardResolution(
        await resolveCombo(parsed)
      );
      cardData = resolvedCombo.card;
      if (resolvedCombo.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'business') {
      const resolveBusiness =
        (readOwnProperty(
          safeResolvers,
          'resolveBusiness'
        ) as OgTruthCardResolvers['resolveBusiness']) ??
        defaultResolveBusinessTruthCard;
      const businessRes = await resolveBusiness(parsed.slug, parsed.locale);
      if (
        isPlainRecord(businessRes) &&
        readOwnProperty(businessRes, 'status') !== undefined
      ) {
        const status = readOwnProperty(businessRes, 'status');
        if (status === 'degraded') {
          return jsonApiError(
            503,
            'Business directory is temporarily unavailable.',
            undefined,
            {
              'Cache-Control': 'no-store',
              'X-Robots-Tag': 'noindex, nofollow',
            }
          );
        }
        if (status === 'ok') {
          cardData =
            (readOwnProperty(
              businessRes,
              'card'
            ) as BusinessTruthCardData | null) ?? null;
          if (readOwnProperty(businessRes, 'degraded') === true) {
            cardCacheControl = 'no-store';
          }
        } else {
          cardData = null;
        }
      } else {
        cardData = businessRes as BusinessTruthCardData | null;
      }
    } else {
      const resolveDeals =
        (readOwnProperty(
          safeResolvers,
          'resolveDeals'
        ) as OgTruthCardResolvers['resolveDeals']) ??
        defaultResolveDealsTruthCardWithStatus;
      const resolvedDeals = unwrapTruthCardResolution(
        await resolveDeals(parsed.locale)
      );
      cardData = resolvedDeals.card;
      if (resolvedDeals.degraded) {
        cardCacheControl = 'no-store';
      }
    }

    if (!cardData) {
      return jsonApiError(
        404,
        'Catalog entity not found for OG truth card.',
        undefined,
        {
          'Cache-Control': cardCacheControl ?? 'public, max-age=0, s-maxage=60',
          'X-Robots-Tag': 'noindex, nofollow',
        }
      );
    }

    return await renderOgTruthCardHttpResponse(cardData, {
      format: parsed.format,
      locale: parsed.locale,
      download: parsed.download,
      ...(cardCacheControl ? { cacheControl: cardCacheControl } : {}),
      extraHeaders: PUBLIC_API_CORS_HEADERS,
    });
  } catch {
    return jsonApiError(500, 'Failed to generate OG truth card.', undefined, {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  }
}

export async function GET(request: NextRequest): Promise<Response> {
  return handleOgTruthCardRequest(request, DEFAULT_RESOLVERS);
}
