import type { Metadata } from 'next';
import {
  VALID_LEADERBOARD_CATEGORIES,
  buildLeaderboardItemListElements,
} from '@/lib/leaderboard-engine';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  buildLeaderboardHubPreviews,
  getLeaderboardCategoryProducts,
  getLeaderboardCategoryProductsWithStatus,
  getLeaderboardCategoryViewCounts,
  getLeaderboardCategoryViewCountsWithStatus,
  getLeaderboardFilteredCounts,
  getLeaderboardFilteredCountsWithStatus,
} from '@/server/rate/leaderboard-rows';
import {
  LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT,
  LEADERBOARD_HUB_FETCH_CONCURRENCY,
  compactHubViewCounts,
  mapWithConcurrency,
  trimHubPreviewForClient,
} from '@/lib/leaderboard-hub';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  isRateDataUnavailableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { getMasterProductCategorySlug } from '@/lib/rate-domain-core';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildDatasetJsonLd,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import { sumCountsByItemRow } from '@/lib/item-directory';
import { Badge } from '@/components/ui/badge';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import LazyLeaderboardHubShell from '@/components/leaderboard/LazyLeaderboardHubShell';
import LeaderboardHubSsrFacade from '@/components/leaderboard/LeaderboardHubSsrFacade';
import ClientMessages from '@/components/providers/ClientMessages';
import JsonLd from '@/components/seo/JsonLd';
import { formatNumber } from '@/lib/locale-format';
import { withFormattedDisplayName } from '@/lib/product-display-title';

// Cached: the page renders the default tab, and LeaderboardExplorer applies
// ?cat= / ?criterion= in the browser, so no request data is read here
// (DOS/Rate#508, #4596).
export const revalidate = 600;

interface PageProps {
  params: Promise<{ locale: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: 'leaderboard',
  });
  const canonicalUrl = `${SITE_URL}/leaderboard`;
  const title = t('metaTitle');
  const description = t('metaDescription');
  const openGraph = {
    ...pageOpenGraph(resolvedLocale, canonicalUrl),
    title,
    description,
  };

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
  };
}

const log = createLogger('page.leaderboard');

function readOwnErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  try {
    if (Object.prototype.hasOwnProperty.call(error, 'code')) {
      const rawCode = (error as { code?: unknown }).code;
      return typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    }
  } catch {
    return '';
  }
  return '';
}

function readOwnErrorStatus(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  try {
    if (Object.prototype.hasOwnProperty.call(error, 'status')) {
      const rawStatus = (error as { status?: unknown }).status;
      return typeof rawStatus === 'number' &&
        Number.isFinite(rawStatus) &&
        rawStatus > 0
        ? rawStatus
        : 0;
    }
  } catch {
    return 0;
  }
  return 0;
}

function isMissingLeaderboardTableError(error: unknown): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (readOwnErrorStatus(error) >= 500) return false;
  return isMissingSchemaTableError(error);
}

function isMissingLeaderboardRpcError(error: unknown): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (readOwnErrorStatus(error) >= 500) return false;
  if (isMissingSchemaTableError(error)) return true;
  const code = readOwnErrorCode(error);
  return code === '42883' || code === 'PGRST202' || code === '42501';
}

export default async function LeaderboardPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: 'leaderboard',
  });
  const canonicalUrl = `${SITE_URL}/leaderboard`;

  // The 100 best-rated models of each category are read here for the counts,
  // compact Top-5 hub previews, and the top 15 ItemList. Full category rows
  // (/api/leaderboard-rows) and Deal Radar signals (/api/v1/rate/deals) load
  // on demand only when the visitor opens a category view (DOS/Rate#2229, #3918).
  const [
    productsResultsByCategory,
    filteredReviewCountsResult,
    categoryViewCountsResult,
  ] = await Promise.all([
    mapWithConcurrency(
      VALID_LEADERBOARD_CATEGORIES,
      LEADERBOARD_HUB_FETCH_CONCURRENCY,
      (categorySlug) =>
        (typeof getLeaderboardCategoryProductsWithStatus === 'function'
          ? getLeaderboardCategoryProductsWithStatus(categorySlug)
          : getLeaderboardCategoryProducts(categorySlug).then((rows) => ({
              rows,
              degraded: false,
            }))
        ).catch((err) => {
          if (
            !isMissingLeaderboardTableError(err) &&
            shouldRethrowRuntimeRateDataError(err)
          ) {
            throw toRuntimeRateDataUnavailableError(
              `leaderboard category products (${categorySlug})`,
              err
            );
          }
          return { rows: [], degraded: false };
        })
    ),
    // Real counts of excluded stored reviews (DOS/Rate#1139). Fail closed
    // during runtime ISR revalidation when degraded so zeroed counts are
    // never cached (DOS/Rate#4925).
    (typeof getLeaderboardFilteredCountsWithStatus === 'function'
      ? getLeaderboardFilteredCountsWithStatus()
      : getLeaderboardFilteredCounts().then((counts) => ({
          counts,
          degraded: false,
        }))
    ).catch((err) => {
      if (
        !isMissingLeaderboardTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError(
          'leaderboard filtered review counts',
          err
        );
      }
      return { counts: {}, degraded: false };
    }),
    // 30-day category view counts; pre-rollout missing RPC fails open to {}
    // while transient runtime DB/RPC outages fail closed on ISR revalidation.
    (typeof getLeaderboardCategoryViewCountsWithStatus === 'function'
      ? getLeaderboardCategoryViewCountsWithStatus()
      : getLeaderboardCategoryViewCounts().then((counts) => ({
          counts,
          degraded: false,
        }))
    ).catch((err) => {
      if (isMissingLeaderboardRpcError(err)) {
        if (readOwnErrorCode(err) === '42501') {
          log.warn(
            'leaderboard category view counts RPC permission denied (42501)',
            { locale: resolvedLocale }
          );
        }
        return { counts: {}, degraded: false };
      }
      if (shouldRethrowRuntimeRateDataError(err)) {
        throw toRuntimeRateDataUnavailableError(
          'leaderboard category view counts',
          err
        );
      }
      return { counts: {}, degraded: false };
    }),
  ]);

  if (!isBuildOrUnconfiguredRateEnv()) {
    const degradedCategoryIdx = productsResultsByCategory.findIndex(
      (res) => res?.degraded === true
    );
    if (degradedCategoryIdx !== -1) {
      const degradedSlug =
        VALID_LEADERBOARD_CATEGORIES[degradedCategoryIdx] ?? 'unknown';
      throw new RateDataUnavailableError(
        `leaderboard category products (${degradedSlug})`,
        {
          message:
            'leaderboard item catalog grouping degraded during ISR revalidation',
        }
      );
    }
    if (filteredReviewCountsResult?.degraded === true) {
      throw new RateDataUnavailableError('leaderboard filtered review counts', {
        message:
          'leaderboard filtered review counts degraded during ISR revalidation',
      });
    }
    if (categoryViewCountsResult?.degraded === true) {
      throw new RateDataUnavailableError('leaderboard category view counts', {
        message:
          'leaderboard category view counts degraded during ISR revalidation',
      });
    }
  }

  const productsByCategory = productsResultsByCategory.map((res) => res.rows);
  const filteredReviewCounts = filteredReviewCountsResult.counts;
  const categoryViewCounts = categoryViewCountsResult.counts;
  // Format display titles once per category so both the ItemList and Top-5 hub
  // previews reuse the same formatted rows without double formatting (#4596).
  const formattedByCategory = productsByCategory.map((rows, idx) => {
    const categorySlug = VALID_LEADERBOARD_CATEGORIES[idx]!;
    return rows.map((p) =>
      withFormattedDisplayName(p, resolvedLocale, {
        categorySlug: categorySlug,
      })
    );
  });
  const allProducts = formattedByCategory.flat();
  const itemFilteredCounts = sumCountsByItemRow(
    allProducts,
    filteredReviewCounts
  );
  const { orderedProducts: products, itemListElements } =
    buildLeaderboardItemListElements(allProducts, SITE_URL, itemFilteredCounts);

  // Row count of every tab, for the tab labels before any category loads.
  const categoryCounts: Record<string, number> = {};
  for (const p of products) {
    const slug = getMasterProductCategorySlug(p);
    categoryCounts[slug] = (categoryCounts[slug] ?? 0) + 1;
  }
  const allHubPreviews = buildLeaderboardHubPreviews(
    formattedByCategory,
    resolvedLocale,
    filteredReviewCounts,
    categoryViewCounts,
    { namesFormatted: true }
  );
  const hubTotalCount = allHubPreviews.length;
  const hasMoreHubPreviews =
    hubTotalCount > LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT;
  const hubViewCounts = hasMoreHubPreviews
    ? compactHubViewCounts(allHubPreviews)
    : {};
  const hasHubViewCounts = Object.keys(hubViewCounts).length > 0;
  // Ship only the initially visible boards and stripped preview fields over
  // RSC; boards 9+ load on demand via /api/leaderboard-rows?view=hub (#7082).
  const hubPreviews = allHubPreviews
    .slice(0, LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT)
    .map(trimHubPreviewForClient);

  const copy = {
    title: t('title'),
    subtitle: t('subtitle'),
    home: t('home'),
    breadcrumb: t('breadcrumb'),
    statProducts: t('statProducts'),
    statCategories: t('statCategories'),
    statZeroBias: t('statZeroBias'),
  };

  // Summary ItemList of the top 15, the form Google reads on list pages: each
  // item links to its product page, which carries the Product markup. Products
  // embedded here would need an image and offers, and repeat review markup off
  // the product's own page (DOS/Rate#1059).
  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: copy.home, item: SITE_URL },
      { name: copy.breadcrumb, item: canonicalUrl },
    ],
    canonicalUrl
  );

  const itemListId = `${canonicalUrl}#itemlist`;
  const hasItems = itemListElements.length > 0;
  const collectionName =
    cleanJsonLdText(copy.title, 200) || cleanJsonLdText(copy.breadcrumb, 200);
  const collectionDescription = cleanJsonLdText(copy.subtitle, 500);
  const leaderboardDateModified = resolveJsonLdDateModified(
    null,
    products.map((p) => p.updated_at)
  );
  const leaderboardSpeakable = buildSpeakableSpecification([
    'h1',
    '[data-testid="leaderboard-hero-stats"]',
  ]);
  const leaderboardDataset = hasItems
    ? buildDatasetJsonLd({
        path: '/leaderboard',
        name: collectionName,
        description: collectionDescription || collectionName,
        locale: resolvedLocale,
        dateModified: leaderboardDateModified,
        keywords: [
          'Vietnam product leaderboard',
          '5-star verified consumer ratings',
          'cross-marketplace price comparison',
          'anti-seeding review rankings',
        ],
        variableMeasured: [
          '5-star buyer rating',
          '5-star expert rating',
          'VND retail price',
          'Authentic review count',
        ],
      })
    : null;

  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: collectionName,
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: resolvedLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumbNode?.['@id']
      ? { breadcrumb: { '@id': breadcrumbNode['@id'] } }
      : {}),
    ...(leaderboardDateModified
      ? { dateModified: leaderboardDateModified }
      : {}),
    ...(leaderboardSpeakable ? { speakable: leaderboardSpeakable } : {}),
    ...(hasItems ? { mainEntity: { '@id': itemListId } } : {}),
  };

  const itemListSchema = {
    '@type': 'ItemList',
    '@id': itemListId,
    name: collectionName,
    ...(collectionDescription ? { description: collectionDescription } : {}),
    numberOfItems: itemListElements.length,
    itemListElement: itemListElements,
  };

  // No ItemList while nothing is listed: an empty list is not valid structured
  // data (DOS/Rate#3166).
  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [breadcrumbNode] : []),
      collectionPageNode,
      ...(hasItems ? [itemListSchema] : []),
      ...(leaderboardDataset ? [leaderboardDataset] : []),
    ],
  };

  const populatedCategorySlugs = VALID_LEADERBOARD_CATEGORIES.filter(
    (_, idx) => (productsByCategory[idx]?.length ?? 0) > 0
  );

  return (
    <ClientMessages scope="leaderboard">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <div className="min-h-svh bg-canvas pb-[48px]">
          <JsonLd data={structuredData} />

          {/* Compact Dark Obsidian Header (DOS/Rate#3782) */}
          <section
            data-testid="leaderboard-hero"
            className="rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-[var(--rate-glass-border)] py-[16px]! text-fg-primary md:py-[20px]!"
            style={{
              background:
                'linear-gradient(135deg, #0b0d10 0%, #12151a 60%, #191d24 100%)',
            }}
          >
            <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
              <nav
                aria-label={t('breadcrumbAriaLabel')}
                data-testid="breadcrumb"
                className="mb-[6px]"
              >
                <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                  <li>
                    <IntentLink
                      href="/"
                      data-slot="link"
                      className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                    >
                      {copy.home}
                    </IntentLink>
                  </li>
                  <li aria-hidden="true" className="text-fg-muted">
                    /
                  </li>
                  <li
                    aria-current="page"
                    className="font-semibold text-fg-primary"
                  >
                    {copy.breadcrumb}
                  </li>
                </ol>
              </nav>

              <div className="flex flex-col gap-[10px] lg:flex-row lg:items-center lg:justify-between lg:gap-[16px]">
                <h1 className="m-[0px]! min-w-0 text-[clamp(1.25rem,2vw,1.625rem)]! leading-[1.2]! font-bold! tracking-[-0.02em]! text-fg-primary!">
                  {copy.title}
                </h1>

                <div
                  data-testid="leaderboard-hero-stats"
                  className="flex flex-wrap items-center gap-x-[12px] gap-y-[6px] text-[13px] lg:shrink-0"
                >
                  <span className="inline-flex items-baseline gap-[6px]">
                    <span className="rate-tabular font-mono text-[15px] font-bold text-ink-info">
                      {formatNumber(products.length, resolvedLocale)}
                    </span>
                    <span className="text-fg-secondary">
                      {copy.statProducts}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="hidden h-[14px] w-[1px] bg-[var(--rate-glass-border)] sm:inline-block"
                  />
                  <span className="inline-flex items-baseline gap-[6px]">
                    <span className="rate-tabular font-mono text-[15px] font-bold text-ink-success">
                      {populatedCategorySlugs.length > 0
                        ? populatedCategorySlugs.length
                        : 5}
                    </span>
                    <span className="text-fg-secondary">
                      {copy.statCategories}
                    </span>
                  </span>
                  <Badge variant="success" className="whitespace-normal">
                    <SpriteIcon
                      name="shieldCheck"
                      aria-hidden="true"
                      className="shrink-0"
                    />
                    {copy.statZeroBias}
                  </Badge>
                </div>
              </div>
            </div>
          </section>

          {/* Main Interactive 4-Tier Leaderboard Explorer */}
          <section className="mx-auto mt-[16px] w-full max-w-[1320px] px-[12px] py-[0px]! sm:px-[16px]">
            <LazyLeaderboardHubShell
              categoryCounts={categoryCounts}
              hubPreviews={hubPreviews}
              {...(hasMoreHubPreviews ? { hubTotalCount } : {})}
              {...(hasHubViewCounts ? { hubViewCounts } : {})}
              initialView="hub"
              locale={resolvedLocale}
              ssrFallback={
                <LeaderboardHubSsrFacade
                  categoryCounts={categoryCounts}
                  hubPreviews={hubPreviews}
                  {...(hasMoreHubPreviews ? { hubTotalCount } : {})}
                  {...(hasHubViewCounts ? { hubViewCounts } : {})}
                  initialView="hub"
                  locale={resolvedLocale}
                />
              }
            />
          </section>
        </div>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
