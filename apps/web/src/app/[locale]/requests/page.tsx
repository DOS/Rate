import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/rate-domain-core';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  buildHreflangAlternates,
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import {
  isReviewRequestsWriteAvailable,
  listReviewRequests,
} from '@/server/rate/review-requests';
import ClientMessages from '@/components/providers/ClientMessages';
import ReviewRequestsClient from '@/components/requests/ReviewRequestsClient';
import PageShell from '../components/page-shell';

export const revalidate = 60;

interface PageProps {
  readonly params: Promise<{ locale: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: 'requests',
  });

  const title = t('metaTitle');
  const description = t('metaDescription');
  const alternates = buildHreflangAlternates('/requests');
  const openGraph = {
    ...pageOpenGraph(resolvedLocale, alternates.canonical),
    title,
    description,
  };

  return {
    title,
    description,
    alternates,
    robots: buildRobotsMetadata(),
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
  };
}

export default async function ReviewRequestsPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);

  const [
    t,
    tNav,
    tCategories,
    requestsResult,
    populatedCategorySlugs,
    writeReady,
  ] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: 'requests' }).catch(
      () => null
    ),
    getTranslations({ locale: resolvedLocale, namespace: 'rate.nav' }).catch(
      () => null
    ),
    getTranslations({
      locale: resolvedLocale,
      namespace: 'categoriesPage',
    }).catch(() => null),
    listReviewRequests({ sort: 'hot', limit: 24 }),
    getCachedPopulatedCategorySlugs().catch(() => []),
    isReviewRequestsWriteAvailable().catch(() => false),
  ]);

  const categoryLabels: Record<string, string> = {};
  if (tNav) {
    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      if (typeof tNav.has === 'function' && !tNav.has(slug)) continue;
      try {
        const label = tNav(slug);
        if (label && label !== slug && !label.startsWith('rate.nav.')) {
          categoryLabels[slug] = label;
        }
      } catch {
        // Keep safe fallback for unmapped category slugs.
      }
    }
  }

  let allCategoryLabel: string | undefined;
  if (
    tCategories &&
    (typeof tCategories.has !== 'function' || tCategories.has('filterAll'))
  ) {
    try {
      const label = tCategories('filterAll');
      if (
        label &&
        label !== 'filterAll' &&
        !label.startsWith('categoriesPage.')
      ) {
        allCategoryLabel = label;
      }
    } catch {
      // ReviewRequestsClient falls back to a localized "All" label.
    }
  }

  let categoryFilterAriaLabel: string | undefined;
  if (tNav && (typeof tNav.has !== 'function' || tNav.has('categories'))) {
    try {
      const label = tNav('categories');
      if (label && label !== 'categories' && !label.startsWith('rate.nav.')) {
        categoryFilterAriaLabel = label;
      }
    } catch {
      // ReviewRequestsClient falls back to a localized categories aria-label.
    }
  }

  const writesEnabled = requestsResult.schemaReady && writeReady;
  let breadcrumbLabel: string | undefined;
  if (t) {
    try {
      const heading = t('heading');
      if (heading) breadcrumbLabel = heading;
    } catch {
      // StaticPageJsonLd derives a safe breadcrumb fallback from metaTitle.
    }
  }

  return (
    <ClientMessages scope="requests">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <StaticPageJsonLd
          locale={resolvedLocale}
          type="CollectionPage"
          path="/requests"
          namespace="requests"
          titleKey="metaTitle"
          descriptionKey="metaDescription"
          breadcrumb
          breadcrumbLabel={breadcrumbLabel}
        />
        <ReviewRequestsClient
          initialRequests={requestsResult.requests}
          initialTotalOpenCount={requestsResult.totalOpenCount}
          initialTopRespondents={requestsResult.topRespondents}
          initialSort={requestsResult.sort}
          schemaReady={requestsResult.schemaReady}
          writesEnabled={writesEnabled}
          locale={resolvedLocale}
          categoryLabels={categoryLabels}
          allCategoryLabel={allCategoryLabel}
          categoryFilterAriaLabel={categoryFilterAriaLabel}
        />
      </PageShell>
    </ClientMessages>
  );
}
