import type { Metadata } from 'next';
import type { MasterProduct } from '@repo/shared-data';
import JsonLd from '@/components/seo/JsonLd';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  getComparePageSelection,
  getRequestedComparison,
  parseCompareSlugs,
} from '@/server/rate/compare-selection';
import {
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { getItemSlugsFor } from '@/server/rate/item-directory';
import { compareCategoryParam } from '@/lib/compare-params';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import type { CanonicalCategorySlug } from '@/lib/rate-api';
import { isCanonicalCategorySlug } from '@/lib/rate-domain-shell';
import { buildPopular1v1BattlesForCategory } from '@/lib/leaderboard-engine';
import { isParseableVersusPair, versusHref } from '@/lib/item-compare';
import { catalogRowSlug } from '@/lib/item-directory';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildDatasetJsonLd,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultOpenGraph,
  defaultTwitterCard,
  fitTitle,
  fitDescription,
  isValidOgSlug,
  pageOpenGraph,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import CompareHubSsrFacade from '@/components/compare/CompareHubSsrFacade';
import LazyCompareHubWorkspace from '@/components/compare/LazyCompareHubWorkspace';
import PageShell from '../components/page-shell';
import CompareMessages from '@/components/compare/CompareMessages';
import {
  withCompareCandidateDto,
  withCompareWorkspaceProductDto,
} from '@/lib/compare-candidate-dto';
import { catalogRobotsMetadata } from '@/lib/catalog-listing';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
export const dynamic = 'force-dynamic';

type PageProps = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({
  params,
  searchParams,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'compare' });
  const query = await searchParams;
  const robots = catalogRobotsMetadata(query, []);
  const requestedSlugs = parseCompareSlugs(query.slugs);

  const canonicalUrl = 'https://rate.vn/compare';

  if (requestedSlugs.length >= 2) {
    const { products: compared } = await getRequestedComparison(
      requestedSlugs,
      query
    );
    if (compared.length >= 2) {
      const names = compared
        .map((p) =>
          formatProductDisplayTitle(p, lang, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        )
        .join(' vs ');
      const fullTitle = t('compareMetaTitleWithNames', { names });
      const description = fitDescription(
        t('compareMetaDescWithNames', { names }),
        lang
      );
      const openGraph = {
        ...defaultOpenGraph(lang),
        title: fullTitle,
        description,
        url: canonicalUrl,
      };
      return {
        // The names come first; the fixed text, then the site name, give way
        // to fit a search result (DOS/Rate#777). The share card keeps the
        // full title, as on the versus page.
        title: fitTitle(
          [fullTitle, t('compareMetaTitleWithNamesShort', { names }), names],
          undefined,
          lang
        ),
        description,
        alternates: {
          canonical: canonicalUrl,
        },
        openGraph,
        twitter: {
          ...defaultTwitterCard(openGraph.images[0]),
          title: fullTitle,
          description,
        },
        ...(robots ? { robots } : {}),
      };
    }
  }

  const defaultTitle = t('compareMetaDefaultTitle');
  const defaultDescription = t('compareMetaDefaultDesc');
  const defaultOpenGraphMeta = {
    ...pageOpenGraph(lang, canonicalUrl),
    title: defaultTitle,
    description: defaultDescription,
  };

  return {
    title: defaultTitle,
    description: defaultDescription,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: defaultOpenGraphMeta,
    twitter: {
      ...defaultTwitterCard(defaultOpenGraphMeta.images[0]),
      title: defaultTitle,
      description: defaultDescription,
    },
    ...(robots ? { robots } : {}),
  };
}

function isSafeCompareHubSideSlug(slug: string): boolean {
  return (
    Boolean(slug) &&
    /^[a-zA-Z0-9]/.test(slug) &&
    isValidOgSlug(slug) &&
    !slug.toLowerCase().includes('-vs-')
  );
}

function resolveCompareHubSideSlug(
  product: MasterProduct,
  itemSlugBySlug: Readonly<Record<string, string>> | null
): string | null {
  const slug = typeof product?.slug === 'string' ? product.slug.trim() : '';
  if (!slug) return null;
  const rawMapped =
    itemSlugBySlug && Object.hasOwn(itemSlugBySlug, slug)
      ? itemSlugBySlug[slug]
      : undefined;
  const candidates = [
    typeof rawMapped === 'string' ? rawMapped.trim() : '',
    catalogRowSlug(product).trim(),
    slug,
  ];
  for (const candidate of candidates) {
    if (isSafeCompareHubSideSlug(candidate)) return candidate;
  }
  return null;
}

function buildCompareHubPopularPairItems(
  candidates: readonly MasterProduct[],
  category: CanonicalCategorySlug,
  itemSlugBySlug: Readonly<Record<string, string>> | null
): Array<{ name: string; url: string }> {
  if (candidates.length < 2) return [];
  const seenItemKeys = new Set<string>();
  const uniqueCandidates: MasterProduct[] = [];
  const resolvedSlugMap = Object.create(null) as Record<string, string>;
  for (const product of candidates) {
    const slug = typeof product?.slug === 'string' ? product.slug.trim() : '';
    if (!slug) continue;
    const cleanedName = cleanJsonLdText(product?.name, 95);
    if (!cleanedName) continue;
    const effectiveSlug = resolveCompareHubSideSlug(product, itemSlugBySlug);
    if (!effectiveSlug) continue;
    const dedupeKey = effectiveSlug.toLowerCase();
    if (seenItemKeys.has(dedupeKey)) continue;
    seenItemKeys.add(dedupeKey);
    resolvedSlugMap[slug] = effectiveSlug;
    uniqueCandidates.push(
      effectiveSlug !== slug
        ? ({ ...product, item_slug: effectiveSlug } as MasterProduct)
        : product
    );
  }
  if (uniqueCandidates.length < 2) return [];

  const battles = buildPopular1v1BattlesForCategory(
    uniqueCandidates,
    category,
    5
  );
  const seenUrls = new Set<string>();
  const items: Array<{ name: string; url: string }> = [];
  for (const battle of battles) {
    const slugA = battle.productA.slug;
    const slugB = battle.productB.slug;
    if (!slugA || !slugB) continue;
    const nameA = cleanJsonLdText(battle.productA.name, 95);
    const nameB = cleanJsonLdText(battle.productB.name, 95);
    if (!nameA || !nameB) continue;
    const href = versusHref(slugA, slugB, resolvedSlugMap);
    const versusSlug = href.replace(/^\/compare\//, '');
    const parts = versusSlug.split('-vs-');
    if (parts.length !== 2) continue;
    const [sideA, sideB] = parts;
    if (
      !sideA ||
      !sideB ||
      !isSafeCompareHubSideSlug(sideA) ||
      !isSafeCompareHubSideSlug(sideB) ||
      sideA.toLowerCase() === sideB.toLowerCase() ||
      !isParseableVersusPair(sideA, sideB)
    ) {
      continue;
    }
    const url = `${SITE_URL}${href}`;
    const urlKey = url.toLowerCase();
    if (seenUrls.has(urlKey)) continue;
    seenUrls.add(urlKey);
    items.push({
      name: `${nameA} vs ${nameB}`,
      url,
    });
  }
  return items;
}

const POPULAR_PAIR_FALLBACK_PRIORITY: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'laptops',
  'tablets',
  'earbuds',
  'smartwatches',
];

async function resolveCompareHubPopularPairs(options: {
  formattedCandidates: readonly MasterProduct[];
  activeCategory: CanonicalCategorySlug;
  itemSlugBySlug: Readonly<Record<string, string>> | null;
  hasItemSlugLookup: boolean;
  populatedCategorySlugs: readonly string[];
  resolvedSelection: readonly string[] | null | undefined;
  lang: ReturnType<typeof normalizeRateLocale>;
}): Promise<{
  items: Array<{ name: string; url: string }>;
  extraProducts: MasterProduct[];
}> {
  const {
    formattedCandidates,
    activeCategory,
    itemSlugBySlug,
    hasItemSlugLookup,
    populatedCategorySlugs,
    resolvedSelection,
    lang,
  } = options;

  const primaryItems = buildCompareHubPopularPairItems(
    formattedCandidates,
    activeCategory,
    itemSlugBySlug
  );
  if (primaryItems.length > 0) {
    return { items: primaryItems, extraProducts: [] };
  }

  const categoryCounts = new Map<CanonicalCategorySlug, number>();
  for (const product of formattedCandidates) {
    const cat = getMasterProductCategorySlug(product);
    if (cat && isCanonicalCategorySlug(cat) && cat !== activeCategory) {
      categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
    }
  }
  const localFallbackCategories = [...categoryCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat);

  for (const fallbackCat of localFallbackCategories) {
    const fallbackItems = buildCompareHubPopularPairItems(
      formattedCandidates,
      fallbackCat,
      itemSlugBySlug
    );
    if (fallbackItems.length > 0) {
      return { items: fallbackItems, extraProducts: [] };
    }
  }

  if (typeof getCachedMasterProducts !== 'function') {
    return { items: [], extraProducts: [] };
  }

  const populatedSet = new Set<CanonicalCategorySlug>();
  for (const slug of populatedCategorySlugs) {
    if (typeof slug === 'string' && isCanonicalCategorySlug(slug)) {
      populatedSet.add(slug);
    }
  }
  const remoteCandidates: CanonicalCategorySlug[] = [];
  const seenRemote = new Set<string>();
  if (populatedSet.has(activeCategory)) {
    seenRemote.add(activeCategory);
    remoteCandidates.push(activeCategory);
  }
  for (const preferred of POPULAR_PAIR_FALLBACK_PRIORITY) {
    if (populatedSet.has(preferred) && !seenRemote.has(preferred)) {
      seenRemote.add(preferred);
      remoteCandidates.push(preferred);
    }
  }
  for (const slug of populatedSet) {
    if (!seenRemote.has(slug)) {
      seenRemote.add(slug);
      remoteCandidates.push(slug);
    }
  }

  let attempts = 0;
  for (const fallbackCat of remoteCandidates) {
    if (attempts >= 3) break;
    attempts += 1;
    try {
      const fetched = await getCachedMasterProducts({
        categorySlug: fallbackCat,
        limit: 12,
      });
      if (!Array.isArray(fetched) || fetched.length < 2) continue;
      const fetchedFormatted = fetched.map((p) =>
        withCompareCandidateDto(
          withFormattedDisplayName(p, lang, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        )
      );
      let mergedSlugMap = itemSlugBySlug;
      if (hasItemSlugLookup) {
        try {
          const extraSlugs = await getItemSlugsFor(
            fetched.map((p) => p.slug),
            resolvedSelection
          );
          if (extraSlugs) {
            mergedSlugMap = { ...itemSlugBySlug, ...extraSlugs };
          }
        } catch {
          // Keep existing item slug map when fallback slug lookup fails.
        }
      }
      const fallbackItems = buildCompareHubPopularPairItems(
        fetchedFormatted,
        fallbackCat,
        mergedSlugMap
      );
      if (fallbackItems.length > 0) {
        return { items: fallbackItems, extraProducts: fetched };
      }
    } catch {
      continue;
    }
  }

  return { items: [], extraProducts: [] };
}

export default async function ComparePhonesPage({
  params,
  searchParams,
}: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'compare' });
  const resolvedSearchParams = await searchParams;
  const [
    {
      catalogCandidates,
      rawCandidateSlugs,
      activeCategory,
      initialProducts,
      hasExplicitCategory = false,
      hasExplicitSlugs,
      hasExplicitEmpty = false,
      resolvedSelection,
    },
    populatedCategorySlugs,
  ] = await Promise.all([
    getComparePageSelection(resolvedSearchParams),
    getCachedPopulatedCategorySlugs(),
  ]);
  // RATE_ITEM_MODEL on: versus links name Items (DOS/Rate#1290, DOS/Rate#1768); off: null.
  const baseItemSlugBySlug = await getItemSlugsFor(
    [
      ...initialProducts.map((p) => p.slug),
      ...catalogCandidates.map((p) => p.slug),
    ],
    resolvedSelection
  );
  const rawItemSlugBySlug = baseItemSlugBySlug
    ? await getItemSlugsFor(rawCandidateSlugs, resolvedSelection)
    : null;
  const itemSlugBySlug = baseItemSlugBySlug
    ? { ...rawItemSlugBySlug, ...baseItemSlugBySlug }
    : null;

  const formattedCandidates = catalogCandidates.map((p) =>
    withCompareCandidateDto(
      withFormattedDisplayName(p, lang, {
        categorySlug: getMasterProductCategorySlug(p),
      })
    )
  );

  const safeActiveCategory =
    typeof activeCategory === 'string' &&
    isCanonicalCategorySlug(activeCategory.trim())
      ? activeCategory.trim()
      : null;

  const explicitCategoryParam = compareCategoryParam({
    category: resolvedSearchParams?.category,
    cat: resolvedSearchParams?.cat,
  });
  const safeExplicitCategory =
    typeof explicitCategoryParam === 'string' &&
    isCanonicalCategorySlug(explicitCategoryParam.trim())
      ? explicitCategoryParam.trim()
      : null;

  // Canonical /compare without an explicit category query points breadcrumb
  // step 2 to /categories rather than a fallback product category (DOS/Rate#4624).
  const breadcrumbCatalogPath = safeExplicitCategory
    ? `/${safeExplicitCategory}`
    : hasExplicitSlugs && safeActiveCategory
      ? `/${safeActiveCategory}`
      : '/categories';

  let compareHubStructuredData: Record<string, unknown> | null = null;
  if (!hasExplicitSlugs) {
    const canonicalUrl = `${SITE_URL}/compare`;
    const itemListId = `${canonicalUrl}#itemlist`;
    const hubName = cleanJsonLdText(t('compareMetaDefaultTitle'), 200);
    const hubDescription = cleanJsonLdText(t('compareMetaDefaultDesc'), 500);
    const breadcrumbNode = buildBreadcrumbListNode(
      [
        { name: t('breadcrumbHome'), item: SITE_URL },
        {
          name: t('breadcrumbCatalog'),
          item: `${SITE_URL}${breadcrumbCatalogPath}`,
        },
        { name: t('breadcrumbCompare'), item: canonicalUrl },
      ],
      canonicalUrl
    );
    const { items: popularPairItems, extraProducts: fallbackPairProducts } =
      await resolveCompareHubPopularPairs({
        formattedCandidates,
        activeCategory,
        itemSlugBySlug,
        hasItemSlugLookup: baseItemSlugBySlug !== null,
        populatedCategorySlugs,
        resolvedSelection,
        lang,
      });
    const popularPairsItemList =
      popularPairItems.length > 0
        ? buildSummaryItemListNode({
            name: hubName,
            description: hubDescription,
            items: popularPairItems,
            maxItems: 5,
          })
        : null;
    const hasPopularPairs =
      popularPairsItemList !== null && popularPairsItemList.numberOfItems > 0;
    const compareHubDateModified = resolveJsonLdDateModified(
      null,
      [...catalogCandidates, ...initialProducts, ...fallbackPairProducts].map(
        (p) => p.updated_at
      )
    );
    const compareHubSpeakable = buildSpeakableSpecification([
      'h1',
      '[data-testid="compare-hub-subtitle"]',
    ]);
    const compareHubDataset = hasPopularPairs
      ? buildDatasetJsonLd({
          path: '/compare',
          name: hubName,
          description: hubDescription || hubName,
          locale: lang,
          dateModified: compareHubDateModified,
          keywords: [
            'Vietnam product comparison',
            'standardized spec comparison',
            'VND price history comparison',
            '5-star verified consumer reviews',
          ],
          variableMeasured: [
            'Standardized product specifications',
            '5-star buyer rating',
            '5-star expert rating',
            'VND retail price range',
          ],
        })
      : null;
    const collectionPageNode = {
      '@type': 'CollectionPage' as const,
      '@id': `${canonicalUrl}#webpage`,
      url: canonicalUrl,
      name: hubName,
      ...(hubDescription ? { description: hubDescription } : {}),
      inLanguage: lang,
      isPartOf: buildRateWebSiteRef(),
      publisher: buildRateOrganizationRef(),
      ...(compareHubDateModified
        ? { dateModified: compareHubDateModified }
        : {}),
      ...(compareHubSpeakable ? { speakable: compareHubSpeakable } : {}),
      ...(breadcrumbNode?.['@id']
        ? { breadcrumb: { '@id': breadcrumbNode['@id'] } }
        : {}),
      ...(hasPopularPairs ? { mainEntity: { '@id': itemListId } } : {}),
    };
    compareHubStructuredData = {
      '@context': 'https://schema.org',
      '@graph': [
        ...(breadcrumbNode ? [breadcrumbNode] : []),
        collectionPageNode,
        ...(hasPopularPairs
          ? [{ '@id': itemListId, ...popularPairsItemList }]
          : []),
        ...(compareHubDataset ? [compareHubDataset] : []),
      ],
    };
  }

  const formattedInitialProducts = initialProducts.map((p) =>
    withCompareWorkspaceProductDto(
      withFormattedDisplayName(p, lang, {
        categorySlug: getMasterProductCategorySlug(p),
      })
    )
  );

  return (
    <CompareMessages mode="hub">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        {compareHubStructuredData && <JsonLd data={compareHubStructuredData} />}
        <div className="min-h-screen min-w-0 max-w-full overflow-x-clip bg-canvas py-[24px] md:py-[48px]">
          <div className="mx-auto w-full min-w-0 max-w-[1320px] px-[12px] sm:px-[16px]">
            {/* Header & Breadcrumb */}
            <div className="mb-[24px] flex flex-wrap items-end justify-between gap-[16px]">
              <div className="min-w-0 max-w-full">
                <nav
                  aria-label={t('breadcrumbAriaLabel')}
                  data-testid="breadcrumb"
                  className="mb-[8px]"
                >
                  <ol className="m-[0px]! flex list-none! flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                    <li>
                      <IntentLink
                        href="/"
                        data-slot="link"
                        className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                      >
                        {t('breadcrumbHome')}
                      </IntentLink>
                    </li>
                    <li aria-hidden="true" className="text-fg-muted">
                      /
                    </li>
                    <li>
                      <IntentLink
                        href={breadcrumbCatalogPath}
                        data-slot="link"
                        className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                      >
                        {t('breadcrumbCatalog')}
                      </IntentLink>
                    </li>
                    <li aria-hidden="true" className="text-fg-muted">
                      /
                    </li>
                    <li
                      aria-current="page"
                      className="font-semibold text-fg-primary"
                    >
                      {t('breadcrumbCompare')}
                    </li>
                  </ol>
                </nav>
                <div className="rate-eyebrow mb-[8px]">{t('pageEyebrow')}</div>
                <h1 className="mt-[0px]! mb-[4px]! text-[26px]! leading-[1.2]! font-bold! tracking-[-0.02em] text-fg-primary! md:text-[32px]!">
                  {t('pageTitle')}
                </h1>
                <p
                  data-testid="compare-hub-subtitle"
                  className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!"
                >
                  {t('pageSubtitle')}
                </p>
              </div>
            </div>

            <LazyCompareHubWorkspace
              initialProducts={formattedInitialProducts}
              // Ranking fields only: an added product gets its full
              // sheet from the page the selection navigates to (#1515).
              catalogCandidates={formattedCandidates}
              initialCategory={activeCategory}
              hasExplicitCategory={hasExplicitCategory}
              hasExplicitSlugs={hasExplicitSlugs}
              hasExplicitEmpty={hasExplicitEmpty}
              locale={locale}
              {...(itemSlugBySlug ? { itemSlugBySlug } : {})}
              ssrFallback={
                <CompareHubSsrFacade
                  initialProducts={formattedInitialProducts}
                  catalogCandidates={formattedCandidates}
                  initialCategory={activeCategory}
                  hasExplicitSlugs={hasExplicitSlugs}
                  hasExplicitEmpty={hasExplicitEmpty}
                  locale={locale}
                  {...(itemSlugBySlug ? { itemSlugBySlug } : {})}
                />
              }
            />
          </div>
        </div>
      </PageShell>
    </CompareMessages>
  );
}
