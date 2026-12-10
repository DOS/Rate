import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import { getRewardsHubSummary } from '@/server/rate/rewards-hub';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { pageOpenGraph } from '@/lib/seo';
import ClientMessages from '@/components/providers/ClientMessages';
import RewardsHubClient from '@/components/rewards/RewardsHubClient';
import PageShell from '../components/page-shell';

export const revalidate = 60;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'rewards' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: {
      canonical: 'https://rate.vn/rewards',
    },
    openGraph: pageOpenGraph(lang, 'https://rate.vn/rewards'),
  };
}

export default async function RewardsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  const [initialSummary, populatedCategorySlugs] = await Promise.all([
    getRewardsHubSummary(),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  return (
    <ClientMessages scope="rewards">
      <PageShell
        locale={lang}
        footerTop={false}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <RewardsHubClient initialSummary={initialSummary} locale={lang} />
      </PageShell>
    </ClientMessages>
  );
}
