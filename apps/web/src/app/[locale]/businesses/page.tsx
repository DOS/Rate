import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import JsonLd from '@/components/seo/JsonLd';
import { isValidPublicBusinessSlug } from '@/lib/business-directory';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildRobotsMetadata,
  buildSpeakableSpecification,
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

type BusinessesPageSearchParams = Record<string, string | string[] | undefined>;

interface BusinessesPageProps {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<BusinessesPageSearchParams>;
}

const METADATA_BY_LOCALE = {
  vi: {
    title: 'Danh bạ Doanh nghiệp xác minh theo Website | Rate',
    description:
      'Tra cứu doanh nghiệp đã xác minh qua tên miền website chính thức trên Rate, xem vai trò hãng sản xuất, đại lý, nhà cung cấp dịch vụ và các mục liên kết.',
    breadcrumbAriaLabel: 'Đường dẫn',
    homeLabel: 'Trang chủ',
    breadcrumbLabel: 'Danh bạ Doanh nghiệp',
  },
  en: {
    title: 'Verified Business Directory by Website Domain | Rate',
    description:
      'Discover verified businesses anchored by their official website domain on Rate, including manufacturers, brands, retailers, service providers, and related listings.',
    breadcrumbAriaLabel: 'Breadcrumb',
    homeLabel: 'Home',
    breadcrumbLabel: 'Business Directory',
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
  const isNoIndexView = hasNonIndexableQueryParams(resolvedSearch, []);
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
  const initialDegraded = directory?.degraded === true;

  let businessesStructuredData: Record<string, unknown> | null = null;
  if (!isNoIndexView) {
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
    const breadcrumbNode = buildBreadcrumbListNode(
      [
        { name: copy.homeLabel, item: SITE_URL },
        { name: copy.breadcrumbLabel, item: canonicalUrl },
      ],
      canonicalUrl
    );
    const collectionName =
      cleanJsonLdText(copy.title, 200) ||
      cleanJsonLdText(copy.breadcrumbLabel, 200);
    const collectionDescription = cleanJsonLdText(copy.description, 500);
    const businessesSpeakable = buildSpeakableSpecification(['h1']);
    const collectionPageNode = {
      '@type': 'CollectionPage' as const,
      '@id': `${canonicalUrl}#webpage`,
      url: canonicalUrl,
      ...(collectionName ? { name: collectionName } : {}),
      ...(collectionDescription ? { description: collectionDescription } : {}),
      inLanguage: lang,
      isPartOf: buildRateWebSiteRef(),
      publisher: buildRateOrganizationRef(),
      ...(breadcrumbNode?.['@id']
        ? { breadcrumb: { '@id': breadcrumbNode['@id'] } }
        : {}),
      ...(hasBusinessItems ? { mainEntity: { '@id': itemListId } } : {}),
      ...(businessesSpeakable ? { speakable: businessesSpeakable } : {}),
    };
    businessesStructuredData = {
      '@context': 'https://schema.org',
      '@graph': [
        ...(breadcrumbNode ? [breadcrumbNode] : []),
        collectionPageNode,
        ...(hasBusinessItems && businessesItemListNode
          ? [{ '@id': itemListId, ...businessesItemListNode }]
          : []),
      ],
    };
  }

  return (
    <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
      {businessesStructuredData && <JsonLd data={businessesStructuredData} />}
      <div className="relative z-[1] mx-auto -mb-[12px] w-full max-w-[1160px] px-[16px] pt-[16px] sm:px-[24px]">
        <nav aria-label={copy.breadcrumbAriaLabel} data-testid="breadcrumb">
          <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
            <li>
              <a
                href="/"
                data-slot="link"
                className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
              >
                {copy.homeLabel}
              </a>
            </li>
            <li aria-hidden="true" className="text-fg-muted">
              /
            </li>
            <li aria-current="page" className="font-semibold text-fg-primary">
              {copy.breadcrumbLabel}
            </li>
          </ol>
        </nav>
      </div>
      <LazyBusinessDirectoryView
        locale={lang}
        initialBusinesses={businesses}
        initialTotal={initialTotal}
        initialQuery={initialUrlState.q}
        initialRoleGroup={initialUrlState.role}
        initialDegraded={initialDegraded}
        ssrFallback={
          <BusinessDirectorySsrFacade
            locale={lang}
            initialBusinesses={businesses}
            initialTotal={initialTotal}
            initialQuery={initialUrlState.q}
            initialRoleGroup={initialUrlState.role}
            initialDegraded={initialDegraded}
          />
        }
      />
    </PageShell>
  );
}
