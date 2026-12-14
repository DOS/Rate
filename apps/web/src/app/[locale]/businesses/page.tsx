import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import JsonLd from '@/components/seo/JsonLd';
import { isValidPublicBusinessSlug } from '@/lib/business-directory';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildRobotsMetadata,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { hasNonIndexableQueryParams } from '@/lib/catalog-listing';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import { listPublicBusinesses } from '@/server/rate/businesses';
import BusinessDirectorySsrFacade from '@/components/business/BusinessDirectorySsrFacade';
import LazyBusinessDirectoryView from '@/components/business/LazyBusinessDirectoryView';
import { buildBusinessesDirectoryServerQuery } from '@/components/business/business-directory-url';
import PageShell from '../components/page-shell';

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491, DOS/Rate#3816).
export const dynamic = 'force-dynamic';
// Keep the exported revalidate constant for existing unit-test contract
// compatibility; Next.js treats force-dynamic as per-request rendering.
export const revalidate = 300;

type BusinessesPageSearchParams = Record<string, string | string[] | undefined>;

interface BusinessesPageProps {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<BusinessesPageSearchParams>;
}

const METADATA_BY_LOCALE = {
  vi: {
    title: 'Danh bạ Doanh nghiệp xác minh theo Website | Rate.vn',
    description:
      'Tra cứu doanh nghiệp đã xác minh qua tên miền website chính thức trên Rate.vn, xem vai trò hãng sản xuất, đại lý, nhà cung cấp dịch vụ và các mục liên kết.',
    homeLabel: 'Trang chủ',
    breadcrumbLabel: 'Danh bạ Doanh nghiệp',
  },
  en: {
    title: 'Verified Business Directory by Website Domain | Rate.vn',
    description:
      'Discover verified businesses anchored by their official website domain on Rate.vn, including manufacturers, brands, retailers, service providers, and related listings.',
    homeLabel: 'Home',
    breadcrumbLabel: 'Business Directory',
  },
  cs: {
    title: 'Ověřený adresář firem podle webové domény | Rate.vn',
    description:
      'Vyhledejte ověřené firmy na Rate.vn podle oficiální webové domény včetně výrobců, značek, prodejců, poskytovatelů služeb a propojených položek.',
    homeLabel: 'Domů',
    breadcrumbLabel: 'Adresář firem',
  },
} as const;

export async function generateMetadata({
  params,
  searchParams,
}: BusinessesPageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedSearch = searchParams ? await searchParams : undefined;
  const lang = normalizeRateLocale(locale);
  const copy = METADATA_BY_LOCALE[lang];
  const alternates = buildHreflangAlternates('/businesses');
  const robots = hasNonIndexableQueryParams(resolvedSearch, [])
    ? buildRobotsMetadata({ index: false, follow: true })
    : buildRobotsMetadata();
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
    title: copy.title,
    description: copy.description,
  };

  return {
    title: copy.title,
    description: copy.description,
    alternates,
    robots,
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title: copy.title,
      description: copy.description,
    },
  };
}

export default async function BusinessesDirectoryPage({
  params,
  searchParams,
}: BusinessesPageProps) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  const resolvedSearch = searchParams ? await searchParams : undefined;
  const { initialUrlState, q, roles, limit, offset } =
    buildBusinessesDirectoryServerQuery(resolvedSearch);
  const [directory, populatedCategorySlugs] = await Promise.all([
    listPublicBusinesses({ q, roles, limit, offset }),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  const copy = METADATA_BY_LOCALE[lang];
  const businesses = Array.isArray(directory?.businesses)
    ? directory.businesses
    : [];
  const initialTotal =
    typeof directory?.total === 'number' && Number.isFinite(directory.total)
      ? directory.total
      : businesses.length;
  const canonicalUrl = `${SITE_URL}/businesses`;
  const itemListId = `${canonicalUrl}#itemlist`;
  const seenSlugs = new Set<string>();
  const businessListItems: Array<{ name: string; url: string }> = [];
  for (const business of businesses) {
    if (businessListItems.length >= 15) break;
    if (!business || typeof business !== 'object') continue;
    const rawSlug =
      typeof business.slug === 'string'
        ? business.slug.trim().toLowerCase()
        : '';
    if (!isValidPublicBusinessSlug(rawSlug) || seenSlugs.has(rawSlug)) {
      continue;
    }
    const cleanName = cleanJsonLdText(business.name, 160);
    if (!cleanName) continue;
    seenSlugs.add(rawSlug);
    businessListItems.push({
      name: cleanName,
      url: `${SITE_URL}/businesses/${encodeURIComponent(rawSlug)}`,
    });
  }

  const businessesItemListNode =
    businessListItems.length > 0
      ? buildSummaryItemListNode({
          name: copy.breadcrumbLabel,
          description: copy.description,
          items: businessListItems,
          maxItems: 15,
        })
      : null;
  const hasBusinessItems = Boolean(
    businessesItemListNode && businessesItemListNode.numberOfItems > 0
  );
  const breadcrumbNode = buildBreadcrumbListNode([
    { name: copy.homeLabel, item: SITE_URL },
    { name: copy.breadcrumbLabel, item: canonicalUrl },
  ]);
  const collectionName =
    cleanJsonLdText(copy.title, 200) ||
    cleanJsonLdText(copy.breadcrumbLabel, 200);
  const collectionDescription = cleanJsonLdText(copy.description, 500);
  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    ...(collectionName ? { name: collectionName } : {}),
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: lang,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(hasBusinessItems ? { mainEntity: { '@id': itemListId } } : {}),
  };
  const businessesStructuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [breadcrumbNode] : []),
      collectionPageNode,
      ...(hasBusinessItems && businessesItemListNode
        ? [{ '@id': itemListId, ...businessesItemListNode }]
        : []),
    ],
  };

  return (
    <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
      <JsonLd data={businessesStructuredData} />
      <LazyBusinessDirectoryView
        locale={lang}
        initialBusinesses={businesses}
        initialTotal={initialTotal}
        initialQuery={initialUrlState.q}
        initialRoleGroup={initialUrlState.role}
        ssrFallback={
          <BusinessDirectorySsrFacade
            locale={lang}
            initialBusinesses={businesses}
            initialTotal={initialTotal}
            initialQuery={initialUrlState.q}
            initialRoleGroup={initialUrlState.role}
          />
        }
      />
    </PageShell>
  );
}
