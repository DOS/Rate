import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { CategorySpriteIcon } from '@/components/categories/CategoryIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import CategoriesDirectorySsrFacade, {
  type CategoriesDirectoryCopy,
  type CategoryDirectoryItem,
  type CategoryMacroGroupMeta,
} from '@/components/categories/CategoriesDirectorySsrFacade';
import LazyCategoriesDirectoryClient from '@/components/categories/LazyCategoriesDirectoryClient';
import JsonLd from '@/components/seo/JsonLd';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  getCategoryMacroGroup,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { formatRatingCount } from '@/lib/rating-display';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultTwitterCard,
  fitDescription,
  fitTitle,
  pageOpenGraph,
} from '@/lib/seo';
import { handleIsrPlatformStatsError } from '@/lib/isr-guards';
import { getCachedRatePlatformStats } from '@/server/rate';
import PageShell from '../components/page-shell';

// Cached ISR directory page: LazyCategoriesDirectoryClient defers the
// interactive explorer behind CategoriesDirectorySsrFacade so canonical visits
// ship 0 B of explorer JS while ?group= and ?q= hydrate client-side.
export const revalidate = 300;

const CORE_FALLBACK_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
];

const MACRO_GROUP_NAV_KEY: Readonly<Record<LeaderboardMacroGroupId, string>> = {
  tech: 'groupTech',
  appliances: 'groupAppliances',
  foodStays: 'groupFoodStays',
  financeTelecom: 'groupFinanceTelecom',
  healthEducation: 'groupHealthEducation',
  realEstateLifestyle: 'groupRealEstateLifestyle',
};

const CATEGORY_DESC_KEYS: Readonly<Record<CanonicalCategorySlug, string>> = {
  smartphones: 'catDescSmartphones',
  laptops: 'catDescLaptops',
  tablets: 'catDescTablets',
  smartwatches: 'catDescSmartwatches',
  earbuds: 'catDescEarbuds',
  tvs: 'catDescTvs',
  'air-conditioners': 'catDescAirConditioners',
  refrigerators: 'catDescRefrigerators',
  'washing-machines': 'catDescWashingMachines',
  'air-purifiers': 'catDescAirPurifiers',
  'bank-savings': 'catDescBankSavings',
  'internet-telecom': 'catDescInternetTelecom',
  supplements: 'catDescSupplements',
  cosmetics: 'catDescCosmetics',
  'mother-baby': 'catDescMotherBaby',
  restaurants: 'catDescRestaurants',
  cafes: 'catDescCafes',
  hotels: 'catDescHotels',
  homestays: 'catDescHomestays',
  'dental-clinics': 'catDescDentalClinics',
  'gyms-fitness': 'catDescGymsFitness',
  'spas-aesthetics': 'catDescSpasAesthetics',
  'english-centers': 'catDescEnglishCenters',
  'credit-cards': 'catDescCreditCards',
  monitors: 'catDescMonitors',
  cameras: 'catDescCameras',
  'vps-hosting': 'catDescVpsHosting',
  'real-estate-projects': 'catDescRealEstateProjects',
  'real-estate-developers': 'catDescRealEstateDevelopers',
  'real-estate-contractors': 'catDescRealEstateContractors',
  'property-management': 'catDescPropertyManagement',
  chains: 'catDescChains',
  banks: 'catDescBanks',
  'bank-branches': 'catDescBankBranches',
  'hosting-providers': 'catDescHostingProviders',
  'telecom-providers': 'catDescTelecomProviders',
  'hospitals-clinics': 'catDescHospitalsClinics',
  schools: 'catDescSchools',
};

interface PageProps {
  params: Promise<{ locale: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: 'categoriesPage',
  });
  const canonicalUrl = `${SITE_URL}/categories`;
  const title = fitTitle([t('metaTitle')]);
  const description = fitDescription(t('metaDescription'));
  const openGraph = {
    ...pageOpenGraph(resolvedLocale, canonicalUrl),
    title,
    description,
  };

  return {
    title,
    description,
    alternates: buildHreflangAlternates('/categories'),
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
  };
}

export default async function CategoriesPage({ params }: PageProps) {
  const { locale } = await params;
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  setRequestLocale(resolvedLocale);

  const [tPage, tNav, tHome, stats] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: 'categoriesPage' }),
    getTranslations({ locale: resolvedLocale, namespace: 'rate.nav' }),
    getTranslations({ locale: resolvedLocale, namespace: 'homePage' }),
    getCachedRatePlatformStats().catch((error: unknown) =>
      handleIsrPlatformStatsError('categories platform stats', error, null)
    ),
  ]);

  const rawCategories = Array.isArray(stats?.categoriesWithCounts)
    ? stats.categoriesWithCounts
    : [];

  const populatedMap = new Map<CanonicalCategorySlug, number>();
  for (const cat of rawCategories) {
    if (
      cat &&
      typeof cat.slug === 'string' &&
      isCanonicalCategorySlug(cat.slug) &&
      typeof cat.productCount === 'number' &&
      Number.isFinite(cat.productCount) &&
      cat.productCount > 0
    ) {
      populatedMap.set(cat.slug, Math.trunc(cat.productCount));
    }
  }

  const orderedSlugs: CanonicalCategorySlug[] =
    populatedMap.size > 0
      ? [...populatedMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([slug]) => slug)
      : [...CORE_FALLBACK_SLUGS];

  const categories: CategoryDirectoryItem[] = orderedSlugs.map((slug) => {
    const descKey = CATEGORY_DESC_KEYS[slug];
    let description: string | null = null;
    if (descKey) {
      try {
        description = tHome(descKey as never);
      } catch {
        description = null;
      }
    }
    const productCount = populatedMap.get(slug) ?? 0;
    return {
      slug,
      href: `/${slug}`,
      name: tNav(slug as never),
      description,
      productCount,
      itemCountLabel: tPage('itemCount', {
        count: productCount,
        formatted: formatRatingCount(productCount, resolvedLocale),
      }),
      macroGroup: getCategoryMacroGroup(slug),
    };
  });

  const groups: CategoryMacroGroupMeta[] = LEADERBOARD_MACRO_GROUP_ORDER.map(
    (id) => ({
      id,
      label: tNav(MACRO_GROUP_NAV_KEY[id] as never),
    })
  );

  const totalItems = categories.reduce((sum, c) => sum + c.productCount, 0);
  const populatedCategorySlugs = populatedMap.size > 0 ? orderedSlugs : [];

  const canonicalUrl = `${SITE_URL}/categories`;
  const breadcrumbHome = tPage('breadcrumbHome');
  const breadcrumbCurrent = tPage('breadcrumbCurrent');
  const pageTitle = tPage('title');
  const pageSubtitle = tPage('subtitle');

  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: breadcrumbHome, item: SITE_URL },
      { name: breadcrumbCurrent, item: canonicalUrl },
    ],
    canonicalUrl
  );

  // Summary ItemList (DOS/Rate#1059): strictly position, name, url only.
  const itemListId = `${canonicalUrl}#itemlist`;
  const collectionName =
    cleanJsonLdText(pageTitle, 200) || cleanJsonLdText(breadcrumbCurrent, 200);
  const collectionDescription = cleanJsonLdText(pageSubtitle, 500);
  const summaryItemList = buildSummaryItemListNode({
    name: collectionName,
    description: collectionDescription || undefined,
    items: categories.map((cat) => ({
      name: cat.name,
      url: `${SITE_URL}${cat.href}`,
    })),
    maxItems: 50,
  });
  const hasItems = summaryItemList.itemListElement.length > 0;

  const categoriesSpeakable = buildSpeakableSpecification([
    'h1',
    '[data-testid="categories-hero-subtitle"]',
  ]);

  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: collectionName,
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: resolvedLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumbNode?.['@id']
      ? { breadcrumb: { '@id': breadcrumbNode['@id'] } }
      : {}),
    ...(hasItems ? { mainEntity: { '@id': itemListId } } : {}),
    ...(categoriesSpeakable ? { speakable: categoriesSpeakable } : {}),
  };

  const itemListNode = {
    ...summaryItemList,
    '@id': itemListId,
  };

  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [breadcrumbNode] : []),
      collectionPageNode,
      ...(hasItems ? [itemListNode] : []),
    ],
  };

  const directoryCopy: CategoriesDirectoryCopy = {
    searchLabel: tPage('searchLabel'),
    searchPlaceholder: tPage('searchPlaceholder'),
    clearSearchAria: tPage('clearSearchAria'),
    filterAll: tPage('filterAll'),
    filterGroupAria: tPage('filterGroupAria'),
    groupCountOneTemplate: tPage('groupCountOne', { count: '{count}' }),
    groupCountFewTemplate: tPage('groupCountFew', { count: '{count}' }),
    groupCountTemplate: tPage('groupCount', { count: '{count}' }),
    emptyTitle: tPage('emptyTitle'),
    emptyDesc: tPage('emptyDesc'),
    resetFilters: tPage('resetFilters'),
    exploreCategory: tPage('exploreCategory'),
    showingSummaryTemplate: tPage('showingSummary', {
      shown: '{shown}',
      total: '{total}',
    }),
  };

  return (
    <PageShell
      locale={resolvedLocale}
      populatedCategorySlugs={populatedCategorySlugs}
    >
      <div className="min-h-screen bg-canvas pb-[48px]">
        <JsonLd data={structuredData} />

        {/* Compact Dark Obsidian Header */}
        <section
          className="rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-[var(--rate-glass-border)] py-[20px]! text-fg-primary"
          style={{
            background:
              'linear-gradient(135deg, #0b0d10 0%, #12151a 60%, #191d24 100%)',
          }}
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <nav
              aria-label={tPage('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[10px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                  >
                    {breadcrumbHome}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {breadcrumbCurrent}
                </li>
              </ol>
            </nav>

            <div className="flex flex-col gap-[12px] lg:flex-row lg:items-end lg:justify-between">
              <div>
                <div className="rate-hero-kicker mb-[8px] inline-flex max-w-full items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-ink-primary/25 bg-brand-bg px-[10px] py-[4px] text-[12px] font-bold tracking-[0.04em] text-ink-primary">
                  <CategorySpriteIcon
                    name="grid"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                  <span>{tPage('kicker')}</span>
                </div>
                <h1 className="mt-[0px]! mb-[6px]! text-[clamp(1.5rem,2.6vw,2.125rem)]! leading-[1.18]! font-bold! tracking-[-0.025em]! text-fg-primary!">
                  {pageTitle}
                </h1>
                <p
                  data-testid="categories-hero-subtitle"
                  className="mb-[0px]! max-w-[680px] text-[14px]! leading-[1.55]! text-fg-secondary!"
                >
                  {pageSubtitle}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-[8px]">
                <span className="rate-tabular rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] px-[12px] py-[6px] font-mono text-[13px] font-semibold text-ink-success">
                  {tPage('statCategories', {
                    count: categories.length,
                    formatted: formatRatingCount(
                      categories.length,
                      resolvedLocale
                    ),
                  })}
                </span>
                {totalItems > 0 ? (
                  <span className="rate-tabular rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] px-[12px] py-[6px] font-mono text-[13px] font-semibold text-ink-info">
                    {tPage('statItems', {
                      count: totalItems,
                      formatted: formatRatingCount(totalItems, resolvedLocale),
                    })}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </section>

        <LazyCategoriesDirectoryClient
          categories={categories}
          groups={groups}
          locale={resolvedLocale}
          copy={directoryCopy}
          ssrFallback={
            <CategoriesDirectorySsrFacade
              categories={categories}
              groups={groups}
              locale={resolvedLocale}
              copy={directoryCopy}
            />
          }
        />
      </div>
    </PageShell>
  );
}
