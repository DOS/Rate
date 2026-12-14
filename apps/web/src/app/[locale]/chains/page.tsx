import type { Metadata } from 'next';
import {
  catalogPaginatedMetadata,
  catalogRobotsMetadata,
} from '@/lib/catalog-listing';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { defaultTwitterCard } from '@/lib/seo';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getCachedCategoryDirectoryFacets } from '@/server/rate';
import {
  CategoryCatalogContent,
  catalogCanonicalUrl,
} from '../smartphones/page';

export const dynamic = 'force-dynamic';

type SearchParamsInput = Record<string, string | string[] | undefined>;

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<SearchParamsInput>;
}): Promise<Metadata> {
  const { locale: rawLocale } = await params;
  const locale = normalizeRateLocale(rawLocale);
  const t = await getTranslations({ locale, namespace: 'catalog' });
  const facets = await getCachedCategoryDirectoryFacets('chains');
  const totalModels = facets.totalUnfiltered;
  const resolvedSearch = await searchParams;
  const canonicalUrl = catalogCanonicalUrl('/chains', resolvedSearch);
  const robots = catalogRobotsMetadata(resolvedSearch, ['page'], {
    totalItems: totalModels,
  });
  const paginatedMeta = catalogPaginatedMetadata({
    locale,
    baseTitle:
      totalModels > 0
        ? t('meta.chains.titleCount', { count: totalModels })
        : t('meta.chains.titleDefault'),
    baseDescription: t('meta.chains.description'),
    rawSearch: resolvedSearch,
    canonicalUrl,
  });

  return {
    title: paginatedMeta.title,
    description: paginatedMeta.description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: paginatedMeta.openGraph,
    twitter: paginatedMeta.twitter ?? defaultTwitterCard(),
    ...(robots ? { robots } : {}),
  };
}

export default async function ChainsCatalogPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<SearchParamsInput>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const rawSearch = await searchParams;
  // CategoryCatalogContent already emits the single unified @graph JSON-LD
  // (BreadcrumbList, CollectionPage, and #1059 summary ItemList) for /chains.
  return (
    <CategoryCatalogContent
      locale={locale}
      rawSearch={rawSearch}
      defaultCategorySlug="chains"
      basePath="/chains"
    />
  );
}
