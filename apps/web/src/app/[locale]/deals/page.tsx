import { Suspense } from 'react';
import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { slimDealRadarForDealsPage, withDealRow } from '@/lib/hero-products';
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
  buildDatasetJsonLd,
  buildOgTruthCardImage,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultOpenGraph,
  defaultTwitterCard,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import DealFinderSsrFacade from '@/components/deals/DealFinderSsrFacade';
import LazyDealFinderWorkspace from '@/components/deals/LazyDealFinderWorkspace';
import LazyLiveCouponsSection from '@/components/deals/LazyLiveCouponsSection';
import LiveCouponsSsrFacade from '@/components/deals/LiveCouponsSsrFacade';
import {
  slimDealsProductForClient,
  slimDealsRadarForClient,
} from '@/components/deals/deals-client-payload';
import { getCachedLiveCoupons } from '@/server/rate/accesstrade-coupons';
import ClientMessages from '@/components/providers/ClientMessages';
import {
  resolveRadarProductHref,
  type CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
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
  const [{ locale }, resolvedSearch] = await Promise.all([
    params,
    searchParams ?? Promise.resolve(undefined),
  ]);
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'deals' });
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
    twitter: {
      ...defaultTwitterCard(ogImage),
      title,
      description,
    },
    ...(robots ? { robots } : {}),
  };
}

async function groupDealsRows(
  rows: MasterProduct[],
  groupByItem: typeof groupCatalogRowsByItem = groupCatalogRowsByItem
): Promise<MasterProduct[]> {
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

export async function loadDealsCatalogProducts(
  readProducts: typeof getCachedMasterProducts = getCachedMasterProducts,
  groupByItem: typeof groupCatalogRowsByItem = groupCatalogRowsByItem
): Promise<MasterProduct[]> {
  const rows = await readProducts({
    categorySlug: 'all',
    limit: 100,
    sort: 'rating_desc',
  });
  return groupDealsRows(rows, groupByItem);
}

function mergeUniqueProductsById(
  primary: readonly MasterProduct[],
  supplementary: readonly MasterProduct[]
): MasterProduct[] {
  const seenIds = new Set<string>();
  const seenItemSlugs = new Set<string>();
  const merged: MasterProduct[] = [];
  for (const row of [...primary, ...supplementary]) {
    const id = row.id ? String(row.id) : '';
    const itemSlug =
      typeof (row as ItemCatalogRow).item_slug === 'string'
        ? String((row as ItemCatalogRow).item_slug)
        : '';
    if (id && seenIds.has(id)) continue;
    if (itemSlug && seenItemSlugs.has(itemSlug)) continue;
    if (id) seenIds.add(id);
    if (itemSlug) seenItemSlugs.add(itemSlug);
    merged.push(row);
  }
  return merged;
}

function mergeRadarById<T extends { id: string }>(
  primary: readonly T[],
  extra: readonly T[]
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...primary, ...extra]) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function mergeDealRadarResponses(
  base: CrossPlatformDealRadarResponse | null,
  categoryRadar: CrossPlatformDealRadarResponse | null
): CrossPlatformDealRadarResponse | null {
  if (!base) return categoryRadar;
  if (!categoryRadar) return base;
  return {
    ...base,
    genuineDeals: mergeRadarById(base.genuineDeals, categoryRadar.genuineDeals),
    fakeSaleTraps: mergeRadarById(
      base.fakeSaleTraps,
      categoryRadar.fakeSaleTraps
    ),
    priceSpreadLeaders: mergeRadarById(
      base.priceSpreadLeaders,
      categoryRadar.priceSpreadLeaders
    ),
  };
}

async function loadSupplementaryDealsCatalog(
  selectedCategory: CanonicalCategorySlug | 'all'
): Promise<MasterProduct[]> {
  const extraRequests: Array<Promise<MasterProduct[]>> = [
    getCachedMasterProducts({
      categorySlug: 'all',
      limit: 100,
      minPrice: 1,
      sort: 'merchants_desc',
    }).catch(() => []),
  ];
  if (selectedCategory !== 'all') {
    extraRequests.push(
      getCachedMasterProducts({
        categorySlug: selectedCategory,
        limit: 100,
        minPrice: 1,
        sort: 'merchants_desc',
      }).catch(() => [])
    );
  }
  const extraBatches = await Promise.all(extraRequests);
  const rawExtra = mergeUniqueProductsById([], extraBatches.flat());
  if (rawExtra.length === 0) return [];
  return groupDealsRows(rawExtra);
}

function LiveCouponsSkeleton() {
  return (
    <Card
      id="live-coupons"
      className="mt-[24px] min-h-[520px] scroll-mt-[24px] p-[20px] sm:p-[24px]"
      aria-busy="true"
      data-testid="live-coupons-skeleton"
    >
      <div className="mb-[16px] flex flex-col gap-[8px]">
        <div className="h-[14px] w-[140px] animate-pulse rounded-[6px] bg-elevated" />
        <div className="h-[24px] w-[260px] animate-pulse rounded-[6px] bg-elevated" />
        <div className="h-[18px] w-full max-w-[440px] animate-pulse rounded-[6px] bg-elevated" />
      </div>
      <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, idx) => (
          <div
            key={idx}
            className="flex min-h-[156px] flex-col justify-between gap-[12px] rounded-[12px] border border-border-subtle bg-elevated p-[16px]"
          >
            <div className="flex flex-col gap-[8px]">
              <div className="h-[20px] w-[120px] animate-pulse rounded-[6px] bg-surface" />
              <div className="h-[36px] w-full animate-pulse rounded-[6px] bg-surface" />
            </div>
            <div className="flex items-center justify-between gap-[8px] border-t border-border-subtle pt-[10px]">
              <div className="h-[28px] w-[96px] animate-pulse rounded-[6px] bg-surface" />
              <div className="h-[32px] w-[112px] animate-pulse rounded-[6px] bg-surface" />
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

/**
 * Below-the-fold Accesstrade live coupons stream (DOS/Rate#4506).
 * Isolated inside a <Suspense> boundary so up to 4,000 ms external API tail
 * latency never blocks /deals TTFB or above-the-fold DealFinderWorkspace LCP.
 */
async function DealsLiveCouponsSection() {
  const liveCoupons = await getCachedLiveCoupons({ limit: 18 }).catch(() => []);
  return (
    <>
      {liveCoupons.length > 0 && (
        <LazyLiveCouponsSection
          coupons={liveCoupons}
          ssrFallback={<LiveCouponsSsrFacade coupons={liveCoupons} />}
        />
      )}
    </>
  );
}

export default async function DealsPage({ params, searchParams }: PageProps) {
  const [{ locale }, resolvedSearch] = await Promise.all([
    params,
    searchParams ?? Promise.resolve(undefined),
  ]);
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const initialUrlState = parseDealsUrlParams(resolvedSearch);
  const isNoIndexView = Boolean(catalogRobotsMetadata(resolvedSearch, []));
  const [
    t,
    tNav,
    primaryProducts,
    supplementaryProducts,
    baseDealRadar,
    categoryDealRadar,
    populatedCategorySlugs,
  ] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'deals' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }),
    loadDealsCatalogProducts(),
    loadSupplementaryDealsCatalog(initialUrlState.cat),
    getCrossPlatformDealRadar({
      categorySlug: 'all',
      // Max page size so every ranked card gets its own Radar badge.
      limit: 50,
    }),
    initialUrlState.cat !== 'all'
      ? getCrossPlatformDealRadar({
          categorySlug: initialUrlState.cat,
          limit: 50,
        }).catch(() => null)
      : Promise.resolve(null),
    getCachedPopulatedCategorySlugs(),
  ]);

  const products = mergeUniqueProductsById(
    primaryProducts,
    supplementaryProducts
  );
  const dealRadar = mergeDealRadarResponses(baseDealRadar, categoryDealRadar);

  let dealsStructuredData: Record<string, unknown> | null = null;
  if (!isNoIndexView) {
    const canonicalUrl = `${SITE_URL}/deals`;
    const itemListId = `${canonicalUrl}#itemlist`;
    const breadcrumbNode = buildBreadcrumbListNode(
      [
        { name: tNav('home'), item: SITE_URL },
        { name: t('pageTitle'), item: canonicalUrl },
      ],
      canonicalUrl
    );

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
      if (
        !resolvedHref ||
        resolvedHref === '/deals' ||
        !/^\/[^/?#]+\/[^/?#]+/.test(resolvedHref)
      ) {
        continue;
      }
      const url = absoluteUrl(resolvedHref);
      if (seenDealUrls.has(url)) continue;
      seenDealUrls.add(url);
      genuineDealItems.push({
        name: localizedDealProductName(deal, lang),
        url,
      });
      if (genuineDealItems.length >= 15) break;
    }

    const dealsItemListNode =
      genuineDealItems.length > 0
        ? buildSummaryItemListNode({
            name: t('pageTitle'),
            description: t('pageSubtitle'),
            items: genuineDealItems,
            maxItems: 15,
          })
        : null;
    const hasGenuineDeals = Boolean(
      dealsItemListNode && dealsItemListNode.numberOfItems > 0
    );

    const collectionName =
      cleanJsonLdText(t('metaTitle'), 200) ||
      cleanJsonLdText(t('pageTitle'), 200);
    const collectionDescription =
      cleanJsonLdText(t('metaDescription'), 500) ||
      cleanJsonLdText(t('pageSubtitle'), 500);
    const dealsDateModified = resolveJsonLdDateModified(
      null,
      products.map((p) => p.updated_at)
    );
    const dealsSpeakable = buildSpeakableSpecification([
      'h1',
      '[data-testid="deals-hero-subtitle"]',
    ]);
    const hasDealsData = hasGenuineDeals || products.length > 0;
    const dealsDataset = hasDealsData
      ? buildDatasetJsonLd({
          path: '/deals',
          name: collectionName || t('pageTitle'),
          description:
            collectionDescription || collectionName || t('pageTitle'),
          locale: lang,
          dateModified: dealsDateModified,
          distributionUrl: `${SITE_URL}/api/v1/rate/deals`,
          keywords: [
            'Vietnam genuine deals',
            'cross-platform price drop audit',
            'fake discount detection',
            '5-star verified consumer ratings',
          ],
          variableMeasured: [
            'VND retail price',
            '30-day median price baseline',
            'Real discount percentage',
            '5-star buyer rating',
          ],
        })
      : null;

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
      ...(dealsDateModified ? { dateModified: dealsDateModified } : {}),
      ...(dealsSpeakable ? { speakable: dealsSpeakable } : {}),
      ...(hasGenuineDeals ? { mainEntity: { '@id': itemListId } } : {}),
    };

    dealsStructuredData = {
      '@context': 'https://schema.org',
      '@graph': [
        ...(breadcrumbNode ? [breadcrumbNode] : []),
        collectionPageNode,
        ...(hasGenuineDeals && dealsItemListNode
          ? [{ '@id': itemListId, ...dealsItemListNode }]
          : []),
        ...(dealsDataset ? [dealsDataset] : []),
      ],
    };
  }

  const dealProducts = products.map((p) =>
    slimDealsProductForClient(
      withDealRow(
        withFormattedDisplayName(p, lang, {
          categorySlug: getMasterProductCategorySlug(p),
        })
      )
    )
  );
  const slimDealRadar = slimDealsRadarForClient(
    slimDealRadarForDealsPage(dealRadar, lang),
    lang
  );

  return (
    <ClientMessages scope="deals">
      <PageShell
        locale={locale}
        mainClassName="bg-canvas"
        populatedCategorySlugs={populatedCategorySlugs}
      >
        {dealsStructuredData && <JsonLd data={dealsStructuredData} />}
        <section className="bg-canvas py-[16px]! sm:py-[20px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <Card className="rate-scoreboard-dark rate-surface-dark mb-[12px] p-[14px] sm:mb-[16px] sm:p-[16px]">
              <nav
                aria-label={t('breadcrumbAriaLabel')}
                data-testid="breadcrumb"
                className="mb-[10px]"
              >
                <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                  <li>
                    <IntentLink
                      href="/"
                      data-slot="link"
                      className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                    >
                      {tNav('home')}
                    </IntentLink>
                  </li>
                  <li aria-hidden="true" className="text-fg-muted">
                    /
                  </li>
                  <li
                    aria-current="page"
                    className="font-semibold text-fg-primary"
                  >
                    {t('pageTitle')}
                  </li>
                </ol>
              </nav>
              <div className="flex flex-col gap-[16px] xl:flex-row xl:items-center xl:justify-between">
                <div className="min-w-0 max-w-[740px] xl:flex-1">
                  <div className="rate-eyebrow mb-[6px]">
                    {t('pageEyebrow')}
                  </div>
                  <h1 className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.25]! font-bold! text-fg-primary! sm:text-[26px]!">
                    {t('pageTitle')}
                  </h1>
                  <p
                    data-testid="deals-hero-subtitle"
                    className="mb-[0px]! min-h-[3em] max-w-[640px] text-[13px]! leading-[1.5]! text-fg-secondary!"
                  >
                    {t('pageSubtitle')}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-[8px]">
                  <Button
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <IntentLink href="/leaderboard">
                      {t('leaderboardBtn')}
                    </IntentLink>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <IntentLink href="/inspect">{t('inspectBtn')}</IntentLink>
                  </Button>
                </div>
              </div>
            </Card>

            <LazyDealFinderWorkspace
              products={dealProducts}
              dealRadar={slimDealRadar}
              initialUrlState={initialUrlState}
              ssrFallback={
                <DealFinderSsrFacade
                  products={dealProducts}
                  dealRadar={slimDealRadar}
                  initialUrlState={initialUrlState}
                />
              }
            />

            <Suspense fallback={<LiveCouponsSkeleton />}>
              <DealsLiveCouponsSection />
            </Suspense>
          </div>
        </section>
        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
