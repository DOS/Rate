import type { Metadata } from 'next';
import { pageOpenGraph } from '@/lib/seo';
import {
  catalogPaginatedMetadata,
  catalogRobotsMetadata,
} from '@/lib/catalog-listing';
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
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'catalog' });
  const facets = await getCachedCategoryDirectoryFacets('property-management');
  const totalModels = facets.totalUnfiltered;
  const resolvedSearch = await searchParams;
  const canonicalUrl = catalogCanonicalUrl(
    '/property-management',
    resolvedSearch
  );
  const robots = catalogRobotsMetadata(resolvedSearch, ['page'], {
    totalItems: totalModels,
  });
  const paginatedMeta = catalogPaginatedMetadata({
    locale,
    baseTitle:
      totalModels > 0
        ? t('meta.property-management.titleCount', { count: totalModels })
        : t('meta.property-management.titleDefault'),
    baseDescription: t('meta.property-management.description'),
    rawSearch: resolvedSearch,
  });

  return {
    title: paginatedMeta.title,
    description: paginatedMeta.description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      ...pageOpenGraph(locale, canonicalUrl),
      ...(paginatedMeta.isPaginated
        ? {
            title: paginatedMeta.title,
            description: paginatedMeta.description,
          }
        : {}),
    },
    ...(robots ? { robots } : {}),
  };
}

export default async function PropertyManagementCatalogPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<SearchParamsInput>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const rawSearch = await searchParams;
  return (
    <CategoryCatalogContent
      locale={locale}
      rawSearch={rawSearch}
      defaultCategorySlug="property-management"
      basePath="/property-management"
    />
  );
}
