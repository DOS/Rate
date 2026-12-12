import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { SITE_URL as CANONICAL_SITE_URL, defaultOpenGraph } from '@/lib/seo';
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

function buildRequestsUrl(locale: SupportedRateLocale): string {
  return locale === 'vi'
    ? `${CANONICAL_SITE_URL}/requests`
    : `${CANONICAL_SITE_URL}/${locale}/requests`;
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
  const canonical = buildRequestsUrl(resolvedLocale);

  return {
    title,
    description,
    alternates: {
      canonical,
      languages: {
        vi: `${CANONICAL_SITE_URL}/requests`,
        en: `${CANONICAL_SITE_URL}/en/requests`,
        cs: `${CANONICAL_SITE_URL}/cs/requests`,
      },
    },
    openGraph: {
      ...defaultOpenGraph(resolvedLocale),
      title,
      description,
      url: canonical,
    },
  };
}

export default async function ReviewRequestsPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);

  const [requestsResult, populatedCategorySlugs, writeReady] =
    await Promise.all([
      listReviewRequests({ sort: 'hot', limit: 24 }),
      getCachedPopulatedCategorySlugs().catch(() => []),
      isReviewRequestsWriteAvailable().catch(() => false),
    ]);

  const writesEnabled = requestsResult.schemaReady && writeReady;

  return (
    <ClientMessages scope="requests">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <ReviewRequestsClient
          initialRequests={requestsResult.requests}
          initialTotalOpenCount={requestsResult.totalOpenCount}
          initialTopRespondents={requestsResult.topRespondents}
          initialSort={requestsResult.sort}
          schemaReady={requestsResult.schemaReady}
          writesEnabled={writesEnabled}
        />
      </PageShell>
    </ClientMessages>
  );
}
