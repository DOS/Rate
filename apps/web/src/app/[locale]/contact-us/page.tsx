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
import PageShell from '../components/page-shell';
import HeroSearchSsrFacade from '@/components/home/HeroSearchSsrFacade';
import LazyHeroSearchInspector from '@/components/home/LazyHeroSearchInspector';
import LazyCommunityQuarantineSubmitForm from '@/components/contact/LazyCommunityQuarantineSubmitForm';
import { Badge } from '@/components/ui/badge';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { getCachedMasterProducts, getCachedMerchantsList } from '@/server/rate';
import {
  TrustPageIcon,
  type TrustPageIconName,
} from '@/components/contact/TrustPageIcon';
import {
  HERO_MERCHANT_PRELOAD,
  toHeroMerchantSuggestions,
} from '@/lib/hero-merchants';
import { toHeroProductSuggestions } from '@/lib/hero-products';
import ClientMessages from '@/components/providers/ClientMessages';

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
  const title = t('contactSeoTitle');
  const description = t('contactSeoDesc');
  const alternates = {
    canonical: 'https://rate.vn/contact-us',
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

export function loadContactHeroProducts(
  readProducts: typeof getCachedMasterProducts = getCachedMasterProducts
) {
  return readProducts({ limit: 6 });
}

interface ContactCardAction {
  href: string;
  label: string;
  variant: NonNullable<ButtonProps['variant']>;
  external?: boolean;
  iconName?: TrustPageIconName;
}

interface ContactCardItem {
  key: string;
  iconName: TrustPageIconName;
  iconClass: string;
  title: string;
  desc: string;
  actions: readonly ContactCardAction[];
}

export default async function ContactUsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const [products, merchants, t, tFooterLinks, tNav] = await Promise.all([
    loadContactHeroProducts(),
    getCachedMerchantsList(),
    getTranslations({ locale, namespace: 'staticPages' }),
    getTranslations({ locale, namespace: 'rate.footer.links' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
  ]);
  const breadcrumbAriaLabel =
    normalizeRateLocale(locale) === 'vi' ? 'Đường dẫn' : 'Breadcrumb';
  const breadcrumbLabel = tFooterLinks('contact');

  const supportCards: readonly ContactCardItem[] = [
    {
      key: 'quarantine',
      iconName: 'shieldExclamation',
      iconClass: 'text-ink-danger',
      title: t('contactCard1Title'),
      desc: t('contactCard1Desc'),
      actions: [
        {
          href: '/smartphones',
          label: t('contactCard1Btn'),
          variant: 'outline-primary',
        },
      ],
    },
    {
      key: 'merchants',
      iconName: 'shop',
      iconClass: 'text-ink-info',
      title: t('contactCard2Title'),
      desc: t('contactCard2Desc'),
      actions: [
        {
          href: '/merchants',
          label: t('contactCard2Btn'),
          variant: 'outline',
        },
      ],
    },
    {
      key: 'developers',
      iconName: 'codeSquare',
      iconClass: 'text-ink-success',
      title: t('contactCard3Title'),
      desc: t('contactCard3Desc'),
      actions: [
        {
          href: 'https://github.com/DOS/Rate/issues',
          label: t('contactCard3GithubBtn'),
          variant: 'secondary',
          external: true,
          iconName: 'github',
        },
        {
          href: '/developers',
          label: t('contactCard3ApiBtn'),
          variant: 'outline-success',
        },
      ],
    },
  ];

  return (
    <ClientMessages scope="contact">
      <PageShell locale={locale}>
        <StaticPageJsonLd
          locale={locale}
          type="ContactPage"
          path="/contact-us"
          namespace="staticPages"
          titleKey="contactSeoTitle"
          descriptionKey="contactSeoDesc"
          breadcrumb
          breadcrumbLabel={breadcrumbLabel}
          dateModified={STATIC_PAGE_LAST_MODIFIED['/contact-us']}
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
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {breadcrumbLabel}
                </li>
              </ol>
            </nav>
            <div className="mx-auto mb-[24px] max-w-[900px] text-center">
              <Badge variant="brand" className="mb-[12px] px-[12px] py-[4px]">
                <TrustPageIcon
                  name="shieldExclamation"
                  aria-hidden="true"
                  className="text-ink-primary"
                />
                <span>{t('contactHeroBadge')}</span>
              </Badge>
              <h1 className="mt-[0px]! mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
                {t('contactHeroTitle')}
              </h1>
              <p className="mb-[0px]! text-[17px]! leading-[1.6]! text-fg-secondary!">
                {t('contactHeroDesc')}
              </p>
            </div>

            <div className="mx-auto max-w-[960px]">
              <LazyHeroSearchInspector
                initialProducts={toHeroProductSuggestions(products)}
                initialMerchants={toHeroMerchantSuggestions(
                  merchants.slice(0, HERO_MERCHANT_PRELOAD)
                )}
                ssrFallback={<HeroSearchSsrFacade />}
              />
            </div>
          </div>
        </section>

        <section className="bg-canvas py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[24px]">
              <LazyCommunityQuarantineSubmitForm
                loadErrorMessage={t('quarantineOutcome.failed')}
              >
                <Card>
                  <CardContent className="p-[20px] sm:p-[28px] md:p-[36px]">
                    <div className="mb-[20px] flex flex-wrap items-center justify-between gap-[12px]">
                      <div>
                        <Badge variant="brand" className="mb-[8px]">
                          {t('quarantineBadge')}
                        </Badge>
                        <h2 className="mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[22px]!">
                          {t('quarantineTitle')}
                        </h2>
                        <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                          {t('quarantineSubtitle')}
                        </p>
                      </div>
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        asChild
                        className="min-h-[44px] sm:min-h-9"
                      >
                        <IntentLink
                          href="/inspect?q="
                          data-quarantine-inspect-link="true"
                        >
                          {t('quarantineOpenInspectBtn')}
                        </IntentLink>
                      </Button>
                    </div>

                    <form
                      data-quarantine-facade-form="true"
                      className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 md:grid-cols-12"
                    >
                      <div className="sm:col-span-2 md:col-span-7">
                        <label
                          className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
                          htmlFor="community-quarantine-url"
                        >
                          {t('quarantineUrlLabel')}
                        </label>
                        <Input
                          id="community-quarantine-url"
                          type="url"
                          required
                          maxLength={1024}
                          defaultValue=""
                          data-quarantine-field="url"
                          className="h-[44px] sm:h-10"
                          placeholder={t('quarantineUrlPlaceholder')}
                        />
                      </div>

                      <div className="sm:col-span-2 md:col-span-5">
                        <label
                          className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
                          htmlFor="community-quarantine-title"
                        >
                          {t('quarantineTitleLabel')}
                        </label>
                        <Input
                          id="community-quarantine-title"
                          type="text"
                          required
                          minLength={3}
                          maxLength={320}
                          defaultValue=""
                          data-quarantine-field="title"
                          className="h-[44px] sm:h-10"
                          placeholder={t('quarantineTitlePlaceholder')}
                        />
                      </div>

                      <div className="md:col-span-4">
                        <label
                          className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
                          htmlFor="community-quarantine-current-price"
                        >
                          {t('quarantineCurrentPriceLabel')}
                        </label>
                        <Input
                          id="community-quarantine-current-price"
                          type="number"
                          required
                          min={50000}
                          inputMode="numeric"
                          defaultValue=""
                          data-quarantine-field="currentPrice"
                          className="rate-tabular h-[44px] sm:h-10"
                        />
                      </div>

                      <div className="md:col-span-4">
                        <label
                          className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
                          htmlFor="community-quarantine-original-price"
                        >
                          {t('quarantineOriginalPriceLabel')}
                        </label>
                        <Input
                          id="community-quarantine-original-price"
                          type="number"
                          min={1000}
                          inputMode="numeric"
                          defaultValue=""
                          data-quarantine-field="originalPrice"
                          className="rate-tabular h-[44px] sm:h-10"
                          placeholder={t('quarantineOptionalPlaceholder')}
                        />
                      </div>

                      <div className="sm:col-span-2 md:col-span-4">
                        <label
                          className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
                          htmlFor="community-quarantine-sku"
                        >
                          {t('quarantineSkuLabel')}
                        </label>
                        <Input
                          id="community-quarantine-sku"
                          type="text"
                          maxLength={160}
                          defaultValue=""
                          data-quarantine-field="sku"
                          className="h-[44px] sm:h-10"
                          placeholder={t('quarantineSkuPlaceholder')}
                        />
                      </div>

                      <div className="sm:col-span-2 md:col-span-12">
                        <div className="flex items-start gap-[10px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                          <input
                            id="community-quarantine-consent"
                            type="checkbox"
                            required
                            defaultChecked={false}
                            data-quarantine-field="consent"
                            className="mt-[2px] h-[18px] w-[18px] shrink-0 cursor-pointer accent-[var(--rate-brand)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
                          />
                          <label
                            htmlFor="community-quarantine-consent"
                            className="min-h-[44px] cursor-pointer text-[13px] leading-[1.5] text-fg-secondary sm:min-h-0"
                          >
                            <strong className="font-semibold text-fg-primary">
                              {t('quarantineConsentStrong')}
                            </strong>{' '}
                            {t('quarantineConsentText')}
                          </label>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-[12px] sm:col-span-2 md:col-span-12">
                        <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
                          <TrustPageIcon
                            name="shieldCheck"
                            className="shrink-0 text-[18px] text-ink-success"
                            aria-hidden="true"
                          />
                          <span>{t('quarantineAccessoryNote')}</span>
                        </div>
                        <Button
                          type="submit"
                          variant="primary"
                          wrap
                          data-quarantine-submit="true"
                          className="min-h-[44px] px-[20px] sm:min-h-10"
                        >
                          <TrustPageIcon name="sendFill" aria-hidden="true" />
                          <span>{t('quarantineSubmitBtn')}</span>
                        </Button>
                      </div>
                    </form>

                    <div role="status" aria-live="polite" />
                  </CardContent>
                </Card>
              </LazyCommunityQuarantineSubmitForm>
            </div>

            <div className="grid grid-cols-1 gap-[20px] lg:grid-cols-3">
              {supportCards.map(
                ({ key, iconName, iconClass, title, desc, actions }) => (
                  <Card key={key} className="h-full">
                    <CardContent className="flex h-full flex-col p-[24px]">
                      <TrustPageIcon
                        name={iconName}
                        aria-hidden="true"
                        className={`mb-[12px] text-[32px] ${iconClass}`}
                      />
                      <h2 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                        {title}
                      </h2>
                      <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                        {desc}
                      </p>
                      <div className="mt-auto flex flex-wrap gap-[8px]">
                        {actions.map(
                          ({
                            href,
                            label,
                            variant,
                            external,
                            iconName: actionIconName,
                          }) => (
                            <Button
                              key={href}
                              variant={variant}
                              wrap
                              asChild
                              className="min-h-[44px] sm:min-h-10"
                            >
                              {external ? (
                                <a
                                  href={href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {actionIconName ? (
                                    <TrustPageIcon
                                      name={actionIconName}
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  <span>{label}</span>
                                </a>
                              ) : (
                                <IntentLink href={href}>
                                  {actionIconName ? (
                                    <TrustPageIcon
                                      name={actionIconName}
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  <span>{label}</span>
                                </IntentLink>
                              )}
                            </Button>
                          )
                        )}
                      </div>
                    </CardContent>
                  </Card>
                )
              )}
            </div>

            <Card className="mt-[24px]">
              <CardContent className="p-[24px]">
                <div className="flex flex-col gap-[16px] lg:flex-row lg:items-center lg:justify-between">
                  <div className="flex items-start gap-[16px] sm:items-center">
                    <div className="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-[12px] bg-brand-bg text-ink-primary">
                      <TrustPageIcon
                        name="envelopeAt"
                        aria-hidden="true"
                        className="text-[22px]"
                      />
                    </div>
                    <div className="min-w-0">
                      <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                        {t('contactFooterTitle')}
                      </h2>
                      <p className="mb-[0px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                        {t('contactFooterDescPrefix')}{' '}
                        <code className="font-mono text-ink-primary">
                          security@rate.vn
                        </code>{' '}
                        {t('contactFooterDescMiddle')}{' '}
                        <code className="font-mono text-ink-primary">
                          github.com/DOS/Rate
                        </code>
                        .
                      </p>
                    </div>
                  </div>
                  <div className="shrink-0">
                    <Button
                      variant="primary"
                      wrap
                      asChild
                      className="min-h-[44px] sm:min-h-10"
                    >
                      <IntentLink href="/faq">
                        {t('contactFooterFaqBtn')}
                      </IntentLink>
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </section>
      </PageShell>
    </ClientMessages>
  );
}
