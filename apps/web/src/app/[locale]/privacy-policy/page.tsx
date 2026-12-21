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
  const title = t('privacySeoTitle');
  const description = t('privacySeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/privacy-policy',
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

export default async function PrivacyPolicyPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [t, tFooterLinks] = await Promise.all([
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.footer.links' }),
  ]);

  const policySections = [
    { key: 's1', title: t('privacyS1Title'), desc: t('privacyS1Desc') },
    { key: 's2', title: t('privacyS2Title'), desc: t('privacyS2Desc') },
    { key: 's3', title: t('privacyS3Title'), desc: t('privacyS3Desc') },
    { key: 's4', title: t('privacyS4Title'), desc: t('privacyS4Desc') },
    { key: 's5', title: t('privacyS5Title'), desc: t('privacyS5Desc') },
    { key: 's6', title: t('privacyS6Title'), desc: t('privacyS6Desc') },
    { key: 's7', title: t('privacyS7Title'), desc: t('privacyS7Desc') },
    { key: 's8', title: t('privacyS8Title'), desc: t('privacyS8Desc') },
    { key: 's9', title: t('privacyS9Title'), desc: t('privacyS9Desc') },
  ] as const;

  return (
    <PageShell locale={locale}>
      <ScrollReadingProgress />
      <StaticPageJsonLd
        locale={locale}
        type="WebPage"
        path="/privacy-policy"
        namespace="staticPages"
        titleKey="privacySeoTitle"
        descriptionKey="privacySeoDesc"
        breadcrumb
        breadcrumbLabel={tFooterLinks('privacy')}
      />
      <section className="hero-banner rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-border-subtle py-[48px]! text-fg-primary sm:py-[60px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <Badge variant="success" className="mb-[12px] px-[12px] py-[4px]">
            <TrustPageIcon name="shieldLock" aria-hidden="true" />
            <span>{t('privacyHeroBadge')}</span>
          </Badge>
          <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
            {t('privacyHeroTitle')}
          </h1>
          <p className="mb-[0px]! text-[17px]! leading-[1.6]! text-fg-secondary!">
            {t('privacyHeroDesc')}
          </p>
        </div>
      </section>

      <section className="bg-canvas py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
            <div className="lg:col-span-8">
              <Card>
                <CardContent className="p-[24px] md:p-[48px]">
                  {policySections.map((section, idx) => {
                    const isLast = idx === policySections.length - 1;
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
                    name="databaseLock"
                    aria-hidden="true"
                    className="mb-[12px] text-[32px] text-ink-primary"
                  />
                  <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                    {t('privacySide1Title')}
                  </h3>
                  <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                    {t('privacySide1Desc')}
                  </p>
                  <Button
                    variant="outline-primary"
                    wrap
                    asChild
                    className="w-full"
                  >
                    <IntentLink href="/developers">
                      {t('privacySide1Btn')}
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
                  <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                    {t('privacySide2Title')}
                  </h3>
                  <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                    {t('privacySide2Desc')}
                  </p>
                  <Button variant="primary" wrap asChild className="w-full">
                    <IntentLink href="/contact-us">
                      {t('privacySide2Btn')}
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
