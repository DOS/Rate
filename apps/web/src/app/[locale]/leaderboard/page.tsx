import type { Metadata } from 'next';
import {
  VALID_LEADERBOARD_CATEGORIES,
  buildLeaderboardItemListElements,
} from '@/lib/leaderboard-engine';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import {
  BsArrowLeftRight,
  BsSearch,
  BsShieldCheck,
  BsTrophy,
} from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import { getCrossPlatformDealRadar } from '@/server/rate';
import {
  DEFAULT_LEADERBOARD_CATEGORY,
  buildLeaderboardCategoryPayload,
  buildLeaderboardHubPreviews,
  getLeaderboardCategoryProducts,
  getLeaderboardCategoryViewCounts,
  getLeaderboardFilteredCounts,
} from '@/server/rate/leaderboard-rows';
import { getMasterProductCategorySlug } from '@/lib/rate-domain-core';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { sumCountsByItemRow } from '@/lib/item-directory';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import LeaderboardExplorer from '@/components/leaderboard/LeaderboardExplorer';
import ClientMessages from '@/components/providers/ClientMessages';
import JsonLd from '@/components/seo/JsonLd';
import { withFormattedDisplayName } from '@/lib/product-display-title';

// Cached: the page renders the default tab, and LeaderboardExplorer applies
// ?cat= / ?criterion= in the browser, so no request data is read here
// (DOS/Rate#508).
export const revalidate = 60;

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
  // compact Top-5 hub previews, and the top 15 ItemList, while only the first
  // tab's full rows go to the browser: the explorer loads another tab's rows
  // on demand when it is opened (DOS/Rate#2229).
  const [
    productsByCategory,
    dealRadar,
    filteredReviewCounts,
    categoryViewCounts,
  ] = await Promise.all([
    Promise.all(
      VALID_LEADERBOARD_CATEGORIES.map((categorySlug) =>
        getLeaderboardCategoryProducts(categorySlug)
      )
    ),
    // No fallback: the page is cached, so a null radar would be served for
    // the whole revalidate window (DOS/Rate#491).
    getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 36,
    }),
    // Real counts of excluded stored reviews (DOS/Rate#1139). On a read
    // failure no product claims a blocked count, which is still true.
    getLeaderboardFilteredCounts(),
    // Best-effort 30-day category view counts; fails open to {} so the Hub
    // falls back to authentic review + product count activity.
    getLeaderboardCategoryViewCounts(),
  ]);
  // Back in one best-rated-first list, ordered by the shown rating
  // (displayedScore5) then composite, matching the visible ranking (#1647).
  const allProducts = productsByCategory.flat().map((p) =>
    withFormattedDisplayName(p, resolvedLocale, {
      categorySlug: getMasterProductCategorySlug(p),
    })
  );
  const itemFilteredCounts = sumCountsByItemRow(
    allProducts,
    filteredReviewCounts
  );
  const { orderedProducts: products, itemListElements } =
    buildLeaderboardItemListElements(allProducts, SITE_URL, itemFilteredCounts);

  // Row count of every tab, for the tab labels, and the first tab's rows.
  const categoryCounts: Record<string, number> = {};
  for (const p of products) {
    const slug = getMasterProductCategorySlug(p);
    categoryCounts[slug] = (categoryCounts[slug] ?? 0) + 1;
  }
  const firstTab = buildLeaderboardCategoryPayload(
    DEFAULT_LEADERBOARD_CATEGORY,
    products.filter(
      (p) => getMasterProductCategorySlug(p) === DEFAULT_LEADERBOARD_CATEGORY
    ),
    resolvedLocale,
    filteredReviewCounts,
    { namesFormatted: true }
  );
  const hubPreviews = buildLeaderboardHubPreviews(
    productsByCategory,
    resolvedLocale,
    filteredReviewCounts,
    categoryViewCounts
  );

  const copy = {
    kicker: t('kicker'),
    title: t('title'),
    subtitle: t('subtitle'),
    home: t('home'),
    breadcrumb: t('breadcrumb'),
    compareCta: t('compareCta'),
    inspectCta: t('inspectCta'),
    statProducts: t('statProducts'),
    statCategories: t('statCategories'),
    statCriteria: t('statCriteria'),
    statZeroBias: t('statZeroBias'),
  };

  // Summary ItemList of the top 15, the form Google reads on list pages: each
  // item links to its product page, which carries the Product markup. Products
  // embedded here would need an image and offers, and repeat review markup off
  // the product's own page (DOS/Rate#1059).
  const breadcrumbNode = buildBreadcrumbListNode([
    { name: copy.home, item: SITE_URL },
    { name: copy.breadcrumb, item: canonicalUrl },
  ]);

  const itemListId = `${canonicalUrl}#itemlist`;
  const hasItems = itemListElements.length > 0;
  const collectionName =
    cleanJsonLdText(copy.title, 200) || cleanJsonLdText(copy.breadcrumb, 200);
  const collectionDescription = cleanJsonLdText(copy.subtitle, 500);

  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: collectionName,
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: resolvedLocale,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: { '@id': `${SITE_URL}/#organization` },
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
        <div className="min-h-screen bg-canvas pb-[48px]">
          <JsonLd data={structuredData} />

          {/* DESIGN.md v3.0 Dark Obsidian Hero */}
          <section
            className="rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-[var(--rate-glass-border)] py-[48px]! text-fg-primary"
            style={{
              background:
                'linear-gradient(135deg, #0b0d10 0%, #12151a 60%, #191d24 100%)',
            }}
          >
            <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
              <nav
                aria-label={t('breadcrumbAriaLabel')}
                data-testid="breadcrumb"
                className="mb-[12px]"
              >
                <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                  <li>
                    <IntentLink
                      href="/"
                      data-slot="link"
                      className="inline-flex min-h-[24px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline lg:min-h-0"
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

              <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
                <div className="lg:col-span-8">
                  <div className="rate-hero-kicker mb-[12px] inline-flex max-w-full items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-ink-primary/25 bg-brand-bg px-[12px] py-[4px] text-[13px] font-bold tracking-[0.04em] whitespace-normal text-ink-primary">
                    <BsTrophy aria-hidden="true" className="shrink-0" />
                    <span>{copy.kicker}</span>
                  </div>

                  <h1 className="mt-[0px]! mb-[8px]! text-[clamp(1.75rem,3.2vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.025em]! text-fg-primary!">
                    {copy.title}
                  </h1>
                  <p className="mb-[0px]! max-w-[760px] text-[15px]! leading-[1.6]! text-fg-secondary!">
                    {copy.subtitle}
                  </p>
                </div>

                <div className="lg:col-span-4">
                  <Card className="border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px]">
                    <div className="mb-[12px] grid grid-cols-3 gap-[8px] text-center">
                      <div>
                        <div className="rate-tabular font-mono text-[20px] font-bold text-ink-info">
                          {products.length}
                        </div>
                        <div className="text-[13px] text-fg-secondary">
                          {copy.statProducts}
                        </div>
                      </div>
                      <div>
                        <div className="rate-tabular font-mono text-[20px] font-bold text-ink-success">
                          {populatedCategorySlugs.length > 0
                            ? populatedCategorySlugs.length
                            : 5}
                        </div>
                        <div className="text-[13px] text-fg-secondary">
                          {copy.statCategories}
                        </div>
                      </div>
                      <div>
                        <div className="rate-tabular font-mono text-[20px] font-bold text-ink-warning">
                          8
                        </div>
                        <div className="text-[13px] text-fg-secondary">
                          {copy.statCriteria}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-[8px] border-0 border-t-[1px] border-solid border-[var(--rate-glass-border)] pt-[8px]">
                      <Badge variant="success" className="whitespace-normal">
                        <BsShieldCheck aria-hidden="true" />
                        {copy.statZeroBias}
                      </Badge>
                      <div className="flex flex-wrap gap-[8px]">
                        <Button variant="outline" size="sm" wrap asChild>
                          <Link href="/compare">
                            <BsArrowLeftRight aria-hidden="true" />
                            {copy.compareCta}
                          </Link>
                        </Button>
                        <Button variant="primary" size="sm" wrap asChild>
                          <Link href="/inspect">
                            <BsSearch aria-hidden="true" />
                            {copy.inspectCta}
                          </Link>
                        </Button>
                      </div>
                    </div>
                  </Card>
                </div>
              </div>
            </div>
          </section>

          {/* Main Interactive 4-Tier Leaderboard Explorer */}
          <section className="mx-auto mt-[24px] w-full max-w-[1320px] px-[12px] py-[0px]! sm:px-[16px]">
            <LeaderboardExplorer
              products={firstTab.rows}
              categoryCounts={categoryCounts}
              hubPreviews={hubPreviews}
              initialView="hub"
              dealRadar={dealRadar}
              filteredReviewCounts={firstTab.filteredReviewCounts}
              locale={resolvedLocale}
            />
          </section>
        </div>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
