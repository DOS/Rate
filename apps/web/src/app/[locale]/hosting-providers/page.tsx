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
  const facets = await getCachedCategoryDirectoryFacets('hosting-providers');
  const totalModels = facets.totalUnfiltered;
  const resolvedSearch = await searchParams;
  const canonicalUrl = catalogCanonicalUrl(
    '/hosting-providers',
    resolvedSearch
  );
  const robots = catalogRobotsMetadata(resolvedSearch, ['page'], {
    totalItems: totalModels,
  });
  const paginatedMeta = catalogPaginatedMetadata({
    locale,
    baseTitle:
      totalModels > 0
        ? t('meta.hosting-providers.titleCount', { count: totalModels })
        : t('meta.hosting-providers.titleDefault'),
    baseDescription: t('meta.hosting-providers.description'),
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

export default async function HostingProvidersCatalogPage({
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
      defaultCategorySlug="hosting-providers"
      basePath="/hosting-providers"
    />
  );
}
