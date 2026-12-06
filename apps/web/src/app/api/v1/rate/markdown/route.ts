import { NextRequest, NextResponse } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  computeProductRadarSignal,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistory,
  getCachedMasterProductReviewSummary,
  getCachedMasterProducts,
  getCachedMerchantProfileById,
  getCachedMerchantsList,
  getCachedRatePlatformStats,
  getCrossPlatformDealRadar,
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import { resolveApiItemContext } from '@/server/rate/item-api';
import { resolveVersusPlan } from '@/server/rate/item-compare';
import {
  compareTarget,
  dedupeCompareTargets,
  inPairOrder,
  lookupSlugAnyCase,
  versusHref,
  type CompareResolution,
} from '@/lib/item-compare';
import { resolveCanonicalItemHref } from '@/lib/item-canonical-href';
import {
  getItemSlugsFor,
  groupCatalogRowsByItem,
  whenItemModel,
} from '@/server/rate/item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import {
  normalizeLeaderboardCriterion,
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  MARKDOWN_COOKIE_LOCALE_HEADER,
  MARKDOWN_NEGOTIATED_HEADER,
  isMarkdownNegotiablePath,
  normalizeMarkdownPath,
  renderAboutMarkdown,
  renderCategoryMarkdown,
  renderCompareHubMarkdown,
  renderContactUsMarkdown,
  renderDealsMarkdown,
  renderDevelopersMarkdown,
  renderFaqMarkdown,
  renderHomeMarkdown,
  renderInspectMarkdown,
  renderLeaderboardMarkdown,
  renderMerchantMarkdown,
  renderMerchantsDirectoryMarkdown,
  renderPrivacyPolicyMarkdown,
  renderProductMarkdown,
  renderVersusMarkdown,
  verifyMarkdownNegotiationProof,
} from '@/lib/markdown-view';
import csMessages from '../../../../../../locales/cs.json';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';
import { isOfferCurrent } from '@/lib/product-market-stats';
import type {
  CanonicalCategorySlug,
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '@/lib/rate-api';
import {
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
} from '@/lib/rate-domain';
import { normalizeRateLocale } from '@/lib/rate-i18n';

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

const STATIC_MARKDOWN_CACHE_CONTROL =
  'public, s-maxage=3600, stale-while-revalidate=86400';

const MARKDOWN_BASE_SUCCESS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Content-Type': 'text/markdown; charset=utf-8',
  'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
  Vary: 'Accept, Accept-Language',
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
};

const MARKDOWN_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Robots-Tag': 'noindex',
  Vary: 'Accept',
  'Cache-Control': 'no-store',
};

function markdownResponse(
  body: string,
  options: {
    isNegotiated: boolean;
    isCookieCustomized?: boolean;
    cacheControl?: string;
  }
): NextResponse {
  const headers: Record<string, string> = {
    ...MARKDOWN_BASE_SUCCESS_HEADERS,
    'X-Markdown-Tokens': String(Math.max(1, Math.ceil(body.length / 4))),
  };
  if (options.isNegotiated && options.isCookieCustomized) {
    headers['Cache-Control'] = 'private, no-store';
  } else if (options.cacheControl) {
    headers['Cache-Control'] = options.cacheControl;
  }
  if (!options.isNegotiated) {
    headers['X-Robots-Tag'] = 'noindex';
  }
  return new NextResponse(body, {
    status: 200,
    headers,
  });
}

function notFoundResponse(message: string): NextResponse {
  return NextResponse.json(
    { ok: false, error: message, code: 'NOT_FOUND' },
    { status: 404, headers: MARKDOWN_ERROR_HEADERS }
  );
}

async function resolveVersusPairForMarkdown(
  rawA: string,
  rawB: string
): Promise<[string, string] | null> {
  const typedA = splitComparePinToken(rawA, true);
  const typedB = splitComparePinToken(rawB, true);
  const lowerA = splitComparePinToken(rawA, false);
  const lowerB = splitComparePinToken(rawB, false);
  const hasPinnedVariant =
    typedA.variantKey !== null || typedB.variantKey !== null;

  const plan = await resolveVersusPlan(typedA.slug, typedB.slug);
  if (plan?.kind === 'not_found') return null;

  if (plan?.kind === 'render' && !hasPinnedVariant) {
    return [plan.slugA, plan.slugB];
  }

  if (plan || hasPinnedVariant) {
    const resolved = await whenItemModel('markdown versus route', async () => {
      const targets = await Promise.all(
        [[typedA.slug, lowerA] as const, [typedB.slug, lowerB] as const].map(
          async ([typedSlug, lower]) => {
            const found = await lookupSlugAnyCase(
              typedSlug,
              getCachedCatalogSlugResolution
            );
            const catalogRes = found.found;
            const cmpRes: CompareResolution =
              !catalogRes || catalogRes.kind === 'unlinked'
                ? { kind: 'unlinked' }
                : catalogRes.kind === 'item'
                  ? {
                      kind: 'item',
                      item: catalogRes.item,
                      variants: await getCachedItemVariants(catalogRes.item),
                    }
                  : {
                      kind: 'variant',
                      item: catalogRes.item,
                      variant: catalogRes.variant,
                      variants: await getCachedItemVariants(catalogRes.item),
                      retired: catalogRes.retired,
                    };
            return compareTarget(cmpRes, lower);
          }
        )
      );
      return dedupeCompareTargets(targets).map((t) => t.variantSlug);
    });
    if (resolved && resolved.length >= 2 && resolved[0] && resolved[1]) {
      return [resolved[0], resolved[1]];
    }
    if (resolved) return null;
  }

  return [lowerA.slug, lowerB.slug];
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/markdown?path=<negotiable-path>&locale=vi|en|cs
 * Renders clean, bounded Markdown views of public Rate.vn routes using cached
 * server loaders only (no outbound untrusted fetches).
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const rawPath = searchParams.get('path') ?? '';
    const locale = normalizeRateLocale(searchParams.get('locale'));

    if (!isMarkdownNegotiablePath(rawPath)) {
      return jsonApiError(
        400,
        'Invalid or non-negotiable path parameter',
        undefined,
        MARKDOWN_ERROR_HEADERS
      );
    }

    const cleanPath = normalizeMarkdownPath(rawPath);
    if (!cleanPath) {
      return jsonApiError(
        400,
        'Invalid or non-negotiable path parameter',
        undefined,
        MARKDOWN_ERROR_HEADERS
      );
    }

    const isCookieCustomized =
      request.headers.get(MARKDOWN_COOKIE_LOCALE_HEADER) === '1';
    const isNegotiated = verifyMarkdownNegotiationProof(
      request.headers.get(MARKDOWN_NEGOTIATED_HEADER),
      cleanPath,
      locale,
      isCookieCustomized
    );

    const observedAt = new Date().toISOString();

    if (cleanPath === '/compare') {
      const compareMessages = LOCALE_MESSAGES[locale].compare;
      return markdownResponse(
        renderCompareHubMarkdown({
          locale,
          observedAt,
          title:
            compareMessages.breadcrumbCompare ||
            compareMessages.compareMetaDefaultTitle,
          subtitle: compareMessages.compareMetaDefaultDesc,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/developers') {
      const devMessages = LOCALE_MESSAGES[locale].developers;
      return markdownResponse(
        renderDevelopersMarkdown({
          locale,
          observedAt,
          title: `${devMessages.heroTitlePrefix} ${devMessages.heroTitleHighlight}`,
          subtitle: devMessages.seoDesc,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/inspect') {
      const inspectMessages = LOCALE_MESSAGES[locale].inspect;
      return markdownResponse(
        renderInspectMarkdown({
          locale,
          observedAt,
          title: inspectMessages.title || inspectMessages.metaTitle,
          subtitle: inspectMessages.subtitle || inspectMessages.metaDescription,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/faq') {
      const tStatic = LOCALE_MESSAGES[locale].staticPages;
      return markdownResponse(
        renderFaqMarkdown({
          locale,
          observedAt,
          title: tStatic.faqHeroTitle,
          subtitle: tStatic.faqHeroSubtitle,
          items: [
            { question: tStatic.faqQ1, answer: tStatic.faqA1 },
            { question: tStatic.faqQ2, answer: tStatic.faqA2 },
            { question: tStatic.faqQ3, answer: tStatic.faqA3 },
            { question: tStatic.faqQ4, answer: tStatic.faqA4 },
            { question: tStatic.faqQ5, answer: tStatic.faqA5 },
            { question: tStatic.faqQ6, answer: tStatic.faqA6 },
            { question: tStatic.faqQ7, answer: tStatic.faqA7 },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/about-us') {
      const tStatic = LOCALE_MESSAGES[locale].staticPages;
      return markdownResponse(
        renderAboutMarkdown({
          locale,
          observedAt,
          title: `${tStatic.aboutHeroTitlePrefix} Rate.vn`,
          subtitle: tStatic.aboutHeroDesc,
          bullets: [
            {
              title: tStatic.aboutPillar1Title,
              desc: tStatic.aboutPillar1Desc,
            },
            {
              title: tStatic.aboutPillar2Title,
              desc: tStatic.aboutPillar2Desc,
            },
            {
              title: tStatic.aboutPillar3Title,
              desc: tStatic.aboutPillar3Desc,
            },
            {
              title: tStatic.aboutBullet1Label,
              desc: tStatic.aboutBullet1Desc,
            },
            {
              title: tStatic.aboutBullet2Label,
              desc: tStatic.aboutBullet2Desc,
            },
            {
              title: tStatic.aboutBullet3Label,
              desc: tStatic.aboutBullet3Desc,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/privacy-policy') {
      const tStatic = LOCALE_MESSAGES[locale].staticPages;
      return markdownResponse(
        renderPrivacyPolicyMarkdown({
          locale,
          observedAt,
          title: tStatic.privacyHeroTitle,
          subtitle: tStatic.privacyHeroDesc,
          sections: [
            { title: tStatic.privacyS1Title, desc: tStatic.privacyS1Desc },
            { title: tStatic.privacyS2Title, desc: tStatic.privacyS2Desc },
            { title: tStatic.privacyS3Title, desc: tStatic.privacyS3Desc },
            { title: tStatic.privacyS4Title, desc: tStatic.privacyS4Desc },
            { title: tStatic.privacyS5Title, desc: tStatic.privacyS5Desc },
          ],
          notes: [
            {
              title: tStatic.privacySide1Title,
              desc: tStatic.privacySide1Desc,
            },
            {
              title: tStatic.privacySide2Title,
              desc: tStatic.privacySide2Desc,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/contact-us') {
      const tStatic = LOCALE_MESSAGES[locale].staticPages;
      return markdownResponse(
        renderContactUsMarkdown({
          locale,
          observedAt,
          title: tStatic.contactHeroTitle,
          subtitle: tStatic.contactHeroDesc,
          channels: [
            {
              title: tStatic.contactCard1Title,
              desc: tStatic.contactCard1Desc,
            },
            {
              title: tStatic.contactCard2Title,
              desc: tStatic.contactCard2Desc,
            },
            {
              title: tStatic.contactCard3Title,
              desc: tStatic.contactCard3Desc,
            },
          ],
          officialContactTitle: tStatic.contactFooterTitle,
          officialContactDesc: `${tStatic.contactFooterDescPrefix} security@rate.vn ${tStatic.contactFooterDescMiddle} github.com/DOS/Rate.`,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/') {
      const [stats, radar] = await Promise.all([
        getCachedRatePlatformStats(),
        getCrossPlatformDealRadar({
          categorySlug: 'all',
          platform: 'all',
          limit: 5,
        }).catch(() => null),
      ]);
      return markdownResponse(
        renderHomeMarkdown({
          locale,
          observedAt,
          stats,
          topDeals: radar?.genuineDeals,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath === '/deals') {
      const radar = await getCrossPlatformDealRadar({
        categorySlug: 'all',
        platform: 'all',
        limit: 15,
      });
      return markdownResponse(
        renderDealsMarkdown({
          locale,
          observedAt: radar.generatedAt || observedAt,
          radar,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath === '/leaderboard') {
      const rawCat = (searchParams.get('cat') ?? '')
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .toLowerCase()
        .slice(0, 64);
      const leaderboardCategory: CanonicalCategorySlug =
        isCanonicalCategorySlug(rawCat) ? rawCat : 'smartphones';
      const leaderboardCriterion = normalizeLeaderboardCriterion(
        searchParams.get('criterion')
      );
      const [allProducts, filteredReviewCounts] = await Promise.all([
        getCachedMasterProducts({
          categorySlug: leaderboardCategory,
          limit: 500,
          sort: 'rating_desc',
        }),
        getCachedFilteredReviewCountsByMaster().catch(
          () => ({}) as Record<string, number>
        ),
      ]);
      const scoped = allProducts.map((p) =>
        applyCategorySpecTemplate(getMasterProductCategorySlug(p), p)
      );
      const grouped = await groupCatalogRowsByItem(scoped);
      const ranked = rankMasterProductsForLeaderboard(grouped, {
        category: leaderboardCategory,
        criterion: leaderboardCriterion,
        priceSegment: 'all',
        brand: 'all',
        query: '',
        filteredReviewCounts,
      });
      return markdownResponse(
        renderLeaderboardMarkdown({
          locale,
          observedAt,
          category: leaderboardCategory,
          criterion: leaderboardCriterion,
          items: ranked.slice(0, 20),
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath === '/merchants') {
      const merchants = await getCachedMerchantsList({
        sort: 'trust_desc',
        limit: 25,
      });
      return markdownResponse(
        renderMerchantsDirectoryMarkdown({
          locale,
          observedAt,
          merchants,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath.startsWith('/merchants/')) {
      const merchantSlug = cleanPath.slice('/merchants/'.length);
      const profile = await getCachedMerchantProfileById(merchantSlug);
      if (!profile) {
        return notFoundResponse('Merchant not found');
      }
      const listingSlugs = Array.from(
        new Set(
          (profile.listings ?? [])
            .slice(0, 15)
            .map((l) => l.master_product?.slug)
            .filter(
              (s): s is string => typeof s === 'string' && s.trim().length > 0
            )
        )
      );
      const itemSlugs =
        listingSlugs.length > 0
          ? await getItemSlugsFor(listingSlugs).catch(() => null)
          : null;
      const canonicalMerchantPath = `/merchants/${encodeURIComponent(
        profile.id || profile.slug || ''
      )}`;
      return markdownResponse(
        renderMerchantMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalMerchantPath,
          profile,
          itemSlugs,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath.startsWith('/compare/')) {
      const versusPart = cleanPath.slice('/compare/'.length);
      const vsParts = versusPart.split('-vs-');
      if (vsParts.length !== 2 || !vsParts[0] || !vsParts[1]) {
        return notFoundResponse('Invalid comparison pair');
      }
      const pair = await resolveVersusPairForMarkdown(vsParts[0], vsParts[1]);
      if (!pair) {
        return notFoundResponse('Comparison products not found');
      }
      const compared = await getCachedCompareMasterProducts(pair.join(','));
      const [orderedA, orderedB] = inPairOrder(compared, pair);
      if (!orderedA || !orderedB) {
        return notFoundResponse('Comparison products not found');
      }
      const categorySlug = getMasterProductCategorySlug(orderedA);
      const prodA = applyCategorySpecTemplate(categorySlug, orderedA);
      const prodB = applyCategorySpecTemplate(
        getMasterProductCategorySlug(orderedB),
        orderedB
      );
      const [filteredReviewCounts, itemSlugs] = await Promise.all([
        getCachedFilteredReviewCountsByMaster().catch(
          () => ({}) as Record<string, number>
        ),
        getItemSlugsFor([prodA.slug, prodB.slug]).catch(() => null),
      ]);
      const canonicalVersusPath = versusHref(prodA.slug, prodB.slug, itemSlugs);
      const withItemSlug = <T extends typeof prodA>(p: T) => {
        const mapped =
          itemSlugs && Object.hasOwn(itemSlugs, p.slug)
            ? itemSlugs[p.slug]
            : undefined;
        return mapped && mapped !== p.slug ? { ...p, item_slug: mapped } : p;
      };
      const scoreA = scoreMasterProductForLeaderboard(
        withItemSlug(prodA),
        'combined',
        filteredReviewCounts
      );
      const scoreB = scoreMasterProductForLeaderboard(
        withItemSlug(prodB),
        'combined',
        filteredReviewCounts
      );
      return markdownResponse(
        renderVersusMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalVersusPath,
          categorySlug,
          productA: prodA,
          productB: prodB,
          scoreA,
          scoreB,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    const segments = cleanPath.slice(1).split('/');
    if (segments.length === 1) {
      const categorySlug = segments[0] as CanonicalCategorySlug;
      const rawProducts = await getCachedMasterProducts({
        categorySlug,
        limit: 100,
        sort: 'rating_desc',
      });
      const products = await groupCatalogRowsByItem(rawProducts);
      return markdownResponse(
        renderCategoryMarkdown({
          locale,
          observedAt,
          categorySlug,
          products,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (segments.length === 2) {
      const [categorySeg, slugSeg] = segments as [
        CanonicalCategorySlug,
        string,
      ];
      const requestedVariant = searchParams.get('v');
      const itemContext = await resolveApiItemContext(
        slugSeg,
        requestedVariant
      );
      const storedProduct = await getCachedMasterProductBySlug(
        itemContext ? itemContext.selected.slug : slugSeg
      );
      if (!storedProduct) {
        return notFoundResponse('Product not found');
      }
      const resolvedCategory = getMasterProductCategorySlug(storedProduct);
      if (resolvedCategory !== categorySeg) {
        return notFoundResponse('Product not found in category');
      }
      const product = applyCategorySpecTemplate(
        resolvedCategory,
        storedProduct
      );
      const isNonRetail = isNonRetailCategoryOrEntity(
        resolvedCategory,
        storedProduct.entity_type
      );

      const [offers, reviewSummary] = await Promise.all([
        isNonRetail
          ? Promise.resolve<MerchantOffer[]>([])
          : getCachedMasterProductOffers(product.id),
        getCachedMasterProductReviewSummary(product.id).catch(() => null),
      ]);

      const priceHistory: MasterProductPriceHistorySummary | null = isNonRetail
        ? null
        : await getCachedMasterProductPriceHistory(product.id, offers).catch(
            () => null
          );

      const radarSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(
            product,
            offers.filter((o) => isOfferCurrent(o))
          );

      const variants = itemContext?.variants.map((v) => ({
        slug: v.slug,
        variantKey: v.variant_key,
        label: v.variant_name || v.name || v.slug,
        minPrice: v.min_price,
      }));
      const selectedVariantKey = itemContext?.sizeChosen
        ? itemContext.selected.variant_key
        : null;
      const canonicalProductPath = itemContext
        ? resolveCanonicalItemHref({
            slug: itemContext.selected.slug,
            categorySlug: resolvedCategory,
            itemSlug: itemContext.item.slug,
            variantKey: selectedVariantKey,
            variantCount: itemContext.variants.length,
          })
        : getMasterProductHref(product);

      return markdownResponse(
        renderProductMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalProductPath,
          product,
          categorySlug: resolvedCategory,
          itemSlug: itemContext?.item.slug ?? null,
          variantKey: selectedVariantKey,
          offers,
          priceHistory,
          reviewSummary,
          radarSignal,
          variants,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    return jsonApiError(
      400,
      'Invalid or non-negotiable path parameter',
      undefined,
      MARKDOWN_ERROR_HEADERS
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to render Markdown view',
      error,
      MARKDOWN_ERROR_HEADERS
    );
  }
}
