import { IntentLink } from '@/components/elementary/IntentLink';
import Image from 'next/image';
import { getLocale, getTranslations } from 'next-intl/server';
import RateWordmark from '@/components/brand/RateWordmark';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';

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

export interface SanitizedFooterLink {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly newTab: boolean;
}

export interface SanitizedFooterSection {
  readonly id?: string;
  readonly title: string;
  readonly links: readonly SanitizedFooterLink[];
}

export type SocialIconKind =
  | 'facebook'
  | 'twitter'
  | 'instagram'
  | 'linkedin'
  | 'youtube'
  | 'tiktok'
  | 'github'
  | 'telegram'
  | 'discord';

const DEFAULT_FOOTER_LOCALE = 'vi';
const MAX_FOOTER_HREF_LENGTH = 2048;
const MAX_FOOTER_LINKS = 64;
const MAX_SOCIAL_LINKS = 24;
const MAX_POPULATED_SLUGS = 128;
const LOCALE_CODE_RE = /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i;

const EXTRA_FOOTER_CATEGORY_SLUGS = [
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
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
] as const;

const EXTRA_FOOTER_CATEGORY_SLUG_SET: ReadonlySet<string> = new Set(
  EXTRA_FOOTER_CATEGORY_SLUGS
);

const FOOTER_TEXT_FALLBACKS: Readonly<Record<string, string>> = {
  copyRight: '© {YEAR} Rate.vn',
  col1Title: 'Categories',
  col2Title: 'Explore',
  col3Title: 'About Rate',
  trustTitle: 'Why Rate.vn',
  trustRiskTitle: 'Anti-seeding analysis',
  antiSeedingSub: 'Transparent review quality checks',
  trustOpenTitle: 'Open-core methodology',
  specGroupsSub: 'Structured specifications and comparisons',
  'links.smartphones': 'Smartphones',
  'links.laptops': 'Laptops',
  'links.tablets': 'Tablets',
  'links.smartwatches': 'Smartwatches',
  'links.earbuds': 'Earbuds',
  'links.leaderboard': 'Leaderboard',
  'links.inspect': 'Inspect',
  'links.compare': 'Compare',
  'links.merchants': 'Merchants',
  'links.watchlist': 'Watchlist',
  'links.requests': 'Requests',
  'links.rewards': 'Rewards',
  'links.developers': 'Developers',
  'links.about': 'About Us',
  'links.faq': 'FAQ',
  'links.privacy': 'Privacy Policy',
  'links.contact': 'Contact Us',
  'links.github': 'GitHub',
};

export function sanitizeFooterLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 16 ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase()) ||
    !LOCALE_CODE_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function hasUnsafeRelativePathSegment(pathname: string): boolean {
  const segments = pathname.split('/');
  for (const seg of segments) {
    if (
      seg === '..' ||
      seg === '.' ||
      UNSAFE_OBJECT_KEYS.has(seg.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly validates footer link and logo hrefs:
 * - Allows relative paths starting with `/` (rejecting `//`, `/\`, backslashes, and `..` traversal)
 * - Allows `https:` or `http:` URLs without embedded credentials via `new URL(...)`
 * - Rejects `javascript:`, `data:`, `vbscript:`, control characters, and lone surrogates
 */
export function sanitizeFooterHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FOOTER_HREF_LENGTH) {
    return null;
  }
  if (
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('/\\') ||
      trimmed.includes('\\')
    ) {
      return null;
    }
    const queryOrHashIdx = trimmed.search(/[?#]/);
    const rawPathname =
      queryOrHashIdx === -1 ? trimmed : trimmed.slice(0, queryOrHashIdx);
    if (hasUnsafeRelativePathSegment(rawPathname)) {
      return null;
    }
    if (rawPathname.includes('%')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawPathname);
      } catch {
        return null;
      }
      if (
        decoded.includes('\\') ||
        HAS_LONE_SURROGATE_RE.test(decoded) ||
        HAS_CONTROL_CHAR_RE.test(decoded) ||
        hasUnsafeRelativePathSegment(decoded)
      ) {
        return null;
      }
    }
    try {
      const parsed = new URL(trimmed, 'https://rate.vn');
      if (
        parsed.origin !== 'https://rate.vn' ||
        parsed.protocol !== 'https:' ||
        parsed.username.length > 0 ||
        parsed.password.length > 0
      ) {
        return null;
      }
    } catch {
      return null;
    }
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return null;
    }
    if (
      parsed.hostname.length === 0 ||
      UNSAFE_OBJECT_KEYS.has(parsed.hostname.toLowerCase())
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeSafeId(raw: unknown, fallback: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(Object.is(raw, -0) ? 0 : raw);
  }
  const cleaned = sanitizeInlineText(raw, 64, true);
  if (!cleaned || UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase())) {
    return fallback;
  }
  return cleaned;
}

export function sanitizeFooterLink(
  raw: unknown,
  fallbackId = 'link-0'
): SanitizedFooterLink | null {
  if (!isPlainRecord(raw)) return null;
  const href = sanitizeFooterHref(readSafeOwnProp(raw, 'href'));
  if (!href) return null;
  const label = sanitizeInlineText(readSafeOwnProp(raw, 'label'), 120, true);
  if (!label) return null;
  const id = sanitizeSafeId(readSafeOwnProp(raw, 'id'), fallbackId);
  const newTab = readSafeOwnProp(raw, 'newTab') === true;
  return { id, label, href, newTab };
}

export function sanitizeFooterLinks(
  raw: unknown,
  maxLinks = MAX_FOOTER_LINKS,
  idPrefix = 'link'
): SanitizedFooterLink[] {
  const limit =
    typeof maxLinks === 'number' && Number.isFinite(maxLinks) && maxLinks > 0
      ? Math.min(Math.floor(maxLinks), 128)
      : MAX_FOOTER_LINKS;
  const out: SanitizedFooterLink[] = [];
  forEachOwnArrayEntry(raw, limit * 2, (entry, idx) => {
    if (out.length >= limit) return false;
    const cleaned = sanitizeFooterLink(entry, `${idPrefix}-${idx}`);
    if (cleaned) {
      out.push(cleaned);
    }
  });
  return out;
}

export function sanitizeFooterSection(
  raw: unknown,
  fallbackIndex = 0
): SanitizedFooterSection | null {
  if (!isPlainRecord(raw)) return null;
  const title = sanitizeInlineText(readSafeOwnProp(raw, 'title'), 120, true);
  const links = sanitizeFooterLinks(
    readSafeOwnProp(raw, 'links'),
    MAX_FOOTER_LINKS,
    `sec-${fallbackIndex}`
  );
  if (!title && links.length === 0) return null;
  const rawId = readSafeOwnProp(raw, 'id');
  const id =
    rawId === undefined
      ? undefined
      : sanitizeSafeId(rawId, `section-${fallbackIndex}`);
  return id === undefined ? { title, links } : { id, title, links };
}

export function sanitizeFooterSections(
  raw: unknown,
  maxSections = 3
): Array<SanitizedFooterSection | null> {
  const count =
    typeof maxSections === 'number' &&
    Number.isFinite(maxSections) &&
    maxSections > 0
      ? Math.min(Math.floor(maxSections), 12)
      : 3;
  const slots: Array<SanitizedFooterSection | null> = Array.from(
    { length: count },
    () => null
  );
  forEachOwnArrayEntry(raw, count * 2 + 8, (entry, idx) => {
    if (idx >= 0 && idx < count) {
      slots[idx] = sanitizeFooterSection(entry, idx);
    }
  });
  return slots;
}

export function sanitizePopulatedCategorySlugs(
  raw: unknown,
  allowedSlugs: ReadonlySet<string> = EXTRA_FOOTER_CATEGORY_SLUG_SET
): ReadonlySet<string> {
  const out = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_POPULATED_SLUGS, (entry) => {
    const slug = sanitizeInlineText(entry, 64, false);
    if (
      slug.length > 0 &&
      !UNSAFE_OBJECT_KEYS.has(slug.toLowerCase()) &&
      allowedSlugs.has(slug)
    ) {
      out.add(slug);
    }
  });
  return out;
}

export function sanitizeFooterCopyright(
  raw: unknown,
  fallback: string,
  yearText: string
): string {
  const safeYear = sanitizeInlineText(yearText, 16, false) || '2026';
  const primary = sanitizeInlineText(raw, 300, true);
  const base =
    primary ||
    sanitizeInlineText(fallback, 300, true) ||
    `© ${safeYear} Rate.vn`;
  return base.replaceAll('{YEAR}', safeYear);
}

/**
 * Resolves a social network icon kind by hostname (when the input is a URL, so
 * "fox.com/x.com" is not X) or by label keyword when the input is plain text.
 */
export function resolveSocialIconKind(
  urlOrLabel: unknown
): SocialIconKind | null {
  const v = sanitizeInlineText(urlOrLabel, 512, false).toLowerCase();
  if (!v) return null;
  let host: string | null = null;
  const candidates: string[] = [v];
  if (v.startsWith('//')) {
    candidates.push(`https:${v}`);
  } else if (v.includes('.') && !/\s/.test(v) && !v.includes(':')) {
    candidates.push(`https://${v}`);
  }
  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        host = parsed.hostname.replace(/^www\./, '') || null;
        if (host) break;
      }
    } catch {
      // Not a URL: try the next candidate, then match plain labels below.
    }
  }
  const is = (name: string, ...domains: string[]) =>
    host
      ? domains.some((d) => host === d || host!.endsWith(`.${d}`))
      : v.includes(name);
  if (is('facebook', 'facebook.com', 'fb.com')) return 'facebook';
  if (is('twitter', 'x.com', 'twitter.com')) return 'twitter';
  if (is('instagram', 'instagram.com')) return 'instagram';
  if (is('linkedin', 'linkedin.com')) return 'linkedin';
  if (is('youtube', 'youtube.com', 'youtu.be')) return 'youtube';
  if (is('tiktok', 'tiktok.com')) return 'tiktok';
  if (is('github', 'github.com')) return 'github';
  if (is('telegram', 't.me', 'telegram.org', 'telegram.me')) return 'telegram';
  if (is('discord', 'discord.com', 'discord.gg')) return 'discord';
  return null;
}

const FOOTER_ICON_SPRITE_URL = '/img/footer-icons.svg?v=1';

const FOOTER_ICON_VIEWBOX = {
  facebook: '0 0 320 512',
  instagram: '0 0 448 512',
  linkedin: '0 0 448 512',
  youtube: '0 0 576 512',
  tiktok: '0 0 448 512',
  github: '0 0 496 512',
  discord: '0 0 640 512',
  'x-twitter': '0 0 512 512',
  telegram: '0 0 496 512',
  'shield-check': '0 0 16 16',
  'code-slash': '0 0 16 16',
  shop: '0 0 16 16',
} as const;

type FooterIconId = keyof typeof FOOTER_ICON_VIEWBOX;

function FooterSpriteIcon({ name }: { readonly name: FooterIconId }) {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox={FOOTER_ICON_VIEWBOX[name]}
      height="1em"
      width="1em"
      aria-hidden="true"
    >
      <use href={`${FOOTER_ICON_SPRITE_URL}#footer-icon-${name}`} />
    </svg>
  );
}

function renderSocialIcon(kind: SocialIconKind | null) {
  switch (kind) {
    case 'facebook':
      return <FooterSpriteIcon name="facebook" />;
    case 'twitter':
      return <FooterSpriteIcon name="x-twitter" />;
    case 'instagram':
      return <FooterSpriteIcon name="instagram" />;
    case 'linkedin':
      return <FooterSpriteIcon name="linkedin" />;
    case 'youtube':
      return <FooterSpriteIcon name="youtube" />;
    case 'tiktok':
      return <FooterSpriteIcon name="tiktok" />;
    case 'github':
      return <FooterSpriteIcon name="github" />;
    case 'telegram':
      return <FooterSpriteIcon name="telegram" />;
    case 'discord':
      return <FooterSpriteIcon name="discord" />;
    default:
      return null;
  }
}

function isExternalOrApiFooterHref(href: string): boolean {
  return href.startsWith('/api/') || !href.startsWith('/');
}

async function resolveSafeFooterLocale(localeProp: unknown): Promise<string> {
  const fromProp = sanitizeFooterLocale(localeProp);
  if (fromProp) return fromProp;
  try {
    const fromRequest = sanitizeFooterLocale(await getLocale());
    if (fromRequest) return fromRequest;
  } catch {
    // Fallback to default locale when request context is unavailable.
  }
  return DEFAULT_FOOTER_LOCALE;
}

type FooterTranslator = (
  key: string,
  values?: Record<string, string | number | Date>
) => string;

async function getSafeFooterTranslator(
  resolvedLocale: string
): Promise<FooterTranslator> {
  let rawT: FooterTranslator | null = null;
  try {
    const t = await getTranslations({
      locale: resolvedLocale,
      namespace: 'rate.footer',
    });
    rawT = (key, values) =>
      t(key as never, values as never) as unknown as string;
  } catch {
    rawT = null;
  }

  return (key, values) => {
    const fallback = FOOTER_TEXT_FALLBACKS[key] ?? key;
    if (!rawT) return fallback;
    try {
      const translated = sanitizeInlineText(rawT(key, values), 240, false);
      return translated || fallback;
    } catch {
      return fallback;
    }
  };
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
  const resolvedLocale = await resolveSafeFooterLocale(locale);
  const tFooter = await getSafeFooterTranslator(resolvedLocale);
  const yearText = new Date().getFullYear().toString();
  const copy = sanitizeFooterCopyright(
    copyRight,
    tFooter('copyRight', { YEAR: yearText }),
    yearText
  );

  const safeLogoUrl = sanitizeFooterHref(logoUrl);
  const populatedSet = sanitizePopulatedCategorySlugs(populatedCategorySlugs);

  const extraFooterLinks: SanitizedFooterLink[] =
    EXTRA_FOOTER_CATEGORY_SLUGS.filter((slug) => populatedSet.has(slug)).map(
      (slug) => ({
        id: `extra-${slug}`,
        label: tFooter(`links.${slug}`),
        href: `/${slug}`,
        newTab: false,
      })
    );

  const fallback1: SanitizedFooterSection = {
    title: tFooter('col1Title'),
    links: [
      {
        id: 'smartphones',
        label: tFooter('links.smartphones'),
        href: '/smartphones',
        newTab: false,
      },
      {
        id: 'laptops',
        label: tFooter('links.laptops'),
        href: '/laptops',
        newTab: false,
      },
      {
        id: 'tablets',
        label: tFooter('links.tablets'),
        href: '/tablets',
        newTab: false,
      },
      {
        id: 'smartwatches',
        label: tFooter('links.smartwatches'),
        href: '/smartwatches',
        newTab: false,
      },
      {
        id: 'earbuds',
        label: tFooter('links.earbuds'),
        href: '/earbuds',
        newTab: false,
      },
      ...extraFooterLinks,
    ],
  };

  const fallback2: SanitizedFooterSection = {
    title: tFooter('col2Title'),
    links: [
      {
        id: 'leaderboard',
        label: tFooter('links.leaderboard'),
        href: '/leaderboard',
        newTab: false,
      },
      {
        id: 'inspect',
        label: tFooter('links.inspect'),
        href: '/inspect',
        newTab: false,
      },
      {
        id: 'compare',
        label: tFooter('links.compare'),
        href: '/compare',
        newTab: false,
      },
      {
        id: 'merchants',
        label: tFooter('links.merchants'),
        href: '/merchants',
        newTab: false,
      },
      {
        id: 'watchlist',
        label: tFooter('links.watchlist'),
        href: '/watchlist',
        newTab: false,
      },
      {
        id: 'requests',
        label: tFooter('links.requests'),
        href: '/requests',
        newTab: false,
      },
      {
        id: 'rewards',
        label: tFooter('links.rewards'),
        href: '/rewards',
        newTab: false,
      },
      {
        id: 'developers',
        label: tFooter('links.developers'),
        href: '/developers',
        newTab: false,
      },
    ],
  };

  const fallback3: SanitizedFooterSection = {
    title: tFooter('col3Title'),
    links: [
      {
        id: 'about',
        label: tFooter('links.about'),
        href: '/about-us',
        newTab: false,
      },
      {
        id: 'faq',
        label: tFooter('links.faq'),
        href: '/faq',
        newTab: false,
      },
      {
        id: 'privacy',
        label: tFooter('links.privacy'),
        href: '/privacy-policy',
        newTab: false,
      },
      {
        id: 'contact',
        label: tFooter('links.contact'),
        href: '/contact-us',
        newTab: false,
      },
      {
        id: 'github',
        label: tFooter('links.github'),
        href: 'https://github.com/DOS/Rate',
        newTab: true,
      },
    ],
  };

  const safeSections = sanitizeFooterSections(sections, 3);
  const [col1, col2, col3] = [
    safeSections[0] ?? fallback1,
    safeSections[1] ?? fallback2,
    safeSections[2] ?? fallback3,
  ];

  const safeSocialLinks = sanitizeFooterLinks(
    socialLinks,
    MAX_SOCIAL_LINKS,
    'social'
  );

  const menuColumns = [
    { key: 'col1', section: col1, colClass: 'ft-col1' },
    { key: 'col2', section: col2, colClass: 'ft-col' },
    { key: 'col3', section: col3, colClass: 'ft-col' },
  ] as const;

  const trustSignals = [
    {
      key: 'risk',
      icon: 'shield-check' as const,
      title: tFooter('trustRiskTitle'),
      subtitle: tFooter('antiSeedingSub'),
    },
    {
      key: 'open',
      icon: 'code-slash' as const,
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
                {safeLogoUrl ? (
                  <Image
                    src={safeLogoUrl}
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
                  {safeSocialLinks.length > 0 ? (
                    safeSocialLinks.map((s, i) => (
                      <li key={`${s.id}-${i}`}>
                        <a
                          href={s.href}
                          target={s.newTab ? '_blank' : undefined}
                          rel="noopener noreferrer"
                          data-slot="link"
                          className="social-link ft-soc"
                          aria-label={s.label}
                        >
                          {renderSocialIcon(
                            resolveSocialIconKind(s.href) ??
                              resolveSocialIconKind(s.label)
                          ) ?? s.label}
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
                          <FooterSpriteIcon name="github" />
                        </a>
                      </li>
                      <li>
                        <IntentLink
                          href="/developers"
                          data-slot="link"
                          className="social-link ft-soc"
                          aria-label={tFooter('links.developers')}
                        >
                          <FooterSpriteIcon name="code-slash" />
                        </IntentLink>
                      </li>
                      <li>
                        <IntentLink
                          href="/merchants"
                          data-slot="link"
                          className="social-link ft-soc"
                          aria-label={tFooter('links.merchants')}
                        >
                          <FooterSpriteIcon name="shop" />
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
                {section.title ? (
                  <h2 className="ft-hd">{section.title}</h2>
                ) : null}
                <ul className="footer-menu ft-menu">
                  {section.links.map((item, index) => (
                    <li key={`${item.id}-${index}`}>
                      {isExternalOrApiFooterHref(item.href) ? (
                        <a
                          href={item.href}
                          target={item.newTab ? '_blank' : undefined}
                          rel="noopener noreferrer"
                        >
                          {item.label}
                        </a>
                      ) : (
                        <IntentLink href={item.href}>{item.label}</IntentLink>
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
                {trustSignals.map(({ key, icon, title, subtitle }) => (
                  <div key={key} className="ft-trust-item">
                    <div className="ft-trust-icon">
                      <FooterSpriteIcon name={icon} />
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
