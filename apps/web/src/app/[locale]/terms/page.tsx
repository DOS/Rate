import type { Metadata } from 'next';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import {
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../components/page-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { TrustPageIcon } from '@/components/contact/TrustPageIcon';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'staticPages' });
  const title = t('termsSeoTitle');
  const description = t('termsSeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/terms',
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

export default async function TermsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [t, tFooterLinks, tNav] = await Promise.all([
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.footer.links' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
  ]);
  const breadcrumbAriaLabel =
    normalizeRateLocale(locale) === 'vi' ? 'Đường dẫn' : 'Breadcrumb';
  const breadcrumbLabel = tFooterLinks('terms');

  const termsSections = [
    { key: 's1', title: t('termsS1Title'), desc: t('termsS1Desc') },
    { key: 's2', title: t('termsS2Title'), desc: t('termsS2Desc') },
    { key: 's3', title: t('termsS3Title'), desc: t('termsS3Desc') },
    { key: 's4', title: t('termsS4Title'), desc: t('termsS4Desc') },
    { key: 's5', title: t('termsS5Title'), desc: t('termsS5Desc') },
  ] as const;

  return (
    <PageShell locale={locale}>
      <ScrollReadingProgress />
      <StaticPageJsonLd
        locale={locale}
        type="WebPage"
        path="/terms"
        namespace="staticPages"
        titleKey="termsSeoTitle"
        descriptionKey="termsSeoDesc"
        breadcrumb
        breadcrumbLabel={breadcrumbLabel}
        dateModified={STATIC_PAGE_LAST_MODIFIED['/terms']}
        speakableSelectors={['h1', '.hero-banner p']}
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
          <Badge variant="success" className="mb-[12px] px-[12px] py-[4px]">
            <TrustPageIcon name="fileText" aria-hidden="true" />
            <span>{t('termsHeroBadge')}</span>
          </Badge>
          <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
            {t('termsHeroTitle')}
          </h1>
          <p className="mb-[0px]! text-[17px]! leading-[1.6]! text-fg-secondary!">
            {t('termsHeroDesc')}
          </p>
        </div>
      </section>

      <section className="bg-canvas py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
            <div className="lg:col-span-8">
              <Card>
                <CardContent className="p-[24px] md:p-[48px]">
                  {termsSections.map((section, idx) => {
                    const isLast = idx === termsSections.length - 1;
                    return (
                      <div key={section.key}>
                        <h2 className="mt-[0px]! mb-[12px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                          {section.title}
                        </h2>
                        <p
                          className={`${isLast ? 'mb-[0px]!' : 'mb-[24px]!'} text-[15px]! leading-[1.6]! text-fg-secondary!`}
                        >
                          {section.desc}
                        </p>
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
            </div>

            <div className="flex flex-col gap-[24px] lg:col-span-4">
              <Card>
                <CardContent className="p-[24px]">
                  <TrustPageIcon
                    name="shieldLock"
                    aria-hidden="true"
                    className="mb-[12px] text-[32px] text-ink-primary"
                  />
                  <h2 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                    {t('termsSide1Title')}
                  </h2>
                  <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                    {t('termsSide1Desc')}
                  </p>
                  <Button
                    variant="outline-primary"
                    wrap
                    asChild
                    className="min-h-[44px] w-full sm:min-h-10"
                  >
                    <IntentLink href="/privacy-policy">
                      {t('termsSide1Btn')}
                    </IntentLink>
                  </Button>
                </CardContent>
              </Card>

              <Card className="rate-surface-dark rate-ink-on-dark">
                <CardContent className="p-[24px]">
                  <TrustPageIcon
                    name="shieldCheck"
                    aria-hidden="true"
                    className="mb-[8px] text-[28px] text-ink-success"
                  />
                  <h2 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                    {t('termsSide2Title')}
                  </h2>
                  <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                    {t('termsSide2Desc')}
                  </p>
                  <Button
                    variant="primary"
                    wrap
                    asChild
                    className="min-h-[44px] w-full sm:min-h-10"
                  >
                    <IntentLink href="/contact-us">
                      {t('termsSide2Btn')}
                    </IntentLink>
                  </Button>
                </CardContent>
              </Card>
            </div>
          </div>
        </div>
      </section>
    </PageShell>
  );
}
