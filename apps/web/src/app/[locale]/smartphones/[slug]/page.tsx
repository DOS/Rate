import type { Metadata } from 'next';
import { ViewTransition, type CSSProperties } from 'react';
import {
  PRODUCT_MEDIA_VT_SHARE_CLASS,
  buildProductMediaViewTransitionName,
} from '@/lib/view-transition';
import { resolveEntityMetaDescription } from '@/lib/entity-meta-description';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import { IntentLink } from '@/components/elementary/IntentLink';
import InfoTip from '@/components/elementary/InfoTip';
import { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import {
  buildOfferStoreBrandMap,
  resolveOfferMerchantDisplay,
} from '@/lib/store-brands';
import { notFound, permanentRedirect } from 'next/navigation';
import {
  getCachedCategorySlugById,
  resolveItemRoute,
} from '@/server/rate/item-route';
import {
  itemSizePanelBytes,
  loadItemPageContext,
  pickRenderedSize,
  type ItemPageVariant,
} from '@/server/rate/item-page';
import { resolveVariantLabelKind } from '@/lib/item-directory';
import {
  buildItemProductGroupNode,
  buildPeerCompareLink,
  buildPeerItemSlugMap,
  isPeerItemGroupingDegraded,
  itemVariantLabel,
  freshItemFromStats,
  resolveCanonicalPeerSlug,
  resolvePeerVersusHref,
  withoutCurrentItemPeers,
} from '@/lib/item-page';
import { localizeColorNames } from '@/lib/color-names';
import type { ItemSizePanelKind } from '@/components/product/item/ItemLazySizePanel';
import {
  LazyChainBranchesSection as ChainBranchesSection,
  LazyItemLazySizePanel as ItemLazySizePanel,
  LazyItemVariantPanels as ItemVariantPanels,
  LazyItemVariantPicker as ItemVariantPicker,
  LazyPlaceGooglePhotos as PlaceGooglePhotos,
  LazyPlacePhotoGallerySection as PlacePhotoGallerySection,
  LazyPriceHistorySection as PriceHistorySection,
  LazyProductOffersExplorer as ProductOffersExplorer,
  LazyProductValueCalculator,
  LazyReverseRelatedItemsSection as ReverseRelatedItemsSection,
} from '@/components/product/LazyProductSectionLoaders';
import {
  LazyProductShareAuditButton as ProductShareAuditButton,
  LazyProductSpecsExportToolbar as ProductSpecsExportToolbar,
} from '@/components/product/LazyProductExportActions';
import LazyBuyOrWaitCard from '@/components/product/LazyBuyOrWaitCard';
import {
  LAZY_ITEM_SIZES_ABOVE,
  shouldLazyLoadSizes,
} from '@/lib/item-size-panel';
import {
  getCachedChainBranches,
  getCachedMasterProductBySlug,
  getCachedMasterProductExpertCitations,
  getCachedItemRelations,
  getCachedPublishedMasterProductCategory,
  getCachedMasterProductOffers,
  getCachedMasterProductPoints,
  getCachedMasterProductPriceHistory,
  getCachedMasterPlaceDetail,
  getCachedPlaceBranchSiblings,
  getCachedMasterProductReviewsPage,
  getCachedMasterProductReviewStarCounts,
  getCachedMasterProductReviewSummary,
  getCachedMasterProductSiblings,
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
  groupCatalogRowsByItemWithStatus,
  computeProductRadarSignal,
} from '@/server/rate';
import {
  EMPTY_PLACE_PHOTOS_SUMMARY,
  ItemModelUnavailableError,
  RateDataUnavailableError,
  computeBayesianRatingSummary,
  getPlacePhotosSummary,
  getPlacePhotosSummaryResult,
} from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { imageCandidates } from '@/lib/image-placeholder';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import { loadPlacePhotoBridge } from '@/server/rate/place-photo-bridge-loader';
import ProductImage from '@/components/elementary/ProductImage';
import ProductHeroGallery from '@/components/product/ProductHeroGallery';
import {
  hasOfficialLogoImage,
  officialLogoUrl,
} from '@/lib/place-photo-bridge';
import { collectProductGalleryImages } from '@/lib/product-gallery';
import { formatBankTypeLabel } from '@/lib/bank-type-format';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
} from '@/lib/service-provider-type-format';
import {
  MAX_VALID_VND_PRICE,
  normalizeCompareFiveStarRating,
  resolveCompareEffectiveUserRating,
  resolveMarketplaceAverageRating5,
  resolveStoredRatingScore,
  resolveCompareExpertRating5,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';
import {
  buildKeySpecLine,
  peerPriceDelta,
  rankRelatedCompetitors,
} from '@/lib/product-competitors';
import { isFilteredOutReview } from '@/lib/review-display';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';
import {
  HomeCategoryIcon,
  HomeIcon,
  HomeSpriteIcon,
} from '@/components/home/HomeIcon';
import RadarBadge from '@/components/radar/RadarBadge';
import { getRadarSignal, type RadarIndex } from '@/lib/deal-radar';
import { startRenderTiming } from '@/lib/render-timing';
import {
  bayesianTierKey,
  resolveDisplayVariantName,
} from '@/lib/product-detail-copy';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  PriceStrip,
  PriceStripActions,
  PriceStripHeader,
  PriceStripLabel,
  PriceStripRange,
  PriceStripRow,
  PriceStripValue,
} from '@/components/ui/card';
import ProductDetailJumpBar, {
  type ProductDetailJumpItem,
} from '@/components/product/ProductDetailJumpBar';
import MobileQuickDock from '@/components/product/MobileQuickDock';
import {
  absoluteUrl,
  buildChainBranchesItemListJsonLd,
  buildExpertAggregateRatingJsonLd,
  buildExpertReviewJsonLdNodes,
  buildOgTruthCardImage,
  buildProductDetailJsonLd,
  buildProductNotesItemList,
  buildVerifiedReviewJsonLdNodes,
  cleanJsonLdText,
  computeOfferPriceValidUntil,
  productJsonLdImagesOrCard,
  resolveProductJsonLdIdentifiers,
  defaultOpenGraph,
  defaultTwitterCard,
  fitTitle,
  fitDescription,
  isPhysicalProductCategory,
  resolveEntityMetadataTitles,
  sanitizeJsonLdOffers,
} from '@/lib/seo';
import { selectProductPoints } from '@/lib/product-points-display';
import { LazyJReviewsSection as JReviewsSection } from '@/components/reviews/LazyJReviewsSection';
import JReviewsSsrFacade from '@/components/reviews/JReviewsSsrFacade';
import SocialSignalsCard from '@/components/reviews/SocialSignalsCard';
import {
  fetchProductSocialSummary,
  fetchProductSocialSummaryResult,
} from '@/lib/rate-api';
import PhoneCollapsible from '@/components/product/PhoneCollapsible';
import ProductOriginRegulatorySection from '@/components/product/ProductOriginRegulatorySection';
import ProductVariantLinks from '@/components/product/ProductVariantLinks';
import {
  EMPTY_PRODUCT_ORIGIN_PROFILE,
  getProductOriginProfile,
  getProductOriginProfileResult,
  hasStructuredDisplayOrigin,
  resolveCanonicalDisplayOrigin,
} from '@/lib/product-origin-profile';
import {
  buildProductVariantLinks,
  siblingsInCategory,
} from '@/lib/product-variant-links';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import ItemViewBeacon from '@/components/product/ItemViewBeacon';
import PriceWatchButton from '@/components/watchlist/PriceWatchButton';
import {
  BANK_SAVINGS_CATEGORY_SLUG,
  pickSavingsReferenceRow,
  savingsItemName,
  savingsTermMonths,
  withSavingsTerm,
} from '@/lib/savings-term';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../../components/page-shell';
import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';

import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  getSpecUiDictionary,
  specGroupHeading,
  specSectionBadge,
} from '@/lib/spec-localizer';
import { contentLang } from '@/lib/content-lang';
import ContentText from '@/components/elementary/ContentText';
import { buildProductSpecGroups } from '@/lib/product-spec-rows';
import {
  buildCustomFieldDisplayRows,
  buildCustomFieldExportRows,
  customFieldsGroupHeading,
  customFieldsSectionEyebrow,
} from '@/lib/custom-fields-display';
import {
  listingCountForSaleState,
  masterSaleState,
  saleStateLabelKey,
} from '@/lib/sale-state';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import {
  deviceImageCredit,
  deviceImageSizesForHeight,
  deviceImageSrcSet,
} from '@/lib/device-images';
import {
  buildPlacePhotoImageJsonLd,
  resolvePlacePhotoAttribution,
} from '@/lib/place-photo-attribution';
import PlaceDetailsSection, {
  type PlaceAmenityItem,
} from '@/components/product/PlaceDetailsSection';
import specStyles from '@/components/product/SpecsSection.module.css';
import RelatedItemsFields from '@/components/item/RelatedItemsFields';
import { EMPTY_CHAIN_BRANCHES_PAYLOAD } from '@/lib/chain-branches';
import { EMPTY_ITEM_RELATIONS } from '@/lib/item-relations';
import {
  applyItemRelationsToStructuredDataNode,
  buildItemRelationStructuredDataLinks,
  buildOrganizationStructuredData,
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  PLACE_TITLE_MAX_LENGTH,
  extractPlaceDisplayFacts,
  formatPlaceBrandLabel,
  formatPlaceReferencePriceRange,
  sanitizePlaceCoordinates,
  sanitizePlacePhone,
  sanitizePlaceWebsiteUrl,
  serializeSafeJsonLd,
} from '@/lib/place-details';
import { localizeVietnamCityNames } from '@/lib/vietnam-city-names';
import { pickEffectivePriceCandidates } from '@/lib/effective-price';
import ProductDetailClientMessages from '@/components/product/ProductDetailClientMessages';
import {
  compactByOfferForOffersExplorer,
  compactOffersForOffersExplorer,
  compactOffersForPriceHistory,
  compactPriceHistoryForClient,
  compactProductPointsForClient,
  compactRadarSignalForClient,
  compactReviewsForClient,
  compactSpecsForExport,
} from '@/components/product/compact-client-props';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  getRatingCriteria,
  hasRatingCriteria,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
} from '@repo/shared-data/rules';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferNonNew,
  productMarketStats,
} from '@/lib/product-market-stats';
import {
  firstImageUrl,
  foreignCategoryProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  isWaveE3CategorySlug,
  resolveListingPriceCurrency,
  usableImageUrls,
  productImageUrl,
  storeImageSrcSet,
} from '@/lib/rate-domain-core';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
  hasListingUnitSuffix,
} from '@/lib/locale-format';
import { localizeVariantLabel } from '@/lib/variant-label-locale';
import { displayedScore5, expertScore10ToStars5 } from '@/lib/rating-display';
import {
  extractStoredCommunityCriteria5,
  filterExpertCriteriaScoresForOrigin,
  filterExternalExpertCitations,
  mergeExpertScoreOrigins,
  readExpertScoreOrigin,
  resolveExpertScoreOrigin,
} from '@/lib/expert-citations';
import { catalogRowSlug } from '@/lib/item-directory';
import { isParseableVersusPair } from '@/lib/item-compare';
import StarRating from '@/components/elementary/StarRating';

// Cached after the first request, refreshed every 30 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 1800;

// The `sizes` of a store CDN hero image, whose aspect is not known: the hero
// column's width (col-lg-5, the full row below lg), so a landscape photo keeps
// the width it had without a srcSet. A square one is capped at 350 px tall
// (190 px on phones) and gets a little more than it shows (DOS/Rate#1417).
const STORE_HERO_SIZES =
  '(max-width: 767.98px) calc(100vw - 56px), (max-width: 991.98px) 690px, (max-width: 1199.98px) 360px, (max-width: 1399.98px) 430px, 480px';

// Nothing is prerendered at build; each slug renders on its first request.
export function generateStaticParams(): { slug: string }[] {
  return [];
}

export type PageParams = Promise<{ locale: string; slug: string }>;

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

function handlePdpOptionalReadError<T>(
  label: string,
  error: unknown,
  fallback: T
): T {
  if (
    !isItemModelUnavailableError(error) &&
    !isMissingSchemaTableError(error) &&
    shouldRethrowRuntimeRateDataError(error)
  ) {
    throw toRuntimeRateDataUnavailableError(label, error);
  }
  return fallback;
}

/**
 * Master-product route: the product's own URL when it was asked for under
 * another category's path, else null (DOS/Rate#1366; the Item route has its
 * own check, #1281). When the category map cannot be read during build or
 * unconfigured runs the page renders as asked rather than guess a category;
 * transient runtime DB outages fail closed so ISR keeps the healthy cache.
 */
async function foreignCategoryHref(
  product: Parameters<typeof foreignCategoryProductHref>[0],
  categoryBasePath: string
): Promise<string | null> {
  let categorySlugById: ReadonlyMap<string, string>;
  try {
    categorySlugById = await getCachedCategorySlugById();
  } catch (err) {
    return handlePdpOptionalReadError('product category slug map', err, null);
  }
  return foreignCategoryProductHref(
    product,
    categoryBasePath,
    categorySlugById
  );
}

function isSavingsPath(categoryBasePath: string): boolean {
  return categoryBasePath === `/${BANK_SAVINGS_CATEGORY_SLUG}`;
}

/**
 * The term a savings page renders, picked on fresh rates like the rate itself
 * (`freshItemFromStats`), so its name, title and rate are of one term.
 */
function savingsSizeSlug(
  variants: readonly ItemPageVariant[],
  categoryBasePath: string
): string | null {
  if (!isSavingsPath(categoryBasePath)) return null;
  return (
    pickSavingsReferenceRow(
      variants,
      (v) => freshMarketStats(productMarketStats(v.product), v.offers).minPrice,
      (v) => savingsTermMonths(v.product)
    )?.variant.slug ?? null
  );
}

/**
 * The `productDetail` copy, with the `savingsDetail` wording on savings pages:
 * a deposit has an interest rate, not a price to drop (DOS/Rate#7223).
 */
async function getDetailTranslations(locale: string, categoryBasePath: string) {
  const t = await getTranslations({ locale, namespace: 'productDetail' });
  if (!isSavingsPath(categoryBasePath)) return t;
  const savings = (await getTranslations({
    locale,
    namespace: 'savingsDetail',
  })) as unknown as typeof t;
  const pick = (key: Parameters<typeof t>[0]) =>
    savings.has(key) ? savings : t;
  return Object.assign(
    ((key, ...args) => pick(key)(key, ...args)) as typeof t,
    {
      rich: ((key, ...args) => pick(key).rich(key, ...args)) as typeof t.rich,
      markup: ((key, ...args) =>
        pick(key).markup(key, ...args)) as typeof t.markup,
      raw: ((key) => pick(key).raw(key)) as typeof t.raw,
      has: t.has,
    }
  );
}

export async function generateCategoryProductMetadata(
  params: PageParams,
  categoryBasePath = '/smartphones'
): Promise<Metadata> {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  // RATE_ITEM_MODEL on: an Item URL describes its selected variant and is
  // canonical (Q1, DOS/Rate#1153). Off: null, the page as before.
  const [t, itemRoute] = await Promise.all([
    getDetailTranslations(lang, categoryBasePath),
    resolveItemRoute({ slug, categoryBasePath }),
  ]);
  // A URL the page 308s away (an old variant URL, an Item under another
  // category) is never its own canonical: it points where the page goes.
  if (itemRoute?.kind === 'redirect') {
    return {
      alternates: { canonical: `https://rate.vn${itemRoute.to.split('?')[0]}` },
    };
  }
  // The sizes the page itself shows, so the title quotes the same "from".
  const itemPage =
    itemRoute?.kind === 'render' && itemRoute.variants.length > 1
      ? await loadItemPageContext(itemRoute.item, itemRoute.variants)
      : null;
  const renderedSize =
    itemPage && itemRoute?.kind === 'render'
      ? pickRenderedSize(
          itemPage.variants,
          savingsSizeSlug(itemPage.variants, categoryBasePath) ??
            itemRoute.variantSlug
        )
      : null;
  const product =
    itemRoute?.kind === 'not_found'
      ? null
      : await getCachedMasterProductBySlug(
          renderedSize?.variant.slug ??
            (itemRoute?.kind === 'render' ? itemRoute.variantSlug : slug)
        );
  if (!product) {
    return {
      title: t('notFoundTitle'),
      robots: { index: false, follow: false },
    };
  }
  // A product under another category's path 308s to its own; that URL is
  // the canonical (DOS/Rate#1366).
  const ownHref = itemRoute
    ? null
    : await foreignCategoryHref(product, categoryBasePath);
  if (ownHref) {
    return { alternates: { canonical: `https://rate.vn${ownHref}` } };
  }
  // The stored stats, like every other page shows (DOS/Rate#1141). An Item
  // URL is the Item: its name and the "from" price over its sizes (#1154).
  const itemMeta = itemRoute?.kind === 'render' ? itemRoute.item : null;
  const isItemGroup = (itemPage?.variants.length ?? 0) > 1;
  const metaCategorySlug = categoryBasePath.replace(/^\/+/, '');
  const metaIsOrganization =
    product.entity_type === 'organization' ||
    isOrganizationCategorySlug(metaCategorySlug);
  // The "from" price and seller count the page itself shows (DOS/Rate#2531,
  // #2599): an Item with several sizes has its offers loaded already; a single
  // retail product reads them from the 180 s cache the page shares. A failed
  // read keeps the stored stats rather than losing the whole metadata.
  const marketStats =
    itemPage && isItemGroup
      ? freshItemFromStats(itemPage.variants)
      : product.entity_type === 'place' || metaIsOrganization
        ? productMarketStats(product)
        : freshMarketStats(
            productMarketStats(product),
            await getCachedMasterProductOffers(product.id).catch((err) =>
              handlePdpOptionalReadError('product metadata offers', err, [])
            )
          );
  const metaPlaceDetail =
    product.entity_type === 'place'
      ? await getCachedMasterPlaceDetail(product.id).catch((err) =>
          handlePdpOptionalReadError('product metadata place detail', err, null)
        )
      : null;
  const metaMinPriceVal =
    marketStats.minPrice > 0
      ? marketStats.minPrice
      : (metaPlaceDetail?.price_min ?? 0);
  const hasPrice = metaMinPriceVal > 0;
  const storedItemName = (isItemGroup ? itemMeta?.name : null) || product.name;
  const rawName = isSavingsPath(categoryBasePath)
    ? savingsItemName(storedItemName, product)
    : storedItemName;
  const name = formatProductDisplayTitle({ ...product, name: rawName }, lang, {
    categorySlug: metaCategorySlug,
  });
  const metaCurrency = resolveListingPriceCurrency({
    master: product,
    categorySlug: metaCategorySlug,
  });
  const metaHasUnitSuffix = hasListingUnitSuffix(
    metaCurrency,
    metaCategorySlug,
    metaPlaceDetail?.price_unit
  );
  const minPrice = metaHasUnitSuffix
    ? formatListingPrice(metaMinPriceVal, metaCurrency, lang, {
        categorySlug: metaCategorySlug,
        priceUnit: metaPlaceDetail?.price_unit,
      })
    : formatNumber(metaMinPriceVal, lang);
  const canonicalSlug =
    itemRoute?.kind === 'render' ? itemRoute.itemSlug : product.slug;
  const canonicalUrl = `https://rate.vn${categoryBasePath}/${canonicalSlug}`;
  const ogImage = buildOgTruthCardImage({
    type: 'product',
    slug: canonicalSlug,
    locale: lang,
    alt: name,
  });

  // A place says what it is and where, not a price (DOS/Rate#2249, #2253).
  const metaIsPlace = product.entity_type === 'place';
  const metaStoredRating = resolveStoredRatingScore(product);
  const metaHasReviews = (product.authentic_review_count ?? 0) > 0;
  const placeDescription = metaIsPlace
    ? buildPlaceDescription({
        name,
        categorySlug: metaCategorySlug,
        districtCode: metaPlaceDetail?.district_code,
        provinceCode: metaPlaceDetail?.province_code,
        ratingStars: metaStoredRating,
        ratingCount: product.authentic_review_count,
        locale: lang,
      })
    : null;
  const placeTitle = metaIsPlace
    ? fitTitle(
        buildPlaceTitleCandidates({
          name,
          categorySlug: metaCategorySlug,
          districtCode: metaPlaceDetail?.district_code,
          provinceCode: metaPlaceDetail?.province_code,
          address: metaPlaceDetail?.address,
          locale: lang,
        }),
        PLACE_TITLE_MAX_LENGTH,
        lang
      )
    : null;

  const {
    title: resolvedTitle,
    openGraphTitle: resolvedOgTitle,
    twitterTitle: resolvedTwitterTitle,
  } = resolveEntityMetadataTitles({
    categorySlug: metaCategorySlug,
    name,
    locale: lang,
    placeTitle,
    hasPrice,
    priceCandidates: hasPrice
      ? [
          t(metaHasUnitSuffix ? 'metaTitleCurrency' : 'metaTitle', {
            name,
            minPrice,
          }),
          t(metaHasUnitSuffix ? 'metaTitleShortCurrency' : 'metaTitleShort', {
            name,
            minPrice,
          }),
        ]
      : undefined,
    chainTitleFull: t('metaTitleChain', { name }),
    chainTitleShort: t('metaTitleChainShort', { name }),
    productOgTitle: t('ogTitle', { name }),
  });

  const ogDescription = placeDescription
    ? fitDescription(placeDescription, lang)
    : metaIsOrganization
      ? t(metaHasReviews ? 'ogDescOrganization' : 'ogDescOrganizationNoReviews')
      : hasPrice
        ? t(metaHasUnitSuffix ? 'ogDescCurrency' : 'ogDesc', {
            minPrice,
          })
        : t('ogDescNoStock');

  return {
    // The product name first; the site name, then the price give way to fit
    // a search result (DOS/Rate#782). No "from 0 ₫" without a price.
    title: resolvedTitle,
    description: fitDescription(
      resolveEntityMetaDescription(t, {
        isOrganization: metaIsOrganization,
        hasPrice,
        name,
        brand: product.brand,
        merchantCount: marketStats.sellerCount,
        hasReviews: metaHasReviews,
        placeDescription,
      }),
      lang
    ),
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      ...defaultOpenGraph(lang),
      title: resolvedOgTitle,
      description: ogDescription,
      url: canonicalUrl,
      images: [ogImage],
    },
    twitter: {
      ...defaultTwitterCard(ogImage),
      title: resolvedTwitterTitle ?? resolvedOgTitle,
      description: ogDescription,
    },
  };
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  return generateCategoryProductMetadata(params, '/smartphones');
}

export async function ProductDetailView({
  params,
  categoryBasePath = '/smartphones',
  categoryLabel = 'Smartphones',
}: {
  params: PageParams;
  categoryBasePath?: string;
  categoryLabel?: string;
}) {
  const { locale, slug } = await params;
  setRequestLocale(locale);
  const timing = startRenderTiming('product', slug);
  const categorySlug = categoryBasePath.replace(/^\//, '') || 'smartphones';
  const isSavings = categorySlug === BANK_SAVINGS_CATEGORY_SLUG;
  // RATE_ITEM_MODEL on: an old variant URL 308s to its Item URL with `?v=`,
  // and an Item URL renders its selected variant until the Item page ships
  // (Q1, DOS/Rate#1153, #1154). Off: null, and the page is as before.
  const itemRoute = await timing.time(
    'itemRoute',
    resolveItemRoute({ slug, categoryBasePath })
  );
  if (itemRoute?.kind === 'redirect') {
    timing.done();
    permanentRedirect(itemRoute.to);
  }
  // Neither a published Item nor a variant of one: no fallback to the old
  // master lookup, which would show a variant of an unpublished Item.
  if (itemRoute?.kind === 'not_found') {
    timing.done();
    notFound();
  }
  // The category peers, i18n bundles, and populated category slugs depend on
  // nothing below: start them alongside the item and product reads instead of
  // after them (DOS/Rate#1344, #4513). No fallback on peers: this page is
  // cached, so an empty fallback would be served for the whole revalidate
  // window, and a failed regeneration keeps the last good page instead
  // (DOS/Rate#491). Rejections are handled where awaited.
  const peersRead = timing.time(
    'peers',
    // Each bank has a row per term, so 50 rows hold only a few of a bank's
    // terms and its card could miss the 12-month one (DOS/Rate#7223).
    getCachedMasterProducts({ categorySlug, limit: isSavings ? 500 : 50 })
  );
  peersRead.catch(() => undefined);
  const translationsRead = Promise.all([
    getDetailTranslations(locale, categoryBasePath),
    getTranslations({ locale, namespace: 'bankDetail' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
    getTranslations({ locale, namespace: 'saleState' }),
    getTranslations({ locale, namespace: 'productOrigin' }),
    getTranslations({ locale, namespace: 'starRating' }),
  ]);
  translationsRead.catch(() => undefined);
  const populatedCategorySlugsRead = timing.time(
    'populatedCategories',
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs()
  );
  populatedCategorySlugsRead.catch(() => undefined);
  // RATE_ITEM_MODEL on and an Item URL: every size's offers and history, and
  // the listings whose size is not stated (#1154). Null otherwise. A size
  // whose read failed is left out, and the page renders a size that loaded.
  const itemPage =
    itemRoute?.kind === 'render' && itemRoute.variants.length > 0
      ? await timing.time(
          'itemPage',
          loadItemPageContext(itemRoute.item, itemRoute.variants)
        )
      : null;
  const renderedSize =
    itemPage && itemRoute?.kind === 'render'
      ? pickRenderedSize(
          itemPage.variants,
          savingsSizeSlug(itemPage.variants, categoryBasePath) ??
            itemRoute.variantSlug
        )
      : null;
  const productSlug =
    renderedSize?.variant.slug ??
    (itemRoute?.kind === 'render' ? itemRoute.variantSlug : slug);
  const [[t, tBank, tNav, tSale, tOrigin, tStarRating], storedProduct] =
    await Promise.all([
      translationsRead,
      timing.time('product', getCachedMasterProductBySlug(productSlug)),
    ]);

  if (!storedProduct) {
    timing.done();
    notFound();
  }
  const isPlace = storedProduct.entity_type === 'place';
  const isOrganization =
    storedProduct.entity_type === 'organization' ||
    isOrganizationCategorySlug(categorySlug);
  const isNonRetailEntity = isPlace || isOrganization;
  // This product's offers and reviews depend only on its id: start them
  // alongside the category check below rather than after it (DOS/Rate#1344).
  // The rejection is handled where they are awaited; a redirect leaves them
  // unused.
  const offersRead = isOrganization
    ? Promise.resolve([])
    : timing.time('offers', getCachedMasterProductOffers(storedProduct.id));
  const reviewPageRead = timing.time(
    'reviews',
    getCachedMasterProductReviewsPage(storedProduct.id)
  );
  const reviewStarCountsRead = timing.time(
    'reviewStarCounts',
    getCachedMasterProductReviewStarCounts(storedProduct.id)
  );
  // The category whose rating_criteria apply to reviews on this product
  // (`rate.edit_community_review` enforces them whenever defined, #1544, #1941),
  // plus community social signals: start both with the product-id stage (#4513).
  const reviewCategoryRead = timing.time(
    'reviewCategory',
    getCachedPublishedMasterProductCategory(storedProduct.id)
      .then((r) => r?.category ?? null)
      .catch((err) =>
        handlePdpOptionalReadError('product review category', err, null)
      )
  );
  reviewCategoryRead.catch(() => undefined);
  const socialSummaryRead = timing.time(
    'socialSummary',
    (typeof fetchProductSocialSummaryResult === 'function'
      ? fetchProductSocialSummaryResult(storedProduct.id).then((res) => {
          if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
            throw new RateDataUnavailableError('product social summary', {
              message:
                'product social summary lookup degraded during ISR revalidation',
            });
          }
          return res.summary;
        })
      : fetchProductSocialSummary(storedProduct.id)
    ).catch((err) =>
      handlePdpOptionalReadError('product social summary', err, null)
    )
  );
  socialSummaryRead.catch(() => undefined);
  const expertCitationItemId =
    itemRoute?.kind === 'render'
      ? itemRoute.item.id
      : typeof (storedProduct as { item_id?: unknown }).item_id === 'string'
        ? ((storedProduct as { item_id?: string }).item_id ?? null)
        : null;
  const showOriginRegulatorySection = isPhysicalProductCategory(
    categorySlug,
    storedProduct.entity_type
  );
  const originProfileRead = showOriginRegulatorySection
    ? timing.time(
        'originProfile',
        (typeof getProductOriginProfileResult === 'function'
          ? getProductOriginProfileResult({
              masterProductId: storedProduct.id,
              itemId: expertCitationItemId,
            }).then((res) => {
              if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
                throw new RateDataUnavailableError('product origin profile', {
                  message:
                    'origin profile lookup degraded during ISR revalidation',
                });
              }
              return res.profile;
            })
          : getProductOriginProfile({
              masterProductId: storedProduct.id,
              itemId: expertCitationItemId,
            })
        ).catch((err) =>
          handlePdpOptionalReadError(
            'product origin profile',
            err,
            EMPTY_PRODUCT_ORIGIN_PROFILE
          )
        )
      )
    : Promise.resolve(EMPTY_PRODUCT_ORIGIN_PROFILE);
  originProfileRead.catch(() => undefined);
  const productPointsRead = timing.time(
    'productPoints',
    getCachedMasterProductPoints(
      storedProduct.id,
      storedProduct.slug,
      categorySlug,
      expertCitationItemId
    )
  );
  const expertCitationsRead = timing.time(
    'expertCitations',
    getCachedMasterProductExpertCitations(
      storedProduct.slug,
      expertCitationItemId,
      storedProduct.id
    )
  );
  const isChainEntity = categorySlug === 'chains';
  const isBankEntity = categorySlug === 'banks';
  const isHostingProviderEntity = categorySlug === 'hosting-providers';
  const isTelecomProviderEntity = categorySlug === 'telecom-providers';
  const itemRelationsRead = expertCitationItemId
    ? timing.time(
        'itemRelations',
        getCachedItemRelations(expertCitationItemId).catch((err) =>
          handlePdpOptionalReadError(
            'product item relations',
            err,
            EMPTY_ITEM_RELATIONS
          )
        )
      )
    : Promise.resolve(EMPTY_ITEM_RELATIONS);
  const chainBranchesRead =
    (isChainEntity || isBankEntity) && expertCitationItemId
      ? timing.time(
          'chainBranches',
          getCachedChainBranches(expertCitationItemId, {
            limit: 24,
            offset: 0,
            sort: 'rating_desc',
          }).catch((err) =>
            handlePdpOptionalReadError(
              'product chain branches',
              err,
              EMPTY_CHAIN_BRANCHES_PAYLOAD
            )
          )
        )
      : Promise.resolve(EMPTY_CHAIN_BRANCHES_PAYLOAD);
  const placeDetailRead = isPlace
    ? timing.time('placeDetail', getCachedMasterPlaceDetail(storedProduct.id))
    : Promise.resolve(null);
  const placePhotosRead = isPlace
    ? timing.time(
        'placePhotos',
        (typeof getPlacePhotosSummaryResult === 'function'
          ? getPlacePhotosSummaryResult(storedProduct.id).then((res) => {
              if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
                throw new RateDataUnavailableError('product place photos', {
                  message:
                    'place photos lookup degraded during ISR revalidation',
                });
              }
              return res.summary;
            })
          : getPlacePhotosSummary(storedProduct.id)
        ).catch((err) =>
          handlePdpOptionalReadError(
            'product place photos',
            err,
            EMPTY_PLACE_PHOTOS_SUMMARY
          )
        )
      )
    : Promise.resolve(EMPTY_PLACE_PHOTOS_SUMMARY);
  const placeBranchesRead = placeDetailRead.then((detail) =>
    detail?.branch_group_key
      ? getCachedPlaceBranchSiblings(detail.branch_group_key, storedProduct.id)
      : []
  );
  placeDetailRead.catch(() => undefined);
  placePhotosRead.catch(() => undefined);
  placeBranchesRead.catch(() => undefined);
  // The Google photo bridge (DOS/Rate#3575): one cover photo for a place with none of its own, read
  // beside the place detail. No cover leaves the logo or icon as before; runtime place_photos DB
  // outages propagate through placePhotosRead so ISR retains the previous healthy page.
  const placePhotoBridgeRead = isPlace
    ? timing.time(
        'placePhotoBridge',
        // After the uploads read, whose approved count joins the place's own photos; uses the same
        // read as the photo section so runtime DB outages reject ISR revalidation cleanly.
        placePhotosRead.then((uploads) =>
          loadPlacePhotoBridge({
            masterId: storedProduct.id,
            images: storedProduct.images,
            metadata: (storedProduct as { metadata?: unknown }).metadata,
            approvedPhotoCount: uploads.ownPhotoCount,
          })
        )
      )
    : Promise.resolve(null);
  placePhotoBridgeRead.catch(() => undefined);
  offersRead.catch(() => undefined);
  reviewPageRead.catch(() => undefined);
  reviewStarCountsRead.catch(() => undefined);
  productPointsRead.catch(() => undefined);
  expertCitationsRead.catch(() => undefined);
  itemRelationsRead.catch(() => undefined);
  chainBranchesRead.catch(() => undefined);
  // The other variants of this model, linked under the price where the
  // quick-spec cards used to be; Item routes (flag on) keep the #1154 size
  // picker instead. Cached per model and bounded. A failure fails the render
  // like the reads beside it, so ISR keeps the last good page (DOS/Rate#1436).
  const siblingsRead =
    isNonRetailEntity || itemRoute
      ? Promise.resolve([])
      : timing.time(
          'siblings',
          getCachedMasterProductSiblings(storedProduct.model_key).then(
            async (rows) =>
              rows.length === 0
                ? rows
                : siblingsInCategory(
                    rows,
                    categorySlug,
                    await getCachedCategorySlugById()
                  )
          )
        );
  siblingsRead.catch(() => undefined);
  // Master-product route: a product asked for under another category's path
  // goes to its own (DOS/Rate#1366).
  if (!itemRoute) {
    const ownHref = await timing.time(
      'categorySlug',
      foreignCategoryHref(storedProduct, categoryBasePath)
    );
    if (ownHref) permanentRedirect(ownHref);
  }
  const itemVariants = itemPage?.variants ?? [];
  const isItemGroup = itemVariants.length > 1;

  // Each category shows only the spec groups and fields it has: earbuds have
  // no screen, RAM or camera, watches no 5G (DOS/Rate#1142).
  const specTemplate = getCategorySpecTemplate(categorySlug);
  const product = applyCategorySpecTemplate(categorySlug, storedProduct);
  const localizedCategoryLabel = isCanonicalCategorySlug(categorySlug)
    ? tNav(categorySlug)
    : categoryLabel;
  // Three independent chains, each started as soon as its input is known:
  // offers -> price history, reviews -> review summary, and peers ->
  // competitors -> their offers. Awaited in one stage after the product read
  // rather than in two, so the competitors' offers no longer wait for this
  // product's offers and reviews (DOS/Rate#1344).
  // The stored stats have no age limit until the DOS-Me change lands
  // (DOS/Rate#2531), so they are read as the competitor ranking's reference
  // here and corrected for stale offers once the offers are in.
  const storedMarketStats = productMarketStats(product);
  const storedMinPrice = storedMarketStats.minPrice;
  const priceHistoryRead: Promise<
    import('@/lib/rate-api').MasterProductPriceHistorySummary
  > = isNonRetailEntity
    ? Promise.resolve({
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      })
    : offersRead.then((offers) =>
        timing.time(
          'priceHistory',
          getCachedMasterProductPriceHistory(product.id, offers)
        )
      );
  const reviewSummaryRead = reviewPageRead.then((reviewPage) =>
    timing.time(
      'reviewSummary',
      getCachedMasterProductReviewSummary(product.id, reviewPage.reviews)
    )
  );
  const currentItemSlug =
    itemRoute?.kind === 'render' ? itemRoute.itemSlug : null;
  const currentSiblingSlugs = [
    ...(itemRoute?.kind === 'render'
      ? itemRoute.variants.map((v) => v.slug)
      : []),
    ...itemVariants.map((v) => v.variant.slug),
    ...itemVariants.map((v) => v.product.slug),
  ];
  const currentSiblingIds = [
    ...(itemRoute?.kind === 'render'
      ? itemRoute.variants.map((v) => v.id)
      : []),
    ...itemVariants.map((v) => v.variant.id),
    ...itemVariants.map((v) => v.product.id),
  ];
  const competitorsRead = peersRead.then(async (storedCategoryPeers) => {
    // RATE_ITEM_MODEL on: group category peers into one row per Item and drop
    // the current Item's sizes before standing and competitor rankings (#1819).
    // Preserve degraded status when peer Item links fail so mixed Item-vs-raw
    // 1v1 links are suppressed (#1834).
    const {
      rows: groupedCategoryPeers,
      itemModelActive: peerItemModelActive,
      degraded: peerGroupingDegraded,
    } = await groupCatalogRowsByItemWithStatus(storedCategoryPeers);
    if (peerGroupingDegraded && !isBuildOrUnconfiguredRateEnv()) {
      throw new RateDataUnavailableError('product peer item grouping', {
        message: 'peer item link lookup degraded during ISR revalidation',
      });
    }
    const peerItemLinksDegraded = isPeerItemGroupingDegraded({
      currentItemSlug,
      itemModelActive: peerItemModelActive,
      degraded: peerGroupingDegraded,
    });
    const categoryPeers = withoutCurrentItemPeers(
      groupedCategoryPeers.map((peer) =>
        applyCategorySpecTemplate(categorySlug, peer)
      ),
      {
        productId: product.id,
        productSlug: product.slug,
        itemSlug: currentItemSlug,
        siblingSlugs: currentSiblingSlugs,
        siblingIds: currentSiblingIds,
      }
    );
    // "From" price: the stored stats every other page shows (in-stock
    // listings, no bait prices), not the offer list (DOS/Rate#1141).
    const relatedCompetitors = rankRelatedCompetitors(
      categoryPeers,
      product.slug,
      storedMinPrice
    );
    // Each competitor card's radar badge comes from that product's own
    // offers, as this product's signal does (DOS/Rate#1344).
    const readPeerOffers = () =>
      Promise.all(
        relatedCompetitors.map((peer) => getCachedMasterProductOffers(peer.id))
      );
    const competitorOffers = isNonRetailEntity
      ? relatedCompetitors.map(() => [])
      : await timing.time('competitorOffers', readPeerOffers());
    return {
      categoryPeers,
      relatedCompetitors,
      competitorOffers,
      peerItemLinksDegraded,
    };
  });
  const [
    offers,
    reviewPage,
    reviewStarCounts,
    productPointsData,
    expertCitations,
    itemRelations,
    chainBranches,
    priceHistory,
    reviewSummary,
    { relatedCompetitors, competitorOffers, peerItemLinksDegraded },
    siblings,
    populatedCategorySlugs,
    placeDetail,
    placePhotos,
    placeBranches,
    placePhotoBridge,
    originProfile,
    reviewCategory,
    socialSummary,
  ] = await Promise.all([
    offersRead,
    reviewPageRead,
    reviewStarCountsRead,
    productPointsRead,
    expertCitationsRead,
    itemRelationsRead,
    chainBranchesRead,
    priceHistoryRead,
    reviewSummaryRead,
    competitorsRead,
    siblingsRead,
    populatedCategorySlugsRead,
    placeDetailRead,
    placePhotosRead,
    placeBranchesRead,
    placePhotoBridgeRead,
    originProfileRead,
    reviewCategoryRead,
    socialSummaryRead,
  ]);
  const reviews = reviewPage.reviews;
  // "From" price, range and seller count without offers last observed longer
  // ago than their platform's threshold (DOS/Rate#2531); the stored stats
  // as they are while every in-stock offer is fresh.
  const marketStats = freshMarketStats(storedMarketStats, offers);
  const currentMinPrice = marketStats.minPrice;
  timing.done();
  const variantLinks = itemRoute
    ? null
    : buildProductVariantLinks(product, siblings);
  const peerRadarIndex: RadarIndex = new Map(
    relatedCompetitors.map((peer, i) => [
      peer.slug,
      compactRadarSignalForClient(
        computeProductRadarSignal(
          peer,
          (competitorOffers[i] ?? []).filter((o) => isOfferCurrent(o))
        )
      ),
    ])
  );

  // A sold-out listing's last price is no deal (DOS/Rate#1141).
  const inStockOffers = offers.filter((o) => isOfferCurrent(o));
  const radarSignal = compactRadarSignalForClient(
    computeProductRadarSignal(product, inStockOffers)
  );
  // The Item page's name and "from" price span its sizes.
  const formattedProductName = formatProductDisplayTitle(product, locale, {
    categorySlug,
  });
  const displayName = formatProductDisplayTitle(
    {
      ...product,
      name: isSavings
        ? savingsItemName(itemPage?.item.name || product.name, product)
        : itemPage?.item.name || product.name,
    },
    locale,
    { categorySlug }
  );
  const heroStats = isItemGroup
    ? freshItemFromStats(itemVariants)
    : marketStats;

  const specs = product.specifications as ProductSpecifications;
  const keySpecs = product.key_specs as KeySpecs;
  const sellerCount = marketStats.sellerCount;
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency: offers[0]?.currency,
    metadata: product.metadata,
  });
  const effectivePriceUnit = placeDetail?.price_unit ?? null;
  const effectiveHasUnitSuffix = hasListingUnitSuffix(
    effectiveCurrency,
    categorySlug,
    effectivePriceUnit
  );
  const heroResolvedMinPrice =
    isPlace && heroStats.minPrice <= 0
      ? (placeDetail?.price_min ?? 0)
      : heroStats.minPrice;
  const showPlaceDetails =
    isPlace &&
    extractPlaceDisplayFacts({
      placeDetail,
      branches: placeBranches,
      categorySlug,
      locale,
      fallbackPriceMin: marketStats.minPrice,
      fallbackPriceMax: marketStats.maxPrice,
    }).hasPlaceFacts;
  const heroPlacePriceFormatted = isPlace
    ? formatPlaceReferencePriceRange({
        priceMin:
          heroStats.minPrice > 0
            ? heroStats.minPrice
            : (placeDetail?.price_min ?? null),
        priceMax:
          heroStats.maxPrice > 0
            ? heroStats.maxPrice
            : (placeDetail?.price_max ?? null),
        categorySlug,
        priceUnit: effectivePriceUnit,
        locale,
      })
    : null;
  const heroPriceText = effectiveHasUnitSuffix
    ? formatListingPrice(heroResolvedMinPrice, effectiveCurrency, locale, {
        categorySlug,
        priceUnit: effectivePriceUnit,
      })
    : formatNumber(heroResolvedMinPrice, locale);
  // On savings pages `product` is the size `heroStats` took its rate from.
  const heroMinPriceFormatted = isSavings
    ? withSavingsTerm(heroPriceText, product, locale)
    : heroPriceText;
  // Why there is no price, when there is none (DOS/Rate#1188).
  const saleState = masterSaleState({
    minPrice: currentMinPrice,
    listingCount: listingCountForSaleState(offers.length, inStockOffers.length),
    metadata: product.metadata,
    availabilityStatus: specs?.availability?.status,
  });
  const saleStateKey =
    saleState === 'on_sale' ? null : saleStateLabelKey(saleState);

  const authenticCount =
    product.authentic_review_count && product.authentic_review_count > 0
      ? product.authentic_review_count
      : reviews.filter((r) => r.include_in_rating && r.helpfulness_weight > 0)
          .length;
  const ignoredCount = reviews.filter(isFilteredOutReview).length;
  const rawUserRating = resolveCompareEffectiveUserRating(product);
  const expertRating10 = resolveCompareExpertRating10(product);
  const bayesianSummary = computeBayesianRatingSummary(reviews, rawUserRating);
  // The headline is the stored rating every other page shows (D3); the
  // review list only gives the confidence tag and the counts.
  const storedRating = resolveStoredRatingScore(product);
  const displayUserRating =
    storedRating > 0
      ? storedRating
      : bayesianSummary.effectiveWeightSum > 0
        ? bayesianSummary.bayesianRating
        : rawUserRating;

  const keySpecLine = buildKeySpecLine(product, categorySlug);
  const mainImage = firstImageUrl(product.images);
  // Other stored images, tried when the hero's CDN copy is gone (DOS/Rate#2197).
  const heroFallbackImages = imageCandidates(null, product.images).filter(
    (url) => url !== mainImage
  );
  const heroGalleryImages = collectProductGalleryImages({
    mainImage,
    productImages: product.images,
    variantImages: itemVariants.flatMap((v) => v.product.images ?? []),
    offerImages: offers.map(
      (o) =>
        (o as { image_url?: unknown; thumbnail?: unknown }).image_url ??
        (o as { thumbnail?: unknown }).thumbnail
    ),
  });
  // The hero's sized copies: the local WebP renditions of a device photo, or
  // a store CDN's own resized copies (#1413, #1417). The box caps the photo
  // at 350 px tall, 190 px on phones (_product.scss).
  const heroDeviceSrcSet = deviceImageSrcSet(mainImage);
  const heroStoreSrcSet = heroDeviceSrcSet ? null : storeImageSrcSet(mainImage);
  const heroSrcSet = heroDeviceSrcSet ?? heroStoreSrcSet ?? undefined;
  // A licensed photo is shown with its notice (DOS/Rate#1756, DOS/Rate#4733).
  const heroCredit = deviceImageCredit(mainImage);
  const placePhotoAttribution = resolvePlacePhotoAttribution(
    mainImage,
    product.metadata
  );
  const heroSizes = heroDeviceSrcSet
    ? deviceImageSizesForHeight(mainImage, { phone: 190, other: 350 })
    : heroStoreSrcSet
      ? STORE_HERO_SIZES
      : undefined;

  const canonicalUrl = `https://rate.vn${categoryBasePath}/${
    itemRoute?.kind === 'render' ? itemRoute.itemSlug : product.slug
  }`;

  const productDescription = resolveEntityMetaDescription(t, {
    isOrganization,
    hasPrice: currentMinPrice > 0,
    name: formattedProductName,
    brand: product.brand,
    merchantCount: sellerCount,
    hasReviews: authenticCount > 0,
    placeDescription: isPlace
      ? buildPlaceDescription({
          name: formattedProductName,
          categorySlug,
          districtCode: placeDetail?.district_code,
          provinceCode: placeDetail?.province_code,
          ratingStars: displayUserRating,
          ratingCount: authenticCount,
          locale,
        })
      : null,
  });
  // Buyer ratings and reviews stay strictly primary whenever present; only
  // items with 0 authentic buyer reviews (or non-positive buyer rating) fall
  // back to verified 5-star expert scores/citations (DOS/Rate#3870).
  const hasBuyerAggregateRating = displayUserRating > 0 && authenticCount > 0;
  const totalCitationCount = Array.isArray(expertCitations)
    ? expertCitations.length
    : 0;
  const expertScoreOrigin = mergeExpertScoreOrigins(
    resolveExpertScoreOrigin(expertCitations),
    readExpertScoreOrigin(product)
  );
  const isAutomatedBenchmarkOnly = expertScoreOrigin === 'automated_benchmark';
  const externalExpertCitations =
    filterExternalExpertCitations(expertCitations);
  const externalExpertRating10 = (() => {
    if (isAutomatedBenchmarkOnly) return null;
    if (
      expertScoreOrigin === 'mixed' ||
      externalExpertCitations.length < totalCitationCount
    ) {
      if (externalExpertCitations.length === 0) return null;
      let sum = 0;
      for (const c of externalExpertCitations) {
        sum += c.normalizedScore10;
      }
      return Number((sum / externalExpertCitations.length).toFixed(2));
    }
    return expertRating10;
  })();
  const buyerJsonLdReviews = buildVerifiedReviewJsonLdNodes(
    Array.isArray(reviews) ? reviews : [],
    3
  );
  const expertJsonLdSummaryFallback =
    externalExpertCitations.length > 0 ||
    expertScoreOrigin === 'external_expert'
      ? product.expert_review_summary
      : null;
  const expertJsonLdReviews =
    hasBuyerAggregateRating || isAutomatedBenchmarkOnly
      ? []
      : buildExpertReviewJsonLdNodes(
          externalExpertCitations,
          expertJsonLdSummaryFallback,
          externalExpertRating10,
          3
        );
  const jsonLdReviews = hasBuyerAggregateRating
    ? buyerJsonLdReviews
    : expertJsonLdReviews;
  const expertJsonLdReviewCount = isAutomatedBenchmarkOnly
    ? 0
    : externalExpertCitations.length > 0
      ? externalExpertCitations.length
      : expertJsonLdReviews.length;
  const aggregateRating = hasBuyerAggregateRating
    ? {
        '@type': 'AggregateRating' as const,
        ratingValue: displayedScore5(displayUserRating),
        reviewCount: authenticCount,
        bestRating: 5 as const,
        worstRating: 1 as const,
      }
    : isAutomatedBenchmarkOnly
      ? null
      : (buildExpertAggregateRatingJsonLd(
          externalExpertRating10,
          expertJsonLdReviewCount
        ) ?? null);
  const entityJsonLdRatingValue = hasBuyerAggregateRating
    ? displayUserRating
    : (aggregateRating?.ratingValue ?? 0);
  const entityJsonLdRatingCount = hasBuyerAggregateRating
    ? authenticCount
    : (aggregateRating?.reviewCount ?? 0);
  // Both Product and ProductGroup nodes name a credited photo's licence (#1756, #1819, #4733).
  const toProductJsonLdImages = (
    rawImages: Parameters<typeof usableImageUrls>[0],
    metadata?: unknown
  ) =>
    usableImageUrls(rawImages).map((src) =>
      buildPlacePhotoImageJsonLd(src, absoluteUrl(src), metadata)
    );
  const storedJsonLdImages = toProductJsonLdImages(
    product.images,
    product.metadata
  );
  // A product with no usable photo still names an image, the share card the
  // page already serves, so Product rich results are not dropped (DOS/Rate#2251).
  const jsonLdProductImages = productJsonLdImagesOrCard(
    storedJsonLdImages,
    buildOgTruthCardImage({
      type: 'product',
      slug: itemRoute?.kind === 'render' ? itemRoute.itemSlug : product.slug,
      locale: normalizeRateLocale(locale),
      alt: formattedProductName,
    }).url
  );
  const isServiceEntity =
    product.entity_type === 'service' ||
    (!isPlace && !isOrganization && isServiceCategorySlug(categorySlug));
  const isPhysicalProduct = isPhysicalProductCategory(
    categorySlug,
    product.entity_type
  );
  const pointsSelection = selectProductPoints(productPointsData?.rows ?? [], {
    categorySlug: isCanonicalCategorySlug(categorySlug)
      ? categorySlug
      : undefined,
    criterionKey: null,
    pointsReviewCount: productPointsData?.reviewCount ?? 0,
  });
  const positiveNotes = pointsSelection
    ? buildProductNotesItemList(pointsSelection.pros.map((p) => p.label))
    : undefined;
  const negativeNotes = pointsSelection
    ? buildProductNotesItemList(pointsSelection.cons.map((c) => c.label))
    : undefined;
  const cleanCategoryLabel = cleanJsonLdText(localizedCategoryLabel, 120);
  const cleanProductBrand = cleanJsonLdText(product.brand, 120);
  const offerFallbackTimestamp =
    itemPage?.item.updated_at ?? product.updated_at ?? null;
  const offerPriceValidUntil = computeOfferPriceValidUntil([
    ...inStockOffers.map((o) => o.observed_at),
    offerFallbackTimestamp,
  ]);
  const groupOfferPriceValidUntil = computeOfferPriceValidUntil([
    ...inStockOffers.map((o) => o.observed_at),
    ...itemVariants.flatMap((v) => v.offers.map((o) => o.observed_at)),
    offerFallbackTimestamp,
    ...itemVariants.map((v) => v.product.updated_at),
  ]);
  const verifiedJsonLdOffers =
    !isNonRetailEntity &&
    !isServiceEntity &&
    currentMinPrice > 0 &&
    effectiveCurrency === 'VND'
      ? sanitizeJsonLdOffers(
          inStockOffers,
          isPhysicalProduct,
          5,
          offerFallbackTimestamp
        )
      : [];
  const canonicalOrigin = showOriginRegulatorySection
    ? resolveCanonicalDisplayOrigin(originProfile)
    : null;
  const originJsonLdInput = showOriginRegulatorySection
    ? {
        identifiers: originProfile.identifiers,
        originProfile: originProfile.originProfile,
        canonicalOrigin,
      }
    : null;
  const productJsonLdIdentifiers =
    !isNonRetailEntity && !isServiceEntity
      ? resolveProductJsonLdIdentifiers({
          entityType:
            product.entity_type ?? (isPhysicalProduct ? 'product' : null),
          slug: product.slug,
          modelKey: product.model_key,
          model: product.model,
          metadata:
            product.metadata &&
            typeof product.metadata === 'object' &&
            !Array.isArray(product.metadata)
              ? (product.metadata as Record<string, unknown>)
              : null,
          specifications:
            specs && typeof specs === 'object' && !Array.isArray(specs)
              ? (specs as Record<string, unknown>)
              : null,
          originProfile: originJsonLdInput,
          masterProductId: product.id,
        })
      : {};

  const resolvedItemBrand = itemPage
    ? cleanJsonLdText(itemPage.item.brand, 120) || cleanProductBrand
    : cleanProductBrand;
  const itemGroupNode =
    itemPage && isItemGroup
      ? applyItemRelationsToStructuredDataNode(
          buildItemProductGroupNode({
            itemKey: itemPage.item.item_key,
            name: displayName,
            brand: resolvedItemBrand,
            canonicalUrl,
            description: resolveEntityMetaDescription(t, {
              isOrganization,
              hasPrice: heroStats.minPrice > 0,
              name: displayName,
              brand: resolvedItemBrand,
              merchantCount: heroStats.sellerCount,
              hasReviews: authenticCount > 0,
            }),
            images: jsonLdProductImages,
            variants: itemVariants.map((v) => {
              const stats = freshMarketStats(
                productMarketStats(v.product),
                v.offers
              );
              const variantImages = toProductJsonLdImages(
                v.product.images,
                v.product.metadata
              );
              const variantIdentifiers = resolveProductJsonLdIdentifiers({
                entityType:
                  v.product.entity_type ??
                  (isPhysicalProduct ? 'product' : null),
                slug: v.product.slug,
                modelKey: v.product.model_key,
                model: v.product.model,
                metadata:
                  v.product.metadata &&
                  typeof v.product.metadata === 'object' &&
                  !Array.isArray(v.product.metadata)
                    ? (v.product.metadata as Record<string, unknown>)
                    : null,
                specifications:
                  v.product.specifications &&
                  typeof v.product.specifications === 'object' &&
                  !Array.isArray(v.product.specifications)
                    ? (v.product.specifications as Record<string, unknown>)
                    : null,
              });
              const variantPriceValidUntil = computeOfferPriceValidUntil([
                ...v.offers.map((o) => o.observed_at),
                v.product.updated_at,
              ]);
              return {
                variantKey: v.variant.variant_key,
                label: localizeVariantLabel(
                  itemVariantLabel(v.variant),
                  locale
                ),
                minPrice: stats.minPrice,
                maxPrice: stats.maxPrice,
                sellerCount: stats.sellerCount,
                ...(variantPriceValidUntil
                  ? { priceValidUntil: variantPriceValidUntil }
                  : {}),
                masterProductId: v.product.id,
                ...(variantIdentifiers.mpn
                  ? { mpn: variantIdentifiers.mpn }
                  : {}),
                ...(variantImages.length > 0 ? { images: variantImages } : {}),
              };
            }),
            aggregateRating,
            categorySlug,
            ...(cleanCategoryLabel ? { category: cleanCategoryLabel } : {}),
            isPhysicalProduct,
            ...((groupOfferPriceValidUntil ?? offerPriceValidUntil)
              ? {
                  priceValidUntil:
                    groupOfferPriceValidUntil ?? offerPriceValidUntil,
                }
              : {}),
            ...(originJsonLdInput ? { originProfile: originJsonLdInput } : {}),
            ...(positiveNotes ? { positiveNotes } : {}),
            ...(negativeNotes ? { negativeNotes } : {}),
            ...(jsonLdReviews.length > 0 ? { review: jsonLdReviews } : {}),
          }),
          itemRelations
        )
      : null;

  const deduplicateOriginCountrySpec =
    showOriginRegulatorySection && hasStructuredDisplayOrigin(originProfile);
  const customFieldRows = buildCustomFieldDisplayRows(
    specs?.custom_fields,
    categorySlug,
    locale,
    deduplicateOriginCountrySpec
      ? { excludeKeys: ['origin_country'] }
      : undefined
  );
  const rawPlaceCustomFields = specs?.custom_fields;
  const placeAmenities: PlaceAmenityItem[] =
    rawPlaceCustomFields && typeof rawPlaceCustomFields === 'object'
      ? customFieldRows.flatMap((cf) => {
          if (!Object.hasOwn(rawPlaceCustomFields, cf.key)) {
            return [];
          }
          const rawVal = (rawPlaceCustomFields as Record<string, unknown>)[
            cf.key
          ];
          return typeof rawVal === 'boolean'
            ? [
                {
                  key: cf.key,
                  label: cf.label,
                  available: rawVal,
                },
              ]
            : [];
        })
      : [];
  const rawPlaceStarRatingFallback =
    rawPlaceCustomFields &&
    typeof rawPlaceCustomFields === 'object' &&
    Object.hasOwn(rawPlaceCustomFields, 'star_rating')
      ? (rawPlaceCustomFields as Record<string, unknown>).star_rating
      : null;
  const placeStarRatingFallback =
    typeof rawPlaceStarRatingFallback === 'number' ||
    typeof rawPlaceStarRatingFallback === 'string'
      ? rawPlaceStarRatingFallback
      : null;

  const structuredDataEntityNode: Record<string, unknown> = isPlace
    ? buildPlaceStructuredData({
        name: displayName,
        categorySlug,
        canonicalUrl,
        image: mainImage
          ? buildPlacePhotoImageJsonLd(
              mainImage,
              absoluteUrl(mainImage),
              product.metadata
            )
          : null,
        imageUrl: mainImage ? absoluteUrl(mainImage) : null,
        description: productDescription,
        placeDetail,
        starRating: placeStarRatingFallback,
        ...(placeAmenities.length > 0 ? { amenities: placeAmenities } : {}),
        ratingValue: entityJsonLdRatingValue,
        ratingCount: entityJsonLdRatingCount,
        itemRelations,
        ...(jsonLdReviews.length > 0 ? { review: jsonLdReviews } : {}),
      })
    : isOrganization
      ? (() => {
          const rawFoundingYear =
            specs?.custom_fields?.founded_year ??
            specs?.custom_fields?.established_year;
          return buildOrganizationStructuredData({
            name: displayName,
            canonicalUrl,
            schemaType: isBankEntity ? 'BankOrCreditUnion' : 'Organization',
            imageUrl: mainImage ? absoluteUrl(mainImage) : null,
            description: productDescription,
            officialWebsite:
              typeof specs?.custom_fields?.official_website === 'string'
                ? specs.custom_fields.official_website
                : null,
            telephone:
              typeof specs?.custom_fields?.hotline === 'string'
                ? specs.custom_fields.hotline
                : null,
            foundingYear:
              typeof rawFoundingYear === 'number'
                ? rawFoundingYear
                : typeof rawFoundingYear === 'string' && rawFoundingYear.trim()
                  ? Number(rawFoundingYear.trim())
                  : null,
            headquarters:
              typeof specs?.custom_fields?.headquarters === 'string'
                ? specs.custom_fields.headquarters
                : typeof specs?.custom_fields?.headquarters_city === 'string'
                  ? specs.custom_fields.headquarters_city
                  : null,
            ratingValue: entityJsonLdRatingValue,
            ratingCount: entityJsonLdRatingCount,
            itemRelations,
            ...(jsonLdReviews.length > 0 ? { review: jsonLdReviews } : {}),
          });
        })()
      : isServiceEntity
        ? {
            '@type': 'Service',
            name: displayName,
            ...(cleanProductBrand
              ? {
                  provider: {
                    '@type': 'Organization',
                    name: cleanProductBrand,
                  },
                }
              : {}),
            serviceType: localizedCategoryLabel,
            url: canonicalUrl,
            description: productDescription,
            ...(jsonLdProductImages.length > 0
              ? { image: jsonLdProductImages }
              : {}),
            ...(heroStats.minPrice > 0 && effectiveCurrency === 'VND'
              ? {
                  offers: {
                    '@type': 'AggregateOffer',
                    priceCurrency: 'VND',
                    lowPrice: heroStats.minPrice,
                    highPrice: heroStats.maxPrice,
                    offerCount: Math.max(1, heroStats.sellerCount),
                    ...(heroStats.sellerCount > 0
                      ? { availability: 'https://schema.org/InStock' }
                      : {}),
                    ...(offerPriceValidUntil
                      ? { priceValidUntil: offerPriceValidUntil }
                      : {}),
                  },
                }
              : {}),
            ...(aggregateRating ? { aggregateRating } : {}),
            ...(jsonLdReviews.length > 0 ? { review: jsonLdReviews } : {}),
            ...buildItemRelationStructuredDataLinks({
              schemaType: 'Service',
              itemRelations,
              selfUrl: canonicalUrl,
              sourceCategorySlug: categorySlug,
            }),
          }
        : (itemGroupNode ?? {
            '@type': 'Product',
            name: formattedProductName,
            ...(cleanProductBrand
              ? {
                  brand: {
                    '@type': 'Brand',
                    name: cleanProductBrand,
                  },
                }
              : {}),
            ...productJsonLdIdentifiers,
            ...(cleanCategoryLabel ? { category: cleanCategoryLabel } : {}),
            url: canonicalUrl,
            description: productDescription,
            ...(jsonLdProductImages.length > 0
              ? { image: jsonLdProductImages }
              : {}),
            // Only with a buyable VND price: a lowPrice of 0 or PCT rate is not a VND offer.
            ...(currentMinPrice > 0 && effectiveCurrency === 'VND'
              ? {
                  offers: {
                    '@type': 'AggregateOffer',
                    priceCurrency: 'VND',
                    lowPrice: currentMinPrice,
                    highPrice: marketStats.maxPrice,
                    // Sellers, like "N nơi bán": one store's several listings of
                    // the model are one offer to a shopper.
                    offerCount: sellerCount,
                    availability: 'https://schema.org/InStock',
                    ...(offerPriceValidUntil
                      ? { priceValidUntil: offerPriceValidUntil }
                      : {}),
                    ...(isPhysicalProduct
                      ? { itemCondition: 'https://schema.org/NewCondition' }
                      : {}),
                    ...(verifiedJsonLdOffers.length > 0
                      ? { offers: verifiedJsonLdOffers }
                      : {}),
                  },
                }
              : {}),
            ...(aggregateRating ? { aggregateRating } : {}),
            ...(positiveNotes ? { positiveNotes } : {}),
            ...(negativeNotes ? { negativeNotes } : {}),
            ...(jsonLdReviews.length > 0 ? { review: jsonLdReviews } : {}),
            ...buildItemRelationStructuredDataLinks({
              schemaType: 'Product',
              itemRelations,
              selfUrl: canonicalUrl,
              sourceCategorySlug: categorySlug,
            }),
          });

  // Neutral Market Price Reference Strip targets
  const renderPriceHistory = (v: {
    product: { name: string };
    offers: typeof offers;
    priceHistory: typeof priceHistory;
    minPrice: number;
    radarSignal: typeof radarSignal;
  }) => (
    <PriceHistorySection
      productName={v.product.name}
      categorySlug={categorySlug}
      currency={resolveListingPriceCurrency({
        categorySlug,
        currency: v.offers[0]?.currency ?? effectiveCurrency,
        metadata: product.metadata,
      })}
      // Its "current lowest" is the page's "from" price (DOS/Rate#1141).
      history={compactPriceHistoryForClient({
        ...v.priceHistory,
        currentMinPrice: v.minPrice > 0 ? v.minPrice : null,
      })}
      radarSignal={v.radarSignal}
      offers={compactOffersForPriceHistory(v.offers)}
    />
  );
  const renderOffersBody = (v: {
    product: { name: string; slug: string };
    offers: typeof offers;
    priceHistory: typeof priceHistory;
    radarSignal: typeof radarSignal;
    emptyText: string;
  }) => (
    <>
      <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
        <div>
          <span className="rate-eyebrow mb-[4px] block! text-fg-secondary!">
            {t('offersEyebrow')}
          </span>
          <h2 className="m-[0px]! flex items-center gap-[8px] text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
            <HomeIcon name="shieldCheck" />{' '}
            {t('offersTitle', { count: v.offers.length })}
          </h2>
        </div>
        <Badge variant="secondary">{t('offersMedianBadge')}</Badge>
      </div>

      {v.offers.length === 0 ? (
        <p className="mb-[0px]! text-fg-secondary!">{v.emptyText}</p>
      ) : (
        <ProductOffersExplorer
          productName={v.product.name}
          productSlug={v.product.slug}
          offers={compactOffersForOffersExplorer(v.offers)}
          byOffer={compactByOfferForOffersExplorer(v.priceHistory.byOffer)}
          radarSignal={v.radarSignal}
          storeBrandByPlatform={buildOfferStoreBrandMap(v.offers)}
        />
      )}
    </>
  );
  const pageEmptyOffersText = saleStateKey
    ? tSale(`${saleStateKey}Hint`)
    : t('noOffersYet');
  const variantPanelInput = (v: ItemPageVariant) => ({
    product: withFormattedDisplayName(v.product, locale, { categorySlug }),
    offers: v.offers,
    priceHistory: v.priceHistory,
    radarSignal: compactRadarSignalForClient(v.radarSignal),
    minPrice: freshMarketStats(productMarketStats(v.product), v.offers)
      .minPrice,
    emptyText:
      v.product.id === product.id ? pageEmptyOffersText : t('noOffersYet'),
  });
  // The price strip of one size: price, range, all-time low, size-scoped
  // PriceWatchButton (when isItemGroup is true), and audit/export controls;
  // an Item page renders it once per size (#1154).
  const renderPriceStrip = (v: {
    product: typeof product;
    offers: typeof offers;
    priceHistory: typeof priceHistory;
    radarSignal: typeof radarSignal;
    stats: typeof marketStats;
    saleState: typeof saleState;
    saleStateKey: typeof saleStateKey;
  }) => {
    if (isOrganization || (isPlace && v.offers.length === 0)) {
      return null;
    }
    return (
      <PriceStrip>
        <PriceStripHeader>
          {v.stats.sellerCount > 0 && (
            <PriceStripLabel className="min-h-[40px] leading-[20px] sm:min-h-0">
              <span className="inline-flex flex-wrap items-center gap-[6px]">
                <span>
                  {t('priceReferenceLabel', { count: v.stats.sellerCount })}
                </span>
                <InfoTip
                  label={t('verifiedPriceInfoLabel')}
                  text={t('verifiedPriceInfo')}
                  testId="pdv-verified-price-info"
                />
              </span>
            </PriceStripLabel>
          )}
          <PriceStripRow>
            <PriceStripValue>
              {v.stats.minPrice > 0 ? (
                formatListingPrice(
                  v.stats.minPrice,
                  effectiveCurrency,
                  locale,
                  {
                    categorySlug,
                    priceUnit: effectivePriceUnit,
                  }
                )
              ) : v.saleStateKey ? (
                <span data-sale-state={v.saleState}>
                  {tSale(v.saleStateKey)}
                </span>
              ) : (
                t('priceNoneInStock')
              )}
            </PriceStripValue>
            {v.stats.minPrice > 0 && v.stats.minPrice !== v.stats.maxPrice && (
              <PriceStripRange>
                ~{' '}
                {formatListingPrice(
                  v.stats.maxPrice,
                  effectiveCurrency,
                  locale,
                  { categorySlug, priceUnit: effectivePriceUnit }
                )}
              </PriceStripRange>
            )}
            {!isPlace &&
              !isSavings &&
              v.priceHistory.lowestEverPrice != null &&
              v.priceHistory.lowestEverPrice > 0 && (
                <Badge variant="success">
                  {effectiveHasUnitSuffix
                    ? t('allTimeLowBadgeCurrency', {
                        price: formatListingPrice(
                          v.priceHistory.lowestEverPrice,
                          effectiveCurrency,
                          locale,
                          { categorySlug, priceUnit: effectivePriceUnit }
                        ),
                      })
                    : t('allTimeLowBadge', {
                        price: formatNumber(
                          v.priceHistory.lowestEverPrice,
                          locale
                        ),
                      })}
                </Badge>
              )}
          </PriceStripRow>
        </PriceStripHeader>
        <PriceStripActions>
          {isItemGroup && !isSavings && v.stats.minPrice > 0 && (
            <PriceWatchButton
              slug={v.product.slug}
              name={v.product.name}
              brand={v.product.brand}
              categoryPath={categoryBasePath}
              thumbnail={productImageUrl(v.product)}
              currentMinPrice={v.stats.minPrice}
              currency={effectiveCurrency}
              priceUnit={effectivePriceUnit}
              size="sm"
            />
          )}
          {!isPlace && (
            <Button variant="outline" size="sm" asChild>
              <a href="#pdv-price-history">
                {t('auditPriceBtn', { count: v.offers.length })}
              </a>
            </Button>
          )}
          <ProductShareAuditButton
            slug={v.product.slug}
            name={v.product.name}
            brand={v.product.brand}
            modelKey={v.product.model_key}
            userScore5={displayUserRating}
            expertScore10={expertRating10}
            isAutomatedBenchmark={isAutomatedBenchmarkOnly}
            expertScoreOrigin={expertScoreOrigin}
            authenticReviews={authenticCount}
            minPriceVnd={v.stats.minPrice}
            currency={effectiveCurrency}
            categorySlug={categorySlug}
            offerCount={v.stats.sellerCount}
            keySpecLine={keySpecLine}
            radarSignal={v.radarSignal}
          />
        </PriceStripActions>
      </PriceStrip>
    );
  };
  const variantStripInput = (v: ItemPageVariant) => {
    const inStock = v.offers.filter((o) => isOfferCurrent(o));
    const stats = freshMarketStats(productMarketStats(v.product), v.offers);
    const sizeSaleState = masterSaleState({
      minPrice: stats.minPrice,
      listingCount: listingCountForSaleState(v.offers.length, inStock.length),
      metadata: v.product.metadata,
      availabilityStatus: (v.product.specifications as ProductSpecifications)
        ?.availability?.status,
    });
    return {
      product: withFormattedDisplayName(v.product, locale, { categorySlug }),
      offers: v.offers,
      priceHistory: v.priceHistory,
      radarSignal: compactRadarSignalForClient(v.radarSignal),
      stats,
      saleState: sizeSaleState,
      saleStateKey:
        sizeSaleState === 'on_sale' ? null : saleStateLabelKey(sizeSaleState),
    };
  };
  const defaultVariantKey =
    renderedSize?.variant.variant_key ??
    (itemRoute?.kind === 'render' ? itemRoute.variantKey : '');
  // Multi-size Items (above 1 size, DOS/Rate#7074) render only the active size
  // here; off-screen sizes load when picked from a cached route so the RSC
  // payload does not grow with every size (#1285).
  const defaultSize = itemVariants.find(
    (v) => v.variant.variant_key === defaultVariantKey
  );
  const lazySizes =
    isItemGroup &&
    defaultSize !== undefined &&
    shouldLazyLoadSizes(
      itemVariants.length,
      itemVariants.length > LAZY_ITEM_SIZES_ABOVE
        ? 0
        : itemSizePanelBytes(itemVariants.filter((v) => v !== defaultSize))
    );
  const sizeSlugs = Object.fromEntries(
    itemVariants.map((v) => [v.variant.variant_key, v.variant.slug])
  );
  const sizeStripContext = {
    categoryPath: categoryBasePath,
    priceUnit: effectivePriceUnit,
    userScore5: displayUserRating,
    expertScore10: expertRating10,
    isAutomatedBenchmark: isAutomatedBenchmarkOnly,
    expertScoreOrigin,
    authenticReviews: authenticCount,
    keySpecLine,
  };
  const renderSizePanels = (
    kind: ItemSizePanelKind,
    render: (v: ItemPageVariant) => React.ReactNode
  ) =>
    lazySizes && defaultSize ? (
      <ItemLazySizePanel
        kind={kind}
        defaultKey={defaultVariantKey}
        defaultNode={render(defaultSize)}
        slugs={sizeSlugs}
        context={sizeStripContext}
      />
    ) : (
      <ItemVariantPanels
        defaultKey={defaultVariantKey}
        panels={itemVariants.map((v) => ({
          key: v.variant.variant_key,
          node: render(v),
        }))}
      />
    );

  const peerItemSlugMap = buildPeerItemSlugMap(
    { slug: product.slug, itemSlug: currentItemSlug },
    relatedCompetitors
  );
  const hasMultipleRouteVariants =
    isItemGroup ||
    (itemRoute?.kind === 'render' && itemRoute.variants.length > 1);
  const currentCompareRow = {
    id: product.id,
    slug: product.slug,
    item_slug: currentItemSlug,
    ...(hasMultipleRouteVariants && defaultVariantKey
      ? { variant_key: defaultVariantKey }
      : {}),
  };
  const { count: currentCompareCount } = buildPeerCompareLink(
    categorySlug,
    [currentCompareRow],
    1
  );
  const { href: compareAllHref, count: compareAllCount } = buildPeerCompareLink(
    categorySlug,
    [currentCompareRow, ...relatedCompetitors],
    4
  );
  const topPeerForCombo = relatedCompetitors[0];
  const topPeerComboSlug = topPeerForCombo
    ? resolveCanonicalPeerSlug({
        slug: topPeerForCombo.slug,
        item_slug: catalogRowSlug(topPeerForCombo),
      }) || topPeerForCombo.slug
    : null;
  const comboCartHref = buildWatchlistComboHref(
    topPeerComboSlug ? [product.slug, topPeerComboSlug] : [product.slug],
    { minItems: 1 }
  );

  const heroSellerCount =
    heroStats.sellerCount > 0 ? heroStats.sellerCount : offers.length;
  const meaningfulVariantName = resolveDisplayVariantName(product.variant_name);
  const singleVariantLabel =
    !isItemGroup && !variantLinks ? meaningfulVariantName : null;
  // Color names in the page's language (DOS/Rate#2634).
  const productColors = Array.isArray(product.colors)
    ? localizeColorNames(product.colors, locale)
    : [];
  const hasVariantStrip = Boolean(
    variantLinks ||
    isItemGroup ||
    singleVariantLabel ||
    productColors.length > 0
  );
  const confidenceDotClass =
    bayesianSummary.confidenceTier === 'high'
      ? 'bg-status-good-fg'
      : bayesianSummary.confidenceTier === 'medium'
        ? 'bg-fg-muted'
        : 'bg-status-warn-fg';
  const sidebarScoreInfoText = `${t('scoreFilterInfo')} ${t(
    isAutomatedBenchmarkOnly ? 'automatedBenchmarkInfo' : 'expertScoreInfo'
  )} ${
    bayesianSummary.effectiveWeightSum > 0
      ? t('bayesianConfidenceInfoWithPct', {
          pct: formatPercent(
            Math.round(bayesianSummary.confidenceRatio * 100),
            locale
          ),
        })
      : t('bayesianConfidenceInfo')
  }`;
  const expertReviewCount =
    externalExpertCitations.length > 0 ? externalExpertCitations.length : null;
  const rawProductDescription = (product as { description?: unknown })
    .description;
  const heroAboutSummary =
    (typeof rawProductDescription === 'string' && rawProductDescription.trim()
      ? rawProductDescription.trim()
      : null) ||
    (typeof product.expert_review_summary === 'string' &&
    product.expert_review_summary.trim()
      ? product.expert_review_summary.trim()
      : null) ||
    (keySpecLine && keySpecLine.trim() ? keySpecLine.trim() : null);

  const speakableSelectors: string[] = ['h1'];
  if (displayUserRating > 0 || expertRating10 != null) {
    speakableSelectors.push('.rate-pdv-hero-score');
  }
  if (
    (!isOrganization && heroStats.minPrice > 0 && heroStats.sellerCount > 0) ||
    (isPlace && Boolean(heroPlacePriceFormatted))
  ) {
    speakableSelectors.push('.rate-pdv-price-line');
  }

  const productMeta =
    product.metadata &&
    typeof product.metadata === 'object' &&
    !Array.isArray(product.metadata)
      ? (product.metadata as Record<string, unknown>)
      : null;
  const sameAsCandidates: Array<string | null | undefined> = [];
  const pushSameAsCandidate = (value: unknown) => {
    if (typeof value === 'string') {
      sameAsCandidates.push(value);
    } else if (Array.isArray(value)) {
      const cap = Math.min(value.length, 16);
      for (let i = 0; i < cap; i += 1) {
        if (!Object.hasOwn(value, i)) continue;
        const entry = value[i];
        if (typeof entry === 'string') sameAsCandidates.push(entry);
      }
    }
  };
  pushSameAsCandidate(placeDetail?.website);
  pushSameAsCandidate(specs?.custom_fields?.official_website);
  if (productMeta) {
    pushSameAsCandidate(productMeta.official_website);
    pushSameAsCandidate(productMeta.official_url);
    pushSameAsCandidate(productMeta.wikipedia_url);
    pushSameAsCandidate(productMeta.wikidata_url);
    pushSameAsCandidate(productMeta.same_as);
    pushSameAsCandidate(productMeta.sameAs);
  }

  const placeUpdatedAt =
    placeDetail &&
    typeof placeDetail === 'object' &&
    'updated_at' in placeDetail
      ? (placeDetail as { updated_at?: string | null }).updated_at
      : null;
  const webPageDescription =
    typeof structuredDataEntityNode.description === 'string' &&
    structuredDataEntityNode.description.trim()
      ? structuredDataEntityNode.description
      : productDescription;
  const normalizedLocale = normalizeRateLocale(locale);
  const chainBranchesItemListNode =
    isChainEntity && chainBranches.branches.length > 0
      ? buildChainBranchesItemListJsonLd({
          canonicalUrl,
          chainName: displayName,
          locale: normalizedLocale,
          branches: chainBranches.branches,
          totalBranches: chainBranches.total,
        })
      : null;
  const structuredDataGraph = buildProductDetailJsonLd({
    canonicalUrl,
    locale: normalizedLocale,
    name: displayName,
    description: webPageDescription,
    breadcrumbs: [
      { name: t('breadcrumbHome'), item: 'https://rate.vn' },
      {
        name: localizedCategoryLabel,
        item: `https://rate.vn${categoryBasePath}`,
      },
      { name: displayName, item: canonicalUrl },
    ],
    updatedAtCandidates: [
      itemPage?.item.updated_at,
      product.updated_at,
      placeUpdatedAt,
      ...itemVariants.map((v) => v.product.updated_at),
    ],
    defaultOfferPriceValidUntil:
      groupOfferPriceValidUntil ?? offerPriceValidUntil,
    speakableSelectors,
    sameAs: sameAsCandidates,
    entityNode: structuredDataEntityNode,
    ...(chainBranchesItemListNode
      ? { extraGraphNodes: [chainBranchesItemListNode] }
      : {}),
  });

  // Server-rendered sidebar data (Mockup v5, DOS/Rate#3427): capped strictly
  // to stay well within the product HTML budget with 0 KB new client JS.
  const sidebarWebsite = sanitizePlaceWebsiteUrl(
    placeDetail?.website ?? specs?.custom_fields?.official_website
  );
  const sidebarWebsiteLabel = sidebarWebsite
    ? sidebarWebsite.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/+$/, '')
    : null;
  const sidebarPhone = sanitizePlacePhone(
    placeDetail?.phone ?? specs?.custom_fields?.hotline
  );
  const sidebarAddress =
    typeof placeDetail?.address === 'string' && placeDetail.address.trim()
      ? placeDetail.address.trim()
      : null;
  const sidebarCoords = sanitizePlaceCoordinates(
    placeDetail?.geo_lat,
    placeDetail?.geo_lng
  );
  const comparableInStockOffers = inStockOffers.filter(
    (o) => !isOfferNonNew(o)
  );
  const sidebarBaitIds = implausiblyLowOfferIds(comparableInStockOffers);
  const sidebarCheapestOffers = !isNonRetailEntity
    ? comparableInStockOffers
        .filter(
          (o) =>
            typeof o.price_current === 'number' &&
            Number.isFinite(o.price_current) &&
            o.price_current > 0 &&
            !isOfferImplausiblyLowAgainstInStock(
              o,
              comparableInStockOffers,
              sidebarBaitIds
            )
        )
        .slice()
        .sort((a, b) => a.price_current - b.price_current)
        .slice(0, 3)
    : [];
  const sidebarTopReview =
    reviews
      .filter(
        (r) =>
          r.include_in_rating &&
          r.helpfulness_weight > 0 &&
          typeof r.comment === 'string' &&
          r.comment.trim().length > 0
      )
      .slice()
      .sort(
        (a, b) =>
          (b.upvotes ?? 0) - (a.upvotes ?? 0) ||
          b.helpfulness_weight - a.helpfulness_weight
      )[0] ?? null;
  const sidebarTopReviewExcerpt = sidebarTopReview
    ? (() => {
        const cleaned = sidebarTopReview.comment.trim().replace(/\s+/g, ' ');
        return cleaned.length > 140
          ? `${cleaned.slice(0, 137).trimEnd()}...`
          : cleaned;
      })()
    : null;
  const sidebarRelatedPeers = relatedCompetitors.slice(0, 3);
  const renderRoleIcon = (kind: 'user' | 'expert', muted = false) => (
    <span
      className={`rate-pdv-role-ico is-${kind}${muted ? ' is-muted' : ''}`}
      aria-hidden="true"
    >
      <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
        <path
          d={
            kind === 'user'
              ? 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6m-5 6a5 5 0 0 1 10 0z'
              : 'M8 1 1 4.5 8 8l5.7-2.85V10h1.3V4.5zM3.5 7.4v3.1C3.5 12 5.5 13.5 8 13.5s4.5-1.5 4.5-3V7.4L8 9.6z'
          }
        />
      </svg>
    </span>
  );
  const userRoleIcon = renderRoleIcon('user');
  const expertRoleIcon = renderRoleIcon('expert');
  const hasSidebarUserScore = displayUserRating > 0;
  const sidebarExpertStars5 = expertScore10ToStars5(expertRating10);
  const hasSidebarExpertScore = sidebarExpertStars5 != null;
  const sidebarExpertRoleLabel = t(
    isAutomatedBenchmarkOnly
      ? 'sidebarAutomatedBenchmarkRoleLabel'
      : 'sidebarExpertRoleLabel'
  );
  const sidebarUserEmptyAriaLabel = `${t('sidebarUserRoleLabel')}: ${tStarRating('empty')}`;
  const sidebarExpertEmptyAriaLabel = `${sidebarExpertRoleLabel}: ${tStarRating('empty')}`;

  // Hoist spec/custom-field group counts so the hero jump nav (#specs-section)
  // and the specs card share the exact same visibility condition (#2082).
  const specUi = getSpecUiDictionary(locale, {
    nonRetail: isNonRetailEntity,
  });
  const specGroups = buildProductSpecGroups({
    specs,
    keySpecs,
    product,
    template: specTemplate,
    ui: specUi,
    locale,
  });
  const hasCustomFields = customFieldRows.length > 0;
  const totalSpecGroups = specGroups.length + (hasCustomFields ? 1 : 0);
  const uniqueReversePortfolioCount = new Set(
    itemRelations.reverse
      .filter(
        (rel) =>
          !(isChainEntity || isBankEntity) ||
          rel.relation_type !== 'part_of_chain'
      )
      .map((rel) => rel.item.id)
  ).size;

  const heroMediaTransitionName = buildProductMediaViewTransitionName(
    slug || product.slug
  );
  const heroCreditNode = heroCredit ? (
    <p className="mt-[8px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
      {t.rich('imageCredit', {
        author: heroCredit.author,
        license: heroCredit.license,
        name: (chunks) => <span lang={heroCredit.authorLang}>{chunks}</span>,
        source: (chunks) => (
          <a
            href={heroCredit.sourceUrl}
            rel="noopener noreferrer"
            data-slot="link"
            className="text-fg-secondary underline hover:text-fg-primary"
          >
            {chunks}
          </a>
        ),
        licenseLink: (chunks) => (
          <a
            href={heroCredit.licenseUrl}
            rel="noopener noreferrer license"
            data-slot="link"
            className="text-fg-secondary underline hover:text-fg-primary"
          >
            {chunks}
          </a>
        ),
      })}
    </p>
  ) : placePhotoAttribution && !placePhotoBridge?.cover ? (
    <p
      data-testid="place-photo-attribution"
      className="mt-[8px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!"
    >
      {placePhotoAttribution.kind === 'wikimedia_commons'
        ? t.rich(
            (placePhotoAttribution.author ??
              placePhotoAttribution.displayCredit)
              ? 'placePhotoCreditWikimedia'
              : 'placePhotoCreditWikimediaNoAuthor',
            {
              author:
                placePhotoAttribution.author ??
                placePhotoAttribution.displayCredit ??
                '',
              license: placePhotoAttribution.license,
              source: (chunks) => (
                <a
                  href={placePhotoAttribution.sourceUrl}
                  rel="noopener noreferrer"
                  data-slot="link"
                  className="text-fg-secondary underline hover:text-fg-primary"
                >
                  {chunks}
                </a>
              ),
              licenseLink: (chunks) =>
                placePhotoAttribution.licenseUrl ? (
                  <a
                    href={placePhotoAttribution.licenseUrl}
                    rel="noopener noreferrer license"
                    data-slot="link"
                    className="text-fg-secondary underline hover:text-fg-primary"
                  >
                    {chunks}
                  </a>
                ) : (
                  <span>{chunks}</span>
                ),
            }
          )
        : t.rich('placePhotoCreditOfficial', {
            host: placePhotoAttribution.host,
            source: (chunks) => (
              <a
                href={placePhotoAttribution.sourceUrl}
                rel="noopener noreferrer"
                data-slot="link"
                className="text-fg-secondary underline hover:text-fg-primary"
              >
                {chunks}
              </a>
            ),
          })}
    </p>
  ) : null;
  const heroGalleryNode = (
    <ProductHeroGallery
      images={heroGalleryImages}
      primarySrcSet={heroSrcSet}
      primarySizes={heroSizes}
      fallbackSrcs={heroFallbackImages}
      alt={displayName}
      categorySlug={categorySlug}
      entityType={product.entity_type}
      {...(hasOfficialLogoImage(product.metadata)
        ? {
            hasOfficialLogo: true,
            officialLogoUrl: officialLogoUrl(product.metadata),
          }
        : {})}
      zoomLabel={t('galleryZoomLabel')}
      closeLabel={t('galleryCloseLabel')}
      prevLabel={t('galleryPrevLabel')}
      nextLabel={t('galleryNextLabel')}
      thumbLabelPrefix={t('galleryThumbLabel')}
      morePhotosLabel={
        heroGalleryImages.length > 5
          ? t('galleryMorePhotos', {
              count: heroGalleryImages.length - 5,
            })
          : undefined
      }
      fallback={
        <div className="flex items-center justify-center py-[24px]">
          <ImagePlaceholder
            category={categorySlug}
            entityType={product.entity_type}
            size="lg"
          />
        </div>
      }
      credit={
        mainImage && heroCreditNode
          ? { forUrl: mainImage, node: heroCreditNode }
          : undefined
      }
    />
  );
  const googleBridgeLabels = {
    photoBy: t('googlePhotoBy', { name: '{name}' }),
    viewOnMaps: t('googlePhotoMaps'),
    source: t('googlePhotoSource'),
    more: t('googlePhotosMore'),
    hide: t('googlePhotosHide'),
    loading: t('googlePhotosLoading'),
    none: t('googlePhotosNone'),
  };
  const hasReverseRelations =
    itemRelations.reverse.length > 0 ||
    itemRelations.reverse_stats.some((s) => s.item_count > 0);
  const showChainBranches =
    (isChainEntity || isBankEntity) &&
    (chainBranches.total > 0 || chainBranches.branches.length > 0);
  const hasOffersOrHistory =
    !isNonRetailEntity ||
    (!isOrganization && offers.length > 0) ||
    (!isOrganization && Boolean(itemPage && itemPage.unknownOffers.length > 0));
  const showValueCalculator =
    !isNonRetailEntity &&
    effectiveCurrency !== 'PCT' &&
    !isServiceCategorySlug(categorySlug) &&
    !isWaveE3CategorySlug(categorySlug) &&
    Number.isFinite(currentMinPrice) &&
    currentMinPrice > 0 &&
    currentMinPrice <= MAX_VALID_VND_PRICE;
  // No price-drop alert on a deposit: it would fire when the rate falls.
  const showPriceWatch = isSavings
    ? false
    : isItemGroup
      ? itemVariants.some(
          (v) =>
            freshMarketStats(productMarketStats(v.product), v.offers).minPrice >
            0
        )
      : !isOrganization && heroStats.minPrice > 0;
  const showHeroWatchlist =
    !isNonRetailEntity &&
    !isServiceEntity &&
    !isPlaceCategorySlug(categorySlug);
  const quickActionItem = {
    slug: product.slug,
    name: formattedProductName,
    brand: product.brand,
    thumbnail: productImageUrl(product),
    min_price: currentMinPrice,
    currency: effectiveCurrency,
    categoryPath: categoryBasePath,
    ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
  };
  const quickActionVariantProps =
    isItemGroup && itemVariants.length > 1
      ? {
          defaultVariantKey,
          variantItems: Object.fromEntries(
            itemVariants.map((v) => {
              const vStats = freshMarketStats(
                productMarketStats(v.product),
                v.offers
              );
              const vPrice = vStats.minPrice;
              const vCurrency = resolveListingPriceCurrency({
                categorySlug,
                offers: v.offers,
                currency: effectiveCurrency,
              });
              const vDisplayProduct = withFormattedDisplayName(
                v.product,
                locale,
                { categorySlug }
              );
              return [
                v.variant.variant_key,
                {
                  slug: v.variant.slug,
                  name: vDisplayProduct.name,
                  brand: v.product.brand,
                  thumbnail: productImageUrl(v.product),
                  min_price: vPrice,
                  currency: vCurrency,
                  categoryPath: categoryBasePath,
                  ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
                },
              ];
            })
          ),
        }
      : {};
  const compactProductPoints = compactProductPointsForClient(
    productPointsData.rows
  );
  const extraPointCriterionKeys: string[] = [];
  for (const row of compactProductPoints) {
    if (row.criterion_key) extraPointCriterionKeys.push(row.criterion_key);
  }
  for (const rev of reviews) {
    if (rev.criteria_ratings && typeof rev.criteria_ratings === 'object') {
      for (const k of Object.keys(rev.criteria_ratings)) {
        extraPointCriterionKeys.push(k);
      }
    }
  }

  const forceReviewFormV2 =
    isNonRetailEntity || (offers.length === 0 && heroStats.minPrice <= 0);
  const normalizedReviewCategory =
    typeof reviewCategory === 'string'
      ? reviewCategory.trim().toLowerCase()
      : '';
  // JReviewsSection mounts ReviewFormV2 whenever the category has rating
  // criteria (isReviewFormV2Enabled() defaults on, and useV2Editor checks
  // hasRatingCriteria || rev.criteria_version != null) or when paginated
  // reviews could include a v2 review, so keep reviews.v2* keys whenever
  // ReviewFormV2 can render and omit them otherwise (#3844).
  const useReviewFormV2Messages =
    (normalizedReviewCategory.length > 0 &&
      hasRatingCriteria(normalizedReviewCategory)) ||
    reviewPage.nextCursor != null ||
    reviewPage.totalCount > reviews.length ||
    reviews.some((rev) => rev.criteria_version != null);
  const compactReviews = compactReviewsForClient(reviews);
  const rawObjectiveAutomatedCriteriaScores = isAutomatedBenchmarkOnly
    ? filterExpertCriteriaScoresForOrigin(
        product.expert_criteria_scores,
        reviewCategory ?? categorySlug,
        true
      )
    : undefined;
  const objectiveAutomatedCriteriaScores =
    rawObjectiveAutomatedCriteriaScores &&
    typeof rawObjectiveAutomatedCriteriaScores === 'object' &&
    !Array.isArray(rawObjectiveAutomatedCriteriaScores)
      ? (rawObjectiveAutomatedCriteriaScores as Record<string, unknown>)
      : undefined;
  const hasObjectiveAutomatedCriteriaScores = Boolean(
    objectiveAutomatedCriteriaScores &&
    Object.keys(objectiveAutomatedCriteriaScores).length > 0
  );
  const effectiveReviewCriteriaCategory = reviewCategory ?? categorySlug;
  const shouldIncludeStoredCommunityCriteria =
    authenticCount > 0 &&
    (reviewPage.nextCursor != null || reviewPage.totalCount > reviews.length);
  const storedCommunityCriteriaScores = shouldIncludeStoredCommunityCriteria
    ? extractStoredCommunityCriteria5(
        product.criteria_scores,
        effectiveReviewCriteriaCategory,
        getRatingCriteria(effectiveReviewCriteriaCategory).map((c) => c.key),
        1
      )
    : undefined;
  const hasStoredCommunityCriteriaScores = Boolean(
    storedCommunityCriteriaScores &&
    Object.keys(storedCommunityCriteriaScores).length > 0
  );
  const hasStoredAuthenticCount =
    typeof product.authentic_review_count === 'number' &&
    Number.isFinite(product.authentic_review_count) &&
    product.authentic_review_count > 0;
  const hasSocialReviews =
    typeof socialSummary?.social_review_count === 'number' &&
    Number.isFinite(socialSummary.social_review_count) &&
    socialSummary.social_review_count > 0;
  const hasUnloadedReviews =
    reviewPage.nextCursor != null || reviewPage.totalCount > reviews.length;
  const storedUserRatingWeighted = normalizeCompareFiveStarRating(
    product.user_rating_weighted
  );
  const jReviewsSectionProps = {
    masterProductId: product.id,
    categorySlug: isCanonicalCategorySlug(categorySlug)
      ? categorySlug
      : undefined,
    productSlug: product.slug,
    productName: formattedProductName,
    averageRating: resolveMarketplaceAverageRating5(product),
    reviewCategorySlug: reviewCategory,
    userRatingWeighted: displayUserRating || null,
    storedUserRatingWeighted:
      storedUserRatingWeighted > 0 ? storedUserRatingWeighted : null,
    ratingScore: storedRating || null,
    expertRating: resolveCompareExpertRating5(product),
    expertReviewSummary: product.expert_review_summary || null,
    expertCitations,
    isAutomatedBenchmarkOnly,
    ...(hasObjectiveAutomatedCriteriaScores
      ? { expertCriteriaScores: objectiveAutomatedCriteriaScores }
      : {}),
    ...(hasStoredCommunityCriteriaScores
      ? { communityCriteriaScores: storedCommunityCriteriaScores }
      : {}),
    authenticReviewCount: authenticCount,
    authenticReviewCountIsStored: hasStoredAuthenticCount,
    ignoredReviewCount: ignoredCount,
    hasMultipleVariants: hasMultipleRouteVariants,
    hasSocialReviews,
    reviews: compactReviews,
    starCounts: reviewStarCounts,
    initialNextCursor: reviewPage.nextCursor,
    totalReviewCount: reviewPage.totalCount,
    summary: reviewSummary,
    productPoints: compactProductPoints,
    productPointsReviewCount: productPointsData.reviewCount,
    radarSignal,
    useReviewFormV2: forceReviewFormV2,
  };

  const jumpNavItems: ProductDetailJumpItem[] = [];
  if (
    (!isPlace || showPlaceDetails) &&
    (!isOrganization || totalSpecGroups > 0)
  ) {
    jumpNavItems.push({
      id: isPlace ? 'place-details-section' : 'specs-section',
      label: isPlace
        ? t('jumpNavPlaceDetails')
        : isOrganization
          ? t('jumpNavOrgProfile')
          : t('jumpNavSpecs'),
    });
  }
  if (uniqueReversePortfolioCount > 0) {
    jumpNavItems.push({
      id: 'related-portfolio-section',
      label: isBankEntity
        ? tBank('jumpNavBankProducts', {
            count: uniqueReversePortfolioCount,
          })
        : isHostingProviderEntity || isTelecomProviderEntity
          ? tBank('jumpNavServicePlans', {
              count: uniqueReversePortfolioCount,
            })
          : t('jumpNavRelatedPortfolio', {
              count: uniqueReversePortfolioCount,
            }),
    });
  }
  if (
    (isChainEntity || isBankEntity) &&
    (chainBranches.total > 0 || chainBranches.branches.length > 0)
  ) {
    jumpNavItems.push({
      id: 'chain-branches-section',
      label: t('jumpNavChainBranches', {
        count: Math.max(chainBranches.total, chainBranches.branches.length),
      }),
    });
  }
  jumpNavItems.push({
    id: 'jreviews-section',
    label: t('jumpNavReviews', { count: authenticCount }),
  });
  if (!isNonRetailEntity) {
    jumpNavItems.push({
      id: 'pdv-price-history',
      label: t('jumpNavPriceHistory'),
    });
  }
  if (!isNonRetailEntity || (!isOrganization && offers.length > 0)) {
    jumpNavItems.push({
      id: 'offers-table',
      label: t('jumpNavOffers', { count: heroSellerCount }),
    });
  }

  return (
    <ProductDetailClientMessages
      scope={
        isChainEntity
          ? 'chainDetail'
          : isOrganization
            ? 'bankDetail'
            : 'productDetail'
      }
      options={{
        categorySlug,
        reviewCategorySlug: reviewCategory,
        hasOffersOrHistory,
        showValueCalculator,
        lazySizes,
        hasReverseRelations,
        showChainBranches,
        showPriceWatch,
        showSocialSignals: true,
        useReviewFormV2: useReviewFormV2Messages,
        extraPointCriterionKeys,
      }}
    >
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <ScrollReadingProgress />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: serializeSafeJsonLd(structuredDataGraph),
          }}
        />
        <div className="mx-auto w-full max-w-[1320px] px-[12px] pt-[16px] pb-[calc(76px+env(safe-area-inset-bottom,0px))] sm:px-[16px] md:py-[48px]">
          {/* Breadcrumb */}
          <nav
            aria-label={t('breadcrumbAriaLabel')}
            data-testid="breadcrumb"
            className="mb-[8px] md:mb-[16px]"
          >
            <ol className="m-[0px]! flex list-none! flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
              <li>
                <IntentLink
                  href="/"
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline sm:min-h-[24px] lg:min-h-0"
                >
                  {t('breadcrumbHome')}
                </IntentLink>
              </li>
              <li aria-hidden="true" className="text-fg-secondary">
                /
              </li>
              <li>
                <IntentLink
                  href={categoryBasePath}
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline sm:min-h-[24px] lg:min-h-0"
                >
                  {localizedCategoryLabel}
                </IntentLink>
              </li>
              <li aria-hidden="true" className="text-fg-secondary">
                /
              </li>
              <li aria-current="page" className="font-semibold text-fg-primary">
                {displayName}
              </li>
            </ol>
          </nav>

          {/* 2-Column Full-Height Page Shell (Mockup v5, DOS/Rate#3427) */}
          <div className="rate-pdv-shell grid min-w-0 max-w-full grid-cols-1 items-start gap-[16px] lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-[24px] xl:grid-cols-[minmax(0,1fr)_340px]">
            {/* Left Main Column */}
            <div className="flex min-w-0 max-w-full flex-col gap-[12px] md:gap-[20px]">
              {/* Hero Card: 2-Col Gallery Left + Product Info Right */}
              <section
                data-testid="pdv-hero-card"
                className="min-w-0 max-w-full overflow-x-clip rounded-[14px] border border-border-subtle bg-surface p-[16px] md:p-[24px]"
              >
                <div className="rate-pdv-hero-grid grid min-w-0 grid-cols-1 items-start gap-[10px] md:grid-cols-[minmax(0,340px)_minmax(0,1fr)] md:gap-[20px] xl:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
                  <div className="min-w-0 text-center">
                    {(() => {
                      const heroMediaContent =
                        placePhotoBridge &&
                        (placePhotoBridge.cover ||
                          placePhotoBridge.plan.gallery) ? (
                          <PlaceGooglePhotos
                            masterId={storedProduct.id}
                            alt={displayName}
                            cover={placePhotoBridge.cover}
                            mapsUri={placePhotoBridge.mapsUri}
                            showGallery={placePhotoBridge.plan.gallery}
                            labels={googleBridgeLabels}
                          >
                            {heroGalleryNode}
                          </PlaceGooglePhotos>
                        ) : (
                          heroGalleryNode
                        );
                      if (!heroMediaTransitionName) {
                        return heroMediaContent;
                      }
                      return (
                        <ViewTransition
                          name={heroMediaTransitionName}
                          share={PRODUCT_MEDIA_VT_SHARE_CLASS}
                          default="none"
                        >
                          <div
                            className="rate-pdv-hero-vt w-full"
                            style={
                              {
                                '--rate-vt-media': heroMediaTransitionName,
                              } as CSSProperties
                            }
                          >
                            {heroMediaContent}
                          </div>
                        </ViewTransition>
                      );
                    })()}
                  </div>

                  {/* Hero Right: Utility Row, Title, 1-Line Stars, About, Price, Variants */}
                  <div className="flex min-w-0 flex-col gap-[6px] md:gap-[10px]">
                    <div className="flex flex-wrap items-center justify-between gap-[8px]">
                      <div className="flex min-w-0 flex-wrap items-center gap-[6px]">
                        <CompareQuickToggle
                          compact
                          className="flex-wrap gap-[6px]"
                          includeWatchlist={showHeroWatchlist}
                          item={quickActionItem}
                          {...quickActionVariantProps}
                        />
                      </div>
                      {heroGalleryImages.length > 0 && (
                        <span className="rate-tabular text-[12px] font-semibold text-fg-secondary">
                          {t('heroPhotoCount', {
                            count: heroGalleryImages.length,
                          })}
                        </span>
                      )}
                    </div>

                    <h1 className="mt-[0px]! mb-[0px]! text-[22px]! leading-[1.2]! font-bold! tracking-[-0.02em] text-fg-primary! md:text-[26px]!">
                      {displayName}
                    </h1>

                    {(displayUserRating > 0 || expertRating10 != null) && (
                      <div
                        className="rate-pdv-hero-score"
                        data-testid="pdv-hero-score"
                      >
                        {displayUserRating > 0 && (
                          <span className="inline-flex items-center gap-[5px]">
                            {userRoleIcon}
                            <span className="sr-only">
                              {t('userWeightedScoreLabel')}:
                            </span>
                            <StarRating
                              value={displayUserRating}
                              count={authenticCount > 0 ? authenticCount : null}
                              size="sm"
                              title={t('userScoreHint')}
                            />
                          </span>
                        )}
                        {displayUserRating > 0 && expertRating10 != null && (
                          <span
                            aria-hidden="true"
                            className="text-fg-secondary"
                          >
                            ·
                          </span>
                        )}
                        {expertRating10 != null && (
                          <span className="inline-flex items-center gap-[5px]">
                            {expertRoleIcon}
                            <span className="sr-only">
                              {t(
                                isAutomatedBenchmarkOnly
                                  ? 'automatedBenchmarkScoreLabel'
                                  : 'expertScoreLabel'
                              )}
                              :
                            </span>
                            <StarRating
                              value={expertScore10ToStars5(expertRating10)}
                              count={expertReviewCount}
                              tone="expert"
                              size="sm"
                              title={t(
                                isAutomatedBenchmarkOnly
                                  ? 'automatedBenchmarkScoreHint'
                                  : 'expertScoreHint'
                              )}
                            />
                          </span>
                        )}
                      </div>
                    )}

                    {heroAboutSummary && (
                      <div className="hidden md:block">
                        <p className="m-[0px]! line-clamp-3 text-[14px]! leading-[1.5]! text-fg-secondary!">
                          <ContentText
                            text={heroAboutSummary}
                            locale={locale}
                          />
                        </p>
                      </div>
                    )}

                    {isOrganization &&
                      (() => {
                        const orgFields = specs?.custom_fields;
                        const orgWebsite = sanitizePlaceWebsiteUrl(
                          orgFields?.official_website
                        );
                        const rawOrgHq =
                          orgFields?.headquarters ??
                          orgFields?.headquarters_city;
                        const orgHq =
                          typeof rawOrgHq === 'string' && rawOrgHq.trim()
                            ? localizeVietnamCityNames(rawOrgHq.trim(), locale)
                            : null;
                        const orgTypeBadge = isBankEntity
                          ? formatBankTypeLabel(orgFields?.bank_type, locale)
                          : isHostingProviderEntity
                            ? formatHostingProviderTypeLabel(
                                orgFields?.hosting_provider_type,
                                locale
                              )
                            : isTelecomProviderEntity
                              ? formatTelecomProviderTypeLabel(
                                  orgFields?.telecom_provider_type,
                                  locale
                                )
                              : null;
                        const rawOrgFounded =
                          orgFields?.founded_year ??
                          orgFields?.established_year;
                        const parsedOrgFounded =
                          typeof rawOrgFounded === 'number'
                            ? rawOrgFounded
                            : typeof rawOrgFounded === 'string' &&
                                rawOrgFounded.trim()
                              ? Number(rawOrgFounded.trim())
                              : Number.NaN;
                        const orgFounded =
                          Number.isInteger(parsedOrgFounded) &&
                          parsedOrgFounded >= 1800 &&
                          parsedOrgFounded <= 2100
                            ? String(parsedOrgFounded)
                            : null;
                        const orgTicker =
                          typeof orgFields?.stock_ticker === 'string' &&
                          orgFields.stock_ticker.trim()
                            ? orgFields.stock_ticker.trim()
                            : null;
                        const orgDcLocations = isHostingProviderEntity
                          ? Array.isArray(orgFields?.datacenter_locations)
                            ? orgFields.datacenter_locations
                                .map((v) =>
                                  typeof v === 'string' ? v.trim() : ''
                                )
                                .filter(Boolean)
                                .map((v) => localizeVietnamCityNames(v, locale))
                                .join(', ')
                            : typeof orgFields?.datacenter_locations ===
                                  'string' &&
                                orgFields.datacenter_locations.trim()
                              ? localizeVietnamCityNames(
                                  orgFields.datacenter_locations.trim(),
                                  locale
                                )
                              : null
                          : null;
                        const rawOrgSla = orgFields?.sla_uptime_pct;
                        const parsedOrgSla =
                          typeof rawOrgSla === 'number'
                            ? rawOrgSla
                            : typeof rawOrgSla === 'string' && rawOrgSla.trim()
                              ? Number(rawOrgSla.trim().replace(',', '.'))
                              : Number.NaN;
                        const orgSla =
                          isHostingProviderEntity &&
                          Number.isFinite(parsedOrgSla) &&
                          parsedOrgSla > 0 &&
                          parsedOrgSla <= 100
                            ? `SLA ${formatPercent(parsedOrgSla, locale)}`
                            : null;
                        const orgHotline =
                          isTelecomProviderEntity &&
                          typeof orgFields?.hotline === 'string' &&
                          orgFields.hotline.trim()
                            ? orgFields.hotline.trim()
                            : null;
                        const orgAsn =
                          isTelecomProviderEntity &&
                          typeof orgFields?.asn_number === 'string' &&
                          orgFields.asn_number.trim()
                            ? orgFields.asn_number.trim().toUpperCase()
                            : null;
                        const orgMetaParts = [
                          orgTypeBadge,
                          orgHq,
                          orgFounded
                            ? `${t('orgFoundedPrefix')} ${orgFounded}`
                            : null,
                          orgDcLocations,
                          orgSla,
                          orgHotline,
                          orgAsn,
                          orgTicker,
                        ].filter(Boolean);
                        if (orgMetaParts.length === 0 && !orgWebsite)
                          return null;
                        return (
                          <div
                            className="flex flex-wrap items-center gap-[8px]"
                            data-testid="pdv-organization-meta"
                            style={{
                              fontSize: '0.88rem',
                              color: 'var(--rate-fg-secondary)',
                            }}
                          >
                            {orgMetaParts.length > 0 && (
                              <span>{orgMetaParts.join(' · ')}</span>
                            )}
                            {orgWebsite && (
                              <a
                                href={orgWebsite}
                                target="_blank"
                                rel="noopener noreferrer nofollow"
                                data-slot="link"
                                className="font-medium text-ink-primary no-underline hover:underline"
                              >
                                {t('orgOfficialWebsiteLink')}
                              </a>
                            )}
                          </div>
                        );
                      })()}

                    {/* Price + Concise Deal Signal (retail items) */}
                    {!isOrganization &&
                    heroStats.minPrice > 0 &&
                    heroStats.sellerCount > 0 ? (
                      <div className="flex flex-wrap items-center gap-[8px]">
                        <p className="rate-pdv-price-line m-[0px]! text-[15px]! text-fg-secondary!">
                          {t.rich(
                            effectiveHasUnitSuffix
                              ? 'heroPriceLineCurrency'
                              : 'heroPriceLine',
                            {
                              price: heroMinPriceFormatted,
                              count: heroStats.sellerCount,
                              strong: (chunks) => (
                                <strong className="rate-tabular text-[18px] text-fg-primary">
                                  {chunks}
                                </strong>
                              ),
                            }
                          )}
                        </p>
                        {radarSignal.verdict !== 'none' && (
                          <span data-testid="pdv-radar-signal">
                            <RadarBadge signal={radarSignal} minSpreadPct={0} />
                          </span>
                        )}
                      </div>
                    ) : (
                      isPlace &&
                      heroPlacePriceFormatted && (
                        <p className="rate-pdv-price-line m-[0px]! text-[15px]! text-fg-secondary!">
                          <strong className="rate-tabular text-[18px] text-fg-primary">
                            {heroPlacePriceFormatted}
                          </strong>
                        </p>
                      )
                    )}

                    {/* Variants & available colors directly under price (DOS/Rate#1945) */}
                    {hasVariantStrip && (
                      <div
                        className="rate-pdv-variant-strip mb-[0px]!"
                        data-testid="pdv-variant-strip"
                      >
                        {variantLinks && (
                          <ProductVariantLinks
                            links={variantLinks}
                            basePath={categoryBasePath}
                            label={t('variantLinksLabel')}
                            unknownSizeLabel={t('variantLinksUnknownSize')}
                            priceLabel={(minPrice) =>
                              minPrice > 0
                                ? effectiveHasUnitSuffix
                                  ? t('itemVariantPriceCurrency', {
                                      price: formatListingPrice(
                                        minPrice,
                                        effectiveCurrency,
                                        locale,
                                        { categorySlug }
                                      ),
                                    })
                                  : t('itemVariantPrice', {
                                      price: formatNumber(minPrice, locale),
                                    })
                                : t('itemVariantNoPrice')
                            }
                          />
                        )}
                        {isItemGroup && (
                          <ItemVariantPicker
                            label={
                              resolveVariantLabelKind(categorySlug) === 'plans'
                                ? t('itemVariantLabelPlans')
                                : resolveVariantLabelKind(categorySlug) ===
                                    'options'
                                  ? t('itemVariantLabelOptions')
                                  : t('itemVariantLabel')
                            }
                            defaultKey={defaultVariantKey}
                            options={itemVariants.map((v) => {
                              const stats = freshMarketStats(
                                productMarketStats(v.product),
                                v.offers
                              );
                              return {
                                key: v.variant.variant_key,
                                label: localizeVariantLabel(
                                  itemVariantLabel(v.variant),
                                  locale
                                ),
                                priceLabel:
                                  stats.minPrice > 0
                                    ? effectiveHasUnitSuffix
                                      ? t('itemVariantPriceCurrency', {
                                          price: formatListingPrice(
                                            stats.minPrice,
                                            effectiveCurrency,
                                            locale,
                                            { categorySlug }
                                          ),
                                        })
                                      : t('itemVariantPrice', {
                                          price: formatNumber(
                                            stats.minPrice,
                                            locale
                                          ),
                                        })
                                    : t('itemVariantNoPrice'),
                              };
                            })}
                          />
                        )}
                        {singleVariantLabel && (
                          <div className="flex flex-wrap items-center gap-[6px]">
                            <span
                              className="inline-flex min-h-[26px] items-center rounded-[6px] border border-solid border-border-strong bg-elevated px-[10px] py-[4px] text-[13px] leading-[1.25] font-semibold text-fg-primary"
                              data-testid="pdv-single-variant-chip"
                            >
                              <ContentText
                                text={singleVariantLabel}
                                locale={locale}
                              />
                            </span>
                          </div>
                        )}
                        {productColors.length > 0 && (
                          <div
                            className="rate-pdv-colors flex flex-wrap items-center gap-[6px]"
                            role="group"
                            aria-label={t('availableColors')}
                          >
                            <span className="text-[13px] font-medium text-fg-secondary">
                              {t('availableColors')}
                            </span>
                            {productColors.map((c, i) => (
                              <a
                                key={`${c}-${i}`}
                                href="#offers-table"
                                className="rate-pdv-color-chip"
                                lang={contentLang(c, locale)}
                              >
                                {c}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* Sticky Section Jump Bar (DOS/Rate#4225) */}
              <ProductDetailJumpBar
                items={jumpNavItems}
                ariaLabel={t('jumpNavAria')}
                testId="pdv-jump-nav"
              />

              {itemRelations.forward.length > 0 && (
                <Card className="mb-[24px] px-[24px] pt-[4px] pb-[16px]">
                  <RelatedItemsFields
                    forward={itemRelations.forward}
                    locale={locale}
                    sourceCategorySlug={categorySlug}
                  />
                </Card>
              )}

              {/* Neutral Market Price Reference Strip (De-commercialized per DESIGN.md v3.0) */}
              <div className="mb-[24px]">
                {isItemGroup
                  ? renderSizePanels('strip', (v) =>
                      renderPriceStrip(variantStripInput(v))
                    )
                  : renderPriceStrip({
                      product: withFormattedDisplayName(product, locale, {
                        categorySlug,
                      }),
                      offers,
                      priceHistory,
                      radarSignal,
                      stats: marketStats,
                      saleState,
                      saleStateKey,
                    })}

                {!isNonRetailEntity && (
                  <details className="mt-[8px] text-xs text-fg-muted">
                    <summary className="cursor-pointer font-semibold">
                      {t('devInfoToggle')}
                    </summary>
                    <p className="mt-[8px]! mb-[0px]!">
                      {t('canonicalModelKeyLabel')}{' '}
                      <code>{product.model_key}</code>
                    </p>
                  </details>
                )}
              </div>

              {showPlaceDetails && (
                <PlaceDetailsSection
                  locale={locale}
                  categorySlug={categorySlug}
                  placeDetail={placeDetail}
                  branches={placeBranches}
                  fallbackPriceMin={marketStats.minPrice}
                  fallbackPriceMax={marketStats.maxPrice}
                  amenities={placeAmenities}
                />
              )}

              {isPlace && (
                <PlacePhotoGallerySection
                  placeId={product.id}
                  placeName={displayName}
                  locale={locale}
                  initialPhotos={placePhotos.photos}
                  initialOwnPhotoCount={placePhotos.ownPhotoCount}
                />
              )}

              {/* The product first: spec groups, per category template
          (DOS/Rate#1142), then the reviews, the price history and the sellers
          last (DOS/Rate#1530). The price strip above keeps the best price in
          the first screen. */}
              {(() => {
                if (isNonRetailEntity && totalSpecGroups === 0) {
                  return null;
                }
                const customExportRows = hasCustomFields
                  ? buildCustomFieldExportRows(
                      specs?.custom_fields,
                      categorySlug,
                      locale
                    )
                  : undefined;
                const isCoreTechCategory =
                  categorySlug === 'smartphones' ||
                  categorySlug === 'tablets' ||
                  categorySlug === 'laptops' ||
                  categorySlug === 'smartwatches' ||
                  categorySlug === 'earbuds';
                const sectionEyebrow =
                  !isCoreTechCategory && hasCustomFields
                    ? customFieldsSectionEyebrow(locale)
                    : specUi.sectionEyebrow;
                const totalSpecRows =
                  (hasCustomFields ? customFieldRows.length : 0) +
                  specGroups.reduce((sum, g) => sum + g.rows.length, 0);
                return (
                  <Card
                    id="specs-section"
                    className="mb-[32px] p-[20px] shadow-xs md:p-[32px]"
                  >
                    <div className="mb-[20px] flex flex-col justify-between gap-[8px] md:flex-row md:items-center">
                      <div>
                        <span className="rate-eyebrow mb-[4px] inline-block! w-fit text-fg-secondary!">
                          {sectionEyebrow}
                        </span>
                        <h2 className="m-[0px]! flex items-center gap-[8px] text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
                          <HomeSpriteIcon
                            name="clipboardCheck"
                            aria-hidden="true"
                          />{' '}
                          {specUi.sectionTitle}
                        </h2>
                      </div>
                      <div className="flex flex-wrap items-center gap-[8px]">
                        {!isNonRetailEntity && totalSpecGroups > 0 && (
                          <ProductSpecsExportToolbar
                            productName={formattedProductName}
                            productSlug={product.slug}
                            brand={product.brand}
                            specifications={compactSpecsForExport(specs)}
                            keySpecs={compactSpecsForExport(keySpecs)}
                            categorySlug={categorySlug}
                            radarSignal={radarSignal}
                            {...(customExportRows ? { customExportRows } : {})}
                          />
                        )}
                        <Badge variant="secondary">
                          {specSectionBadge(specUi, totalSpecGroups)}
                        </Badge>
                      </div>
                    </div>

                    <PhoneCollapsible
                      mode="fade"
                      showMoreLabel={t('specsShowAll')}
                      showLessLabel={t('specsShowLess')}
                      openOnHash="#specs-section"
                      collapsible={totalSpecRows > 6 || totalSpecGroups > 3}
                    >
                      <div
                        className={specStyles.gs}
                        data-testid="specs-gsm-table"
                      >
                        {hasCustomFields && (
                          <div
                            key="custom-fields"
                            data-testid="custom-fields-spec-card"
                          >
                            <h3 className="mt-[0px]!">
                              {customFieldsGroupHeading(locale, categorySlug)}
                            </h3>
                            <dl>
                              {customFieldRows.map(
                                ({ key, label, value, lang }) => (
                                  <div key={key}>
                                    <dt>{label}</dt>
                                    <dd className="rate-spec-value">
                                      <ContentText
                                        text={value}
                                        lang={lang}
                                        locale={locale}
                                      />
                                    </dd>
                                  </div>
                                )
                              )}
                            </dl>
                          </div>
                        )}
                        {specGroups.map(({ group, rows }) => (
                          <div key={group}>
                            <h3 className="mt-[0px]!">
                              {specGroupHeading(
                                specUi,
                                group,
                                specTemplate.has5g
                              )}
                            </h3>
                            <dl>
                              {rows.map(({ label, value, lang }) => (
                                <div key={label}>
                                  <dt>{label}</dt>
                                  <dd className="rate-spec-value">
                                    <ContentText
                                      text={value}
                                      lang={lang}
                                      locale={locale}
                                    />
                                  </dd>
                                </div>
                              ))}
                            </dl>
                          </div>
                        ))}
                      </div>
                    </PhoneCollapsible>
                  </Card>
                );
              })()}

              {(itemRelations.reverse.length > 0 ||
                itemRelations.reverse_stats.some((s) => s.item_count > 0)) && (
                <ReverseRelatedItemsSection
                  reverse={itemRelations.reverse}
                  reverseStats={itemRelations.reverse_stats}
                  entityName={displayName}
                  locale={locale}
                  excludeListRelationTypes={
                    isChainEntity || isBankEntity
                      ? ['part_of_chain']
                      : undefined
                  }
                  mode={
                    isChainEntity
                      ? 'chain'
                      : isBankEntity
                        ? 'bank'
                        : isHostingProviderEntity
                          ? 'hosting_provider'
                          : isTelecomProviderEntity
                            ? 'telecom_provider'
                            : 'default'
                  }
                />
              )}

              {(isChainEntity || isBankEntity) &&
                (chainBranches.total > 0 ||
                  chainBranches.branches.length > 0) && (
                  <ChainBranchesSection
                    chainSlug={currentItemSlug || product.slug}
                    chainName={displayName}
                    initialData={chainBranches}
                    locale={locale}
                  />
                )}

              {/* JReviews Dual-Rating, AI Review Synthesis & Interactive Voting (Core Product Value) */}
              <div className="mb-[48px]">
                <JReviewsSection
                  {...jReviewsSectionProps}
                  ssrFallback={<JReviewsSsrFacade {...jReviewsSectionProps} />}
                />
                <SocialSignalsCard
                  masterProductId={product.id}
                  summary={socialSummary}
                />
              </div>

              {/* Time-Series Price History Chart, Fake Discount Detector & Neutral
          Merchant Audit. The wrapper is the jump row's target: a lazy size
          panel has no #price-history-section until it loads (#1469). */}
              {!isNonRetailEntity && (
                <>
                  {effectiveCurrency !== 'PCT' && (
                    <LazyBuyOrWaitCard
                      slug={product.slug}
                      name={formattedProductName}
                      brand={product.brand}
                      categoryPath={categoryBasePath}
                      categorySlug={categorySlug}
                      thumbnail={productImageUrl(product)}
                      currentMinPrice={currentMinPrice}
                      currency={effectiveCurrency}
                      priceUnit={effectivePriceUnit}
                      locale={locale}
                      {...quickActionVariantProps}
                    />
                  )}
                  <div id="pdv-price-history">
                    {isItemGroup
                      ? renderSizePanels('history', (v) =>
                          renderPriceHistory(variantPanelInput(v))
                        )
                      : renderPriceHistory({
                          product: { name: formattedProductName },
                          offers,
                          priceHistory,
                          minPrice: currentMinPrice,
                          radarSignal,
                        })}
                  </div>
                </>
              )}

              {/* Neutral Merchant Reference & Trust Audit Table */}
              {(!isNonRetailEntity ||
                (!isOrganization && offers.length > 0)) && (
                <Card
                  id="offers-table"
                  className="mb-[48px] p-[24px] shadow-xs md:p-[48px]"
                >
                  {isItemGroup
                    ? renderSizePanels('offers', (v) =>
                        renderOffersBody(variantPanelInput(v))
                      )
                    : renderOffersBody({
                        product: {
                          name: formattedProductName,
                          slug: product.slug,
                        },
                        offers,
                        priceHistory,
                        radarSignal,
                        emptyText: pageEmptyOffersText,
                      })}
                </Card>
              )}

              {/* Listings whose size is not stated: their own group, never part
              of the "from" price (Q2, DOS/Rate#1154). */}
              {!isOrganization &&
                itemPage &&
                itemPage.unknownOffers.length > 0 && (
                  <Card
                    id="offers-unknown-size"
                    className="mb-[48px] p-[24px] shadow-xs md:p-[48px]"
                    data-testid="pdv-unknown-size-offers"
                  >
                    <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {t('unknownSizeTitle', {
                        count: itemPage.unknownOffers.length,
                      })}
                    </h2>
                    <p className="mb-[16px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                      {t('unknownSizeNote')}
                    </p>
                    <ProductOffersExplorer
                      productName={displayName}
                      productSlug={itemPage.item.slug}
                      offers={compactOffersForOffersExplorer(
                        itemPage.unknownOffers
                      )}
                      byOffer={compactByOfferForOffersExplorer(
                        itemPage.unknownByOffer
                      )}
                      storeBrandByPlatform={buildOfferStoreBrandMap(
                        itemPage.unknownOffers
                      )}
                    />
                  </Card>
                )}

              {/* Interactive Value Efficiency & 2-Year Ownership Calculator (#62) */}
              {showValueCalculator &&
                (() => {
                  const lbScored = scoreMasterProductForLeaderboard(
                    product,
                    'combined'
                  );
                  return (
                    <LazyProductValueCalculator
                      productName={formattedProductName}
                      brand={product.brand}
                      categorySlug={categorySlug}
                      minPriceVnd={currentMinPrice}
                      maxPriceVnd={marketStats.maxPrice}
                      userScore5={lbScored.userScore5}
                      expertScore10={lbScored.expertScore10}
                      valueCriterionScore5={lbScored.criteria.value ?? 0}
                      radarSignal={radarSignal}
                      offers={pickEffectivePriceCandidates(
                        defaultSize?.offers ?? offers,
                        currentMinPrice
                      )}
                    />
                  );
                })()}

              {/* Product Origin Identifiers & Vietnam Regulatory Profile (DOS/Rate#4334, #4365, #4419) */}
              {showOriginRegulatorySection && (
                <ProductOriginRegulatorySection
                  profile={originProfile}
                  categorySlug={categorySlug}
                  masterProductId={storedProduct.id}
                  locale={locale}
                  t={tOrigin}
                />
              )}

              {/* Related Competitors & 1-Click Head-to-Head Compare */}
              {relatedCompetitors.length > 0 && (
                <Card className="mt-[24px] p-[24px] shadow-xs">
                  <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
                    <div className="rate-pdv-wrap-heading">
                      <Badge variant="brand" className="mb-[4px]">
                        {t('competitorsBadge', {
                          category: localizedCategoryLabel,
                        })}
                      </Badge>
                      <h3 className="rate-pdv-wrap-heading m-[0px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                        {t('competitorsTitle', { name: displayName })}
                      </h3>
                    </div>
                    <div className="flex flex-wrap gap-[8px]">
                      {!isNonRetailEntity && !isSavings && (
                        <Button variant="outline" size="sm" asChild>
                          <IntentLink href="/deals">
                            {t('dealHub10PlatformsBtn')}
                          </IntentLink>
                        </Button>
                      )}
                      {!isNonRetailEntity && comboCartHref && (
                        <Button variant="outline-success" size="sm" asChild>
                          <IntentLink
                            href={comboCartHref}
                            data-testid="pdv-combo-cart-link"
                          >
                            {t('comboCartBtn')}
                          </IntentLink>
                        </Button>
                      )}
                      {currentCompareCount > 0 && compareAllCount >= 2 && (
                        <Button variant="primary" size="sm" asChild>
                          <IntentLink href={compareAllHref}>
                            {t(
                              isPlace
                                ? 'compareAllPeersPlacesBtn'
                                : isOrganization
                                  ? 'compareAllPeersOrgsBtn'
                                  : 'compareAllPeersBtn',
                              { count: compareAllCount }
                            )}
                          </IntentLink>
                        </Button>
                      )}
                    </div>
                  </div>

                  <div
                    className="rate-cv-auto-desktop-md grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3"
                    data-testid="same-category-value-alternatives"
                  >
                    {relatedCompetitors.map((peer) => {
                      const peerCanonicalSlug = resolveCanonicalPeerSlug({
                        slug: peer.slug,
                        item_slug: catalogRowSlug(peer),
                      });
                      const peerDetailHref = peerCanonicalSlug
                        ? `${categoryBasePath}/${encodeURIComponent(peerCanonicalSlug)}`
                        : categoryBasePath;
                      // Canonical 1v1 pair URL (`versusHref(product.slug, peer.slug)` when
                      // ungrouped), guarded by `resolvePeerVersusHref` and suppressed when
                      // peer Item link grouping degraded (#1367, #1819, #1834).
                      const resolvedVersusHref = resolvePeerVersusHref(
                        product.slug,
                        peer.slug,
                        peerItemSlugMap,
                        { degraded: peerItemLinksDegraded }
                      );
                      const versusSides = (resolvedVersusHref ?? '')
                        .replace(/^\/compare\//, '')
                        .split('-vs-');
                      const peerVersusHref =
                        resolvedVersusHref &&
                        versusSides.length === 2 &&
                        isParseableVersusPair(versusSides[0]!, versusSides[1]!)
                          ? resolvedVersusHref
                          : null;
                      const peerPrice = Number(peer.min_price || 0);
                      const priceDelta = peerPriceDelta(
                        peerPrice,
                        currentMinPrice
                      );
                      const peerThumb = productImageUrl(peer);
                      const peerRating =
                        resolveCompareEffectiveUserRating(peer);
                      const isVndCompetitor =
                        effectiveCurrency === 'VND' &&
                        !isNonRetailEntity &&
                        !isServiceCategorySlug(categorySlug) &&
                        !isWaveE3CategorySlug(categorySlug) &&
                        !isPlaceCategorySlug(categorySlug) &&
                        !isOrganizationCategorySlug(categorySlug);
                      // Per star: the page shows stars, never the 0-10 value.
                      const peerCostPerStar =
                        isVndCompetitor && peerRating > 0 && peerPrice > 0
                          ? Math.round(peerPrice / peerRating)
                          : 0;
                      const currentCostPerStar =
                        isVndCompetitor && displayUserRating > 0
                          ? Math.round(currentMinPrice / displayUserRating)
                          : 0;
                      const costPerStarDelta =
                        peerCostPerStar > 0 && currentCostPerStar > 0
                          ? peerCostPerStar - currentCostPerStar
                          : 0;

                      const peerDisplayName = formatProductDisplayTitle(
                        peer,
                        locale,
                        { categorySlug }
                      );

                      return (
                        <div key={peer.id}>
                          <Card
                            tone="elevated"
                            className="flex h-full flex-col overflow-hidden p-[16px]"
                          >
                            <div className="mb-[16px] flex items-center gap-[12px]">
                              <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-[8px] border border-solid border-border-subtle bg-surface p-[8px]">
                                {/* A dropped store image gives way to the category icon
                                (DOS/Rate#2915), like the main image above. */}
                                <ProductImage
                                  loading="lazy"
                                  decoding="async"
                                  className="max-h-full max-w-full object-contain"
                                  srcSet={
                                    peerThumb
                                      ? (deviceImageSrcSet(peerThumb) ??
                                        undefined)
                                      : undefined
                                  }
                                  // 64 px box less padding and border.
                                  sizes="50px"
                                  src={peerThumb}
                                  alt={peerDisplayName}
                                  fallback={
                                    <HomeCategoryIcon
                                      slug={categorySlug}
                                      className="text-fg-secondary"
                                    />
                                  }
                                />
                              </div>
                              <div className="rate-pdv-peer-body min-w-0 flex-1 overflow-hidden">
                                <div className="mb-[4px] flex flex-wrap items-center gap-[4px]">
                                  <Badge variant="secondary">
                                    {formatPlaceBrandLabel(peer.brand, locale)}
                                  </Badge>
                                  <StarRating
                                    value={peerRating}
                                    size="sm"
                                    emptyLabel={t('peerNoRating')}
                                  />
                                  <RadarBadge
                                    signal={getRadarSignal(
                                      peerRadarIndex,
                                      peer.slug
                                    )}
                                  />
                                </div>
                                <h4 className="rate-pdv-peer-title mt-[0px]! mb-[4px]! line-clamp-2 text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
                                  <IntentLink
                                    href={peerDetailHref}
                                    data-slot="link"
                                    className="text-fg-primary no-underline hover:underline"
                                  >
                                    {peerDisplayName}
                                  </IntentLink>
                                </h4>
                                <div className="flex flex-wrap items-center gap-[8px]">
                                  {peerPrice > 0 ? (
                                    <span className="rate-tabular text-[13px] font-bold text-ink-danger">
                                      {formatListingPrice(
                                        peerPrice,
                                        effectiveCurrency,
                                        locale,
                                        {
                                          categorySlug,
                                          priceUnit: effectivePriceUnit,
                                        }
                                      )}
                                    </span>
                                  ) : !isNonRetailEntity ? (
                                    <span className="text-[13px] text-fg-secondary">
                                      {t('peerNoPrice')}
                                    </span>
                                  ) : null}
                                  {priceDelta !== 0 && (
                                    <Badge
                                      variant={
                                        // A higher savings rate is the better one.
                                        (isSavings ? -priceDelta : priceDelta) <
                                        0
                                          ? 'success'
                                          : 'secondary'
                                      }
                                      className="rate-tabular"
                                    >
                                      {effectiveCurrency === 'PCT'
                                        ? `${priceDelta < 0 ? '-' : '+'}${formatListingPrice(
                                            Math.abs(priceDelta),
                                            'PCT',
                                            locale,
                                            { includeUnitSuffix: false }
                                          )}`
                                        : priceDelta < 0
                                          ? t('cheaperByBadge', {
                                              amount: formatNumber(
                                                Math.abs(priceDelta),
                                                locale
                                              ),
                                            })
                                          : `+${formatListingPrice(
                                              priceDelta,
                                              effectiveCurrency,
                                              locale,
                                              {
                                                categorySlug,
                                                priceUnit: effectivePriceUnit,
                                              }
                                            )}`}
                                    </Badge>
                                  )}
                                </div>
                                {peerCostPerStar > 0 && (
                                  <div className="rate-tabular mt-[4px] text-[13px] text-fg-secondary">
                                    {t('costPerStarUnit', {
                                      cost: formatNumber(
                                        peerCostPerStar,
                                        locale
                                      ),
                                    })}
                                    {costPerStarDelta < 0 && (
                                      <span className="ml-[4px] font-semibold text-ink-success">
                                        {t('betterValueTag')}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="mt-auto flex flex-wrap gap-[8px]">
                              {peerVersusHref && (
                                <Button
                                  variant="outline-primary"
                                  size="sm"
                                  className="grow"
                                  asChild
                                >
                                  <IntentLink href={peerVersusHref}>
                                    {t('compare1v1Btn')}
                                  </IntentLink>
                                </Button>
                              )}
                              <Button
                                variant="outline"
                                size="sm"
                                className={peerVersusHref ? undefined : 'grow'}
                                asChild
                              >
                                <IntentLink href={peerDetailHref}>
                                  {t('detailsBtn')}
                                </IntentLink>
                              </Button>
                            </div>
                          </Card>
                        </div>
                      );
                    })}
                  </div>
                </Card>
              )}
            </div>

            {/* Right Sidebar (100% Server-Rendered, 0 KB client JS; scrolls naturally with the page, DOS/Rate#3837) */}
            <aside
              aria-label={t('sidebarAriaLabel')}
              className="flex min-w-0 max-w-full flex-col gap-[16px] self-start"
              data-testid="pdv-sidebar"
            >
              {/* Card 1: Minimalist Aligned Scorebox (DOS/Rate#4857) */}
              <div
                className="rate-sb-card flex flex-col gap-[12px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[14px]"
                data-testid="pdv-sidebar-score"
              >
                <div className="rate-pdv-score-grid">
                  <div className="rate-pdv-score-grid-row">
                    <span
                      className={`rate-pdv-score-role is-user${hasSidebarUserScore ? '' : ' is-muted'}`}
                      title={t('scoreFilterInfo')}
                    >
                      {hasSidebarUserScore
                        ? userRoleIcon
                        : renderRoleIcon('user', true)}
                      {t('sidebarUserRoleLabel')}
                    </span>
                    <StarRating
                      value={displayUserRating}
                      count={
                        hasSidebarUserScore && authenticCount > 0
                          ? authenticCount
                          : null
                      }
                      size="sm"
                      showEmptyStars
                      emptyAriaLabel={sidebarUserEmptyAriaLabel}
                      {...(hasSidebarUserScore
                        ? { title: t('userScoreHint') }
                        : {})}
                      testId="pdv-user-score"
                    />
                  </div>
                  <div className="rate-pdv-score-grid-row is-expert">
                    <span
                      className={`rate-pdv-score-role rate-pdv-score-label is-expert${hasSidebarExpertScore ? '' : ' is-muted'}`}
                      title={t(
                        isAutomatedBenchmarkOnly
                          ? 'automatedBenchmarkInfo'
                          : 'expertScoreInfo'
                      )}
                    >
                      {hasSidebarExpertScore
                        ? expertRoleIcon
                        : renderRoleIcon('expert', true)}
                      {sidebarExpertRoleLabel}
                    </span>
                    <StarRating
                      value={sidebarExpertStars5}
                      count={hasSidebarExpertScore ? expertReviewCount : null}
                      tone="expert"
                      size="sm"
                      showEmptyStars
                      emptyAriaLabel={sidebarExpertEmptyAriaLabel}
                      {...(hasSidebarExpertScore
                        ? {
                            title: t(
                              isAutomatedBenchmarkOnly
                                ? 'automatedBenchmarkScoreHint'
                                : 'expertScoreHint'
                            ),
                          }
                        : {})}
                      testId="pdv-expert-score"
                    />
                  </div>
                </div>

                <div
                  data-testid="pdv-bayesian-confidence"
                  className="flex items-center justify-between gap-[6px] border-t border-solid border-border-subtle pt-[10px] text-[12px] leading-[1.35] text-fg-muted"
                >
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[2px]">
                    <span
                      aria-hidden="true"
                      className={`h-[6px] w-[6px] shrink-0 rounded-full ${confidenceDotClass}`}
                    />
                    <span
                      className={`rate-pdv-tag is-${bayesianSummary.confidenceTier}`}
                      title={
                        bayesianSummary.effectiveWeightSum > 0
                          ? t('bayesianConfidencePct', {
                              pct: formatPercent(
                                Math.round(
                                  bayesianSummary.confidenceRatio * 100
                                ),
                                locale
                              ),
                            })
                          : undefined
                      }
                    >
                      {t(bayesianTierKey(bayesianSummary))}
                    </span>
                    {ignoredCount > 0 && (
                      <span>
                        {'· '}
                        {hasUnloadedReviews
                          ? t('sidebarFilteredSpamLoadedShort', {
                              count: ignoredCount,
                              loaded: reviews.length,
                            })
                          : t('sidebarFilteredSpamShort', {
                              count: ignoredCount,
                            })}
                      </span>
                    )}
                  </span>
                  <InfoTip
                    label={t('scoreFilterInfoLabel')}
                    text={sidebarScoreInfoText}
                    testId="pdv-bayesian-info"
                    className="shrink-0"
                  />
                </div>

                <div className="flex flex-col gap-[8px]">
                  <Button
                    variant="primary"
                    size="sm"
                    className="w-full"
                    asChild
                  >
                    <a href="#jreviews-section">{t('sidebarWriteReviewCta')}</a>
                  </Button>
                  {!isOrganization &&
                    !isItemGroup &&
                    !isSavings &&
                    heroStats.minPrice > 0 && (
                      <PriceWatchButton
                        slug={product.slug}
                        name={formattedProductName}
                        brand={product.brand}
                        categoryPath={categoryBasePath}
                        thumbnail={productImageUrl(product)}
                        currentMinPrice={
                          currentMinPrice > 0
                            ? currentMinPrice
                            : heroStats.minPrice
                        }
                        currency={effectiveCurrency}
                        priceUnit={effectivePriceUnit}
                        size="sm"
                        variant="outline"
                        className="w-full"
                      />
                    )}
                </div>
              </div>

              {/* Card 2: Yelp-Style Contact & Actions */}
              <div
                className={`rate-sb-card rounded-[12px] border border-solid border-border-subtle bg-surface p-[14px] flex flex-col gap-[8px]! ${specStyles.ct}`}
                data-testid="pdv-sidebar-contact"
              >
                {sidebarWebsite && sidebarWebsiteLabel && (
                  <a
                    href={sidebarWebsite}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    data-slot="link"
                    className="rate-sb-row"
                  >
                    <span className="min-w-0 truncate">
                      {sidebarWebsiteLabel}
                    </span>
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-fg-secondary"
                    >
                      ↗
                    </span>
                  </a>
                )}
                {sidebarPhone && (
                  <a
                    href={sidebarPhone.href}
                    data-slot="link"
                    className="rate-sb-row"
                  >
                    <span className="rate-tabular">{sidebarPhone.display}</span>
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-fg-secondary"
                    >
                      ☎
                    </span>
                  </a>
                )}
                {sidebarAddress &&
                  (sidebarCoords ? (
                    <a
                      href={sidebarCoords.mapUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-slot="link"
                      className="rate-sb-row"
                    >
                      <span className="min-w-0 truncate text-fg-primary">
                        {sidebarAddress}
                      </span>
                      <span className="shrink-0 text-[12px] font-semibold text-ink-primary">
                        {t('sidebarDirections')} ↗
                      </span>
                    </a>
                  ) : (
                    <div className="rate-sb-row">
                      <span className="min-w-0 truncate">{sidebarAddress}</span>
                    </div>
                  ))}
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-[4px] w-full"
                  asChild
                >
                  <IntentLink href="/contact-us">
                    {t('sidebarSuggestEdit')}
                  </IntentLink>
                </Button>
              </div>

              {/* Card 3: Cheapest Sellers (max 3) */}
              {sidebarCheapestOffers.length > 0 && (
                <div
                  className="rate-sb-card flex flex-col gap-[10px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[14px]"
                  data-testid="pdv-sidebar-sellers"
                >
                  <h2 className="m-[0px]! flex items-center justify-between gap-[8px] text-[12px]! font-bold! tracking-[0.03em] text-fg-secondary! uppercase">
                    <span>{t('sidebarCheapestSellersTitle')}</span>
                    <a
                      href="#offers-table"
                      className="inline-flex min-h-[26px] items-center text-xs font-bold whitespace-nowrap text-ink-primary no-underline hover:underline"
                    >
                      {t('sidebarAllSellersLink', { count: heroSellerCount })}
                    </a>
                  </h2>
                  <div>
                    {sidebarCheapestOffers.map((offer, idx) => {
                      const rawRisk = offer.merchant?.risk_score;
                      const {
                        brand: offerBrand,
                        primaryLabel: merchantDisplayName,
                        showStoreBadgeOnSecondLine,
                      } = resolveOfferMerchantDisplay(
                        offer.platform,
                        offer.merchant?.name
                      );
                      const trustScore =
                        typeof rawRisk === 'number' && Number.isFinite(rawRisk)
                          ? Math.max(
                              0,
                              Math.min(100, Math.round(100 - rawRisk))
                            )
                          : null;
                      const offerPriceFormatted = formatListingPrice(
                        offer.price_current,
                        offer.currency ?? effectiveCurrency,
                        locale,
                        { categorySlug, priceUnit: effectivePriceUnit }
                      );
                      const safeUrl =
                        typeof offer.url === 'string' &&
                        /^https?:\/\//i.test(offer.url.trim())
                          ? offer.url.trim()
                          : null;
                      const outbound = safeUrl
                        ? buildAffiliateOutboundLink(safeUrl, {
                            placement: 'product_sidebar',
                          })
                        : null;
                      return (
                        <div key={offer.id} className="rate-sb-row">
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-[6px] font-semibold">
                              {!showStoreBadgeOnSecondLine && (
                                <StoreLogoIcon
                                  platform={offer.platform}
                                  brand={offerBrand}
                                  size="xs"
                                />
                              )}
                              {outbound ? (
                                <a
                                  href={outbound.href}
                                  target="_blank"
                                  rel={
                                    outbound.isAffiliate
                                      ? 'noopener noreferrer sponsored'
                                      : 'noopener noreferrer'
                                  }
                                  data-slot="link"
                                  className="block min-w-0 flex-1 truncate py-[4px] text-fg-primary no-underline hover:underline"
                                >
                                  <ContentText
                                    text={merchantDisplayName}
                                    locale={locale}
                                  />
                                </a>
                              ) : (
                                <span className="min-w-0 flex-1 truncate">
                                  <ContentText
                                    text={merchantDisplayName}
                                    locale={locale}
                                  />
                                </span>
                              )}
                            </div>
                            {(showStoreBadgeOnSecondLine ||
                              trustScore != null) && (
                              <div className="mt-[2px] flex flex-wrap items-center gap-[6px] text-xs text-fg-secondary">
                                {showStoreBadgeOnSecondLine && (
                                  <>
                                    <StoreLogoIcon
                                      platform={offer.platform}
                                      brand={offerBrand}
                                      size="xs"
                                    />
                                    <span
                                      lang={contentLang(
                                        offerBrand.label,
                                        locale
                                      )}
                                      className="font-semibold text-fg-primary"
                                    >
                                      {offerBrand.label}
                                    </span>
                                  </>
                                )}
                                {trustScore != null && (
                                  <StarRating
                                    variant="single"
                                    value={trustScore / 20}
                                    size="sm"
                                  />
                                )}
                              </div>
                            )}
                          </div>
                          <span
                            className={`rate-tabular shrink-0 font-bold ${
                              idx === 0 ? 'text-ink-success' : 'text-fg-primary'
                            }`}
                          >
                            {offerPriceFormatted}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Card 4: Most Helpful Review (max 1, <= 140 chars) */}
              {sidebarTopReview && sidebarTopReviewExcerpt && (
                <div
                  className="rate-sb-card flex flex-col gap-[10px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[14px]"
                  data-testid="pdv-sidebar-top-review"
                >
                  <h2 className="m-[0px]! flex items-center justify-between gap-[8px] text-[12px]! font-bold! tracking-[0.03em] text-fg-secondary! uppercase">
                    <span>{t('sidebarMostHelpfulTitle')}</span>
                    {(sidebarTopReview.upvotes ?? 0) > 0 && (
                      <Badge variant="success" className="rate-tabular">
                        +{sidebarTopReview.upvotes}
                      </Badge>
                    )}
                  </h2>
                  <div className="flex items-center justify-between gap-[8px]">
                    <StarRating
                      variant="single"
                      value={sidebarTopReview.rating_star}
                      size="sm"
                    />
                    <span
                      className="min-w-0 truncate text-[12px] font-semibold text-fg-secondary"
                      lang={contentLang(sidebarTopReview.author_name, locale)}
                    >
                      {sidebarTopReview.author_name}
                    </span>
                  </div>
                  <p
                    className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-primary!"
                    lang={contentLang(sidebarTopReviewExcerpt, locale)}
                  >
                    &ldquo;{sidebarTopReviewExcerpt}&rdquo;
                  </p>
                  <div className="flex justify-end">
                    <a
                      href="#jreviews-section"
                      className="inline-flex min-h-[26px] items-center text-xs font-bold whitespace-nowrap text-ink-primary no-underline hover:underline"
                    >
                      {t('sidebarReadMoreReviews')} -&gt;
                    </a>
                  </div>
                </div>
              )}

              {/* Card 5: Related Products (max 3) */}
              {sidebarRelatedPeers.length > 0 && (
                <div
                  className="flex flex-col gap-[10px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[14px] rate-sb-card rate-cv-auto rate-cv-auto-sm"
                  data-testid="pdv-sidebar-related"
                >
                  <h2 className="m-[0px]! flex items-center justify-between gap-[8px] text-[12px]! font-bold! tracking-[0.03em] text-fg-secondary! uppercase">
                    <span>{t('sidebarRelatedProductsTitle')}</span>
                  </h2>
                  <div>
                    {sidebarRelatedPeers.map((peer) => {
                      const peerCanonicalSlug = resolveCanonicalPeerSlug({
                        slug: peer.slug,
                        item_slug: catalogRowSlug(peer),
                      });
                      const peerDetailHref = peerCanonicalSlug
                        ? `${categoryBasePath}/${encodeURIComponent(peerCanonicalSlug)}`
                        : categoryBasePath;
                      const resolvedVersusHref = resolvePeerVersusHref(
                        product.slug,
                        peer.slug,
                        peerItemSlugMap,
                        { degraded: peerItemLinksDegraded }
                      );
                      const versusSides = (resolvedVersusHref ?? '')
                        .replace(/^\/compare\//, '')
                        .split('-vs-');
                      const peerVersusHref =
                        resolvedVersusHref &&
                        versusSides.length === 2 &&
                        isParseableVersusPair(versusSides[0]!, versusSides[1]!)
                          ? resolvedVersusHref
                          : null;
                      const peerPrice = Number(peer.min_price || 0);
                      const peerThumb = productImageUrl(peer);
                      const peerRating =
                        resolveCompareEffectiveUserRating(peer);
                      const peerDisplayName = formatProductDisplayTitle(
                        peer,
                        locale,
                        { categorySlug }
                      );
                      return (
                        <div key={peer.id} className="rate-sb-row">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border border-solid border-border-subtle bg-[#ffffff] p-[3px]">
                            <ProductImage
                              loading="lazy"
                              decoding="async"
                              sizes="40px"
                              src={peerThumb}
                              alt={peerDisplayName}
                              className="max-h-full max-w-full object-contain"
                              fallback={
                                <ImagePlaceholder
                                  category={categorySlug}
                                  entityType={peer.entity_type}
                                  size="fill"
                                />
                              }
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <IntentLink
                              href={peerDetailHref}
                              data-slot="link"
                              className="block max-w-full truncate py-[4px] font-semibold text-fg-primary no-underline hover:underline"
                            >
                              {peerDisplayName}
                            </IntentLink>
                            <div className="rate-tabular mt-[2px] flex flex-wrap items-center gap-[6px] text-xs text-fg-secondary">
                              {peerRating > 0 && (
                                <StarRating
                                  variant="single"
                                  value={peerRating}
                                  size="sm"
                                />
                              )}
                              {peerPrice > 0 && (
                                <span>
                                  {formatListingPrice(
                                    peerPrice,
                                    effectiveCurrency,
                                    locale,
                                    {
                                      categorySlug,
                                      priceUnit: effectivePriceUnit,
                                    }
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                          {peerVersusHref && (
                            <IntentLink
                              href={peerVersusHref}
                              className="relative z-1 inline-flex min-h-[32px] min-w-11 shrink-0 items-center justify-center rounded-[8px] border border-solid border-border-strong bg-elevated px-[10px] py-[4px] text-xs font-semibold text-fg-primary no-underline hover:border-brand hover:text-ink-primary"
                            >
                              {t('sidebarCompareShort')}
                            </IntentLink>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </aside>
          </div>
        </div>
        <MobileQuickDock
          item={quickActionItem}
          {...quickActionVariantProps}
          showWatchPrice={showHeroWatchlist}
          labels={{
            dockAria: t('mobileDockAria'),
            compare: t('mobileDockCompare'),
            compared: t('mobileDockCompared'),
            compareLimit: t('mobileDockCompareLimit'),
            watchPrice: t('mobileDockWatch'),
            watchingPrice: t('mobileDockWatched'),
            askAi: t('mobileDockAskAi'),
          }}
        />
        <CompareTrayBar />
        {expertCitationItemId && isCanonicalCategorySlug(categorySlug) ? (
          <ItemViewBeacon
            itemId={expertCitationItemId}
            categorySlug={categorySlug}
          />
        ) : null}
      </PageShell>
    </ProductDetailClientMessages>
  );
}

export default async function SmartphoneDetailPage({
  params,
}: {
  params: PageParams;
}) {
  return <ProductDetailView params={params} categoryBasePath="/smartphones" />;
}
