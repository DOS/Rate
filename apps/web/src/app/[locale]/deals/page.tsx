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
  getCachedPopulatedCategorySlugsStrict,
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  getMasterProductCategorySlug,
  getMasterProductHref,
  groupCatalogRowsByItem,
  groupCatalogRowsByItemWithStatus,
  type ItemCatalogRow,
} from '@/server/rate';
import { restoreStandingVariantMaxPrice } from '@/server/rate/deals-rows';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
} from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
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
import { dedupeDealsRadarAgainstProducts } from '@/components/deals/deals-radar-hydrate';
import {
  getCachedLiveCoupons,
  getCachedLiveCouponsWithStatus,
  type LiveCouponItem,
} from '@/server/rate/accesstrade-coupons';
import ClientMessages from '@/components/providers/ClientMessages';
import { resolveRadarProductHref } from '@/lib/deal-radar';
import {
  localizedDealProductName,
  withFormattedDisplayName,
} from '@/lib/product-display-title';

// Cached: the page renders the canonical /deals hub, and DealFinderWorkspace
// applies ?cat= / ?platform= / ?q= / ?sort= / ?page= in the browser via
// <FiltersFromUrl /> inside <Suspense>, so no request data is read here
// (DOS/Rate#7075).
export const revalidate = 600;

interface PageProps {
  params: Promise<{ locale: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'deals' });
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
  };
}

function isItemModelUnavailableError(error: unknown): boolean {
  try {
    if (error instanceof ItemModelUnavailableError) return true;
  } catch {
    return false;
  }
  if (!error || typeof error !== 'object') return false;
  try {
    return (
      Object.prototype.hasOwnProperty.call(error, 'name') &&
      (error as { name?: unknown }).name === 'ItemModelUnavailableError'
    );
  } catch {
    return false;
  }
}

async function groupDealsRows(
  rows: MasterProduct[],
  groupByItem: typeof groupCatalogRowsByItem = groupCatalogRowsByItem
): Promise<MasterProduct[]> {
  // RATE_ITEM_MODEL on: one ranked deal card per Item (DOS/Rate#1155, #1808).
  const handleGroupingError = (err: unknown): ItemCatalogRow[] => {
    if (
      !isItemModelUnavailableError(err) &&
      !isMissingSchemaTableError(err) &&
      shouldRethrowRuntimeRateDataError(err)
    ) {
      throw toRuntimeRateDataUnavailableError(
        'deals item catalog grouping',
        err
      );
    }
    return rows;
  };
  const grouped =
    groupByItem === groupCatalogRowsByItem &&
    typeof groupCatalogRowsByItemWithStatus === 'function'
      ? await groupCatalogRowsByItemWithStatus(rows)
          .then((res) => {
            if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
              throw new RateDataUnavailableError(
                'deals item catalog grouping',
                {
                  message: 'item link lookup degraded during ISR revalidation',
                }
              );
            }
            return res.rows;
          })
          .catch(handleGroupingError)
      : await groupByItem(rows).catch(handleGroupingError);
  if (grouped === rows) return rows;
  return restoreStandingVariantMaxPrice(rows, grouped);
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

async function loadSupplementaryDealsCatalog(): Promise<MasterProduct[]> {
  const rawExtra = await getCachedMasterProducts({
    categorySlug: 'all',
    limit: 100,
    minPrice: 1,
    sort: 'merchants_desc',
  }).catch((err) => {
    if (
      !isItemModelUnavailableError(err) &&
      !isMissingSchemaTableError(err) &&
      shouldRethrowRuntimeRateDataError(err)
    ) {
      throw toRuntimeRateDataUnavailableError(
        'deals supplementary catalog products',
        err
      );
    }
    return [] as MasterProduct[];
  });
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

const LAST_GOOD_COUPONS_TTL_MS = 6 * 60 * 60 * 1_000;

interface CachedCouponSnapshotEntry {
  readonly coupon: LiveCouponItem;
  readonly expiresAtMs: number | null;
}

let lastGoodDealsCoupons: {
  readonly entries: readonly CachedCouponSnapshotEntry[];
  readonly savedAtMs: number;
} | null = null;

function parseCouponExpiryEndMs(label: string | null): number | null {
  if (typeof label !== 'string') return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(label.trim());
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.getTime();
}

/**
 * Below-the-fold Accesstrade live coupons stream (DOS/Rate#4506).
 * Isolated inside a <Suspense> boundary so up to 4,000 ms external API tail
 * latency never blocks /deals TTFB or above-the-fold DealFinderWorkspace LCP.
 *
 * Never throws on optional coupon outages (DOS/Rate#7081): `/deals` has no
 * build-time static snapshot, so throwing inside `<Suspense>` would turn a
 * cold cache into HTTP 500 and block price/radar ISR revalidation on a warm
 * cache. On `degraded === true`, keeps serving unexpired items from the
 * bounded last-good coupon snapshot if fresh, otherwise omits the optional
 * section gracefully.
 */
async function DealsLiveCouponsSection() {
  const couponResult =
    typeof getCachedLiveCouponsWithStatus === 'function'
      ? await getCachedLiveCouponsWithStatus({ limit: 18 })
      : {
          coupons: await getCachedLiveCoupons({ limit: 18 }).catch(() => []),
          degraded: false,
          expiresAtMsById: undefined,
        };
  const now = Date.now();
  let liveCoupons: LiveCouponItem[];
  if (couponResult.degraded) {
    liveCoupons =
      lastGoodDealsCoupons &&
      now - lastGoodDealsCoupons.savedAtMs <= LAST_GOOD_COUPONS_TTL_MS
        ? lastGoodDealsCoupons.entries
            .filter(
              (entry) => entry.expiresAtMs === null || entry.expiresAtMs >= now
            )
            .map((entry) => entry.coupon)
        : [];
  } else {
    const entries: CachedCouponSnapshotEntry[] = couponResult.coupons.map(
      (coupon) => ({
        coupon,
        expiresAtMs:
          couponResult.expiresAtMsById?.get(coupon.id) ??
          parseCouponExpiryEndMs(coupon.expiresDateLabel),
      })
    );
    lastGoodDealsCoupons = { entries, savedAtMs: now };
    liveCoupons = couponResult.coupons;
  }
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

export default async function DealsPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const [
    t,
    tNav,
    primaryProducts,
    supplementaryProducts,
    dealRadar,
    populatedCategorySlugs,
  ] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'deals' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }),
    loadDealsCatalogProducts().catch((err) => {
      if (
        !isItemModelUnavailableError(err) &&
        !isMissingSchemaTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError('deals catalog products', err);
      }
      return [] as MasterProduct[];
    }),
    loadSupplementaryDealsCatalog(),
    (typeof getCrossPlatformDealRadarWithStatus === 'function'
      ? getCrossPlatformDealRadarWithStatus({
          categorySlug: 'all',
          // Max page size so every ranked card gets its own Radar badge.
          limit: 50,
        }).then((res) => {
          if (
            (res?.degraded ||
              res?.categoryMapDegraded ||
              res?.itemLinksDegraded) &&
            !isBuildOrUnconfiguredRateEnv()
          ) {
            throw new RateDataUnavailableError('deals deal radar', {
              message: 'deal radar degraded during ISR revalidation',
            });
          }
          return res?.radar ?? null;
        })
      : getCrossPlatformDealRadar({
          categorySlug: 'all',
          // Max page size so every ranked card gets its own Radar badge.
          limit: 50,
        })
    ).catch((err) => {
      if (
        !isItemModelUnavailableError(err) &&
        !isMissingSchemaTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError('deals deal radar', err);
      }
      return null;
    }),
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs(),
  ]);

  const products = mergeUniqueProductsById(
    primaryProducts,
    supplementaryProducts
  );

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
        description: collectionDescription || collectionName || t('pageTitle'),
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

  const dealsStructuredData = {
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
  const clientDealRadar = dedupeDealsRadarAgainstProducts(
    slimDealRadar,
    dealProducts
  );

  return (
    <ClientMessages scope="deals">
      <PageShell
        locale={locale}
        mainClassName="bg-canvas"
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={dealsStructuredData} />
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
              dealRadar={clientDealRadar}
              ssrFallback={
                <DealFinderSsrFacade
                  products={dealProducts}
                  dealRadar={slimDealRadar}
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
