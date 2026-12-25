import type { Metadata } from 'next';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import {
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../components/page-shell';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { handleIsrPlatformStatsError } from '@/lib/isr-guards';
import { EMPTY_RATE_PLATFORM_STATS } from '@/lib/rate-api';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import { getCachedRatePlatformStats } from '@/server/rate';

export const revalidate = 3600;

interface AutomatedBenchmarkDefinition {
  readonly slug: string;
  readonly titleKey:
    | 'methodologyBenchPlacesTitle'
    | 'methodologyBenchFinanceTitle'
    | 'methodologyBenchAppliancesTitle'
    | 'methodologyBenchDisplaysTitle'
    | 'methodologyBenchRetailTitle'
    | 'methodologyBenchRealEstateTitle'
    | 'methodologyBenchServicesTitle'
    | 'methodologyBenchVpsTitle';
  readonly inputsKey:
    | 'methodologyBenchPlacesInputs'
    | 'methodologyBenchFinanceInputs'
    | 'methodologyBenchAppliancesInputs'
    | 'methodologyBenchDisplaysInputs'
    | 'methodologyBenchRetailInputs'
    | 'methodologyBenchRealEstateInputs'
    | 'methodologyBenchServicesInputs'
    | 'methodologyBenchVpsInputs';
}

const AUTOMATED_BENCHMARKS: readonly AutomatedBenchmarkDefinition[] = [
  {
    slug: 'rate-places-benchmark',
    titleKey: 'methodologyBenchPlacesTitle',
    inputsKey: 'methodologyBenchPlacesInputs',
  },
  {
    slug: 'rate-finance-benchmark',
    titleKey: 'methodologyBenchFinanceTitle',
    inputsKey: 'methodologyBenchFinanceInputs',
  },
  {
    slug: 'rate-appliance-benchmark',
    titleKey: 'methodologyBenchAppliancesTitle',
    inputsKey: 'methodologyBenchAppliancesInputs',
  },
  {
    slug: 'rate-display-benchmark',
    titleKey: 'methodologyBenchDisplaysTitle',
    inputsKey: 'methodologyBenchDisplaysInputs',
  },
  {
    slug: 'rate-retail-benchmark',
    titleKey: 'methodologyBenchRetailTitle',
    inputsKey: 'methodologyBenchRetailInputs',
  },
  {
    slug: 'rate-real-estate-benchmark',
    titleKey: 'methodologyBenchRealEstateTitle',
    inputsKey: 'methodologyBenchRealEstateInputs',
  },
  {
    slug: 'rate-service-benchmark',
    titleKey: 'methodologyBenchServicesTitle',
    inputsKey: 'methodologyBenchServicesInputs',
  },
  {
    slug: 'rate-vps-telemetry',
    titleKey: 'methodologyBenchVpsTitle',
    inputsKey: 'methodologyBenchVpsInputs',
  },
];

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'staticPages' });
  const title = t('methodologySeoTitle');
  const description = t('methodologySeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/methodology',
  };
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
    title,
    description,
  };
  return {
    title,
    description,
    alternates,
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
    robots: buildRobotsMetadata(),
  };
}

export default async function MethodologyPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [stats, t, tNav] = await Promise.all([
    getCachedRatePlatformStats().catch((error: unknown) =>
      handleIsrPlatformStatsError(
        'methodology platform stats',
        error,
        EMPTY_RATE_PLATFORM_STATS
      )
    ),
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
  ]);
  const breadcrumbAriaLabel =
    normalizeRateLocale(locale) === 'vi' ? 'Đường dẫn' : 'Breadcrumb';
  const breadcrumbLabel = t('methodologyHeroBadge');

  const populatedCategorySlugs = stats.categoriesWithCounts
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);

  const tiers = [
    {
      key: 'buyers',
      title: t('methodologyTier1Title'),
      desc: t('methodologyTier1Desc'),
    },
    {
      key: 'experts',
      title: t('methodologyTier2Title'),
      desc: t('methodologyTier2Desc'),
    },
    {
      key: 'automated',
      title: t('methodologyTier3Title'),
      desc: t('methodologyTier3Desc'),
    },
  ] as const;

  return (
    <PageShell locale={locale} populatedCategorySlugs={populatedCategorySlugs}>
      <ScrollReadingProgress />
      <StaticPageJsonLd
        locale={locale}
        type="WebPage"
        path="/methodology"
        namespace="staticPages"
        titleKey="methodologySeoTitle"
        descriptionKey="methodologySeoDesc"
        breadcrumb
        breadcrumbLabel={breadcrumbLabel}
        dateModified={STATIC_PAGE_LAST_MODIFIED['/methodology']}
        speakableSelectors={[
          'h1',
          '.hero-banner p',
          '#automated-benchmark h2',
          '#automated-benchmark p',
        ]}
      />

      <section className="hero-banner rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-border-subtle py-[48px]! text-fg-primary sm:py-[60px]!">
        <div className="mx-auto w-full max-w-[1140px] px-[12px] sm:px-[16px]">
          <nav
            aria-label={breadcrumbAriaLabel}
            data-testid="breadcrumb"
            className="mb-[12px]"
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
              <li aria-current="page" className="font-semibold text-fg-primary">
                {breadcrumbLabel}
              </li>
            </ol>
          </nav>
          <Badge variant="brand" className="mb-[12px] px-[12px] py-[4px]">
            {t('methodologyHeroBadge')}
          </Badge>
          <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
            {t('methodologyHeroTitle')}
          </h1>
          <p className="mb-[0px]! max-w-[820px] text-[17px]! leading-[1.6]! text-fg-secondary!">
            {t('methodologyHeroSubtitle')}
          </p>
        </div>
      </section>

      <section className="mx-auto w-full max-w-[1140px] px-[12px] py-[36px] sm:px-[16px] sm:py-[48px]">
        <h2 className="mt-[0px] mb-[20px] text-[22px] font-bold text-fg-primary">
          {t('methodologyTiersTitle')}
        </h2>
        <div className="grid grid-cols-1 gap-[16px] md:grid-cols-3">
          {tiers.map((tier) => (
            <Card key={tier.key} className="h-full">
              <CardContent className="p-[20px]">
                <h3 className="mt-[0px] mb-[8px] text-[16px] font-bold text-fg-primary">
                  {tier.title}
                </h3>
                <p className="m-[0px] text-[14px] leading-[1.6] text-fg-secondary">
                  {tier.desc}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      <section
        id="automated-benchmark"
        className="scroll-mt-[88px] border-t-[1px] border-solid border-border-subtle bg-surface-subtle py-[36px] sm:py-[48px]"
      >
        <div className="mx-auto w-full max-w-[1140px] px-[12px] sm:px-[16px]">
          <h2 className="mt-[0px] mb-[8px] text-[22px] font-bold text-fg-primary">
            {t('methodologyAutoTitle')}
          </h2>
          <p className="mt-[0px] mb-[16px] max-w-[820px] text-[15px] leading-[1.6] text-fg-secondary">
            {t('methodologyAutoSubtitle')}
          </p>
          <div className="mb-[24px] rounded-[12px] border border-solid border-border-subtle bg-canvas p-[16px] text-[13px] leading-[1.6] text-fg-secondary">
            {t('methodologyAutoDisclaimer')}
          </div>

          <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2">
            {AUTOMATED_BENCHMARKS.map((bench) => (
              <Card
                key={bench.slug}
                id={bench.slug}
                className="scroll-mt-[88px]"
              >
                <CardContent className="p-[20px]">
                  <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                    <h3 className="m-[0px] text-[15px] font-bold text-fg-primary">
                      {t(bench.titleKey)}
                    </h3>
                    <IntentLink
                      href={`/reviewers/${bench.slug}`}
                      data-slot="link"
                      className="inline-flex min-h-[44px] items-center rounded-[4px] font-mono text-[12px] text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px]"
                    >
                      {bench.slug}
                    </IntentLink>
                  </div>
                  <p className="m-[0px] text-[13px] leading-[1.6] text-fg-secondary">
                    <strong className="text-fg-primary">
                      {t('methodologyInputsLabel')}
                    </strong>{' '}
                    {t(bench.inputsKey)}
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>
    </PageShell>
  );
}
