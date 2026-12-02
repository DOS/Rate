import type { Metadata } from 'next';
import { pageOpenGraph } from '@/lib/seo';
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
  const facets = await getCachedCategoryDirectoryFacets(
    'real-estate-contractors'
  );
  const totalModels = facets.totalUnfiltered;
  const canonicalUrl = catalogCanonicalUrl(
    '/real-estate-contractors',
    await searchParams
  );

  return {
    title:
      totalModels > 0
        ? t('meta.real-estate-contractors.titleCount', { count: totalModels })
        : t('meta.real-estate-contractors.titleDefault'),
    description: t('meta.real-estate-contractors.description'),
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: pageOpenGraph(locale, canonicalUrl),
  };
}

export default async function RealEstateContractorsCatalogPage({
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
      defaultCategorySlug="real-estate-contractors"
      basePath="/real-estate-contractors"
    />
  );
}
