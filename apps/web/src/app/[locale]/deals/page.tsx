import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Link } from '@/lib/navigation';
import type { MasterProduct } from '@repo/shared-data';
import {
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getCrossPlatformDealRadar,
  getMasterProductCategorySlug,
  getMasterProductHref,
  groupCatalogRowsByItem,
  type ItemCatalogRow,
} from '@/server/rate';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildOgTruthCardImage,
  buildSummaryItemListNode,
  defaultOpenGraph,
  defaultTwitterCard,
} from '@/lib/seo';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import DealFinderWorkspace from '@/components/deals/DealFinderWorkspace';
import LiveCouponsSection from '@/components/deals/LiveCouponsSection';
import { getCachedLiveCoupons } from '@/server/rate/accesstrade-coupons';
import ClientMessages from '@/components/providers/ClientMessages';
import { resolveRadarProductHref } from '@/lib/deal-radar';
import {
  localizedDealProductName,
  withFormattedDisplayName,
} from '@/lib/product-display-title';
import { parseDealsUrlParams } from '@/lib/deals-url';
import { catalogRobotsMetadata } from '@/lib/catalog-listing';

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata({
  params,
  searchParams,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'deals' });
  const resolvedSearch = searchParams ? await searchParams : undefined;
  const robots = catalogRobotsMetadata(resolvedSearch, []);
  const title = t('metaTitle');
  const description = t('metaDescription');
  const canonicalUrl = 'https://rate.vn/deals';
  const ogImage = buildOgTruthCardImage({
    type: 'deals',
    locale: lang,
    alt: title,
  });
  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      ...defaultOpenGraph(lang),
      title,
      description,
      url: canonicalUrl,
      images: [ogImage],
    },
    twitter: defaultTwitterCard(ogImage),
    ...(robots ? { robots } : {}),
  };
}

export async function loadDealsCatalogProducts(
  readProducts: typeof getCachedMasterProducts = getCachedMasterProducts,
  groupByItem: typeof groupCatalogRowsByItem = groupCatalogRowsByItem
): Promise<MasterProduct[]> {
  const rows = await readProducts({
    categorySlug: 'all',
    limit: 100,
    sort: 'rating_desc',
  });
  // RATE_ITEM_MODEL on: one ranked deal card per Item (DOS/Rate#1155, #1808).
  const grouped = await groupByItem(rows).catch((): ItemCatalogRow[] => rows);
  if (grouped === rows) return rows;
  // DealFinderWorkspace reports max_price - min_price as cross-platform savings
  // for the standing (cheapest) variant, so keep that variant's own max_price
  // rather than the multi-capacity range groupRowsByItem builds for ProductCard.
  const variantById = new Map(rows.map((r) => [r.id, r]));
  return grouped.map((row) => {
    if (!row.item_slug || !row.id) return row;
    const standing = variantById.get(row.id);
    if (!standing) return row;
    const min = Number(row.min_price) || 0;
    const rawStandingMax = Number(standing.max_price);
    const standingMax =
      Number.isFinite(rawStandingMax) && rawStandingMax > 0
        ? Math.max(rawStandingMax, min)
        : min;
    return standingMax === row.max_price
      ? row
      : { ...row, max_price: standingMax };
  });
}

export default async function DealsPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const [
    t,
    tNav,
    initialUrlState,
    products,
    dealRadar,
    populatedCategorySlugs,
    liveCoupons,
  ] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'deals' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }),
    Promise.resolve(
      parseDealsUrlParams(searchParams ? await searchParams : undefined)
    ),
    loadDealsCatalogProducts(),
    getCrossPlatformDealRadar({
      categorySlug: 'all',
      // Max page size so every ranked card gets its own Radar badge.
      limit: 50,
    }),
    getCachedPopulatedCategorySlugs(),
    getCachedLiveCoupons({ limit: 18 }),
  ]);

  const breadcrumbNode = buildBreadcrumbListNode([
    { name: tNav('home'), item: SITE_URL },
    { name: t('pageTitle'), item: `${SITE_URL}/deals` },
  ]);

  const seenDealUrls = new Set<string>();
  const genuineDealItems: { name: string; url: string }[] = [];
  for (const deal of dealRadar?.genuineDeals ?? []) {
    const radarHref = resolveRadarProductHref(deal);
    const resolvedHref =
      radarHref !== '/deals'
        ? radarHref
        : deal.productSlug
          ? getMasterProductHref({
              slug: deal.itemSlug || deal.productSlug,
              metadata: { category_slug: deal.categorySlug },
            })
          : '/deals';
    if (!resolvedHref || resolvedHref === '/deals') continue;
    const url = absoluteUrl(resolvedHref);
    if (seenDealUrls.has(url)) continue;
    seenDealUrls.add(url);
    genuineDealItems.push({
      name: localizedDealProductName(deal, lang),
      url,
    });
    if (genuineDealItems.length >= 15) break;
  }

  const dealsItemListNode = buildSummaryItemListNode({
    name: t('pageTitle'),
    description: t('pageSubtitle'),
    items: genuineDealItems,
    maxItems: 15,
  });

  const dealsStructuredData = {
    '@context': 'https://schema.org',
    '@graph': [...(breadcrumbNode ? [breadcrumbNode] : []), dealsItemListNode],
  };

  return (
    <ClientMessages scope="deals">
      <PageShell
        locale={locale}
        mainClassName="bg-canvas"
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <StaticPageJsonLd
          locale={locale}
          type="CollectionPage"
          path="/deals"
          namespace="deals"
          titleKey="metaTitle"
          descriptionKey="metaDescription"
        />
        <JsonLd data={dealsStructuredData} />
        <section className="bg-canvas py-[24px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <Card className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[20px] sm:p-[24px]">
              <div className="flex flex-wrap items-center justify-between gap-[16px]">
                <div>
                  <div className="rate-eyebrow mb-[8px]">
                    {t('pageEyebrow')}
                  </div>
                  <h1 className="mt-[0px]! mb-[4px]! text-[24px]! leading-[1.25]! font-bold! text-fg-primary! sm:text-[28px]!">
                    {t('pageTitle')}
                  </h1>
                  <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {t('pageSubtitle')}
                  </p>
                </div>
                <div className="flex flex-wrap gap-[8px]">
                  <Button
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <Link href="/leaderboard">{t('leaderboardBtn')}</Link>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <Link href="/inspect">{t('inspectBtn')}</Link>
                  </Button>
                </div>
              </div>
            </Card>

            <DealFinderWorkspace
              products={products.map((p) =>
                withFormattedDisplayName(p, lang, {
                  categorySlug: getMasterProductCategorySlug(p),
                })
              )}
              dealRadar={dealRadar}
              initialUrlState={initialUrlState}
            />

            <LiveCouponsSection coupons={liveCoupons} />
          </div>
        </section>
        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
