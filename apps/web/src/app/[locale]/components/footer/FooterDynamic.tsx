import { IntentLink } from '@/components/elementary/IntentLink';
import Image from 'next/image';
import { getLocale, getTranslations } from 'next-intl/server';
import { FaFacebookF, FaInstagram } from 'react-icons/fa';
import {
  FaLinkedin,
  FaYoutube,
  FaTiktok,
  FaGithub,
  FaDiscord,
  FaXTwitter,
  FaTelegram,
} from 'react-icons/fa6';
import { BsShieldCheck, BsCodeSlash, BsShop } from 'react-icons/bs';
import RateWordmark from '@/components/brand/RateWordmark';

export interface FooterSectionLink {
  id?: string | number;
  label?: string | null;
  href?: string | null;
  newTab?: boolean | null;
}
export interface FooterSection {
  id?: string | number;
  title?: string | null;
  links?: readonly FooterSectionLink[];
}

const FOOTER_HEADING_CLASS =
  'mt-[0px]! mb-[14px]! text-[13px]! leading-[1.4]! font-semibold! tracking-[0.04em]! text-fg-primary! uppercase';

const FOOTER_MENU_LINK_CLASS =
  'inline-flex min-h-[44px] items-center py-[4px] text-[14px] font-normal text-fg-secondary no-underline transition-colors hover:text-fg-primary focus-visible:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring lg:min-h-0 lg:py-[2px]';

const FOOTER_SOCIAL_LINK_CLASS =
  'social-link inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface text-[14px] text-fg-primary no-underline transition-colors hover:border-fg-primary hover:bg-fg-primary hover:text-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring lg:min-h-[40px] lg:min-w-[40px]';

export default async function FooterDynamic({
  sections,
  links: _links,
  logoUrl,
  copyRight,
  socialLinks,
  // Without a locale the request locale is used, so a caller
  // that forgets to pass it no longer renders Vietnamese (DOS/Rate#646).
  locale,
  populatedCategorySlugs,
}: {
  readonly sections: readonly FooterSection[];
  readonly links: readonly FooterSectionLink[];
  readonly logoUrl?: string | null;
  readonly copyRight?: string | null;
  readonly socialLinks?: readonly FooterSectionLink[] | null;
  readonly locale?: string;
  readonly populatedCategorySlugs?: readonly string[];
}) {
  const tFooter = await getTranslations({
    locale: locale ?? (await getLocale()),
    namespace: 'rate.footer',
  });
  const yearText = new Date().getFullYear().toString();
  const copy = (copyRight || tFooter('copyRight', { YEAR: yearText })).replace(
    '{YEAR}',
    yearText
  );

  const extraFooterLinks: FooterSectionLink[] = [
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'bank-savings',
    'internet-telecom',
    'supplements',
    'cosmetics',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'credit-cards',
    'monitors',
    'cameras',
    'vps-hosting',
    'real-estate-projects',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'chains',
    'banks',
  ]
    .filter((slug) => populatedCategorySlugs?.includes(slug))
    .map((slug) => ({
      label: tFooter(`links.${slug}`),
      href: `/${slug}`,
    }));

  const fallback1: FooterSection = {
    title: tFooter('col1Title'),
    links: [
      { label: tFooter('links.smartphones'), href: '/smartphones' },
      { label: tFooter('links.laptops'), href: '/laptops' },
      { label: tFooter('links.tablets'), href: '/tablets' },
      {
        label: tFooter('links.smartwatches'),
        href: '/smartwatches',
      },
      {
        label: tFooter('links.earbuds'),
        href: '/earbuds',
      },
      ...extraFooterLinks,
    ],
  };

  const fallback2: FooterSection = {
    title: tFooter('col2Title'),
    links: [
      { label: tFooter('links.leaderboard'), href: '/leaderboard' },
      { label: tFooter('links.inspect'), href: '/inspect' },
      { label: tFooter('links.compare'), href: '/compare' },
      { label: tFooter('links.merchants'), href: '/merchants' },
      { label: tFooter('links.watchlist'), href: '/watchlist' },
      { label: tFooter('links.developers'), href: '/developers' },
    ],
  };

  const fallback3: FooterSection = {
    title: tFooter('col3Title'),
    links: [
      { label: tFooter('links.about'), href: '/about-us' },
      { label: tFooter('links.faq'), href: '/faq' },
      { label: tFooter('links.privacy'), href: '/privacy-policy' },
      { label: tFooter('links.contact'), href: '/contact-us' },
      {
        label: tFooter('links.github'),
        href: 'https://github.com/DOS/Rate',
        newTab: true,
      },
    ],
  };

  const [col1, col2, col3] = [
    sections?.[0] ?? fallback1,
    sections?.[1] ?? fallback2,
    sections?.[2] ?? fallback3,
  ];

  // A URL is matched on its hostname (so "fox.com/x.com" is not X); a plain
  // label such as "Facebook" by name.
  const getSocialIcon = (urlOrLabel?: string | null) => {
    const v = (urlOrLabel || '').trim().toLowerCase();
    let host: string | null = null;
    // Scheme-less hrefs ("x.com/rate", "//t.me/rate") are URLs too.
    const candidates = [v];
    if (v.startsWith('//')) candidates.push(`https:${v}`);
    else if (v.includes('.') && !/\s/.test(v)) candidates.push(`https://${v}`);
    for (const candidate of candidates) {
      try {
        host = new URL(candidate).hostname.replace(/^www\./, '') || null;
        if (host) break;
      } catch {
        // Not a URL: try the next form, then match the label by name below.
      }
    }
    const is = (name: string, ...domains: string[]) =>
      host
        ? domains.some((d) => host === d || host!.endsWith(`.${d}`))
        : v.includes(name);
    if (is('facebook', 'facebook.com', 'fb.com')) return <FaFacebookF />;
    if (is('twitter', 'x.com', 'twitter.com')) return <FaXTwitter />;
    if (is('instagram', 'instagram.com')) return <FaInstagram />;
    if (is('linkedin', 'linkedin.com')) return <FaLinkedin />;
    if (is('youtube', 'youtube.com', 'youtu.be')) return <FaYoutube />;
    if (is('tiktok', 'tiktok.com')) return <FaTiktok />;
    if (is('github', 'github.com')) return <FaGithub />;
    if (is('telegram', 't.me', 'telegram.org', 'telegram.me'))
      return <FaTelegram />;
    if (is('discord', 'discord.com', 'discord.gg')) return <FaDiscord />;
    return null;
  };

  const menuColumns = [
    {
      key: 'col1',
      section: col1,
      colClass:
        'col-span-1 md:col-span-4 md:col-start-9 lg:col-span-3 lg:col-start-auto xl:col-span-2',
    },
    {
      key: 'col2',
      section: col2,
      colClass: 'col-span-1 md:col-span-4 lg:col-span-3 xl:col-span-2',
    },
    {
      key: 'col3',
      section: col3,
      colClass: 'col-span-1 md:col-span-4 lg:col-span-3 xl:col-span-2',
    },
  ] as const;

  const trustSignals = [
    {
      key: 'risk',
      Icon: BsShieldCheck,
      title: tFooter('trustRiskTitle'),
      subtitle: tFooter('antiSeedingSub'),
    },
    {
      key: 'open',
      Icon: BsCodeSlash,
      title: tFooter('trustOpenTitle'),
      subtitle: tFooter('specGroupsSub'),
    },
  ] as const;

  return (
    <footer className="skin-dark-footer relative z-[1] border-t-[1px] border-solid border-border-subtle bg-elevated py-[56px] text-[14px] lg:py-[72px] dark:bg-canvas">
      <div className="w-full px-[12px] sm:px-[16px]">
        <div className="grid grid-cols-2 gap-x-[24px] gap-y-[32px] md:grid-cols-12">
          {/* Logo + Copy + Social */}
          <div className="col-span-2 md:col-span-5 lg:col-span-12 xl:col-span-4 xl:pr-[24px]">
            <div className="footer-widget">
              <div className="mb-[20px] w-full">
                {logoUrl ? (
                  <Image
                    src={logoUrl}
                    width={0}
                    height={0}
                    sizes="100vw"
                    style={{ width: '160px', height: 'auto' }}
                    className="h-auto max-w-[160px]"
                    alt="Rate.vn Logo"
                  />
                ) : (
                  <RateWordmark tone="ink" size={30} />
                )}
              </div>
              <p className="mb-[0px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
                {copy}
              </p>
              <div className="mt-[16px] w-full">
                <ul className="m-[0px]! flex list-none flex-wrap items-center gap-[10px] p-[0px]">
                  {socialLinks && socialLinks.length > 0 ? (
                    socialLinks
                      .filter((s) => s?.href && s?.label)
                      .map((s, i) => (
                        <li key={String(s.id) + i} className="inline-block">
                          <a
                            href={s.href!}
                            target={s.newTab ? '_blank' : undefined}
                            rel="noopener noreferrer"
                            data-slot="link"
                            className={FOOTER_SOCIAL_LINK_CLASS}
                            aria-label={s.label!}
                          >
                            {getSocialIcon(s.href) ||
                              getSocialIcon(s.label) ||
                              s.label}
                          </a>
                        </li>
                      ))
                  ) : (
                    <>
                      <li className="inline-block">
                        <a
                          href="https://github.com/DOS/Rate"
                          target="_blank"
                          rel="noopener noreferrer"
                          data-slot="link"
                          className={FOOTER_SOCIAL_LINK_CLASS}
                          aria-label={tFooter('links.github')}
                        >
                          <FaGithub aria-hidden="true" />
                        </a>
                      </li>
                      <li className="inline-block">
                        <IntentLink
                          href="/developers"
                          data-slot="link"
                          className={FOOTER_SOCIAL_LINK_CLASS}
                          aria-label={tFooter('links.developers')}
                        >
                          <BsCodeSlash aria-hidden="true" />
                        </IntentLink>
                      </li>
                      <li className="inline-block">
                        <IntentLink
                          href="/merchants"
                          data-slot="link"
                          className={FOOTER_SOCIAL_LINK_CLASS}
                          aria-label={tFooter('links.merchants')}
                        >
                          <BsShop aria-hidden="true" />
                        </IntentLink>
                      </li>
                    </>
                  )}
                </ul>
              </div>
            </div>
          </div>

          {/* Menu Columns */}
          {menuColumns.map(({ key, section, colClass }) => (
            <div key={key} className={colClass}>
              <div className="footer-widget">
                {section?.title ? (
                  <h2 className={FOOTER_HEADING_CLASS}>{section.title}</h2>
                ) : null}
                <ul className="footer-menu m-[0px]! list-none p-[0px]">
                  {(section?.links || [])
                    .filter((l) => l?.href && l?.label)
                    .map((item, index) => (
                      <li
                        key={String(item.id ?? index)}
                        className="m-[0px] block"
                      >
                        {item.href!.startsWith('http') ||
                        item.href!.startsWith('/api/') ? (
                          <a
                            href={item.href!}
                            target={item.newTab ? '_blank' : undefined}
                            rel="noopener noreferrer"
                            data-slot="link"
                            className={FOOTER_MENU_LINK_CLASS}
                          >
                            {item.label}
                          </a>
                        ) : (
                          <IntentLink
                            href={item.href!}
                            data-slot="link"
                            className={FOOTER_MENU_LINK_CLASS}
                          >
                            {item.label}
                          </IntentLink>
                        )}
                      </li>
                    ))}
                </ul>
              </div>
            </div>
          ))}

          {/* Trust signals */}
          <div className="col-span-1 md:col-span-4 lg:col-span-3 xl:col-span-2">
            <div className="footer-widget">
              <h2 className={FOOTER_HEADING_CLASS}>{tFooter('trustTitle')}</h2>
              <div className="flex w-full flex-col gap-[16px]">
                {trustSignals.map(({ key, Icon, title, subtitle }) => (
                  <div key={key} className="flex w-full items-start gap-[10px]">
                    <div className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[var(--rate-radius-btn)] bg-brand-bg text-[14px] text-ink-primary">
                      <Icon aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="mt-[0px]! mb-[2px]! text-[14px]! leading-[1.4]! font-medium! text-fg-primary!">
                        {title}
                      </h3>
                      <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                        {subtitle}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}
