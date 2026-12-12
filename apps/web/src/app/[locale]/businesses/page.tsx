import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import JsonLd from '@/components/seo/JsonLd';
import {
  SITE_URL,
  buildRobotsMetadata,
  pageOpenGraph,
  staticPageJsonLd,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import { listPublicBusinesses } from '@/server/rate/businesses';
import BusinessDirectoryView from '@/components/business/BusinessDirectoryView';
import PageShell from '../components/page-shell';

export const revalidate = 300;

const METADATA_BY_LOCALE = {
  vi: {
    title: 'Danh bạ Doanh nghiệp xác minh theo Website | Rate.vn',
    description:
      'Tra cứu doanh nghiệp đã xác minh qua tên miền website chính thức trên Rate.vn, xem vai trò hãng sản xuất, đại lý, nhà cung cấp dịch vụ và các mục liên kết.',
  },
  en: {
    title: 'Verified Business Directory by Website Domain | Rate.vn',
    description:
      'Discover verified businesses anchored by their official website domain on Rate.vn, including manufacturers, brands, retailers, service providers, and related listings.',
  },
  cs: {
    title: 'Ověřený adresář firem podle webové domény | Rate.vn',
    description:
      'Vyhledejte ověřené firmy na Rate.vn podle oficiální webové domény včetně výrobců, značek, prodejců, poskytovatelů služeb a propojených položek.',
  },
} as const;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const copy = METADATA_BY_LOCALE[lang];
  const canonicalUrl = `${SITE_URL}/businesses`;

  return {
    title: copy.title,
    description: copy.description,
    alternates: {
      canonical: canonicalUrl,
      languages: {
        vi: `${SITE_URL}/businesses`,
        en: `${SITE_URL}/en/businesses`,
        cs: `${SITE_URL}/cs/businesses`,
        'x-default': `${SITE_URL}/businesses`,
      },
    },
    robots: buildRobotsMetadata(),
    openGraph: pageOpenGraph(lang, canonicalUrl),
  };
}

export default async function BusinessesDirectoryPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  const [directory, populatedCategorySlugs] = await Promise.all([
    listPublicBusinesses({ limit: 36, offset: 0 }),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  const copy = METADATA_BY_LOCALE[lang];

  return (
    <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
      <JsonLd
        data={staticPageJsonLd({
          locale: lang,
          path: '/businesses',
          name: copy.title,
          description: copy.description,
          type: 'CollectionPage',
        })}
      />
      <BusinessDirectoryView
        locale={lang}
        initialBusinesses={directory.businesses}
        initialTotal={directory.total}
      />
    </PageShell>
  );
}
