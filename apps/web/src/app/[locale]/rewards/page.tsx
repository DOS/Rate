import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import { getRewardsHubSummary } from '@/server/rate/rewards-hub';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  MAX_TITLE_LENGTH,
  SITE_URL,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildRobotsMetadata,
  defaultTwitterCard,
  fitDescription,
  fitTitle,
  pageOpenGraph,
  staticPageJsonLd,
} from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import JsonLd from '@/components/seo/JsonLd';
import ClientMessages from '@/components/providers/ClientMessages';
import RewardsHubClient from '@/components/rewards/RewardsHubClient';
import PageShell from '../components/page-shell';

export const revalidate = 300;

const REWARDS_PATH = '/rewards';
const REWARDS_CANONICAL_URL = `${SITE_URL}${REWARDS_PATH}`;

const HOME_FALLBACK_BY_LOCALE: Readonly<Record<SupportedRateLocale, string>> = {
  vi: 'Trang chủ',
  en: 'Home',
};

const REWARDS_TITLE_FALLBACK_BY_LOCALE: Readonly<
  Record<SupportedRateLocale, string>
> = {
  vi: 'Nhiệm vụ & RATE',
  en: 'Quests & RATE',
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'rewards' });
  const title = fitTitle([t('metaTitle'), t('title')], MAX_TITLE_LENGTH, lang);
  const description = fitDescription(t('metaDescription'), lang);
  const alternates = buildHreflangAlternates(REWARDS_PATH);
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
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

export default async function RewardsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  const [t, tNav, initialSummary, populatedCategorySlugs] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'rewards' }).catch(() => null),
    getTranslations({ locale: lang, namespace: 'rate.nav' }).catch(() => null),
    getRewardsHubSummary(),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  let homeLabel = HOME_FALLBACK_BY_LOCALE[lang];
  if (tNav) {
    try {
      const value = tNav('home');
      if (value.trim()) homeLabel = value.trim();
    } catch {
      // Keep localized fallback.
    }
  }

  let rewardsTitle = REWARDS_TITLE_FALLBACK_BY_LOCALE[lang];
  if (t) {
    try {
      const value = t('title');
      if (value.trim()) rewardsTitle = value.trim();
    } catch {
      // Keep localized fallback.
    }
  }

  let rawMetaTitle = rewardsTitle;
  let rawMetaDescription = '';
  if (t) {
    try {
      const value = t('metaTitle');
      if (value.trim()) rawMetaTitle = value.trim();
    } catch {
      // Keep localized title fallback.
    }
    try {
      const value = t('metaDescription');
      if (value.trim()) rawMetaDescription = value.trim();
    } catch {
      // Keep empty description fallback.
    }
  }

  const pageTitle = fitTitle(
    [rawMetaTitle, rewardsTitle],
    MAX_TITLE_LENGTH,
    lang
  );
  const pageDescription = fitDescription(rawMetaDescription, lang);

  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: homeLabel, item: SITE_URL },
      { name: rewardsTitle, item: REWARDS_CANONICAL_URL },
    ],
    REWARDS_CANONICAL_URL
  );
  const { '@context': _pageContext, ...webPageNode } = staticPageJsonLd({
    type: 'WebPage',
    path: REWARDS_PATH,
    name: pageTitle,
    description: pageDescription,
    locale: lang,
    dateModified: STATIC_PAGE_LAST_MODIFIED['/rewards'],
    speakableSelectors: ['h1', '[data-speakable="rewards-subtitle"]'],
    ...(breadcrumbNode?.['@id'] ? { breadcrumbId: breadcrumbNode['@id'] } : {}),
  });

  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [...(breadcrumbNode ? [breadcrumbNode] : []), webPageNode],
  };

  return (
    <ClientMessages scope="rewards">
      <PageShell
        locale={lang}
        footerTop={false}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={structuredData} />
        <RewardsHubClient
          initialSummary={initialSummary}
          locale={lang}
          homeLabel={homeLabel}
        />
      </PageShell>
    </ClientMessages>
  );
}
