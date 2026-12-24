import type { Metadata } from 'next';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
  staticPageJsonLd,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import JsonLd from '@/components/seo/JsonLd';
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
  const title = t('faqSeoTitle');
  const description = t('faqSeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/faq',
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

export default async function FaqPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [t, tNav] = await Promise.all([
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
  ]);
  const breadcrumbAriaLabel =
    normalizeRateLocale(locale) === 'vi' ? 'Đường dẫn' : 'Breadcrumb';
  const breadcrumbLabel = t('faqHeroTitle');

  const faqItems = [
    { q: t('faqQ1'), a: t('faqA1') },
    { q: t('faqQ2'), a: t('faqA2') },
    { q: t('faqQ3'), a: t('faqA3') },
    { q: t('faqQ4'), a: t('faqA4') },
    { q: t('faqQ5'), a: t('faqA5') },
    { q: t('faqQ6'), a: t('faqA6') },
    { q: t('faqQ7'), a: t('faqA7') },
  ];

  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: tNav('home'), item: SITE_URL },
      { name: breadcrumbLabel, item: `${SITE_URL}/faq` },
    ],
    `${SITE_URL}/faq`
  );
  const { '@context': _faqContext, ...faqWithoutContext } = staticPageJsonLd({
    type: 'FAQPage',
    path: '/faq',
    name: t('faqSeoTitle'),
    description: t('faqSeoDesc'),
    locale,
    dateModified: STATIC_PAGE_LAST_MODIFIED['/faq'],
    faq: faqItems.map((item) => ({
      question: item.q,
      answer: item.a,
    })),
    speakableSelectors: ['h1', '.rate-faq-question', '.rate-faq-answer'],
    ...(breadcrumbNode?.['@id'] ? { breadcrumbId: breadcrumbNode['@id'] } : {}),
  });
  const faqStructuredData = {
    '@context': 'https://schema.org',
    '@graph': [...(breadcrumbNode ? [breadcrumbNode] : []), faqWithoutContext],
  };

  return (
    <PageShell locale={locale}>
      <ScrollReadingProgress />
      <JsonLd data={faqStructuredData} />
      <section className="hero-banner rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-border-subtle py-[48px]! text-fg-primary sm:py-[60px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] text-center sm:px-[16px]">
          <nav
            aria-label={breadcrumbAriaLabel}
            data-testid="breadcrumb"
            className="mb-[12px] text-left"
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
            <TrustPageIcon
              name="questionCircleFill"
              aria-hidden="true"
              className="text-ink-primary"
            />
            <span>{t('faqHeroBadge')}</span>
          </Badge>
          <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
            {t('faqHeroTitle')}
          </h1>
          <p className="mx-auto mb-[0px]! max-w-[740px] text-[17px]! leading-[1.6]! text-fg-secondary!">
            {t('faqHeroSubtitle')}
          </p>
        </div>
      </section>

      <section className="bg-canvas py-[48px]!">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mx-auto max-w-[960px]">
            <div className="flex flex-col gap-[12px]">
              {faqItems.map((item) => (
                <Card key={item.q}>
                  <CardContent className="p-[24px]">
                    <h2 className="rate-faq-question mt-[0px]! mb-[8px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                      {item.q}
                    </h2>
                    <p className="rate-faq-answer mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                      {item.a}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>

            <Card className="mt-[24px] border-ink-primary/25">
              <CardContent className="p-[24px]">
                <div className="flex flex-col items-start gap-[16px] md:flex-row md:items-center md:justify-between">
                  <div className="min-w-0">
                    <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                      <TrustPageIcon
                        name="shieldCheck"
                        aria-hidden="true"
                        className="shrink-0 text-ink-primary"
                      />
                      <span>{t('faqCtaTitle')}</span>
                    </h2>
                    <p className="mb-[0px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                      {t('faqCtaDesc')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-[8px]">
                    <Button
                      variant="outline-primary"
                      wrap
                      asChild
                      className="min-h-[44px] sm:min-h-10"
                    >
                      <IntentLink href="/developers">
                        {t('faqBtnPlayground')}
                      </IntentLink>
                    </Button>
                    <Button
                      variant="primary"
                      wrap
                      asChild
                      className="min-h-[44px] sm:min-h-10"
                    >
                      <IntentLink href="/contact-us">
                        {t('faqBtnContact')}
                      </IntentLink>
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </section>
    </PageShell>
  );
}
