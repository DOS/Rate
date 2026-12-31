import '@/app/style/category-grid.css';
import '@/app/style/deal-radar-list.css';
import '@/app/style/home.css';
import type { Metadata } from 'next';
import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isPlaceCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  getCategoryMacroGroup,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import {
  formatPlaceLocationBadge,
  resolveCardPricePair,
} from '@/lib/place-details';
import {
  getMessages,
  getTranslations,
  setRequestLocale,
} from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ProductImage from '@/components/elementary/ProductImage';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import ThumbImage from '@/components/elementary/ThumbImage';
import PageShell from './components/page-shell';
import {
  EMPTY_RATE_PLATFORM_STATS,
  ItemModelUnavailableError,
  RateDataUnavailableError,
  getMasterProductHref,
  resolveCategoryRepresentativeThumbnail,
  resolveRecentReviewProductTitle,
} from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertReviewCount,
} from '@/lib/expert-citations';
import {
  buildPopular1v1BattlesForCategory,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  versusHref,
} from '@/lib/item-compare';
import { isOfficialLogoUrl, officialLogoUrl } from '@/lib/place-photo-bridge';
import {
  getCachedHomeExpertMasterProducts,
  getCachedMasterPlaceDetailsBatch,
  getCachedMasterProducts,
  getCachedMerchantsList,
  getCachedRatePlatformStats,
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  groupCatalogRowsByItem,
  groupCatalogRowsByItemWithStatus,
  type CrossPlatformDealRadarResponse,
  type ItemCatalogRow,
  type MerchantSummary,
  type RatePlatformStats,
} from '@/server/rate';
import {
  catalogRowSlug,
  hasDistinctVariantPrices,
  itemSizeChips,
} from '@/lib/item-directory';
import { formatStorageLabel } from '@/lib/category-filters';
import type { MasterProduct } from '@repo/shared-data';
import {
  HomeIcon,
  HomeReviewStars,
  HomeSpriteIcon,
} from '@/components/home/HomeIcon';
import HomeHeroMessages from '@/components/home/HomeHeroMessages';
import { compactHomeHeroProducts } from '@/components/home/compact-hero-products';
import HeroSearchSsrFacade from '@/components/home/HeroSearchSsrFacade';
import LazyHeroSearchInspector from '@/components/home/LazyHeroSearchInspector';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import ProductCard from '@/components/product/ProductCard';
import { saleStateOfMaster } from '@/lib/sale-state';
import {
  buildRadarIndex,
  getRadarSignal,
  resolveRadarProductHref,
} from '@/lib/deal-radar';
import { isPendingReview } from '@/lib/review-display';
import {
  HERO_MERCHANT_PRELOAD,
  toHeroMerchantSuggestions,
} from '@/lib/hero-merchants';
import { toHeroProductSuggestions } from '@/lib/hero-products';
import {
  formatProductDisplayTitle,
  localizedDealProductName,
} from '@/lib/product-display-title';
import ContentText from '@/components/elementary/ContentText';
import { contentLang } from '@/lib/content-lang';
import JsonLd from '@/components/seo/JsonLd';
import {
  SITE_URL,
  buildHreflangAlternates,
  buildSpeakableSpecification,
  defaultTwitterCard,
  pageOpenGraph,
  siteJsonLd,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  getMasterProductCategorySlug,
  productImageUrl,
} from '@/lib/rate-domain-core';
import { imageCandidates } from '@/lib/image-placeholder';
import { deviceImageSrcSet } from '@/lib/device-images';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  formatDate,
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  sanitizeCurrencyPriceValue,
  formatPlainPercent,
} from '@/lib/locale-format';
import { formatStarsText } from '@/lib/rating-display';
import StarRating from '@/components/elementary/StarRating';

// Cached after the first request, refreshed every 10 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 600;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const tSeo = await getTranslations({ locale: lang, namespace: 'rate.seo' });
  const title = tSeo('siteTitle');
  const description = tSeo('siteDescription');
  const alternates = buildHreflangAlternates('/');
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
    title,
    description,
  };
  return {
    title,
    description,
    alternates,
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
  };
}

const HOME_DIRECTORY_GROUP_NAV_KEY: Readonly<
  Record<LeaderboardMacroGroupId, string>
> = {
  tech: 'nav.groupTech',
  appliances: 'nav.groupAppliances',
  foodStays: 'nav.groupFoodStays',
  financeTelecom: 'nav.groupFinanceTelecom',
  healthEducation: 'nav.groupHealthEducation',
  realEstateLifestyle: 'nav.groupRealEstateLifestyle',
};

// The trust section is a preview with a link to /merchants; rendering every
// store made the page grow with the directory (DOS/Rate#450). The list comes
// ordered official first, then by followers.
const HOME_MERCHANT_PREVIEW_COUNT = 6;

function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (trimmed === '' || /^[+-]?0[xbo]/i.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function sanitizeNonNegativeInt(value: unknown): number {
  const parsed = parseStrictFiniteNumber(value);
  return parsed != null && parsed > 0 ? Math.floor(parsed) : 0;
}

function sanitizePositiveRadarPct(value: unknown): number | null {
  const parsed = parseStrictFiniteNumber(value);
  return parsed != null && parsed > 0 ? parsed : null;
}

export function roundHomeMerchantScore(value: unknown): number | null {
  const parsed = parseStrictFiniteNumber(value);
  if (parsed == null) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(parsed)));
  return clamped === 0 ? 0 : clamped;
}

export type HomeMerchantScoreDisplay = {
  score: number;
  tone: 'good' | 'warn' | 'bad';
  toneClass: 'is-good' | 'is-warn' | 'is-bad';
};

export function homeMerchantDosafeDisplay(
  merchant: Parameters<typeof knownDosafeRiskScore>[0] | null | undefined
): HomeMerchantScoreDisplay | null {
  if (!merchant) return null;
  if (roundHomeMerchantScore(merchant.dosafe_risk_score) == null) return null;
  const known = knownDosafeRiskScore(merchant);
  const score = roundHomeMerchantScore(known);
  if (score == null) return null;
  const tone = merchantRiskTone(score);
  return { score, tone, toneClass: `is-${tone}` };
}

export function homeMerchantReviewRiskDisplay(
  merchant:
    | {
        review_risk_score?: unknown;
        review_risk_breakdown?: Parameters<typeof hasReviewRiskEvidence>[0];
      }
    | null
    | undefined
): HomeMerchantScoreDisplay | null {
  if (!merchant || !hasReviewRiskEvidence(merchant.review_risk_breakdown)) {
    return null;
  }
  const score = roundHomeMerchantScore(merchant.review_risk_score);
  if (score == null) return null;
  const tone = merchantRiskTone(score);
  return { score, tone, toneClass: `is-${tone}` };
}

export function homeMerchantTrustDisplay(
  merchant:
    | {
        trust_score?: unknown;
        risk_score?: unknown;
      }
    | null
    | undefined
): HomeMerchantScoreDisplay | null {
  if (!merchant) return null;
  const score = roundHomeMerchantScore(merchant.trust_score);
  if (score == null) return null;
  const tone = score >= 80 ? 'good' : score > 50 ? 'warn' : 'bad';
  return { score, tone, toneClass: `is-${tone}` };
}

export function sanitizeHomePriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const parsed = parseStrictFiniteNumber(value);
  if (parsed == null || parsed <= 0 || parsed > MAX_VALID_VND_PRICE) {
    return null;
  }
  const sanitized = sanitizeCurrencyPriceValue(parsed, currency);
  if (sanitized <= 0 || sanitized > MAX_VALID_VND_PRICE) return null;
  return sanitized;
}

export function resolveHomeRadarOriginalPriceVnd(
  priceCurrent: unknown,
  priceOriginal: unknown,
  currency?: string | null
): number | null {
  const current = sanitizeHomePriceVnd(priceCurrent, currency);
  const original = sanitizeHomePriceVnd(priceOriginal, currency);
  if (current == null || original == null || original <= current) {
    return null;
  }
  return original;
}

export function buildHomeRadarIndex(
  dealRadar: CrossPlatformDealRadarResponse | null | undefined
) {
  return buildRadarIndex(
    dealRadar
      ? {
          ...dealRadar,
          genuineDeals: Array.isArray(dealRadar.genuineDeals)
            ? dealRadar.genuineDeals.filter(
                (g) => sanitizeHomePriceVnd(g.priceCurrent) != null
              )
            : dealRadar.genuineDeals,
        }
      : dealRadar
  );
}

export function buildHomeQuickCompareSlugs(
  products: MasterProduct[],
  catSlugById: Map<string, string>,
  limit = 3
): string[] {
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const p of products) {
    const slug = catalogRowSlug(p).trim();
    if (!slug || seen.has(slug)) continue;
    if (
      !getMasterProductHref({ ...p, slug }, catSlugById).startsWith(
        '/smartphones/'
      )
    ) {
      continue;
    }
    seen.add(slug);
    slugs.push(slug);
    if (slugs.length >= limit) break;
  }
  return slugs;
}

export async function loadHomeMasterProducts(
  readProducts: typeof getCachedMasterProducts = getCachedMasterProducts,
  readExpertProducts?: typeof getCachedHomeExpertMasterProducts
): Promise<MasterProduct[]> {
  const expertReader =
    typeof readExpertProducts === 'function'
      ? readExpertProducts
      : readProducts === getCachedMasterProducts &&
          typeof getCachedHomeExpertMasterProducts === 'function'
        ? getCachedHomeExpertMasterProducts
        : null;
  if (!expertReader) {
    return readProducts({ categorySlug: 'all', limit: 24 });
  }
  const [recentRes, expertRes] = await Promise.allSettled([
    readProducts({ categorySlug: 'all', limit: 24 }),
    expertReader(24),
  ]);
  if (recentRes.status === 'rejected' && expertRes.status === 'rejected') {
    console.error(
      'Error fetching homepage expert-rated products from Supabase rate schema:',
      expertRes.reason
    );
    throw recentRes.reason;
  }
  if (expertRes.status === 'rejected') {
    console.error(
      'Error fetching homepage expert-rated products from Supabase rate schema:',
      expertRes.reason
    );
  }
  if (recentRes.status === 'rejected') {
    console.error(
      'Error fetching homepage recent products from Supabase rate schema:',
      recentRes.reason
    );
  }
  const merged: MasterProduct[] = [];
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  for (const res of [expertRes, recentRes]) {
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
    for (const item of res.value) {
      if (!item || typeof item !== 'object') continue;
      const idKey = typeof item.id === 'string' ? item.id.trim() : '';
      const slugKey = typeof item.slug === 'string' ? item.slug.trim() : '';
      if (!idKey && !slugKey) continue;
      if (
        (idKey && seenIds.has(idKey)) ||
        (slugKey && seenSlugs.has(slugKey))
      ) {
        continue;
      }
      if (idKey) seenIds.add(idKey);
      if (slugKey) seenSlugs.add(slugKey);
      merged.push(item);
    }
  }
  return merged;
}

export function buildHomePopularBattles(
  products: MasterProduct[],
  maxPairs = 3
) {
  const itemSlugBySlug = Object.create(null) as Record<string, string>;
  for (const row of products) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    const itemSlug = (row as ItemCatalogRow).item_slug;
    if (typeof itemSlug === 'string' && itemSlug) {
      itemSlugBySlug[row.slug] = itemSlug;
    }
  }

  const ranked = rankMasterProductsForLeaderboard(products, {
    category: 'smartphones',
    criterion: 'combined',
  });
  const seenSides = new Set<string>();
  const sideByVariantSlug = Object.create(null) as Record<string, string>;
  const uniqueCandidates: MasterProduct[] = [];

  for (const entry of ranked) {
    const slug = entry.slug;
    if (!slug) continue;
    const rawItemSlug = (entry.product as ItemCatalogRow).item_slug;
    if (
      typeof rawItemSlug === 'string' &&
      rawItemSlug.toLowerCase().includes('-vs-')
    ) {
      continue;
    }
    const effectiveSide = rawItemSlug
      ? itemSlugFromProductAnswer(
          { ok: true, data: { item: { slug: rawItemSlug } } },
          slug
        )
      : slug;
    if (!effectiveSide || effectiveSide.toLowerCase().includes('-vs-')) {
      continue;
    }
    const sideKey = effectiveSide.toLowerCase();
    if (seenSides.has(sideKey)) continue;
    seenSides.add(sideKey);
    sideByVariantSlug[slug] = effectiveSide;
    uniqueCandidates.push(entry.product);
  }

  const rawBattles = buildPopular1v1BattlesForCategory(
    uniqueCandidates,
    'smartphones',
    20
  );
  const seenHrefs = new Set<string>();
  const resolved: typeof rawBattles = [];
  for (const battle of rawBattles) {
    const slugA = battle.productA.slug;
    const slugB = battle.productB.slug;
    const sideA = sideByVariantSlug[slugA];
    const sideB = sideByVariantSlug[slugB];
    if (!sideA || !sideB || sideA.toLowerCase() === sideB.toLowerCase()) {
      continue;
    }
    const [first, second] = canonicalVersusOrder(sideA, sideB);
    if (
      !isParseableVersusPair(first, second) ||
      !isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
    ) {
      continue;
    }
    const href = versusHref(slugA, slugB, itemSlugBySlug);
    const hrefKey = href.toLowerCase();
    if (seenHrefs.has(hrefKey)) continue;
    seenHrefs.add(hrefKey);
    resolved.push({
      ...battle,
      versusSlug: href.replace(/^\/compare\//, ''),
      versusHref: href,
    });
    if (resolved.length >= maxPairs) break;
  }
  return resolved;
}

function isItemModelUnavailableError(error: unknown): boolean {
  try {
    if (error instanceof ItemModelUnavailableError) return true;
  } catch {
    return false;
  }
  if (!error || typeof error !== 'object') return false;
  try {
    return (
      Object.prototype.hasOwnProperty.call(error, 'name') &&
      (error as { name?: unknown }).name === 'ItemModelUnavailableError'
    );
  } catch {
    return false;
  }
}

export async function resolveHomeGroupedCatalog(
  masterProducts: MasterProduct[],
  groupByItem: typeof groupCatalogRowsByItem = groupCatalogRowsByItem
) {
  // RATE_ITEM_MODEL on: one grid card and one 1v1 battle slot per Item (DOS/Rate#1155, #1808).
  const handleGroupingError = (err: unknown): MasterProduct[] => {
    if (
      !isItemModelUnavailableError(err) &&
      !isMissingSchemaTableError(err) &&
      shouldRethrowRuntimeRateDataError(err)
    ) {
      throw toRuntimeRateDataUnavailableError(
        'home item catalog grouping',
        err
      );
    }
    return masterProducts;
  };
  const gridProducts =
    groupByItem === groupCatalogRowsByItem &&
    typeof groupCatalogRowsByItemWithStatus === 'function'
      ? await groupCatalogRowsByItemWithStatus(masterProducts)
          .then((res) => {
            if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
              throw new RateDataUnavailableError('home item catalog grouping', {
                message: 'item link lookup degraded during ISR revalidation',
              });
            }
            return res.rows;
          })
          .catch(handleGroupingError)
      : await groupByItem(masterProducts).catch(handleGroupingError);
  const popularHomeBattles = buildHomePopularBattles(gridProducts, 3);
  return { gridProducts, popularHomeBattles };
}

function featuredProductPriority(item: MasterProduct): number {
  const hasImage = Boolean(productImageUrl(item));
  const hasUserRating = resolveCompareEffectiveUserRating(item) > 0;
  const hasExpertRating = resolveCompareExpertRating10(item) != null;
  const hasAnyRating = hasUserRating || hasExpertRating;
  const parsedPrice = parseStrictFiniteNumber(item.min_price);
  const hasPrice = parsedPrice != null && parsedPrice > 0;
  if (hasImage && hasPrice && hasUserRating && hasExpertRating) return 0;
  if (hasImage && hasPrice && hasAnyRating) return 1;
  if (hasImage && (hasAnyRating || hasPrice)) return 2;
  if (hasAnyRating || hasPrice) return 3;
  if (hasImage) return 4;
  return 5;
}

function readOwnCategorySlugHint(container: unknown): string {
  if (!container || typeof container !== 'object') return '';
  if (!Object.prototype.hasOwnProperty.call(container, 'category_slug')) {
    return '';
  }
  const raw = (container as Record<string, unknown>).category_slug;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function featuredCategoryKey(
  item: MasterProduct,
  catSlugById?: ReadonlyMap<string, string>
): string {
  const rawCategoryId =
    typeof item.category_id === 'string' ? item.category_id.trim() : '';
  if (rawCategoryId && catSlugById?.has(rawCategoryId)) {
    const mapped = catSlugById.get(rawCategoryId);
    const normalized =
      typeof mapped === 'string' ? mapped.trim().toLowerCase() : '';
    if (normalized) return normalized;
  }
  const metaSlug = readOwnCategorySlugHint(item.metadata);
  if (metaSlug) return metaSlug;
  const specSlug = readOwnCategorySlugHint(item.specifications);
  if (specSlug) return specSlug;
  if (rawCategoryId) return rawCategoryId;
  return getMasterProductCategorySlug(item, catSlugById) || '';
}

export function selectHomeFeaturedProducts<T extends MasterProduct>(
  items: readonly T[],
  limit = 6,
  catSlugById?: ReadonlyMap<string, string>
): T[] {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 0;
  if (safeLimit <= 0 || items.length === 0) return [];
  const buckets: T[][] = [[], [], [], [], [], []];
  for (const item of items) {
    const tier = featuredProductPriority(item);
    buckets[tier]!.push(item);
  }
  const selected: T[] = [];
  const usedAcrossTiers = new Set<string>();
  for (const bucket of buckets) {
    if (bucket.length === 0) continue;
    let remaining: T[] = bucket;
    let roundCategories = new Set<string>(usedAcrossTiers);
    while (remaining.length > 0 && selected.length < safeLimit) {
      const deferred: T[] = [];
      let pickedInPass = 0;
      for (const item of remaining) {
        const catKey = featuredCategoryKey(item, catSlugById);
        if (catKey && !roundCategories.has(catKey)) {
          roundCategories.add(catKey);
          usedAcrossTiers.add(catKey);
          selected.push(item);
          pickedInPass += 1;
          if (selected.length >= safeLimit) return selected;
        } else {
          deferred.push(item);
        }
      }
      if (pickedInPass === 0) {
        if (roundCategories.size === 0) {
          for (const item of deferred) {
            selected.push(item);
            if (selected.length >= safeLimit) return selected;
          }
          break;
        }
        roundCategories = new Set<string>();
      }
      remaining = deferred;
    }
  }
  return selected;
}

export function sanitizeHomeReviewStars(value: unknown): number | null {
  const parsed = parseStrictFiniteNumber(value);
  if (parsed == null) return null;
  return Math.max(1, Math.min(5, Math.round(parsed)));
}

export type HomeDealRadarTranslateKey =
  | 'radarHomeBadge'
  | 'radarHomeAnalyzed'
  | 'radarHomeInspectBtn'
  | 'radarHomeDealHubBtn'
  | 'radarGenuineTitle'
  | 'medianPriceInline'
  | 'medianPriceInlineCurrency'
  | 'vsMedianPctBadge'
  | 'radarFakeTitle'
  | 'inflatedOrigInline'
  | 'fakeMarkupPctBadge'
  | 'spreadLeadersTitle'
  | 'viewAllSpreadBtn'
  | 'spreadPctBadge';

export function HomeDealRadarBlock({
  dealRadar,
  locale,
  tHome,
}: {
  dealRadar: CrossPlatformDealRadarResponse;
  locale: string;
  tHome: (
    key: HomeDealRadarTranslateKey,
    values?: Record<string, string | number>
  ) => string;
}) {
  const genuineDeals = Array.isArray(dealRadar.genuineDeals)
    ? dealRadar.genuineDeals.filter(
        (g) => sanitizeHomePriceVnd(g.priceCurrent, g.currency) != null
      )
    : [];
  const fakeSaleTraps = Array.isArray(dealRadar.fakeSaleTraps)
    ? dealRadar.fakeSaleTraps.filter(
        (t) => sanitizeHomePriceVnd(t.priceCurrent, t.currency) != null
      )
    : [];
  const priceSpreadLeaders = Array.isArray(dealRadar.priceSpreadLeaders)
    ? dealRadar.priceSpreadLeaders.filter(
        (s) => sanitizeHomePriceVnd(s.spreadVnd, s.currency) != null
      )
    : [];

  if (
    genuineDeals.length === 0 &&
    fakeSaleTraps.length === 0 &&
    priceSpreadLeaders.length === 0
  ) {
    return null;
  }

  return (
    <div
      className="rate-card rate-home-radar mt-[24px]"
      data-testid="homepage-deal-radar"
    >
      <div className="rate-section-head">
        <div>
          <span className="rate-eyebrow mb-[8px]">
            {tHome('radarHomeBadge')}
          </span>
          <h3 className="rate-home-radar-title mt-[0px]! mb-[0px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
            {tHome('radarHomeAnalyzed', {
              offers: sanitizeNonNegativeInt(dealRadar.totalOffersAnalyzed),
              merchants: sanitizeNonNegativeInt(
                dealRadar.totalMerchantsAnalyzed
              ),
              clusters: sanitizeNonNegativeInt(dealRadar.totalClustersAnalyzed),
            })}
          </h3>
        </div>
        <div className="rate-section-links">
          <IntentLink href="/inspect" data-slot="link">
            <HomeIcon name="shieldCheck" />
            {tHome('radarHomeInspectBtn')}
          </IntentLink>
          <IntentLink href="/deals" data-slot="link">
            {tHome('radarHomeDealHubBtn')}
            <HomeIcon name="arrowRight" />
          </IntentLink>
        </div>
      </div>

      {(genuineDeals.length > 0 || fakeSaleTraps.length > 0) && (
        <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-2">
          {genuineDeals.length > 0 && (
            <div>
              <h4 className="rate-radar-list-title is-good mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
                <HomeIcon name="graphDownArrow" />
                {tHome('radarGenuineTitle', {
                  count: genuineDeals.length,
                })}
              </h4>
              <ul className="rate-radar-list m-[0px]! list-none! p-[0px]!">
                {genuineDeals.slice(0, 3).map((g) => {
                  const gCurrency = g.currency;
                  const gHref = resolveRadarProductHref(g);
                  const gCategorySlug =
                    g.categorySlug || gHref.split('/')[1] || '';
                  const gHasUnit = hasListingUnitSuffix(
                    gCurrency,
                    gCategorySlug
                  );
                  const currentPrice = sanitizeHomePriceVnd(
                    g.priceCurrent,
                    gCurrency
                  )!;
                  const medianPrice = sanitizeHomePriceVnd(
                    g.marketMedianPrice,
                    gCurrency
                  );
                  const savingsPct = sanitizePositiveRadarPct(
                    g.savingsVsMedianPct
                  );
                  const productTitle = localizedDealProductName(g, locale);
                  return (
                    <li key={g.id}>
                      <ThumbImage
                        src={g.imageUrl}
                        alt={productTitle}
                        category={gCategorySlug}
                        className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                        size={48}
                      />
                      <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                        <IntentLink
                          href={gHref}
                          data-slot="link"
                          className="truncate rate-wrap-phone focus-visible:outline-offset-[-2px]!"
                        >
                          {productTitle}
                        </IntentLink>
                        <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[8px] gap-y-[2px]">
                          <StoreBadge
                            platform={g.platform}
                            merchantName={g.merchantName}
                            locale={locale}
                            size="xs"
                          />
                          {medianPrice != null && (
                            <span className="truncate text-[12px] text-fg-muted">
                              {gHasUnit
                                ? tHome('medianPriceInlineCurrency', {
                                    price: formatListingPrice(
                                      medianPrice,
                                      gCurrency,
                                      locale,
                                      { categorySlug: gCategorySlug }
                                    ),
                                  })
                                : tHome('medianPriceInline', {
                                    price: formatNumber(medianPrice, locale),
                                  })}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="rate-radar-item-side shrink-0">
                        <span className="rate-radar-price">
                          {gHasUnit
                            ? formatListingPrice(
                                currentPrice,
                                gCurrency,
                                locale,
                                { categorySlug: gCategorySlug }
                              )
                            : formatPriceVnd(currentPrice, locale)}
                        </span>
                        {savingsPct != null && (
                          <span className="rate-radar-tag is-good">
                            {tHome('vsMedianPctBadge', {
                              pct: formatPlainPercent(savingsPct, locale),
                            })}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {fakeSaleTraps.length > 0 && (
            <div>
              <h4 className="rate-radar-list-title is-bad mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
                <HomeIcon name="exclamationTriangle" />
                {tHome('radarFakeTitle', {
                  count: fakeSaleTraps.length,
                })}
              </h4>
              <ul className="rate-radar-list m-[0px]! list-none! p-[0px]!">
                {fakeSaleTraps.slice(0, 3).map((t) => {
                  const tCurrency = t.currency;
                  const tHref = resolveRadarProductHref(t);
                  const tCategorySlug =
                    t.categorySlug || tHref.split('/')[1] || '';
                  const tHasUnit = hasListingUnitSuffix(
                    tCurrency,
                    tCategorySlug
                  );
                  const currentPrice = sanitizeHomePriceVnd(
                    t.priceCurrent,
                    tCurrency
                  )!;
                  const origPrice = resolveHomeRadarOriginalPriceVnd(
                    currentPrice,
                    t.priceOriginal,
                    tCurrency
                  );
                  const trapMedianPrice = sanitizeHomePriceVnd(
                    t.marketMedianPrice,
                    tCurrency
                  );
                  const markupPct = sanitizePositiveRadarPct(t.fakeMarkupPct);
                  const trapTitle = localizedDealProductName(t, locale);
                  return (
                    <li key={t.id}>
                      <ThumbImage
                        src={t.imageUrl}
                        alt={trapTitle}
                        category={tCategorySlug}
                        className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                        size={48}
                      />
                      <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                        <IntentLink
                          href={tHref}
                          data-slot="link"
                          className="truncate rate-wrap-phone focus-visible:outline-offset-[-2px]!"
                        >
                          {trapTitle}
                        </IntentLink>
                        <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[8px] gap-y-[2px]">
                          <StoreBadge
                            platform={t.platform}
                            merchantName={t.merchantName}
                            locale={locale}
                            size="xs"
                          />
                          {origPrice != null && (
                            <span className="truncate text-[12px] text-fg-muted">
                              {tHome('inflatedOrigInline')}{' '}
                              <s>
                                {tHasUnit
                                  ? formatListingPrice(
                                      origPrice,
                                      tCurrency,
                                      locale,
                                      { categorySlug: tCategorySlug }
                                    )
                                  : formatPriceVnd(origPrice, locale)}
                              </s>
                            </span>
                          )}
                          {trapMedianPrice != null && (
                            <span className="truncate text-[12px] text-fg-muted">
                              {tHasUnit
                                ? tHome('medianPriceInlineCurrency', {
                                    price: formatListingPrice(
                                      trapMedianPrice,
                                      tCurrency,
                                      locale,
                                      { categorySlug: tCategorySlug }
                                    ),
                                  })
                                : tHome('medianPriceInline', {
                                    price: formatNumber(
                                      trapMedianPrice,
                                      locale
                                    ),
                                  })}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="rate-radar-item-side shrink-0">
                        <span className="rate-radar-price">
                          {tHasUnit
                            ? formatListingPrice(
                                currentPrice,
                                tCurrency,
                                locale,
                                { categorySlug: tCategorySlug }
                              )
                            : formatPriceVnd(currentPrice, locale)}
                        </span>
                        {markupPct != null && (
                          <span className="rate-radar-tag is-bad">
                            {tHome('fakeMarkupPctBadge', {
                              pct: formatPlainPercent(markupPct, locale),
                            })}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      {priceSpreadLeaders.length > 0 && (
        <div
          data-testid="homepage-price-spread-leaders"
          className="rate-radar-spread"
        >
          <div className="rate-radar-spread-head">
            <h4 className="rate-radar-list-title mt-[0px]! mb-[12px]! text-[15px]! leading-[1.4]! font-bold!">
              <HomeIcon name="arrowLeftRight" />
              {tHome('spreadLeadersTitle')}
            </h4>
            <IntentLink href="/deals" data-slot="link">
              {tHome('viewAllSpreadBtn', {
                count: priceSpreadLeaders.length,
              })}
              <HomeIcon name="arrowRight" />
            </IntentLink>
          </div>
          <div className="grid grid-cols-1 gap-[8px] md:grid-cols-2 lg:grid-cols-3">
            {priceSpreadLeaders.slice(0, 3).map((s) => {
              const sCurrency = s.currency;
              const spreadVnd = sanitizeHomePriceVnd(s.spreadVnd, sCurrency)!;
              const spreadPct = sanitizePositiveRadarPct(s.spreadPct);
              const spreadTitle = localizedDealProductName(s, locale);
              return (
                <div key={s.id}>
                  <div className="rate-radar-spread-item">
                    <ThumbImage
                      src={s.imageUrl}
                      alt={spreadTitle}
                      category={s.categorySlug}
                      className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                      size={48}
                    />
                    <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                      <IntentLink
                        href={resolveRadarProductHref(s)}
                        data-slot="link"
                        className="truncate rate-wrap-phone focus-visible:outline-offset-[-2px]!"
                      >
                        {spreadTitle}
                      </IntentLink>
                      <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[6px] gap-y-[2px]">
                        <StoreBadge
                          platform={s.cheapestPlatform}
                          locale={locale}
                          size="xs"
                          showSeller={false}
                        />
                        <span className="text-[12px] text-fg-muted">vs</span>
                        <StoreBadge
                          platform={s.priciestPlatform}
                          locale={locale}
                          size="xs"
                          showSeller={false}
                        />
                      </div>
                    </div>
                    <div className="rate-radar-item-side shrink-0">
                      <span className="rate-radar-price">
                        -
                        {sCurrency === 'PCT'
                          ? formatListingPrice(spreadVnd, sCurrency, locale, {
                              includeUnitSuffix: false,
                            })
                          : formatPriceVnd(spreadVnd, locale)}
                      </span>
                      {spreadPct != null && (
                        <span className="rate-radar-tag is-warn">
                          {tHome('spreadPctBadge', {
                            pct: formatPlainPercent(spreadPct, locale),
                          })}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export type HomeMerchantCardTranslateKey =
  | 'merchantNoDataLabel'
  | 'merchantTrustedLabel'
  | 'merchantCautionLabel'
  | 'merchantHighRiskLabel'
  | 'shopIdLabel'
  | 'officialMallBadge'
  | 'dosafeRiskLabel'
  | 'dosafeRiskNoData'
  | 'noScamDetected'
  | 'pricingRiskLabel'
  | 'pricingRiskNoData'
  | 'pricingRiskClean'
  | 'reviewRiskLabel'
  | 'flaggedReviewsRatio'
  | 'reviewRiskNoData'
  | 'reviewRiskNoReviews'
  | 'ratingsAndProductsLabel'
  | 'productsShortUnit'
  | 'followersCountText'
  | 'periodicMonitoring'
  | 'lastUpdatedLabel';

export function HomeMerchantCard({
  merchant,
  locale,
  tHome,
  viewAuditLabel,
  viewAuditAriaLabel,
}: {
  merchant: MerchantSummary;
  locale: string;
  tHome: (
    key: HomeMerchantCardTranslateKey,
    values?: Record<string, string | number>
  ) => string;
  viewAuditLabel: string;
  viewAuditAriaLabel: string;
}) {
  // No data at all: no tone and no number (DOS/Rate#1484).
  const trustDisplay = homeMerchantTrustDisplay(merchant);
  const dosafeDisplay = homeMerchantDosafeDisplay(merchant);
  const pricingRisk = resolveMerchantPricingRisk(merchant);
  const pricingRiskTone =
    pricingRisk == null ? null : merchantRiskTone(pricingRisk.score);
  const pricingRiskToneClass =
    pricingRiskTone === 'good'
      ? 'is-good'
      : pricingRiskTone === 'warn'
        ? 'is-warn'
        : pricingRiskTone === 'bad'
          ? 'is-bad'
          : '';
  const pricingRiskReason = formatMerchantPricingRiskSummaryText(
    pricingRisk,
    locale
  );
  const reviewDisplay = homeMerchantReviewRiskDisplay(merchant);
  const overallTone = trustDisplay?.toneClass ?? '';
  const trustLabel =
    trustDisplay == null
      ? tHome('merchantNoDataLabel')
      : trustDisplay.tone === 'good'
        ? tHome('merchantTrustedLabel')
        : trustDisplay.tone === 'warn'
          ? tHome('merchantCautionLabel')
          : tHome('merchantHighRiskLabel');
  const breakdown = merchant.review_risk_breakdown;
  const totalRevAnalyzed = sanitizeNonNegativeInt(breakdown?.total_reviews);
  const flaggedRevCount = Math.min(
    totalRevAnalyzed,
    sanitizeNonNegativeInt(breakdown?.seeding_fake_count) +
      sanitizeNonNegativeInt(breakdown?.coin_spam_count) +
      sanitizeNonNegativeInt(breakdown?.sabotage_or_bombing_count)
  );
  const rawRatingStar = parseStrictFiniteNumber(merchant.rating_star);
  const ratingStar =
    rawRatingStar != null && rawRatingStar > 0
      ? Math.min(5, rawRatingStar)
      : null;
  const productCount = sanitizeNonNegativeInt(merchant.product_count);
  const followerCount = sanitizeNonNegativeInt(merchant.follower_count);
  const hasValidUpdatedAt =
    typeof merchant.updated_at === 'string' &&
    merchant.updated_at.trim() !== '' &&
    Number.isFinite(Date.parse(merchant.updated_at));

  return (
    <article
      className="rate-card rate-merchant-card"
      data-merchant-id={merchant.id}
    >
      <div className="rate-merchant-head">
        <StoreLogoIcon platform={merchant.platform} size="md" />
        <div className="rate-merchant-id">
          <h3 className="rate-merchant-name">
            <IntentLink href={`/merchants/${merchant.id}`} data-slot="link">
              <ContentText text={merchant.name} locale={locale} />
            </IntentLink>
          </h3>
          <div className="rate-merchant-meta flex flex-wrap items-center gap-x-[6px] gap-y-[2px]">
            <StoreBadge
              platform={merchant.platform}
              locale={locale}
              size="xs"
              showSeller={false}
            />
            <span>
              {tHome('shopIdLabel')} {merchant.platform_shop_id}
            </span>
            {merchant.is_official && (
              <span className="rate-merchant-official">
                <HomeIcon name="checkCircleFill" />
                {tHome('officialMallBadge')}
              </span>
            )}
          </div>
        </div>
        <span
          data-testid="home-merchant-trust-badge"
          className={
            overallTone ? `rate-radar-tag ${overallTone}` : 'rate-radar-tag'
          }
        >
          {trustDisplay == null
            ? trustLabel
            : `${trustLabel} · ${trustDisplay.score}/100`}
        </span>
      </div>

      <dl className="rate-merchant-metrics">
        <div>
          <dt>{tHome('dosafeRiskLabel')}</dt>
          {/* No DOSafe score: no number, and no "no scam
              detected" (DOS/Rate#1479). */}
          {dosafeDisplay == null ? (
            <dd data-testid="home-merchant-dosafe-score">
              {tHome('dosafeRiskNoData')}
            </dd>
          ) : (
            <>
              <dd
                data-testid="home-merchant-dosafe-score"
                className={dosafeDisplay.toneClass}
              >
                {dosafeDisplay.score}/100
              </dd>
              {dosafeDisplay.tone === 'good' && (
                <dd className="rate-merchant-note">
                  {tHome('noScamDetected')}
                </dd>
              )}
            </>
          )}
        </div>
        {pricingRisk != null && (
          <div>
            <dt>{tHome('pricingRiskLabel')}</dt>
            <dd
              data-testid="home-merchant-pricing-score"
              className={pricingRiskToneClass}
            >
              {pricingRisk.score}/100
            </dd>
            {pricingRiskReason ? (
              <dd
                className="rate-merchant-note"
                data-testid="home-merchant-pricing-reason"
              >
                {pricingRiskReason}
              </dd>
            ) : pricingRiskTone === 'good' ? (
              <dd className="rate-merchant-note">
                {tHome('pricingRiskClean')}
              </dd>
            ) : null}
          </div>
        )}
        <div>
          <dt>{tHome('reviewRiskLabel')}</dt>
          {/* No analysed reviews: no number (DOS/Rate#1249). */}
          {reviewDisplay != null ? (
            <>
              <dd
                data-testid="home-merchant-review-score"
                className={reviewDisplay.toneClass}
              >
                {reviewDisplay.score}/100
              </dd>
              {totalRevAnalyzed > 0 && (
                <dd className="rate-merchant-note">
                  {tHome('flaggedReviewsRatio', {
                    flagged: flaggedRevCount,
                    total: totalRevAnalyzed,
                  })}
                </dd>
              )}
            </>
          ) : (
            <>
              <dd data-testid="home-merchant-review-score">
                {tHome('reviewRiskNoData')}
              </dd>
              {parseStrictFiniteNumber(breakdown?.total_reviews) === 0 && (
                <dd className="rate-merchant-note">
                  {tHome('reviewRiskNoReviews')}
                </dd>
              )}
            </>
          )}
        </div>
        <div>
          <dt>{tHome('ratingsAndProductsLabel')}</dt>
          <dd>
            {ratingStar != null && (
              <>
                <StarRating value={ratingStar} size="sm" />
                {' · '}
              </>
            )}
            {tHome('productsShortUnit', { count: productCount })}
          </dd>
          <dd className="rate-merchant-note whitespace-nowrap">
            {followerCount > 0
              ? tHome('followersCountText', {
                  // A number, so the plural picks its form;
                  // the message formats it (DOS/Rate#1398).
                  count: followerCount,
                })
              : tHome('periodicMonitoring')}
          </dd>
        </div>
      </dl>

      <div className="rate-merchant-foot">
        {hasValidUpdatedAt ? (
          <span>
            {tHome('lastUpdatedLabel')}{' '}
            {formatDate(merchant.updated_at!, locale)}
          </span>
        ) : (
          <span />
        )}
        <IntentLink
          href={`/merchants/${merchant.id}`}
          data-slot="link"
          aria-label={viewAuditAriaLabel}
        >
          {viewAuditLabel}
          <HomeIcon name="arrowRight" />
        </IntentLink>
      </div>
    </article>
  );
}

export type HomeReviewCardTranslateKey =
  | 'starsAria'
  | 'pendingAnalysisBadge'
  | 'coinSpamBadge'
  | 'suspectedSeedingBadge'
  | 'authenticConfidenceBadge'
  | 'authenticBadge';

export function HomeReviewCard({
  rev,
  locale,
  tHome,
}: {
  rev: RatePlatformStats['recentReviewsSample'][number];
  locale: string;
  tHome: (
    key: HomeReviewCardTranslateKey,
    values?: Record<string, string | number>
  ) => string;
}) {
  const isPending = isPendingReview(rev);
  const isFlagged =
    !isPending && (!rev.include_in_rating || rev.flag_category !== 'authentic');
  const rawFakeProb = parseStrictFiniteNumber(rev.fake_probability);
  const confidencePct =
    rawFakeProb != null
      ? Math.max(0, Math.min(100, Math.round((1 - rawFakeProb) * 100)))
      : null;
  const stars = sanitizeHomeReviewStars(rev.rating_star);
  const reviewProductTitle = resolveRecentReviewProductTitle(rev, locale);

  return (
    <article className="rate-card rate-review-card">
      <div className="rate-review-head">
        <div>
          <div className="rate-review-author">
            <ContentText text={rev.author_name} locale={locale} />
          </div>
          {stars != null && (
            <HomeReviewStars
              count={stars}
              label={tHome('starsAria', { count: stars })}
            />
          )}
        </div>
        {isPending ? (
          <span className="rate-radar-tag">
            {tHome('pendingAnalysisBadge')}
          </span>
        ) : isFlagged ? (
          <span className="rate-radar-tag is-warn">
            <HomeIcon name="shieldExclamation" />
            {rev.flag_category === 'low_value_coin_spam'
              ? tHome('coinSpamBadge')
              : tHome('suspectedSeedingBadge')}
          </span>
        ) : (
          <span className="rate-radar-tag is-good">
            <HomeIcon name="checkCircleFill" />
            {confidencePct != null
              ? tHome('authenticConfidenceBadge', {
                  pct: formatPlainPercent(confidencePct, locale),
                })
              : tHome('authenticBadge')}
          </span>
        )}
      </div>

      {rev.comment?.trim() && (
        <p className="rate-review-body" lang={contentLang(rev.comment, locale)}>
          &ldquo;{rev.comment.trim()}&rdquo;
        </p>
      )}

      <div className="rate-review-foot">
        <HomeIcon name="starFill" className="shrink-0 text-ink-warning" />
        {rev.masterRouteHref ? (
          <IntentLink
            href={rev.masterRouteHref}
            data-slot="link"
            className="truncate rate-wrap-phone focus-visible:outline-offset-[-2px]!"
          >
            <ContentText text={reviewProductTitle} locale={locale} />
          </IntentLink>
        ) : (
          <span className="truncate rate-wrap-phone">
            <ContentText text={reviewProductTitle} locale={locale} />
          </span>
        )}
      </div>
    </article>
  );
}

export default async function Home({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);

  let masterProducts: MasterProduct[] = [];
  let gridProducts: MasterProduct[] = [];
  let popularHomeBattles: ReturnType<typeof buildHomePopularBattles> = [];
  let merchants: MerchantSummary[] = [];
  let dealRadar: CrossPlatformDealRadarResponse | null = null;
  let platformStats: RatePlatformStats = EMPTY_RATE_PLATFORM_STATS;

  // Run i18n bundles and all independent data reads concurrently, chaining
  // item grouping directly onto loadHomeMasterProducts() so it never waits
  // for merchants, stats, or Deal Radar to settle (DOS/Rate#4513).
  // Each section degrades on its own: one failed read (nothing is cached for
  // it) must not blank the sections that did load.
  const [
    [tRate, tHome, rawMessages],
    [productsRes, merchantsRes, statsRes, radarRes],
  ] = await Promise.all([
    Promise.all([
      getTranslations({ locale, namespace: 'rate' }),
      getTranslations({ locale, namespace: 'homePage' }),
      getMessages(),
    ]),
    Promise.allSettled([
      loadHomeMasterProducts().then(async (masterProducts) => ({
        masterProducts,
        ...(await resolveHomeGroupedCatalog(masterProducts)),
      })),
      getCachedMerchantsList(),
      getCachedRatePlatformStats(),
      typeof getCrossPlatformDealRadarWithStatus === 'function'
        ? getCrossPlatformDealRadarWithStatus({
            categorySlug: 'all',
            limit: 50,
          })
        : getCrossPlatformDealRadar({ categorySlug: 'all', limit: 50 }).then(
            (radar) => ({
              radar,
              categoryMapDegraded: false,
              itemLinksDegraded: false,
              degraded: false,
            })
          ),
    ]),
  ]);
  const allMessages = (rawMessages ?? {}) as Record<string, unknown>;
  if (productsRes.status === 'fulfilled') {
    masterProducts = productsRes.value.masterProducts;
    gridProducts = productsRes.value.gridProducts;
    popularHomeBattles = productsRes.value.popularHomeBattles;
  }
  if (merchantsRes.status === 'fulfilled') merchants = merchantsRes.value;
  if (statsRes.status === 'fulfilled') platformStats = statsRes.value;
  let runtimeFatalError: unknown = null;
  if (radarRes.status === 'fulfilled') {
    const radarDegraded = Boolean(
      radarRes.value?.degraded ||
      radarRes.value?.categoryMapDegraded ||
      radarRes.value?.itemLinksDegraded
    );
    if (radarDegraded && !isBuildOrUnconfiguredRateEnv()) {
      runtimeFatalError = new RateDataUnavailableError('homepage deal radar', {
        message: 'deal radar degraded during ISR revalidation',
      });
    } else {
      dealRadar = radarRes.value?.radar ?? null;
    }
  }
  for (const res of [productsRes, merchantsRes, statsRes, radarRes]) {
    if (res.status === 'rejected') {
      console.error(
        'Error fetching homepage data from Supabase rate schema:',
        res.reason
      );
      if (
        runtimeFatalError === null &&
        !isItemModelUnavailableError(res.reason) &&
        !isMissingSchemaTableError(res.reason) &&
        shouldRethrowRuntimeRateDataError(res.reason)
      ) {
        runtimeFatalError = res.reason;
      }
    }
  }
  if (runtimeFatalError !== null) {
    throw toRuntimeRateDataUnavailableError(
      'homepage ISR data',
      runtimeFatalError
    );
  }

  const radarIndex = buildHomeRadarIndex(dealRadar);

  const catSlugById = new Map<string, string>();
  for (const c of platformStats.categoriesWithCounts) {
    catSlugById.set(c.id, c.slug);
  }
  const quickCompareSlugs = buildHomeQuickCompareSlugs(
    gridProducts,
    catSlugById
  );
  const featuredGridProducts = selectHomeFeaturedProducts(
    gridProducts,
    8,
    catSlugById
  );
  // Desktop Row 1 renders 4 cards in `lg:grid-cols-4`; target the first
  // renderable thumbnail in 0..3 so fetchPriority="high" is never wasted on a
  // placeholder card (DOS/Rate#4065, #4274). ProductImage drops protocol-relative
  // `//...` URLs unless an http(s) or root-relative fallback candidate exists.
  const firstThumbCardIndex = featuredGridProducts
    .slice(0, 4)
    .findIndex((item) => {
      const thumb = productImageUrl(item);
      return (
        thumb !== null &&
        (!thumb.startsWith('//') ||
          imageCandidates(item.thumbnail, item.images).length > 0)
      );
    });
  const homePlaceIds = featuredGridProducts
    .filter(
      (item) =>
        item.entity_type === 'place' ||
        isPlaceCategorySlug(getMasterProductCategorySlug(item, catSlugById))
    )
    .map((item) => item.id);
  const homePlaceDetailsByMaster =
    homePlaceIds.length > 0
      ? await getCachedMasterPlaceDetailsBatch(homePlaceIds).catch((err) => {
          if (
            !isMissingSchemaTableError(err) &&
            shouldRethrowRuntimeRateDataError(err)
          ) {
            throw toRuntimeRateDataUnavailableError(
              'home place details batch',
              err
            );
          }
          return new Map();
        })
      : new Map();

  const populatedExtraCategories = platformStats.categoriesWithCounts
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);

  const visibleCategories = platformStats.categoriesWithCounts.filter((cat) =>
    isCategoryVisibleInDirectory(cat.slug, cat.productCount)
  );
  const featuredCategories = visibleCategories.slice(0, 8);

  const directoryBuckets = new Map<
    LeaderboardMacroGroupId,
    RatePlatformStats['categoriesWithCounts'][number][]
  >();
  for (const groupId of LEADERBOARD_MACRO_GROUP_ORDER) {
    directoryBuckets.set(groupId, []);
  }
  for (const cat of visibleCategories) {
    const groupId = isCanonicalCategorySlug(cat.slug)
      ? getCategoryMacroGroup(cat.slug)
      : 'realEstateLifestyle';
    directoryBuckets.get(groupId)!.push(cat);
  }
  const directoryGroups = LEADERBOARD_MACRO_GROUP_ORDER.map((groupId) => ({
    id: groupId,
    title: tRate(HOME_DIRECTORY_GROUP_NAV_KEY[groupId]),
    categories: directoryBuckets.get(groupId) ?? [],
  })).filter((group) => group.categories.length > 0);

  const renderCategoryCard = (
    cat: RatePlatformStats['categoriesWithCounts'][number]
  ) => {
    const known = isCanonicalCategorySlug(cat.slug);
    const catThumb = resolveCategoryRepresentativeThumbnail(
      cat.slug,
      cat.sampleThumbnail
    );
    const catSrcSet = catThumb ? deviceImageSrcSet(catThumb) : null;
    const reviewCount = sanitizeNonNegativeInt(cat.authenticReviewCount);
    const metaLabel =
      cat.productCount > 0
        ? reviewCount > 0
          ? tRate('home.catVerifiedMeta', {
              items: tRate('home.catModelCount', {
                count: cat.productCount,
              }),
              reviews: tRate('home.catReviewCount', {
                count: reviewCount,
              }),
            })
          : tRate('home.catModelCount', {
              count: cat.productCount,
            })
        : tRate('home.catExpanding');
    return (
      <IntentLink
        key={cat.id}
        href={cat.routeHref}
        data-slot="link"
        className="rate-card rate-card-interactive rate-category-card rate-home-photo-cat"
      >
        <span className="rate-home-photo-cat-media" aria-hidden="true">
          <ProductImage
            loading="lazy"
            decoding="async"
            width={64}
            height={64}
            src={catThumb}
            resizeWidth={128}
            srcSet={catSrcSet ?? undefined}
            sizes={catSrcSet ? '64px' : undefined}
            alt=""
            fallbackCategory={cat.slug}
            fallbackSize="fill"
          />
        </span>
        <div className="rate-home-photo-cat-body flex min-w-0 flex-1 flex-col gap-[4px]">
          <h3
            className="rate-category-card-title"
            lang={known ? undefined : contentLang(cat.name, locale)}
          >
            {known ? tRate(`nav.${cat.slug}`) : cat.name}
          </h3>
          <span
            className={`rate-home-photo-cat-meta${
              cat.productCount > 0 ? '' : ' is-empty'
            }`}
          >
            {metaLabel}
          </span>
        </div>
      </IntentLink>
    );
  };

  const siteLd = siteJsonLd(locale, tRate('seo.siteDescription'), [
    tRate('seo.knowsAbout1'),
    tRate('seo.knowsAbout2'),
    tRate('seo.knowsAbout3'),
    tRate('seo.knowsAbout4'),
    tRate('nav.smartphones'),
    tRate('nav.laptops'),
    tRate('nav.cosmetics'),
  ]);
  const homeSpeakable = buildSpeakableSpecification(['h1', '.hero-header p']);
  const homeWebPageNode = {
    '@type': 'WebPage',
    '@id': `${SITE_URL}/#webpage`,
    url: `${SITE_URL}/`,
    name: tRate('seo.siteTitle'),
    description: tRate('seo.siteDescription'),
    inLanguage: normalizeRateLocale(locale),
    isPartOf: { '@id': `${SITE_URL}/#website` },
    about: { '@id': `${SITE_URL}/#organization` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(homeSpeakable ? { speakable: homeSpeakable } : {}),
  };
  const homeLd = {
    ...siteLd,
    '@graph': [...siteLd['@graph'], homeWebPageNode],
  };

  return (
    <PageShell
      locale={locale}
      populatedCategorySlugs={populatedExtraCategories}
    >
      <JsonLd data={homeLd} />

      {/* Hero Section with Interactive Autocomplete & E-commerce Link Inspector (DESIGN.md v2.0 Dark Obsidian + DOS Crimson Glow) */}
      <div
        className="hero-header rate-surface-dark rate-ink-on-dark relative overflow-hidden border-b-[1px] border-solid border-[var(--rate-glass-border)]"
        style={{
          background:
            'radial-gradient(circle at 20% 20%, rgba(216, 48, 48, 0.16), transparent 45%), radial-gradient(circle at 80% 15%, rgba(99, 102, 241, 0.14), transparent 42%), linear-gradient(180deg, #0f1113 0%, #141821 100%)',
        }}
      >
        <div className="relative z-1 mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="relative mx-auto mb-[16px] max-w-[960px] py-[4px] text-center sm:mb-[20px]">
            <div className="mb-[10px] inline-flex items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary sm:mb-[12px] sm:py-[8px]">
              <HomeIcon name="shieldCheck" className="text-ink-success" />
              <span>{tRate('home.heroBadge')}</span>
            </div>
            <h1 className="mt-[0px]! mb-[10px]! text-[clamp(2rem,4.4vw,2.85rem)]! leading-[1.14]! font-bold! tracking-[-0.03em]! text-fg-primary! sm:mb-[12px]!">
              {tRate('home.heroTitlePrefix')}{' '}
              <span
                className="rate-hero-highlight rounded-[var(--rate-radius-btn)] border-[0px] border-solid px-[6px] py-[0px] leading-[1.45] text-crimson sm:border-[1px] sm:px-[12px] sm:py-[4px] sm:leading-[1.14]"
                style={{
                  background:
                    'linear-gradient(135deg, rgba(216, 48, 48, 0.22), rgba(225, 29, 72, 0.12))',
                  borderColor: 'rgba(216, 48, 48, 0.45)',
                }}
              >
                {tRate('home.heroTitleHighlight')}
              </span>{' '}
              {tRate('home.heroTitleSuffix')}
            </h1>
            <p className="mx-auto! mb-[0px]! max-w-[760px] text-[17px]! leading-[1.55]! text-fg-secondary! sm:text-[19px]! sm:leading-[1.6]!">
              {tRate('home.heroSubtitle')}
            </p>
          </div>

          <div className="mx-auto max-w-[960px]">
            <HomeHeroMessages messages={allMessages}>
              <LazyHeroSearchInspector
                initialProducts={compactHomeHeroProducts(
                  toHeroProductSuggestions(
                    // One suggestion per Item (#1155), capped to the 8 featured
                    // products already shown on the homepage so RSC does not
                    // ship 24 unshown rows on first paint (DOS/Rate#3742, #4274).
                    featuredGridProducts.map((item) => {
                      const placeSummary = homePlaceDetailsByMaster.get(
                        item.id
                      );
                      if (!placeSummary) return item;
                      const placePrice = resolveCardPricePair({
                        masterMinPrice: item.min_price,
                        masterMaxPrice: item.max_price,
                        placeSummary,
                      });
                      return {
                        ...item,
                        min_price: placePrice.minPrice,
                        price_unit: placeSummary.price_unit,
                      };
                    })
                  )
                )}
                initialMerchants={toHeroMerchantSuggestions(
                  merchants.slice(0, HERO_MERCHANT_PRELOAD)
                )}
                ssrFallback={<HeroSearchSsrFacade />}
              />
            </HomeHeroMessages>
          </div>

          {/* Live Platform Telemetry Strip */}
          <div className="mx-auto mt-[20px] max-w-[960px] pt-[4px]">
            <div className="grid grid-cols-2 gap-[12px] text-center sm:gap-[16px] md:grid-cols-4">
              <div className="rate-tabular flex h-full flex-col items-center justify-center gap-[4px] rounded-[14px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[12px] text-fg-primary sm:p-[14px]">
                <div className="inline-flex items-center gap-[6px] text-[22px] font-bold tracking-[-0.02em] text-ink-primary sm:text-[24px]">
                  <HomeSpriteIcon
                    name="boxSeam"
                    className="h-[18px] w-[18px] shrink-0 opacity-85"
                  />
                  <span>
                    {formatNumber(platformStats.masterProductsCount, locale)}
                  </span>
                </div>
                <div className="text-[13px] text-fg-secondary">
                  {tRate('home.statProducts')}
                </div>
              </div>
              <div className="rate-tabular flex h-full flex-col items-center justify-center gap-[4px] rounded-[14px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[12px] text-fg-primary sm:p-[14px]">
                <div className="inline-flex items-center gap-[6px] text-[22px] font-bold tracking-[-0.02em] text-ink-info sm:text-[24px]">
                  <HomeSpriteIcon
                    name="graphUpArrow"
                    className="h-[18px] w-[18px] shrink-0 opacity-85"
                  />
                  <span>
                    {formatNumber(platformStats.priceObservationsCount, locale)}
                  </span>
                </div>
                <div className="text-[13px] text-fg-secondary">
                  {tRate('home.statPricePoints')}
                </div>
              </div>
              <div className="rate-tabular flex h-full flex-col items-center justify-center gap-[4px] rounded-[14px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[12px] text-fg-primary sm:p-[14px]">
                <div className="inline-flex items-center gap-[6px] text-[22px] font-bold tracking-[-0.02em] text-ink-success sm:text-[24px]">
                  <HomeSpriteIcon
                    name="checkCircleFill"
                    className="h-[18px] w-[18px] shrink-0 opacity-85"
                  />
                  <span>
                    {formatNumber(platformStats.totalReviewsCount, locale)}
                  </span>
                </div>
                <div className="text-[13px] text-fg-secondary">
                  {tRate('home.statReviews')}
                </div>
              </div>
              <div className="rate-tabular flex h-full flex-col items-center justify-center gap-[4px] rounded-[14px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[12px] text-fg-primary sm:p-[14px]">
                <div className="inline-flex items-center gap-[6px] text-[22px] font-bold tracking-[-0.02em] text-fg-primary sm:text-[24px]">
                  <HomeSpriteIcon
                    name="shop"
                    className="h-[18px] w-[18px] shrink-0 text-fg-secondary opacity-85"
                  />
                  <span>
                    {formatNumber(platformStats.merchantsCount, locale)}
                  </span>
                </div>
                <div className="text-[13px] text-fg-secondary">
                  {tRate('home.statMerchants')}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Section 1: Live Categories from rate.categories */}
      <section className="rate-home-categories py-[48px]!" id="mains">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="rate-section-head">
            <div>
              <span className="rate-eyebrow mb-[8px]">
                {tRate('home.catBadge')}
              </span>
              <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
                {tRate('home.catTitlePrefix')}{' '}
                <span className="text-ink-primary">
                  {tRate('home.catTitleHighlight')}
                </span>
              </h2>
              <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                {tRate('home.catSubtitle')}
              </p>
            </div>
            <div className="rate-section-links">
              <IntentLink href="/inspect" data-slot="link">
                <HomeIcon name="shieldCheck" />
                {tRate('nav.inspect')}
              </IntentLink>
              <IntentLink href="/merchants" data-slot="link">
                <HomeIcon name="shop" />
                {tRate('nav.merchants')}
              </IntentLink>
              {visibleCategories.length > 0 && (
                <IntentLink href="/categories" data-slot="link">
                  {tRate('nav.viewAllCategoriesCount', {
                    count: visibleCategories.length,
                  })}
                  <HomeIcon name="arrowRight" />
                </IntentLink>
              )}
            </div>
          </div>

          <div className="rate-category-grid">
            {featuredCategories.map(renderCategoryCard)}
          </div>
        </div>
      </section>

      {/* Section 2: Featured Master Products from rate.master_products */}
      {masterProducts.length > 0 && (
        <section className="border-t-[1px] border-b-[1px] border-solid border-border-subtle bg-surface py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="rate-section-head">
              <div>
                <span className="rate-eyebrow mb-[8px]">
                  {tRate('home.featuredBadge')}
                </span>
                <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
                  {tRate('home.featuredTitlePrefix')}{' '}
                  <span className="text-ink-primary">
                    {tRate('home.featuredTitleHighlight')}
                  </span>
                </h2>
                <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                  {tRate('home.featuredSubtitle')}
                </p>
              </div>
              <div className="rate-section-links">
                {quickCompareSlugs.length >= 2 && (
                  <IntentLink
                    href={`/compare?cat=smartphones&slugs=${quickCompareSlugs.join(',')}`}
                    data-slot="link"
                  >
                    <HomeIcon name="arrowLeftRight" />
                    {tRate('home.compareSpecsBtn', {
                      count: quickCompareSlugs.length,
                    })}
                  </IntentLink>
                )}
                <IntentLink href="/smartphones" data-slot="link">
                  {tRate('home.viewAllCatalog')} (
                  {formatNumber(platformStats.masterProductsCount, locale)})
                  <HomeIcon name="arrowRight" />
                </IntentLink>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-4">
              {featuredGridProducts.length > 0 &&
                featuredGridProducts.map((storedItem, cardIndex) => {
                  // An earbud card carries no RAM, storage or screen chip
                  // (DOS/Rate#1142).
                  const item = applyCategorySpecTemplate(
                    getMasterProductCategorySlug(storedItem, catSlugById),
                    storedItem
                  );
                  const homeCatSlug = getMasterProductCategorySlug(
                    item,
                    catSlugById
                  );
                  const displayName = formatProductDisplayTitle(item, locale, {
                    categorySlug: homeCatSlug,
                  });
                  const thumb = productImageUrl(item);
                  const productHref = getMasterProductHref(
                    { ...item, slug: catalogRowSlug(item) },
                    catSlugById
                  );
                  const rawUser = resolveCompareEffectiveUserRating(item);
                  const expertScore = resolveCompareExpertRating10(item);

                  const homePlaceSummary =
                    homePlaceDetailsByMaster.get(item.id) ?? null;
                  const homePlaceLoc = homePlaceSummary
                    ? formatPlaceLocationBadge(
                        homePlaceSummary.district_code,
                        homePlaceSummary.province_code,
                        locale
                      )
                    : null;
                  const cardPricing = resolveCardPricePair({
                    masterMinPrice: item.min_price,
                    masterMaxPrice: item.max_price,
                    placeSummary: homePlaceSummary,
                  });
                  const cardSaleState = cardPricing.fromPlace
                    ? saleStateOfMaster({
                        min_price:
                          cardPricing.minPrice > 0
                            ? cardPricing.minPrice
                            : cardPricing.maxPrice,
                        metadata: item.metadata,
                        specifications: item.specifications,
                      })
                    : saleStateOfMaster(item);

                  const isLogoThumb = isOfficialLogoUrl(item.metadata, thumb);
                  const logoUrlForCard = officialLogoUrl(item.metadata);
                  const homeImageFallbacks = imageCandidates(
                    item.thumbnail,
                    item.images
                  ).filter((url) => url !== thumb);

                  return (
                    <div key={item.id}>
                      <ProductCard
                        slug={item.slug}
                        href={productHref}
                        sizeChips={itemSizeChips(
                          storedItem,
                          productHref,
                          formatStorageLabel
                        )}
                        hasMultipleVariantPrices={hasDistinctVariantPrices(
                          storedItem
                        )}
                        categoryPath={
                          productHref.replace(`/${catalogRowSlug(item)}`, '') ||
                          '/smartphones'
                        }
                        name={displayName}
                        brand={item.brand}
                        thumbnail={thumb ?? null}
                        {...(isLogoThumb ? { isLogoThumbnail: true } : {})}
                        {...(logoUrlForCard
                          ? { officialLogoUrl: logoUrlForCard }
                          : {})}
                        imageFallbacks={homeImageFallbacks}
                        imageLoading={
                          cardIndex === firstThumbCardIndex ||
                          (cardIndex < 4 && deviceImageSrcSet(thumb) !== null)
                            ? 'eager'
                            : undefined
                        }
                        fetchPriority={
                          cardIndex === firstThumbCardIndex ? 'high' : undefined
                        }
                        tags={[
                          ...(homePlaceSummary?.price_tier
                            ? [homePlaceSummary.price_tier]
                            : []),
                          ...(homePlaceSummary?.cuisine
                            ? [homePlaceSummary.cuisine]
                            : []),
                          ...(homePlaceLoc ? [homePlaceLoc] : []),
                          item.ram_gb ? `${item.ram_gb}GB RAM` : '',
                          item.storage_gb ? `${item.storage_gb}GB` : '',
                        ].filter(Boolean)}
                        description={item.description}
                        userScore={rawUser > 0 ? rawUser : null}
                        reviewCount={resolveEffectiveReviewCount(item)}
                        expertScore={expertScore}
                        expertReviewCount={readExpertReviewCount(item)}
                        isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                          item
                        )}
                        radarSignal={getRadarSignal(radarIndex, item.slug)}
                        minPrice={cardPricing.minPrice}
                        maxPrice={cardPricing.maxPrice}
                        currency={resolveListingPriceCurrency({
                          categorySlug: getMasterProductCategorySlug(
                            item,
                            catSlugById
                          ),
                          metadata: item.metadata,
                        })}
                        priceUnit={homePlaceSummary?.price_unit ?? null}
                        merchantCount={item.merchant_count || 0}
                        saleState={cardSaleState}
                        entityType={item.entity_type}
                      />
                    </div>
                  );
                })}
            </div>

            {/* Section 2.5: Popular 1v1 Head-to-Head Flagship Showdowns (#58) */}
            {popularHomeBattles.length > 0 && (
              <div className="rate-scoreboard-dark rate-surface-dark rate-battles mt-[48px]">
                <div className="rate-section-head">
                  <div>
                    <span className="rate-eyebrow mb-[8px]">
                      {tHome('popularBattlesBadge')}
                    </span>
                    <h3 className="rate-battles-title mt-[0px]! mb-[0px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {tHome('popularBattlesTitle')}
                    </h3>
                  </div>
                  <div className="rate-section-links">
                    <IntentLink href="/leaderboard" data-slot="link">
                      <HomeIcon name="trophy" />
                      {tHome('leaderboard5CatsBtn')}
                    </IntentLink>
                    <IntentLink href="/compare" data-slot="link">
                      <HomeIcon name="arrowLeftRight" />
                      {tHome('compare10GroupsBtn')}
                    </IntentLink>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
                  {popularHomeBattles.map((battle) => {
                    const renderSide = (side: (typeof battle)['productA']) => {
                      const sideSrcSet = side.thumbnail
                        ? deviceImageSrcSet(side.thumbnail)
                        : null;
                      return (
                        <div className="rate-battle-side flex min-w-0 flex-col items-center gap-[8px] text-center">
                          <span
                            className="rate-battle-thumb inline-flex items-center justify-center rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated"
                            aria-hidden="true"
                          >
                            <ProductImage
                              loading="lazy"
                              decoding="async"
                              width={48}
                              height={48}
                              src={side.thumbnail || null}
                              resizeWidth={96}
                              srcSet={sideSrcSet ?? undefined}
                              sizes={sideSrcSet ? '48px' : undefined}
                              alt=""
                              fallbackCategory={side.categorySlug}
                              fallbackSize="fill"
                            />
                          </span>
                          <div className="rate-battle-name">{side.name}</div>
                          <div className="rate-battle-score">
                            <StarRating
                              value={side.userScore5}
                              digits={1}
                              size="sm"
                            />
                          </div>
                        </div>
                      );
                    };
                    return (
                      <div key={battle.versusSlug}>
                        <IntentLink
                          href={battle.versusHref}
                          data-slot="link"
                          className="rate-battle-card"
                        >
                          <div className="rate-battle-meta">
                            <span>
                              #{battle.productA.rank} vs #{battle.productB.rank}
                            </span>
                            <span>
                              {battle.scoreDelta5 > 0.05
                                ? tHome('scoreDeltaLabel', {
                                    delta: formatStarsText(
                                      battle.scoreDelta5,
                                      locale
                                    ),
                                  })
                                : tHome('scoreTieLabel')}
                            </span>
                          </div>

                          <div className="rate-battle-sides">
                            {renderSide(battle.productA)}
                            <span className="rate-battle-vs" aria-hidden="true">
                              VS
                            </span>
                            {renderSide(battle.productB)}
                          </div>

                          <span className="rate-battle-cta">
                            {tHome('view1v1ScoreBtn')}
                            <HomeIcon name="arrowRight" />
                          </span>
                        </IntentLink>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Section 2.6: Live Cross-Platform Deal & Fake-Sale Trap Radar (#87) */}
            {dealRadar && (
              <HomeDealRadarBlock
                dealRadar={dealRadar}
                locale={locale}
                tHome={(key, values) => tHome(key, values)}
              />
            )}
          </div>
        </section>
      )}

      {/* Section 3: Merchant Trust Directory Preview (Dual Risk Score) */}
      <section className="rate-home-merchants-section bg-elevated py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="rate-section-head">
            <div>
              <span className="rate-eyebrow mb-[8px]">
                {tRate('home.merchantBadge')}
              </span>
              <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
                {tRate('home.merchantTitlePrefix')}{' '}
                <span className="text-ink-primary">
                  {tRate('home.merchantTitleHighlight')}
                </span>
              </h2>
              <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                {tRate('home.merchantSubtitle')}
              </p>
            </div>
            <div className="rate-section-links">
              <IntentLink href="/merchants" data-slot="link">
                {tRate('home.viewAllMerchants')} (
                {formatNumber(platformStats.merchantsCount, locale)})
                <HomeIcon name="arrowRight" />
              </IntentLink>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-2">
            {merchants.slice(0, HOME_MERCHANT_PREVIEW_COUNT).map((merchant) => (
              <div key={merchant.id}>
                <HomeMerchantCard
                  merchant={merchant}
                  locale={locale}
                  tHome={(key, values) => tHome(key, values)}
                  viewAuditLabel={tRate('home.viewMerchantAuditBtn')}
                  viewAuditAriaLabel={tRate('home.viewMerchantAuditAria', {
                    name: merchant.name,
                  })}
                />
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Section 4: Real Buyer Reviews Audited by AI (Replaces fake ClientOne) */}
      {platformStats.recentReviewsSample.length > 0 && (
        <section className="rate-home-reviews-section bg-surface py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="rate-section-head">
              <div>
                <span className="rate-eyebrow mb-[8px]">
                  {tRate('home.reviewsBadge')}
                </span>
                <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
                  {tRate('home.reviewsTitlePrefix')}{' '}
                  <span className="text-ink-primary">
                    {tRate('home.reviewsTitleHighlight')}
                  </span>
                </h2>
                <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                  {tRate('home.reviewsSubtitle')}
                </p>
              </div>
              <div className="rate-review-stats">
                <span className="rate-radar-tag is-good">
                  <HomeIcon name="checkCircleFill" />
                  {tHome('authenticReviewsStatBadge', {
                    count: platformStats.authenticReviewsCount,
                    pct: formatPlainPercent(
                      platformStats.authenticRatioPct,
                      locale
                    ),
                  })}
                </span>
                {platformStats.filteredSeedingCount > 0 && (
                  <span className="rate-radar-tag is-warn">
                    <HomeIcon name="shieldExclamation" />
                    {tHome('filteredSeedingStatBadge', {
                      count: platformStats.filteredSeedingCount,
                    })}
                  </span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-[24px] md:grid-cols-2 lg:grid-cols-3">
              {platformStats.recentReviewsSample.map((rev) => (
                <div key={rev.id}>
                  <HomeReviewCard
                    rev={rev}
                    locale={locale}
                    tHome={(key, values) => tHome(key, values)}
                  />
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Section 5: Core Platform Capabilities (Replaces fake BlogOne) */}
      <section className="rate-home-capabilities-section border-t-[1px] border-solid border-border-subtle bg-elevated py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mx-auto mb-[24px] max-w-[960px] text-center">
            <span className="rate-eyebrow mb-[8px]">
              {tRate('home.whyBadge')}
            </span>
            <h2 className="mt-[0px]! mb-[8px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
              {tRate('home.whyTitlePrefix')}{' '}
              <span className="text-ink-primary">
                {tRate('home.whyTitleHighlight')}
              </span>
              ?
            </h2>
            <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
              {tRate('home.whySubtitle')}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-[24px] md:grid-cols-2 lg:grid-cols-3">
            {(
              [
                { n: 1, href: '/compare', icon: 'cpu' },
                { n: 2, href: '/smartphones', icon: 'graphUpArrow' },
                { n: 3, href: '/merchants', icon: 'shieldCheck' },
              ] as const
            ).map(({ n, href, icon }) => (
              <div key={n}>
                <IntentLink
                  href={href}
                  data-slot="link"
                  className="rate-card rate-card-interactive rate-category-card"
                >
                  <div className="rate-category-card-top">
                    <div className="rate-category-card-head">
                      <span
                        className="rate-category-card-icon"
                        aria-hidden="true"
                      >
                        <HomeIcon name={icon} />
                      </span>
                      <h3 className="rate-category-card-title">
                        {tHome(`whyCard${n}Title`)}
                      </h3>
                    </div>
                  </div>
                  <p className="rate-category-card-desc">
                    {tHome(`whyCard${n}Desc`)}
                  </p>
                  <span className="rate-category-card-cta">
                    {tHome(`whyCard${n}Link`)}
                    <HomeIcon name="arrowRight" />
                  </span>
                </IntentLink>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Section 6: Grouped Full Category Directory for all active published categories (DOS/Rate#4163) */}
      {directoryGroups.length > 0 && (
        <section
          id="home-category-directory"
          data-testid="home-category-directory"
          className="rate-home-directory rate-cv-auto border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]!"
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="rate-section-head">
              <div>
                <span className="rate-eyebrow mb-[8px]">
                  {tRate('home.dirBadge')}
                </span>
                <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-tight! font-semibold! text-fg-primary!">
                  {tRate('home.dirTitlePrefix')}{' '}
                  <span className="text-ink-primary">
                    {tRate('home.dirTitleHighlight', {
                      count: visibleCategories.length,
                    })}
                  </span>
                </h2>
                <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                  {tRate('home.dirSubtitle')}
                </p>
              </div>
              <div className="rate-section-links">
                <IntentLink href="/categories" data-slot="link">
                  {tRate('nav.viewAllCategoriesCount', {
                    count: visibleCategories.length,
                  })}
                  <HomeIcon name="arrowRight" />
                </IntentLink>
              </div>
            </div>

            <div className="rate-home-directory-grid grid grid-cols-1 gap-[20px] md:grid-cols-2 lg:grid-cols-3">
              {directoryGroups.map((group) => (
                <div
                  key={group.id}
                  className="flex flex-col gap-[10px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-elevated p-[18px]"
                >
                  <h3 className="m-[0px]! border-b-[1px] border-solid border-border-subtle pb-[8px] text-[12px]! font-bold! tracking-[0.05em] uppercase text-fg-secondary!">
                    {group.title}
                  </h3>
                  <ul className="m-[0px]! flex list-none! flex-col gap-[2px] p-[0px]!">
                    {group.categories.map((cat) => (
                      <li key={cat.id}>
                        <IntentLink
                          href={cat.routeHref}
                          data-slot="link"
                          className="rate-home-directory-link -mx-[8px] flex min-h-[44px] items-center justify-between gap-[8px] rounded-[8px] px-[8px] py-[3px] text-[14px] font-medium text-fg-primary no-underline hover:bg-surface hover:text-ink-primary focus-visible:bg-surface focus-visible:text-ink-primary sm:min-h-[32px]"
                        >
                          <span
                            className="min-w-0"
                            lang={
                              isCanonicalCategorySlug(cat.slug)
                                ? undefined
                                : contentLang(cat.name, locale)
                            }
                          >
                            {isCanonicalCategorySlug(cat.slug)
                              ? tRate(`nav.${cat.slug}`)
                              : cat.name}
                          </span>
                          {cat.productCount > 0 && (
                            <span className="rate-tabular shrink-0 text-[12px] font-semibold text-fg-secondary">
                              {formatNumber(cat.productCount, locale)}
                            </span>
                          )}
                        </IntentLink>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      <CompareTrayBar />
    </PageShell>
  );
}
