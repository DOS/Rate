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
    { key: 'col1', section: col1, colClass: 'ft-col1' },
    { key: 'col2', section: col2, colClass: 'ft-col' },
    { key: 'col3', section: col3, colClass: 'ft-col' },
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
    <footer className="skin-dark-footer ft">
      <div className="ft-wrap-fluid">
        <div className="ft-grid">
          {/* Logo + Copy + Social */}
          <div className="ft-brand">
            <div className="footer-widget">
              <div className="ft-logo">
                {logoUrl ? (
                  <Image
                    src={logoUrl}
                    width={0}
                    height={0}
                    sizes="100vw"
                    style={{ width: '160px', height: 'auto' }}
                    className="ft-logo-img"
                    alt="Rate.vn Logo"
                  />
                ) : (
                  <RateWordmark tone="ink" size={30} />
                )}
              </div>
              <p className="ft-copy">{copy}</p>
              <div className="ft-soc-wrap">
                <ul className="ft-soc-list">
                  {socialLinks && socialLinks.length > 0 ? (
                    socialLinks
                      .filter((s) => s?.href && s?.label)
                      .map((s, i) => (
                        <li key={String(s.id) + i}>
                          <a
                            href={s.href!}
                            target={s.newTab ? '_blank' : undefined}
                            rel="noopener noreferrer"
                            data-slot="link"
                            className="social-link ft-soc"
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
                      <li>
                        <a
                          href="https://github.com/DOS/Rate"
                          target="_blank"
                          rel="noopener noreferrer"
                          data-slot="link"
                          className="social-link ft-soc"
                          aria-label={tFooter('links.github')}
                        >
                          <FaGithub aria-hidden="true" />
                        </a>
                      </li>
                      <li>
                        <IntentLink
                          href="/developers"
                          data-slot="link"
                          className="social-link ft-soc"
                          aria-label={tFooter('links.developers')}
                        >
                          <BsCodeSlash aria-hidden="true" />
                        </IntentLink>
                      </li>
                      <li>
                        <IntentLink
                          href="/merchants"
                          data-slot="link"
                          className="social-link ft-soc"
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
                  <h2 className="ft-hd">{section.title}</h2>
                ) : null}
                <ul className="footer-menu ft-menu">
                  {(section?.links || [])
                    .filter((l) => l?.href && l?.label)
                    .map((item, index) => (
                      <li key={String(item.id ?? index)}>
                        {item.href!.startsWith('http') ||
                        item.href!.startsWith('/api/') ? (
                          <a
                            href={item.href!}
                            target={item.newTab ? '_blank' : undefined}
                            rel="noopener noreferrer"
                            data-slot="link"
                            className="ft-lnk"
                          >
                            {item.label}
                          </a>
                        ) : (
                          <IntentLink
                            href={item.href!}
                            data-slot="link"
                            className="ft-lnk"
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
          <div className="ft-col">
            <div className="footer-widget">
              <h2 className="ft-hd">{tFooter('trustTitle')}</h2>
              <div className="ft-trust">
                {trustSignals.map(({ key, Icon, title, subtitle }) => (
                  <div key={key} className="ft-trust-item">
                    <div className="ft-trust-icon">
                      <Icon aria-hidden="true" />
                    </div>
                    <div className="ft-trust-body">
                      <h3 className="ft-trust-title">{title}</h3>
                      <p className="ft-trust-sub">{subtitle}</p>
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
