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

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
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
  const facets = await getCachedCategoryDirectoryFacets('washing-machines');
  const totalModels = facets.totalUnfiltered;
  const resolvedSearch = await searchParams;
  const canonicalUrl = catalogCanonicalUrl('/washing-machines', resolvedSearch);
  const robots = catalogRobotsMetadata(resolvedSearch, ['page'], {
    totalItems: totalModels,
  });
  const paginatedMeta = catalogPaginatedMetadata({
    locale,
    baseTitle:
      totalModels > 0
        ? t('meta.washing-machines.titleCount', { count: totalModels })
        : t('meta.washing-machines.titleDefault'),
    baseDescription: t('meta.washing-machines.description'),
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

export default async function WashingMachinesCatalogPage({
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
      defaultCategorySlug="washing-machines"
      basePath="/washing-machines"
    />
  );
}
