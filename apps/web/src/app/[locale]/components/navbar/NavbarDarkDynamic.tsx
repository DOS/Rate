'use client';
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import Image from 'next/image';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  getCategoryMacroGroup,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import LocaleSwitcher from '@/components/elementary/LocaleSwitcher';
import ThemeToggle, {
  ThemeCycleButton,
} from '@/components/elementary/ThemeToggle';
import RateWordmark from '@/components/brand/RateWordmark';
import { Button } from '@/components/ui/button';
import {
  inertOutside,
  tabFromSpot,
  tabbableIn,
  wrapFocusTarget,
} from '@/lib/focus-trap';
import { usePathname } from '@/lib/navigation';
import {
  AssistantTrigger,
  isRateAssistantEnabled,
} from '@/components/assistant/LazyAssistantHost';
import { CommandPaletteTrigger } from '@/components/command/CommandPaletteHost';

export interface NavbarLinkItem {
  readonly id?: string | number;
  readonly label?: string | null;
  readonly href?: string | null;
  readonly newTab?: boolean | null;
}

const CATEGORY_LINK_IDS = new Set([
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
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
]);
const EXTRA_NAV_CATEGORY_SLUGS = [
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
// Already reachable from the logo and the price-alert button on desktop.
const DESKTOP_HIDDEN_LINK_IDS = new Set(['home', 'watchlist']);

const POPULAR_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'restaurants',
  'cafes',
  'hotels',
  'banks',
  'cosmetics',
];

const DESKTOP_POPULAR_LIMIT = 8;
const MOBILE_POPULAR_LIMIT = 6;
const MEGA_MENU_MAX_ITEMS_PER_GROUP = 4;
const MEGA_MENU_NO_OVERFLOW_MAX = 5;

const MACRO_GROUP_NAV_KEYS: Readonly<Record<LeaderboardMacroGroupId, string>> =
  {
    tech: 'groupTech',
    appliances: 'groupAppliances',
    foodStays: 'groupFoodStays',
    financeTelecom: 'groupFinanceTelecom',
    healthEducation: 'groupHealthEducation',
    realEstateLifestyle: 'groupRealEstateLifestyle',
  };

export interface NavbarMegaMenuGroup {
  readonly id: LeaderboardMacroGroupId;
  readonly navKey: string;
  readonly allItems: readonly NavbarLinkItem[];
  readonly visibleItems: readonly NavbarLinkItem[];
  readonly overflowCount: number;
  readonly totalCount: number;
}

export interface NavbarCategoryMenuData {
  readonly desktopPopular: readonly NavbarLinkItem[];
  readonly mobilePopular: readonly NavbarLinkItem[];
  readonly groups: readonly NavbarMegaMenuGroup[];
  readonly totalCount: number;
  readonly showExactCount: boolean;
}

/**
 * Organizes populated category links into compact popular chips, 6 canonical
 * macro groups for the desktop mega menu, and a short phone drawer list.
 */
export function buildNavbarCategoryMenuData(
  categoryLinks: readonly NavbarLinkItem[],
  hasPopulatedSlugs: boolean
): NavbarCategoryMenuData {
  const bySlug = new Map<string, NavbarLinkItem>();
  for (const link of categoryLinks) {
    const id = String(link.id ?? '');
    if (id) bySlug.set(id, link);
  }

  const popularPool: NavbarLinkItem[] = [];
  const seenPopular = new Set<string>();
  for (const slug of POPULAR_CATEGORY_SLUGS) {
    const item = bySlug.get(slug);
    if (item && !seenPopular.has(slug)) {
      popularPool.push(item);
      seenPopular.add(slug);
    }
  }
  for (const link of categoryLinks) {
    if (popularPool.length >= DESKTOP_POPULAR_LIMIT) break;
    const id = String(link.id ?? '');
    if (id && !seenPopular.has(id)) {
      popularPool.push(link);
      seenPopular.add(id);
    }
  }

  const grouped = new Map<LeaderboardMacroGroupId, NavbarLinkItem[]>();
  for (const groupId of LEADERBOARD_MACRO_GROUP_ORDER) {
    grouped.set(groupId, []);
  }
  for (const link of categoryLinks) {
    const rawSlug = String(link.id ?? '');
    const groupId = CATEGORY_LINK_IDS.has(rawSlug)
      ? getCategoryMacroGroup(rawSlug as CanonicalCategorySlug)
      : 'realEstateLifestyle';
    const list = grouped.get(groupId);
    if (list) list.push(link);
  }

  const groups: NavbarMegaMenuGroup[] = [];
  for (const groupId of LEADERBOARD_MACRO_GROUP_ORDER) {
    const items = grouped.get(groupId) ?? [];
    if (items.length === 0) continue;
    const visibleItems =
      items.length <= MEGA_MENU_NO_OVERFLOW_MAX
        ? items
        : items.slice(0, MEGA_MENU_MAX_ITEMS_PER_GROUP);
    groups.push({
      id: groupId,
      navKey: MACRO_GROUP_NAV_KEYS[groupId],
      allItems: items,
      visibleItems,
      overflowCount: Math.max(0, items.length - visibleItems.length),
      totalCount: items.length,
    });
  }

  return {
    desktopPopular: popularPool.slice(0, DESKTOP_POPULAR_LIMIT),
    mobilePopular: popularPool.slice(0, MOBILE_POPULAR_LIMIT),
    groups,
    totalCount: categoryLinks.length,
    showExactCount: hasPopulatedSlugs && categoryLinks.length > 5,
  };
}

/** The width at which the navbar menu becomes the off-canvas phone menu (style.scss). */
const PHONE_MENU_QUERY = '(max-width: 991.98px)';

export interface NavbarLinkClickEventLike {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
}

export interface NavbarLinkTargetLike {
  readonly href?: string | null;
  readonly target?: string | null;
  readonly hasDownload?: boolean;
}

/**
 * True when an in-drawer `a[href]` was activated via plain primary click or
 * Enter (which synthesizes an unmodified button-0 click) without opening a new
 * browsing context or downloading a resource (DOS/Rate#1838).
 */
export function shouldCloseNavbarDrawerOnLinkClick(
  event: NavbarLinkClickEventLike,
  anchor: NavbarLinkTargetLike
): boolean {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  const rawHref = typeof anchor.href === 'string' ? anchor.href.trim() : '';
  if (!rawHref) return false;
  const rawTarget =
    typeof anchor.target === 'string' ? anchor.target.trim().toLowerCase() : '';
  if (rawTarget && rawTarget !== '_self') return false;
  if (anchor.hasDownload) return false;
  return true;
}

/**
 * Syncs initial `window.scrollY > 50` on mount and attaches a passive scroll
 * listener, returning a cleanup that removes the listener cleanly.
 */
export function attachNavbarScrollListener(
  onScrollChange: (scrolled: boolean) => void
): () => void {
  if (
    typeof window === 'undefined' ||
    window === null ||
    typeof onScrollChange !== 'function'
  ) {
    return () => {};
  }
  const targetWindow = window;
  const handlerScroll = () => {
    try {
      onScrollChange(targetWindow.scrollY > 50);
    } catch {
      // Ignore scroll metric errors in restricted or headless browser contexts.
    }
  };
  handlerScroll();
  try {
    targetWindow.addEventListener('scroll', handlerScroll, { passive: true });
  } catch {
    return () => {};
  }
  return () => {
    try {
      targetWindow.removeEventListener('scroll', handlerScroll);
    } catch {
      // Ignore cleanup errors in restricted or headless browser contexts.
    }
  };
}

export function NavbarDarkDynamic({
  links,
  logoUrl,
  populatedCategorySlugs,
}: {
  readonly links: readonly NavbarLinkItem[];
  readonly logoUrl?: string | null;
  readonly populatedCategorySlugs?: readonly string[];
}) {
  const tNav = useTranslations('rate.nav');
  const pathname = usePathname();
  const [scroll, setScroll] = useState(false);
  const [toggle, setToggle] = useState(false);
  // Phone layout: the menu is off-canvas and traps focus while open. Every
  // header link is an IntentLink, so nothing in it prefetches until the
  // visitor points at, focuses or touches it (DOS/Rate#1064, DOS/Rate#1330).
  const [phoneMenu, setPhoneMenu] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia(PHONE_MENU_QUERY).matches
  );
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [mobileGroupsOpen, setMobileGroupsOpen] = useState(false);
  const categoriesRef = useRef<HTMLLIElement>(null);
  const [openForPathname, setOpenForPathname] = useState(pathname);

  if (openForPathname !== pathname) {
    setOpenForPathname(pathname);
    if (toggle) setToggle(false);
    if (categoriesOpen) setCategoriesOpen(false);
    if (mobileGroupsOpen) setMobileGroupsOpen(false);
  }

  const handleNavLinkClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
    if (
      !shouldCloseNavbarDrawerOnLinkClick(e, {
        href: e.currentTarget.getAttribute('href'),
        target: e.currentTarget.getAttribute('target'),
        hasDownload: e.currentTarget.hasAttribute('download'),
      })
    ) {
      return;
    }
    setToggle(false);
    setCategoriesOpen(false);
    setMobileGroupsOpen(false);
  };

  useEffect(() => {
    const query = window.matchMedia(PHONE_MENU_QUERY);
    const update = () => {
      const isPhone = query.matches;
      setPhoneMenu(isPhone);
      if (isPhone) setCategoriesOpen(false);
      else setToggle(false);
    };
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  // Desktop categories dropdown: closes on Escape (focus back to its button),
  // on a pointer press outside it, and when focus leaves it (DOS/Rate#611).
  useEffect(() => {
    if (!categoriesOpen) return;
    const root = categoriesRef.current;
    const close = () => setCategoriesOpen(false);
    const onPointerDown = (e: PointerEvent) => {
      if (root && !e.composedPath().includes(root)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      close();
      root?.querySelector<HTMLElement>('button')?.focus();
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget as Node | null;
      if (root && next && !root.contains(next)) close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    root?.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      root?.removeEventListener('focusout', onFocusOut);
    };
  }, [categoriesOpen]);

  // Phone menu: focus moves into it on open, Escape closes it and focus
  // returns to the toggle (DOS/Rate#523).
  useEffect(() => {
    if (!toggle) return;
    menuRef.current
      ?.querySelector<HTMLElement>('a[href]')
      ?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setToggle(false);
      toggleRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [toggle]);

  // While the phone menu is open, the page behind it is inert: screen readers
  // and Tab cannot reach it, and taps go through to the body (DOS/Rate#1102).
  // The toggle stays live, so every close path can hand focus back to it
  // while the page is still inert. Tab and Shift+Tab wrap inside the menu
  // (DOS/Rate#1098), which inert alone does not do. A tap or click beside
  // the drawer closes it; a press that turns into a scroll or a pinch fires
  // no click and leaves it open.
  // Focus moves without preventScroll: the drawer scrolls on short screens,
  // and the page behind stays put since the drawer is fixed.
  useEffect(() => {
    const menu = menuRef.current;
    const toggleButton = toggleRef.current;
    if (!toggle || !phoneMenu || !menu || !toggleButton) return;
    const restore = inertOutside([menu, toggleButton]);
    const outside = (e: Event) => {
      const path = e.composedPath();
      return !path.includes(menu) && !path.includes(toggleButton);
    };
    let pressedOutside = false;
    // The last spot pressed inside the drawer, where Tab continues from when
    // the press left focus on the body.
    let pressedIn: Node | null = null;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = outside(e);
      pressedIn =
        e.target instanceof Node && menu.contains(e.target) ? e.target : null;
    };
    const onPointerUp = (e: PointerEvent) => {
      pressedOutside &&= outside(e);
    };
    const onClick = (e: MouseEvent) => {
      // Only a left click or a tap that started and ended outside; not a
      // drag out of or into the drawer.
      if (e.button !== 0 || !pressedOutside || !outside(e)) return;
      setToggle(false);
      toggleButton.focus({ preventScroll: true });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
      const active = document.activeElement;
      const items = tabbableIn(menu);
      // After a click on a blank spot in the drawer focus is on the body:
      // Tab continues from that spot, and still wraps at the ends.
      if (active === document.body && pressedIn) {
        const target = tabFromSpot(items, pressedIn, e.shiftKey);
        if (!target) return;
        e.preventDefault();
        target.focus();
        return;
      }
      // A focused element inside the menu that Tab cannot reach (a closing
      // popup) is left to the browser's own order.
      if (
        active instanceof HTMLElement &&
        menu.contains(active) &&
        !items.includes(active)
      )
        return;
      const target = wrapFocusTarget(
        items,
        active instanceof HTMLElement ? active : null,
        e.shiftKey
      );
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerup', onPointerUp);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKeyDown);
      restore();
    };
  }, [toggle, phoneMenu]);

  useEffect(() => attachNavbarScrollListener(setScroll), []);

  const logo = (
    <IntentLink
      className="nav-brand"
      href="/"
      aria-label="Rate.vn"
      onClick={handleNavLinkClick}
    >
      {logoUrl ? (
        <Image
          src={logoUrl}
          width={0}
          height={0}
          sizes="100vw"
          style={{ width: '166px', height: 'auto' }}
          className="logo"
          alt="Rate.vn Logo"
        />
      ) : (
        <RateWordmark tone="ink" size={30} />
      )}
    </IntentLink>
  );

  return (
    <>
      <header
        className={`header header-light${scroll ? ' header-fixed' : ''}`}
        data-sticky-element=""
      >
        <div className="mx-auto w-full px-[12px] sm:px-[16px] lg:px-[20px] 2xl:px-[32px]">
          {/* Phone vs desktop layout comes from media queries in style.scss
          (992px), not from a JS width class: the server HTML must already
          be right, or the navbar jumps after hydration (DOS/Rate#515). */}
          <nav id="navigation" className="navigation">
            <div className="nav-header">
              {logo}
              <button
                ref={toggleRef}
                type="button"
                className="nav-toggle"
                aria-label={tNav('menuToggleAria')}
                aria-controls="rate-nav-menu"
                aria-expanded={toggle}
                onClick={() => setToggle(!toggle)}
              ></button>
              {/* Below 576px only the locale switcher and Inspect fit next to the
              logo; more icons pushed the menu button off the screen. The
              hidden ones are all in the menu (DOS/Rate#515). */}
              <div className="mobile_nav">
                <ul className="flex items-center gap-[8px]">
                  <li>
                    <LocaleSwitcher isDarkHeader={false} compact={true} />
                  </li>
                  <li>
                    <IntentLink
                      href="/inspect"
                      className="flex items-center text-ink-danger!"
                      aria-label={tNav('inspect')}
                      onClick={handleNavLinkClick}
                    >
                      <SpriteIcon name="shieldCheck" aria-hidden="true" />
                    </IntentLink>
                  </li>
                  <li className="hidden! min-[576px]:block!">
                    <IntentLink
                      href="/compare"
                      className="flex items-center text-fg-primary!"
                      aria-label={tNav('compare')}
                      onClick={handleNavLinkClick}
                    >
                      <SpriteIcon name="arrowLeftRight" aria-hidden="true" />
                    </IntentLink>
                  </li>
                  <li className="hidden! min-[576px]:block!">
                    <IntentLink
                      href="/watchlist"
                      className="flex items-center text-ink-primary!"
                      aria-label={tNav('watchlist')}
                      onClick={handleNavLinkClick}
                    >
                      <SpriteIcon name="bellFill" aria-hidden="true" />
                    </IntentLink>
                  </li>
                  <li className="hidden! min-[576px]:block!">
                    <IntentLink
                      href="/developers"
                      className="flex items-center text-fg-primary!"
                      aria-label={tNav('developers')}
                      onClick={handleNavLinkClick}
                    >
                      <SpriteIcon name="codeSlash" aria-hidden="true" />
                    </IntentLink>
                  </li>
                  <li className="hidden! min-[576px]:block!">
                    <CommandPaletteTrigger
                      compact
                      onActivated={() => setToggle(false)}
                    />
                  </li>
                  {isRateAssistantEnabled() ? (
                    <li className="hidden! min-[576px]:block!">
                      <AssistantTrigger
                        compact
                        onActivated={() => setToggle(false)}
                      />
                    </li>
                  ) : null}
                </ul>
              </div>
            </div>

            <div
              ref={menuRef}
              id="rate-nav-menu"
              className={`nav-menus-wrapper ${toggle ? 'nav-menus-wrapper-open' : ''}`}
              // Closing slides out, and visibility turns hidden only at the
              // end of the slide (see style.scss).
              style={{
                transitionProperty: toggle ? 'none' : 'left, visibility',
              }}
            >
              <div className="mobLogos">
                {logoUrl ? (
                  <Image
                    src={logoUrl}
                    width={0}
                    height={0}
                    sizes="100vw"
                    style={{ width: '140px', height: 'auto' }}
                    className="lightLogo h-auto max-w-full"
                    alt="Rate.vn Logo"
                  />
                ) : (
                  <RateWordmark tone="ink" size={26} />
                )}
              </div>
              <button
                type="button"
                className="nav-menus-wrapper-close-button"
                aria-label={tNav('menuCloseAria')}
                onClick={() => {
                  setToggle(false);
                  toggleRef.current?.focus({ preventScroll: true });
                }}
              >
                <span aria-hidden="true">✕</span>
              </button>

              {(() => {
                const effectiveExtraCategorySlugs =
                  populatedCategorySlugs && populatedCategorySlugs.length > 0
                    ? EXTRA_NAV_CATEGORY_SLUGS.filter((slug) =>
                        populatedCategorySlugs.includes(slug)
                      )
                    : EXTRA_NAV_CATEGORY_SLUGS;
                const defaultLinks: NavbarLinkItem[] = [
                  {
                    id: 'home',
                    label: tNav('home'),
                    href: '/',
                  },
                  {
                    id: 'smartphones',
                    label: tNav('smartphones'),
                    href: '/smartphones',
                  },
                  {
                    id: 'laptops',
                    label: tNav('laptops'),
                    href: '/laptops',
                  },
                  {
                    id: 'tablets',
                    label: tNav('tablets'),
                    href: '/tablets',
                  },
                  {
                    id: 'smartwatches',
                    label: tNav('smartwatches'),
                    href: '/smartwatches',
                  },
                  {
                    id: 'earbuds',
                    label: tNav('earbuds'),
                    href: '/earbuds',
                  },
                  ...effectiveExtraCategorySlugs.map((slug) => ({
                    id: slug,
                    label: tNav(slug),
                    href: `/${slug}`,
                  })),
                  {
                    id: 'leaderboard',
                    label: tNav('leaderboard'),
                    href: '/leaderboard',
                  },
                  {
                    id: 'merchants',
                    label: tNav('merchants'),
                    href: '/merchants',
                  },
                  {
                    id: 'inspect',
                    label: tNav('inspect'),
                    href: '/inspect',
                  },
                  {
                    id: 'compare',
                    label: tNav('compare'),
                    href: '/compare',
                  },
                  {
                    id: 'watchlist',
                    label: tNav('watchlist'),
                    href: '/watchlist',
                  },
                  {
                    id: 'developers',
                    label: tNav('developers'),
                    href: '/developers',
                  },
                ];
                const validLinks = (links || []).filter(
                  (l) => l?.href && l?.label
                );
                if (validLinks.length > 0) {
                  return (
                    <ul className="nav-menu">
                      {validLinks.map((link) => (
                        <li key={String(link.id) + link.href}>
                          <IntentLink
                            href={link.href!}
                            target={link.newTab ? '_blank' : undefined}
                            rel={
                              link.newTab ? 'noopener noreferrer' : undefined
                            }
                            onClick={handleNavLinkClick}
                          >
                            {link.label}
                          </IntentLink>
                        </li>
                      ))}
                    </ul>
                  );
                }
                // Desktop fits one row: the five catalogues sit in one
                // dropdown, and Home / Watchlist (logo, price-alert button)
                // show only in the phone menu (DOS/Rate#611).
                const categoryLinks = defaultLinks.filter((l) =>
                  CATEGORY_LINK_IDS.has(String(l.id))
                );
                const menuData = buildNavbarCategoryMenuData(
                  categoryLinks,
                  categoryLinks.length > 5
                );
                const viewAllCategoriesLabel = menuData.showExactCount
                  ? tNav('viewAllCategoriesCount', {
                      count: menuData.totalCount,
                    })
                  : tNav('viewAllCategories');
                const firstCategoryIndex = defaultLinks.findIndex((l) =>
                  CATEGORY_LINK_IDS.has(String(l.id))
                );
                const renderLink = (link: NavbarLinkItem) => (
                  <li
                    key={String(link.id) + link.href}
                    className={
                      DESKTOP_HIDDEN_LINK_IDS.has(String(link.id))
                        ? 'min-[992px]:hidden!'
                        : undefined
                    }
                  >
                    <IntentLink href={link.href!} onClick={handleNavLinkClick}>
                      {link.label}
                    </IntentLink>
                  </li>
                );
                return (
                  <ul className="nav-menu">
                    {defaultLinks.slice(0, firstCategoryIndex).map(renderLink)}
                    <li
                      ref={categoriesRef}
                      className={`rate-nav-dropdown ${categoriesOpen ? 'is-open' : ''}`}
                    >
                      <button
                        type="button"
                        className="rate-nav-dropdown-toggle"
                        aria-expanded={categoriesOpen}
                        aria-controls="rate-nav-categories"
                        onClick={() => setCategoriesOpen((o) => !o)}
                      >
                        {tNav('categories')}
                        <SpriteIcon name="chevronDown" aria-hidden="true" />
                      </button>
                      {/* Desktop multi-column grouped directory mega menu (#4163):
                      layout classes and grouped links mount only when opened so
                      closed SSR HTML stays ultra-compact across all routes. */}
                      <div
                        id="rate-nav-categories"
                        role="region"
                        aria-label={tNav('categories')}
                        className={
                          categoriesOpen
                            ? `rate-nav-mega absolute top-[calc(100%+4px)] left-0 z-[120] hidden max-h-[calc(100vh-96px)] max-w-full flex-col overflow-hidden rounded-[12px] border-[1px] border-solid border-[var(--rate-border-strong)] bg-[var(--rate-bg-surface)] text-left whitespace-normal shadow-xl min-[992px]:flex ${
                                menuData.groups.length <= 1
                                  ? 'w-[min(300px,calc(100vw-32px))]'
                                  : menuData.groups.length === 2
                                    ? 'w-[min(460px,calc(100vw-32px))]'
                                    : 'w-[min(780px,calc(100vw-32px))]'
                              }`
                            : undefined
                        }
                        hidden={!categoriesOpen}
                      >
                        {categoriesOpen ? (
                          <>
                            <div
                              className={`rate-nav-mega-grid grid min-h-0 flex-1 gap-x-[18px] gap-y-[12px] overflow-x-hidden overflow-y-auto px-[18px] py-[14px] ${
                                menuData.groups.length <= 1
                                  ? 'grid-cols-1'
                                  : menuData.groups.length === 2
                                    ? 'grid-cols-1 min-[992px]:grid-cols-2'
                                    : 'grid-cols-2 min-[992px]:grid-cols-3'
                              }`}
                            >
                              {menuData.groups.map((group) => (
                                <div key={group.id} className="min-w-0">
                                  <div className="mb-[4px] px-[6px] text-[11px] font-bold tracking-[0.05em] uppercase text-fg-muted">
                                    {tNav(group.navKey)}
                                  </div>
                                  <ul className="m-[0px]! flex list-none flex-col gap-[1px] p-[0px]!">
                                    {group.allItems.map((link) => (
                                      <li
                                        key={String(link.id)}
                                        className="w-full"
                                      >
                                        <IntentLink
                                          href={link.href!}
                                          data-slot="link"
                                          className="flex min-h-[26px] w-full items-center rounded-[6px] px-[6px] py-[3px] text-[12.5px] leading-[1.25] font-medium text-fg-primary no-underline transition-colors hover:bg-[var(--rate-bg-elevated)] hover:text-ink-primary focus-visible:bg-[var(--rate-bg-elevated)] focus-visible:text-ink-primary"
                                          onClick={handleNavLinkClick}
                                        >
                                          {link.label}
                                        </IntentLink>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                            <div className="shrink-0 border-t-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] px-[14px] py-[8px]">
                              <IntentLink
                                href="/categories"
                                data-slot="link"
                                className="flex min-h-[34px] w-full items-center justify-between gap-[12px] rounded-[var(--rate-radius-btn)] px-[10px] py-[4px] text-[13px] font-bold text-ink-primary no-underline transition-colors hover:bg-[var(--rate-brand-bg)] focus-visible:bg-[var(--rate-brand-bg)]"
                                onClick={handleNavLinkClick}
                              >
                                <span className="inline-flex items-center gap-[8px]">
                                  <SpriteIcon name="grid" aria-hidden="true" />
                                  <span>{viewAllCategoriesLabel}</span>
                                </span>
                                <SpriteIcon
                                  name="arrowRight"
                                  aria-hidden="true"
                                />
                              </IntentLink>
                            </div>
                          </>
                        ) : null}
                      </div>
                      {/* Phone off-canvas drawer: compact popular categories plus
                      on-demand grouped disclosure for all 38 categories and
                      dedicated /categories link (no 38-item flat SSR wall). */}
                      <ul className="nav-dropdown rate-nav-mobile-categories min-[992px]:hidden!">
                        {menuData.mobilePopular.map((link) => (
                          <li key={`mob-${String(link.id)}`}>
                            <IntentLink
                              href={link.href!}
                              onClick={handleNavLinkClick}
                            >
                              {link.label}
                            </IntentLink>
                          </li>
                        ))}
                        {menuData.groups.length > 1 ? (
                          <li className="rate-nav-mobile-groups-item">
                            <button
                              type="button"
                              className="flex min-h-[40px] w-full items-center justify-between border-0 bg-transparent px-[15px] py-[8px] text-left text-[13.5px] font-semibold text-ink-primary"
                              aria-expanded={mobileGroupsOpen}
                              aria-controls="rate-nav-mobile-groups"
                              onClick={() => setMobileGroupsOpen((o) => !o)}
                            >
                              <span>
                                {mobileGroupsOpen
                                  ? tNav('hideGroups')
                                  : tNav('browseByGroup')}
                              </span>
                              <SpriteIcon
                                name="chevronDown"
                                aria-hidden="true"
                                className={
                                  mobileGroupsOpen
                                    ? 'rotate-180 transition-transform'
                                    : 'transition-transform'
                                }
                              />
                            </button>
                            {mobileGroupsOpen ? (
                              <div
                                id="rate-nav-mobile-groups"
                                role="region"
                                aria-label={tNav('categories')}
                                className="flex flex-col gap-[12px] px-[15px] pt-[4px] pb-[10px]"
                              >
                                {menuData.groups.map((group) => (
                                  <div key={`mob-grp-${group.id}`}>
                                    <div className="mb-[4px] text-[11px] font-bold tracking-[0.05em] uppercase text-fg-muted">
                                      {tNav(group.navKey)}
                                    </div>
                                    <ul className="m-[0px]! flex list-none flex-col gap-[2px] p-[0px]!">
                                      {group.allItems.map((link) => (
                                        <li key={`mob-all-${String(link.id)}`}>
                                          <IntentLink
                                            href={link.href!}
                                            data-slot="link"
                                            className="flex min-h-[34px] items-center rounded-[6px] px-[8px] py-[4px] text-[13.5px] font-medium text-fg-primary no-underline hover:bg-[var(--rate-bg-elevated)] hover:text-ink-primary focus-visible:bg-[var(--rate-bg-elevated)] focus-visible:text-ink-primary"
                                            onClick={handleNavLinkClick}
                                          >
                                            {link.label}
                                          </IntentLink>
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </li>
                        ) : null}
                        <li className="rate-nav-mobile-all-item">
                          <IntentLink
                            href="/categories"
                            onClick={handleNavLinkClick}
                          >
                            {viewAllCategoriesLabel}
                            <span aria-hidden="true"> →</span>
                          </IntentLink>
                        </li>
                      </ul>
                    </li>
                    {defaultLinks
                      .slice(firstCategoryIndex)
                      .filter((l) => !CATEGORY_LINK_IDS.has(String(l.id)))
                      .map(renderLink)}
                  </ul>
                );
              })()}

              <ul className="nav-menu nav-menu-social align-to-right mb-[0px]! flex! flex-wrap items-center gap-[6px] min-[992px]:flex-nowrap min-[1400px]:gap-[8px]">
                <li className="flex items-center min-[992px]:hidden! min-[1200px]:flex!">
                  <CommandPaletteTrigger onActivated={() => setToggle(false)} />
                </li>
                <li className="flex items-center">
                  {/* One icon on desktop, three named choices in the phone
                  menu (DOS/Rate#1435). */}
                  <ThemeCycleButton className="hidden! min-[992px]:inline-flex!" />
                  <ThemeToggle className="min-[992px]:hidden!" />
                </li>
                <li className="flex items-center">
                  <LocaleSwitcher isDarkHeader={false} />
                </li>
                {isRateAssistantEnabled() ? (
                  <li className="flex items-center">
                    <AssistantTrigger onActivated={() => setToggle(false)} />
                  </li>
                ) : null}
                <li className="list-buttons flex items-center">
                  <Button
                    variant="primary"
                    size="sm"
                    asChild
                    className="px-[10px] min-[1400px]:px-[12px]"
                  >
                    <IntentLink href="/watchlist" onClick={handleNavLinkClick}>
                      <SpriteIcon
                        name="bellFill"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                      <span>{tNav('priceWatchCta')}</span>
                    </IntentLink>
                  </Button>
                </li>
              </ul>
            </div>
          </nav>
        </div>
      </header>
      <div className="clear-both"></div>
    </>
  );
}

export default NavbarDarkDynamic;
