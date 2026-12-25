import type { Metadata } from 'next';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import {
  SITE_URL,
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../components/page-shell';
import { Badge } from '@/components/ui/badge';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { handleIsrPlatformStatsError } from '@/lib/isr-guards';
import { EMPTY_RATE_PLATFORM_STATS } from '@/lib/rate-api';
import { getCachedRatePlatformStats } from '@/server/rate';
import {
  TrustPageIcon,
  type TrustPageIconName,
} from '@/components/contact/TrustPageIcon';
import { formatPercent } from '@/lib/locale-format';

// Cached after the first request, refreshed every hour or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 3600;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'staticPages' });
  const title = t('aboutSeoTitle');
  const description = t('aboutSeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/about-us',
    // One URL serves every locale (cookie), so no hreflang alternates (DOS/Rate#765).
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

interface PillarItem {
  key: string;
  iconName: TrustPageIconName;
  accentClass: string;
  title: string;
  desc: string;
  href: string;
  linkLabel: string;
}

interface TransparencyBullet {
  key: string;
  iconName: TrustPageIconName;
  iconClass: string;
  label: string;
  desc: string;
}

interface QuickLinkItem {
  href: string;
  label: string;
  variant: NonNullable<ButtonProps['variant']>;
}

export default async function AboutUsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [stats, t, tFooterLinks, tNav] = await Promise.all([
    // Fail open for build-time/unconfigured previews, but rethrow runtime DB
    // outages so 1-hour ISR retains the last known-good stats (DOS/Rate#4896).
    getCachedRatePlatformStats().catch((error: unknown) =>
      handleIsrPlatformStatsError(
        'about-us platform stats',
        error,
        EMPTY_RATE_PLATFORM_STATS
      )
    ),
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.footer.links' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
  ]);
  const breadcrumbAriaLabel =
    normalizeRateLocale(locale) === 'vi' ? 'Đường dẫn' : 'Breadcrumb';
  const breadcrumbLabel = tFooterLinks('about');

  const populatedCategorySlugs = stats.categoriesWithCounts
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);

  const statItems = [
    {
      key: 'products',
      value: stats.masterProductsCount,
      label: t('aboutStat1Label'),
      valueClass: 'text-ink-warning',
    },
    {
      key: 'prices',
      value: stats.priceObservationsCount,
      label: t('aboutStat2Label'),
      valueClass: 'text-ink-info',
    },
    {
      key: 'authentic',
      value: formatPercent(stats.authenticRatioPct, locale),
      label: t('aboutStat3Label'),
      valueClass: 'text-ink-success',
    },
    {
      key: 'merchants',
      value: stats.merchantsCount,
      label: t('aboutStat4Label'),
      valueClass: 'text-fg-primary',
    },
  ] as const;

  const pillars: readonly PillarItem[] = [
    {
      key: 'compare',
      iconName: 'cpu',
      accentClass: 'text-ink-primary',
      title: t('aboutPillar1Title'),
      desc: t('aboutPillar1Desc'),
      href: '/compare',
      linkLabel: t('aboutPillar1Link'),
    },
    {
      key: 'watchlist',
      iconName: 'graphUpArrow',
      accentClass: 'text-ink-success',
      title: t('aboutPillar2Title'),
      desc: t('aboutPillar2Desc'),
      href: '/watchlist',
      linkLabel: t('aboutPillar2Link'),
    },
    {
      key: 'merchants',
      iconName: 'shieldCheck',
      accentClass: 'text-ink-danger',
      title: t('aboutPillar3Title'),
      desc: t('aboutPillar3Desc'),
      href: '/merchants',
      linkLabel: t('aboutPillar3Link'),
    },
  ];

  const bullets: readonly TransparencyBullet[] = [
    {
      key: 'bullet1',
      iconName: 'checkCircleFill',
      iconClass: 'text-ink-success',
      label: t('aboutBullet1Label'),
      desc: t('aboutBullet1Desc'),
    },
    {
      key: 'bullet2',
      iconName: 'databaseCheck',
      iconClass: 'text-ink-primary',
      label: t('aboutBullet2Label'),
      desc: t('aboutBullet2Desc'),
    },
    {
      key: 'bullet3',
      iconName: 'codeSlash',
      iconClass: 'text-ink-danger',
      label: t('aboutBullet3Label'),
      desc: t('aboutBullet3Desc'),
    },
  ];

  const quickLinks: readonly QuickLinkItem[] = [
    {
      href: '/smartphones',
      label: t('aboutLinkSmartphones'),
      variant: 'outline',
    },
    { href: '/laptops', label: t('aboutLinkLaptops'), variant: 'outline' },
    { href: '/tablets', label: t('aboutLinkTablets'), variant: 'outline' },
    { href: '/faq', label: t('aboutLinkFaq'), variant: 'outline-primary' },
  ];

  return (
    <PageShell locale={locale} populatedCategorySlugs={populatedCategorySlugs}>
      <ScrollReadingProgress />
      <StaticPageJsonLd
        locale={locale}
        type="AboutPage"
        path="/about-us"
        namespace="staticPages"
        titleKey="aboutSeoTitle"
        descriptionKey="aboutSeoDesc"
        breadcrumb
        breadcrumbLabel={breadcrumbLabel}
        dateModified={STATIC_PAGE_LAST_MODIFIED['/about-us']}
        speakableSelectors={['h1', '.hero-banner p']}
        mainEntityId={`${SITE_URL}/#organization`}
      />
      <section className="hero-banner rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-border-subtle py-[48px]! text-fg-primary sm:py-[60px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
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
          <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
            <div className="lg:col-span-8">
              <Badge variant="brand" className="mb-[12px] px-[12px] py-[4px]">
                {t('aboutHeroBadge')}
              </Badge>
              <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
                {t('aboutHeroTitlePrefix')}{' '}
                <span className="text-ink-primary">Rate</span>
              </h1>
              <p className="mb-[20px]! text-[17px]! leading-[1.6]! text-fg-secondary!">
                {t('aboutHeroDesc')}
              </p>
              <div className="flex flex-wrap gap-[8px]">
                <Button
                  variant="primary"
                  wrap
                  asChild
                  className="min-h-[44px] sm:min-h-10"
                >
                  <IntentLink href="/smartphones">
                    {t('aboutBtnCatalog')}
                  </IntentLink>
                </Button>
                <Button
                  variant="outline"
                  wrap
                  asChild
                  className="min-h-[44px] sm:min-h-10"
                >
                  <IntentLink href="/developers">
                    {t('aboutBtnDevs')}
                  </IntentLink>
                </Button>
              </div>
            </div>

            <div className="lg:col-span-4">
              <Card className="p-[20px]">
                <div className="mb-[12px] text-[13px] font-bold tracking-[0.04em] text-fg-secondary uppercase">
                  {t('aboutStatsTitle')}
                </div>
                <div className="grid grid-cols-2 gap-[14px]">
                  {statItems.map((item) => (
                    <div key={item.key}>
                      <div
                        className={`rate-tabular text-[22px] font-bold ${item.valueClass}`}
                      >
                        {item.value}
                      </div>
                      <div className="text-[13px] text-fg-secondary">
                        {item.label}
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            </div>
          </div>
        </div>
      </section>

      {/* 3 Pillars of Verification */}
      <section className="bg-canvas py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mb-[32px] text-center">
            <h2 className="mt-[0px]! mb-[8px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
              {t('aboutPillarsTitle')}
            </h2>
            <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
              {t('aboutPillarsDescPrefix')}{' '}
              <code className="font-mono text-ink-primary">DOS/Rate</code>{' '}
              {t('aboutPillarsDescSuffix')}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-[20px] lg:grid-cols-3">
            {pillars.map(
              ({
                key,
                iconName,
                accentClass,
                title,
                desc,
                href,
                linkLabel,
              }) => (
                <Card key={key} className="h-full">
                  <CardContent className="flex h-full flex-col p-[24px]">
                    <TrustPageIcon
                      name={iconName}
                      aria-hidden="true"
                      className={`mb-[12px] text-[32px] ${accentClass}`}
                    />
                    <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {title}
                    </h3>
                    <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                      {desc}
                    </p>
                    <div className="mt-auto pt-[8px]">
                      <IntentLink
                        data-slot="link"
                        href={href}
                        className={`inline-flex min-h-[44px] items-center rounded-[4px] text-[14px] font-semibold ${accentClass} no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px]`}
                      >
                        {linkLabel}
                      </IntentLink>
                    </div>
                  </CardContent>
                </Card>
              )
            )}
          </div>
        </div>
      </section>

      {/* Open-Core Transparency Section */}
      <section className="border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
            <div className="lg:col-span-7">
              <Badge variant="brand" className="mb-[8px] px-[12px] py-[4px]">
                {t('aboutOpenCoreBadge')}
              </Badge>
              <h2 className="mt-[0px]! mb-[12px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
                {t('aboutOpenCoreTitle')}
              </h2>
              <p className="mb-[16px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                {t('aboutOpenCoreDesc')}
              </p>
              <ul className="mb-[0px]! flex list-none flex-col gap-[8px] p-[0px]!">
                {bullets.map(({ key, iconName, iconClass, label, desc }) => (
                  <li
                    key={key}
                    className="flex items-center gap-[8px] text-[14px] leading-[1.5] text-fg-secondary"
                  >
                    <TrustPageIcon
                      name={iconName}
                      aria-hidden="true"
                      className={`shrink-0 ${iconClass}`}
                    />
                    <span>
                      <strong className="text-fg-primary">{label}</strong>{' '}
                      {desc}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="lg:col-span-5">
              <Card tone="elevated" className="p-[24px]">
                <h3 className="mt-[0px]! mb-[12px]! flex items-center gap-[8px] text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <TrustPageIcon
                    name="shop"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('aboutQuickLinksTitle')}</span>
                </h3>
                <div className="grid grid-cols-1 gap-[8px]">
                  {quickLinks.map(({ href, label, variant }) => (
                    <Button
                      key={href}
                      variant={variant}
                      wrap
                      asChild
                      className="min-h-[44px] justify-start text-left sm:min-h-10"
                    >
                      <IntentLink href={href}>{label}</IntentLink>
                    </Button>
                  ))}
                </div>
              </Card>
            </div>
          </div>
        </div>
      </section>
    </PageShell>
  );
}
