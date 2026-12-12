import type { Metadata } from 'next';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  getComparePageSelection,
  getRequestedComparison,
  parseCompareSlugs,
} from '@/server/rate/compare-selection';
import {
  getCachedPopulatedCategorySlugs,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { getItemSlugsFor } from '@/server/rate/item-directory';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  defaultOpenGraph,
  fitTitle,
  fitDescription,
  pageOpenGraph,
} from '@/lib/seo';
import CompareWorkspace from '@/components/compare/CompareWorkspace';
import PageShell from '../components/page-shell';
import ClientMessages from '@/components/providers/ClientMessages';
import { withScoringSpecs } from '@/lib/hero-products';
import { catalogRobotsMetadata } from '@/lib/catalog-listing';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
export const dynamic = 'force-dynamic';

type PageProps = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({
  params,
  searchParams,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'compare' });
  const query = await searchParams;
  const robots = catalogRobotsMetadata(query, []);
  const requestedSlugs = parseCompareSlugs(query.slugs);

  const canonicalUrl = 'https://rate.vn/compare';

  if (requestedSlugs.length >= 2) {
    const { products: compared } = await getRequestedComparison(
      requestedSlugs,
      query
    );
    if (compared.length >= 2) {
      const names = compared
        .map((p) =>
          formatProductDisplayTitle(p, lang, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        )
        .join(' vs ');
      const fullTitle = t('compareMetaTitleWithNames', { names });
      const description = fitDescription(
        t('compareMetaDescWithNames', { names }),
        lang
      );
      return {
        // The names come first; the fixed text, then the site name, give way
        // to fit a search result (DOS/Rate#777). The share card keeps the
        // full title, as on the versus page.
        title: fitTitle(
          [fullTitle, t('compareMetaTitleWithNamesShort', { names }), names],
          undefined,
          lang
        ),
        description,
        alternates: {
          canonical: canonicalUrl,
        },
        openGraph: {
          ...defaultOpenGraph(lang),
          title: fullTitle,
          description,
          url: canonicalUrl,
        },
        ...(robots ? { robots } : {}),
      };
    }
  }

  return {
    title: t('compareMetaDefaultTitle'),
    description: t('compareMetaDefaultDesc'),
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: pageOpenGraph(lang, canonicalUrl),
    ...(robots ? { robots } : {}),
  };
}

export default async function ComparePhonesPage({
  params,
  searchParams,
}: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'compare' });
  const [
    {
      catalogCandidates,
      rawCandidateSlugs,
      activeCategory,
      initialProducts,
      hasExplicitSlugs,
      hasExplicitEmpty = false,
      resolvedSelection,
    },
    populatedCategorySlugs,
  ] = await Promise.all([
    getComparePageSelection(await searchParams),
    getCachedPopulatedCategorySlugs(),
  ]);
  // RATE_ITEM_MODEL on: versus links name Items (DOS/Rate#1290, DOS/Rate#1768); off: null.
  const baseItemSlugBySlug = await getItemSlugsFor(
    [
      ...initialProducts.map((p) => p.slug),
      ...catalogCandidates.map((p) => p.slug),
    ],
    resolvedSelection
  );
  const rawItemSlugBySlug = baseItemSlugBySlug
    ? await getItemSlugsFor(rawCandidateSlugs, resolvedSelection)
    : null;
  const itemSlugBySlug = baseItemSlugBySlug
    ? { ...rawItemSlugBySlug, ...baseItemSlugBySlug }
    : null;

  return (
    <ClientMessages scope="compare">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        {!hasExplicitSlugs && (
          <StaticPageJsonLd
            locale={locale}
            type="WebPage"
            path="/compare"
            namespace="compare"
            titleKey="compareMetaDefaultTitle"
            descriptionKey="compareMetaDefaultDesc"
            breadcrumb
            breadcrumbLabel={t('breadcrumbCompare')}
          />
        )}
        <div className="min-h-screen bg-canvas py-[24px] md:py-[48px]">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            {/* Header & Breadcrumb */}
            <div className="mb-[24px] flex flex-wrap items-end justify-between gap-[16px]">
              <div>
                <nav
                  aria-label={t('breadcrumbAriaLabel')}
                  data-testid="breadcrumb"
                  className="mb-[8px]"
                >
                  <ol className="m-[0px]! flex list-none! flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                    <li>
                      <IntentLink
                        href="/"
                        data-slot="link"
                        className="inline-flex min-h-[24px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring lg:min-h-0"
                      >
                        {t('breadcrumbHome')}
                      </IntentLink>
                    </li>
                    <li aria-hidden="true" className="text-fg-muted">
                      /
                    </li>
                    <li>
                      <IntentLink
                        href={`/${activeCategory}`}
                        data-slot="link"
                        className="inline-flex min-h-[24px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring lg:min-h-0"
                      >
                        {t('breadcrumbCatalog')}
                      </IntentLink>
                    </li>
                    <li aria-hidden="true" className="text-fg-muted">
                      /
                    </li>
                    <li
                      aria-current="page"
                      className="font-semibold text-fg-primary"
                    >
                      {t('breadcrumbCompare')}
                    </li>
                  </ol>
                </nav>
                <div className="rate-eyebrow mb-[8px]">{t('pageEyebrow')}</div>
                <h1 className="mt-[0px]! mb-[4px]! text-[26px]! leading-[1.2]! font-bold! tracking-[-0.02em] text-fg-primary! md:text-[32px]!">
                  {t('pageTitle')}
                </h1>
                <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                  {t('pageSubtitle')}
                </p>
              </div>
            </div>

            {(() => {
              const scoredCandidates = catalogCandidates.map(withScoringSpecs);
              return (
                <CompareWorkspace
                  initialProducts={initialProducts.map((p) =>
                    withFormattedDisplayName(p, lang, {
                      categorySlug: getMasterProductCategorySlug(p),
                    })
                  )}
                  // Ranking fields only: an added product gets its full
                  // sheet from the page the selection navigates to (#1515).
                  catalogCandidates={scoredCandidates.map((p) =>
                    withFormattedDisplayName(p, lang, {
                      categorySlug: getMasterProductCategorySlug(p),
                    })
                  )}
                  initialCategory={activeCategory}
                  hasExplicitSlugs={hasExplicitSlugs}
                  hasExplicitEmpty={hasExplicitEmpty}
                  locale={locale}
                  {...(itemSlugBySlug ? { itemSlugBySlug } : {})}
                />
              );
            })()}
          </div>
        </div>
      </PageShell>
    </ClientMessages>
  );
}
