import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Link } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  getCachedMerchantsList,
  getCachedPopulatedCategorySlugs,
} from '@/server/rate';
import { withPublicReviewRisk } from '@/server/rate/api-handler';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
} from '@/lib/merchant-risk-tone';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import { BsSearch, BsShieldCheck } from 'react-icons/bs';
import MerchantDirectoryExplorer, {
  type MerchantDirectoryExplorerPage,
} from '@/components/merchants/MerchantDirectoryExplorer';
import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  MERCHANT_PAGE_SIZE,
  pageMerchantDirectory,
  summarizeMerchantDirectory,
  type MerchantDirectoryPage,
} from '@/lib/merchant-directory';
import ClientMessages from '@/components/providers/ClientMessages';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

// Cached: the page ships the unfiltered first page, and the explorer applies
// ?q= / ?platform= / ?official= / ?sort= in the browser through the
// directory API, so no request data is read here (DOS/Rate#560).
export const revalidate = 300;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'merchants' });
  const canonicalUrl = 'https://rate.vn/merchants';
  const title = t('dirMetaTitle');
  const description = t('dirMetaDesc');
  const openGraph = {
    ...pageOpenGraph(locale, canonicalUrl),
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

function parseServerFiniteNumber(value: unknown): number | null {
  if (
    value == null ||
    (typeof value !== 'number' && typeof value !== 'string')
  ) {
    return null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? (parsed === 0 ? 0 : parsed) : null;
  }
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
}

function clampServerScore100(value: number): number {
  const clamped = Math.min(100, Math.max(0, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

export function toPublicMerchantDirectoryPage(
  page: MerchantDirectoryPage
): MerchantDirectoryExplorerPage {
  return {
    ...page,
    items: page.items.map((m) => {
      const pub = withPublicReviewRisk(m);
      const rawDosafe =
        m.dosafe_risk_known !== false &&
        parseServerFiniteNumber(m.dosafe_risk_score) != null
          ? knownDosafeRiskScore(m)
          : null;
      const brk = m.review_risk_breakdown as { total_reviews?: unknown } | null;
      const parsedCount =
        brk &&
        typeof brk === 'object' &&
        'total_reviews' in brk &&
        brk.total_reviews !== undefined
          ? parseServerFiniteNumber(brk.total_reviews)
          : undefined;
      const reviewKnown =
        hasReviewRiskEvidence(brk) &&
        (parsedCount === undefined || (parsedCount != null && parsedCount > 0));
      const rawReview = reviewKnown
        ? parseServerFiniteNumber(pub.review_risk_score)
        : null;
      return {
        ...pub,
        dosafe_risk_score:
          rawDosafe == null ? null : clampServerScore100(rawDosafe),
        review_risk_score:
          rawReview == null ? null : clampServerScore100(rawReview),
      };
    }),
  };
}

export default async function MerchantsDirectoryPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedLocale = normalizeRateLocale(locale);
  const canonicalUrl = `${SITE_URL}/merchants`;
  const [t, tNav, merchants, populatedCategorySlugs] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: 'merchants' }),
    getTranslations({ locale: resolvedLocale, namespace: 'rate.nav' }).catch(
      () => null
    ),
    getCachedMerchantsList(),
    getCachedPopulatedCategorySlugs(),
  ]);

  // Only the first page and whole-directory stats go to the browser; the
  // explorer fetches further pages and exports from the directory API.
  // Strip internal dosafe_risk_known and baseline scores before RSC serialization
  // (matching /api/v1/rate/merchants/directory, DOS/Rate#1465, #1821).
  const initialPage = toPublicMerchantDirectoryPage(
    pageMerchantDirectory(
      merchants,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      0,
      MERCHANT_PAGE_SIZE
    )
  );
  const summary = summarizeMerchantDirectory(merchants);
  const merchantListItems = initialPage.items.slice(0, 15).map((m) => ({
    name: m.name,
    url: `${SITE_URL}/merchants/${encodeURIComponent(m.id)}`,
  }));
  const merchantsItemListNode =
    merchantListItems.length > 0
      ? buildSummaryItemListNode({
          name: t('dirHeroTitle'),
          description: t('dirHeroSubtitle'),
          items: merchantListItems,
          maxItems: 15,
        })
      : null;
  const hasMerchantItems = Boolean(
    merchantsItemListNode && merchantsItemListNode.numberOfItems > 0
  );
  const itemListId = `${canonicalUrl}#itemlist`;
  let homeLabel =
    resolvedLocale === 'vi'
      ? 'Trang chủ'
      : resolvedLocale === 'cs'
        ? 'Domů'
        : 'Home';
  if (tNav) {
    try {
      const translatedHome = tNav('home');
      if (translatedHome) homeLabel = translatedHome;
    } catch {
      // Keep locale fallback when nav translation is unavailable.
    }
  }
  const breadcrumbNode = buildBreadcrumbListNode([
    { name: homeLabel, item: SITE_URL },
    { name: t('breadcrumbMerchants'), item: canonicalUrl },
  ]);
  const collectionName =
    cleanJsonLdText(t('dirMetaTitle'), 200) ||
    cleanJsonLdText(t('dirHeroTitle'), 200) ||
    cleanJsonLdText(t('breadcrumbMerchants'), 200);
  const collectionDescription = cleanJsonLdText(t('dirMetaDesc'), 500);
  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    ...(collectionName ? { name: collectionName } : {}),
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: resolvedLocale,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(hasMerchantItems ? { mainEntity: { '@id': itemListId } } : {}),
  };
  const merchantsStructuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [breadcrumbNode] : []),
      collectionPageNode,
      ...(hasMerchantItems && merchantsItemListNode
        ? [{ '@id': itemListId, ...merchantsItemListNode }]
        : []),
    ],
  };

  return (
    <ClientMessages scope="merchants">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={merchantsStructuredData} />
        <div className="hero-banner rate-surface-dark rate-ink-on-dark relative overflow-hidden border-b-[1px] border-solid border-[var(--rate-glass-border)] bg-elevated pt-[3.5rem]! pb-[3.75rem]! text-fg-primary">
          <div className="relative z-1 mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mt-[8px] text-left">
              <span className="rate-eyebrow mb-[12px]">
                {t('dirHeroBadge1')} · {t('dirHeroBadge2')}
              </span>
              <h1 className="mt-[0px]! mb-[8px]! text-[clamp(1.75rem,3.2vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.025em]! text-fg-primary!">
                {t('dirHeroTitle')}
              </h1>
              <p className="mb-[0px]! max-w-[760px] text-[16px]! leading-[1.6]! text-fg-secondary!">
                {t('dirHeroSubtitle')}
              </p>
            </div>
          </div>
        </div>

        <section className="bg-canvas py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <nav
              aria-label={t('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[20px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="text-fg-secondary no-underline hover:text-fg-primary hover:underline"
                  >
                    {t('breadcrumbHome')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li aria-current="page" className="font-medium text-fg-primary">
                  {t('breadcrumbMerchants')}
                </li>
              </ol>
            </nav>

            {/* Dual Risk Score Explanation Banner */}
            <Card
              tone="elevated"
              className="mb-[24px] p-[20px] shadow-xs sm:p-[24px]"
            >
              <div className="grid grid-cols-1 items-center gap-[16px] lg:grid-cols-12">
                <div className="lg:col-span-8">
                  <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                    <BsShieldCheck
                      aria-hidden="true"
                      className="shrink-0 text-ink-primary"
                    />
                    <span>{t('dualEngineTitle')}</span>
                  </h2>
                  <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {t.rich('dualEngineDesc', {
                      b: (chunks) => (
                        <strong className="text-fg-primary">{chunks}</strong>
                      ),
                    })}
                  </p>
                </div>
                <div className="flex flex-wrap gap-[8px] lg:col-span-4 lg:justify-end">
                  <Button
                    variant="primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <Link href="/inspect">
                      <BsSearch aria-hidden="true" />
                      {t('inspectUrlBtn')}
                    </Link>
                  </Button>
                  <Button
                    variant="outline-primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <Link href="/smartphones">{t('browseProductsBtn')}</Link>
                  </Button>
                </div>
              </div>
            </Card>

            <MerchantDirectoryExplorer
              initialPage={initialPage}
              summary={summary}
              locale={locale}
            />
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
