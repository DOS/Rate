'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  sanitizeSwitcherLocale,
  sanitizeSwitcherPathname,
  sanitizeSwitcherQueryString,
} from '@/components/elementary/LocaleSwitcher';
import {
  getThemeChoiceServerSnapshot,
  getThemeChoiceSnapshot,
  sanitizeThemeChoice,
  subscribeThemeChoice,
} from '@/components/elementary/ThemeToggle';
import { routing, usePathname, useRouter } from '@/lib/navigation';
import { applyThemeChoice, type ThemeChoice } from '@/lib/theme';
import { cn } from '@/lib/utils';

export interface NavbarAuthUser {
  readonly label: string;
  readonly email: string | null;
  readonly initial: string;
}

export interface NavbarSupabaseAuthClient {
  readonly auth: {
    getSession: () => Promise<{
      readonly data: { readonly session: { readonly user?: unknown } | null };
    }>;
    onAuthStateChange: (
      callback: (
        event: string,
        session: { readonly user?: unknown } | null
      ) => void
    ) => {
      readonly data: { readonly subscription: { unsubscribe: () => void } };
    };
    signOut: (options?: {
      readonly scope?: 'global' | 'local' | 'others';
    }) => Promise<{ readonly error: unknown }>;
  };
}

const THEME_OPTIONS: ReadonlyArray<{
  readonly choice: ThemeChoice;
  readonly labelKey: 'themeLight' | 'themeDark' | 'themeSystem';
  readonly iconName: SpriteIconName;
}> = [
  { choice: 'light', labelKey: 'themeLight', iconName: 'sunFill' },
  { choice: 'dark', labelKey: 'themeDark', iconName: 'moonStarsFill' },
  { choice: 'system', labelKey: 'themeSystem', iconName: 'circleHalf' },
];

const LOCALE_LABELS: Readonly<
  Record<string, { readonly short: string; readonly label: string }>
> = {
  vi: { short: 'VI', label: 'Tiếng Việt' },
  en: { short: 'EN', label: 'English' },
};

const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;
const SUPABASE_AUTH_COOKIE_RE = /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=/i;

function cleanText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(UNSAFE_TEXT_RE, '').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

export function extractNavbarAuthUser(rawUser: unknown): NavbarAuthUser | null {
  if (!rawUser || typeof rawUser !== 'object') return null;
  const candidate = rawUser as {
    readonly email?: unknown;
    readonly user_metadata?: unknown;
  };
  const metadata =
    candidate.user_metadata && typeof candidate.user_metadata === 'object'
      ? (candidate.user_metadata as {
          readonly full_name?: unknown;
          readonly name?: unknown;
        })
      : null;
  const email = cleanText(candidate.email, 120);
  const fullName = cleanText(metadata?.full_name, 80);
  const name = cleanText(metadata?.name, 80);
  const label = fullName ?? name ?? email ?? 'User';
  const initial = Array.from(label)[0]?.toUpperCase() ?? 'U';
  return { label, email, initial };
}

/**
 * True when a Supabase SSR auth cookie (standard or chunked) is present.
 * Anonymous visitors skip downloading `@supabase/ssr` on read-only routes (#756).
 */
export function hasSupabaseAuthCookie(cookieString?: string): boolean {
  let raw = cookieString;
  if (raw === undefined) {
    if (typeof document === 'undefined' || document === null) return false;
    try {
      raw = document.cookie;
    } catch {
      return false;
    }
  }
  return typeof raw === 'string' && SUPABASE_AUTH_COOKIE_RE.test(raw);
}

function hasSupabaseBrowserEnv(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );
}

type SupabaseLoader = () => Promise<NavbarSupabaseAuthClient>;

const defaultSupabaseLoader: SupabaseLoader = async () => {
  const mod = await import('@/lib/supabase/browser');
  return mod.getBrowserSupabase() as unknown as NavbarSupabaseAuthClient;
};

let activeSupabaseLoader: SupabaseLoader = defaultSupabaseLoader;

export function setNavbarSupabaseLoaderForTests(
  loader: SupabaseLoader | null
): void {
  activeSupabaseLoader = loader ?? defaultSupabaseLoader;
}

// Ref-counted singleton auth session store shared between the desktop User Menu
// and the phone drawer so only one Supabase listener attaches on the client,
// and server/initial hydration always stays null (zero hydration mismatch).
const authSubscribers = new Set<() => void>();
let authUserSnapshot: NavbarAuthUser | null = null;
let stopAuthSubscription: (() => void) | null = null;

function notifyAuthSubscribers(): void {
  for (const listener of Array.from(authSubscribers)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function setAuthUserSnapshot(next: NavbarAuthUser | null): void {
  const prev = authUserSnapshot;
  if (
    prev?.label === next?.label &&
    prev?.email === next?.email &&
    prev?.initial === next?.initial
  ) {
    return;
  }
  authUserSnapshot = next;
  notifyAuthSubscribers();
}

export function getNavbarAuthUserSnapshot(): NavbarAuthUser | null {
  return authUserSnapshot;
}

function getAuthUserServerSnapshot(): NavbarAuthUser | null {
  return null;
}

function startAuthListener(): void {
  if (stopAuthSubscription || typeof window === 'undefined') return;
  if (!hasSupabaseBrowserEnv() || !hasSupabaseAuthCookie()) {
    setAuthUserSnapshot(null);
    return;
  }

  let cancelled = false;
  let unsubscribeFn: (() => void) | null = null;

  stopAuthSubscription = () => {
    cancelled = true;
    unsubscribeFn?.();
    unsubscribeFn = null;
  };

  void activeSupabaseLoader()
    .then((supabase) => {
      if (cancelled) return;
      supabase.auth
        .getSession()
        .then(({ data }) => {
          if (!cancelled) {
            setAuthUserSnapshot(extractNavbarAuthUser(data.session?.user));
          }
        })
        .catch(() => {
          // Ignore missing/expired session fetch failures gracefully.
        });
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((_event, session) => {
        if (!cancelled) {
          setAuthUserSnapshot(extractNavbarAuthUser(session?.user));
        }
      });
      unsubscribeFn = () => {
        try {
          subscription.unsubscribe();
        } catch {
          // Ignore cleanup errors.
        }
      };
      if (cancelled) {
        unsubscribeFn();
        unsubscribeFn = null;
      }
    })
    .catch(() => {
      if (!cancelled) {
        stopAuthSubscription = null;
      }
    });
}

/**
 * Re-checks auth cookies on client route transitions (e.g. after returning
 * from /login) so a newly signed-in user hydrates immediately without making
 * anonymous visitors load Supabase on initial page views (#756).
 */
export function refreshNavbarAuthListener(): void {
  if (authSubscribers.size === 0 || stopAuthSubscription) return;
  startAuthListener();
}

export function subscribeNavbarAuthUser(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  authSubscribers.add(callback);
  startAuthListener();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    authSubscribers.delete(callback);
    if (authSubscribers.size === 0 && stopAuthSubscription) {
      stopAuthSubscription();
      stopAuthSubscription = null;
    }
  };
}

export function resetNavbarAuthStoreForTests(): void {
  stopAuthSubscription?.();
  stopAuthSubscription = null;
  authSubscribers.clear();
  authUserSnapshot = null;
  activeSupabaseLoader = defaultSupabaseLoader;
}

/**
 * Signs out this device (`scope: 'local'`) so other devices keep their session.
 * Note that auth-js clears local storage and emits `SIGNED_OUT` before the
 * network call, so a returned `{ error }` may still mean the local session is
 * gone; re-check `getSession()` and treat a missing session as signed out.
 */
export async function performNavbarSignOut(): Promise<{
  readonly ok: boolean;
}> {
  if (!hasSupabaseBrowserEnv()) {
    return { ok: false };
  }
  try {
    const supabase = await activeSupabaseLoader();
    const result = await supabase.auth.signOut({ scope: 'local' });
    if (result?.error) {
      try {
        const { data } = await supabase.auth.getSession();
        if (!data?.session) {
          setAuthUserSnapshot(null);
          return { ok: true };
        }
      } catch {
        // Keep signed-in state when session status cannot be confirmed.
      }
      return { ok: false };
    }
    setAuthUserSnapshot(null);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export interface GuardedSignOutCallbacks {
  readonly setSigningOut: (pending: boolean) => void;
  readonly setSignOutError: (hasError: boolean) => void;
  readonly onSuccess: () => void;
}

/**
 * Runs sign-out with a synchronous ref guard so duplicate clicks (including
 * keyboard activation while `aria-disabled="true"` keeps focus on the button)
 * are ignored while a request is in flight.
 */
export async function runGuardedSignOut(
  inFlightRef: { current: boolean },
  callbacks: GuardedSignOutCallbacks
): Promise<boolean> {
  if (inFlightRef.current) return false;
  inFlightRef.current = true;
  callbacks.setSigningOut(true);
  callbacks.setSignOutError(false);
  try {
    const { ok } = await performNavbarSignOut();
    if (!ok) {
      callbacks.setSignOutError(true);
      return false;
    }
    callbacks.onSuccess();
    return true;
  } finally {
    inFlightRef.current = false;
    callbacks.setSigningOut(false);
  }
}

export interface NavbarLocaleSwitchOptions {
  readonly nextLocale: string;
  readonly currentLocale: string;
  readonly pathname: string;
  readonly rawSearch?: string;
  readonly router: {
    readonly replace: (href: string, options?: { locale?: string }) => void;
    readonly refresh: () => void;
  };
  readonly schedule?: (fn: () => void) => void;
}

/**
 * Persists NEXT_LOCALE cookie and navigates to the sanitized current route in
 * the requested locale. Omits `{ locale }` when the cookie write succeeds so
 * next-intl does not force a /vi/* or /en/* prefix under localePrefix: 'never'.
 * Returns true when a switch was initiated.
 */
export function applyNavbarLocaleSwitch({
  nextLocale,
  currentLocale,
  pathname,
  rawSearch,
  router,
  schedule = (fn) => fn(),
}: NavbarLocaleSwitchOptions): boolean {
  const safeCurrent = sanitizeSwitcherLocale(currentLocale, 'vi');
  const safeNextLocale = sanitizeSwitcherLocale(nextLocale, safeCurrent);
  if (safeNextLocale === safeCurrent) return false;
  let cookieWriteFailed = false;
  try {
    if (typeof document !== 'undefined') {
      document.cookie = `NEXT_LOCALE=${safeNextLocale}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
    }
  } catch {
    // Ignore blocked cookie writes in restricted contexts; fall back to
    // locale-prefixed navigation so proxy.ts can emit Set-Cookie on 308.
    cookieWriteFailed = true;
  }
  let search = rawSearch;
  if (search === undefined) {
    try {
      search = typeof window !== 'undefined' ? window.location.search : '';
    } catch {
      search = '';
    }
  }
  const safePath = sanitizeSwitcherPathname(pathname);
  const queryParams = sanitizeSwitcherQueryString(search);
  const targetHref =
    queryParams.length > 0 ? `${safePath}?${queryParams}` : safePath;
  schedule(() => {
    // Omit `{ locale }` after writing NEXT_LOCALE: next-intl's useRouter sets
    // forcePrefix=true whenever options.locale is passed, overriding
    // localePrefix: 'never' and bouncing through /vi/* or /en/* (308).
    if (cookieWriteFailed) {
      router.replace(targetHref, { locale: safeNextLocale });
    } else {
      router.replace(targetHref);
    }
    router.refresh();
  });
  return true;
}

function useNavbarAuthUser() {
  return useSyncExternalStore(
    subscribeNavbarAuthUser,
    getNavbarAuthUserSnapshot,
    getAuthUserServerSnapshot
  );
}

function UserGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className="shrink-0"
    >
      <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 1c-2.67 0-5 1.34-5 3.5V14h10v-1.5C13 10.34 10.67 9 8 9Z" />
    </svg>
  );
}

const menuFocusableItems = (menu: HTMLElement | null): HTMLElement[] =>
  Array.from(
    menu?.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"]'
    ) ?? []
  ).filter((el) => !el.hasAttribute('disabled'));

export interface NavbarUserMenuProps {
  readonly className?: string;
  readonly onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Compact desktop User Menu consolidating Auth (Login/Register or User + Sign
 * out), Watchlist (/watchlist), Theme (Light/Dark/System via ThemeToggle's
 * singleton store), and Language (VI/EN via LocaleSwitcher's sanitization and
 * cookie logic). Emits only the closed trigger button in SSR HTML, lazily loads
 * Supabase only when an auth cookie exists (#756), and registers zero document
 * listeners while closed.
 */
export function NavbarUserMenu({ className, onNavigate }: NavbarUserMenuProps) {
  const tNav = useTranslations('rate.nav');
  const contextLocale = useLocale();
  const currentLocale = sanitizeSwitcherLocale(contextLocale, 'vi');
  const pathname = usePathname();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const user = useNavbarAuthUser();
  const themeChoice = useSyncExternalStore(
    subscribeThemeChoice,
    getThemeChoiceSnapshot,
    getThemeChoiceServerSnapshot
  );
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const [openForPathname, setOpenForPathname] = useState(pathname);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const signingOutRef = useRef(false);
  const menuId = useId();
  const authGroupId = useId();
  const themeGroupId = useId();
  const localeGroupId = useId();

  if (openForPathname !== pathname) {
    setOpenForPathname(pathname);
    if (open) setOpen(false);
    if (signOutError) setSignOutError(false);
  }

  useEffect(() => {
    refreshNavbarAuthListener();
  }, [pathname]);

  // Zero document listeners while closed.
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    const onPointerDown = (event: PointerEvent) => {
      if (container && !event.composedPath().includes(container)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const items = menuFocusableItems(menuRef.current);
      if (items.length === 0) return;
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (at < 0) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(at + 1) % items.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(at - 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1]?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>
  ) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      const toLast = event.key === 'ArrowUp';
      requestAnimationFrame(() => {
        const items = menuFocusableItems(menuRef.current);
        if (items.length === 0) return;
        items[toLast ? items.length - 1 : 0]?.focus();
      });
    }
  };

  const handleLinkClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    setOpen(false);
    onNavigate?.(event);
  };

  const handleSignOut = () =>
    void runGuardedSignOut(signingOutRef, {
      setSigningOut,
      setSignOutError,
      onSuccess: () => {
        setOpen(false);
        triggerRef.current?.focus();
        router.refresh();
      },
    });

  const handleThemeSelect = (next: ThemeChoice) => {
    const safe = sanitizeThemeChoice(next);
    applyThemeChoice(safe);
  };

  const handleLocaleSelect = (nextLocale: string) => {
    setOpen(false);
    applyNavbarLocaleSwitch({
      nextLocale,
      currentLocale,
      pathname,
      router,
      schedule: startTransition,
    });
  };

  const triggerAriaLabel = user
    ? `${tNav('userMenuAria')}: ${user.label}`
    : tNav('userMenuAria');

  return (
    <div
      ref={containerRef}
      className={cn('relative inline-flex items-center', className)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !containerRef.current?.contains(next)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="navbar-user-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={triggerAriaLabel}
        onClick={() => {
          setSignOutError(false);
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className="inline-flex h-9 min-h-[36px] shrink-0 cursor-pointer items-center gap-[5px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[8px] text-[13px] font-semibold text-fg-primary transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-bg-elevated)] hover:text-crimson focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
      >
        {user ? (
          <span
            aria-hidden="true"
            className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[var(--rate-brand-bg)] text-[12px] leading-none font-bold text-ink-primary"
          >
            {user.initial}
          </span>
        ) : (
          <UserGlyph />
        )}
        <SpriteIcon
          name="chevronDown"
          aria-hidden="true"
          className={cn(
            'text-[12px] opacity-80 transition-transform duration-150',
            open && 'rotate-180'
          )}
        />
      </button>

      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={tNav('userMenuAria')}
          data-testid="navbar-user-menu"
          className="absolute top-[calc(100%+6px)] right-0 left-auto z-[120] w-[264px] rounded-[12px] border-[1px] border-solid border-[var(--rate-border-strong)] bg-[var(--rate-bg-surface)] p-[8px] text-left whitespace-normal text-fg-primary shadow-xl"
        >
          <div role="group" aria-labelledby={authGroupId}>
            <div
              id={authGroupId}
              className="px-[8px] pb-[4px] text-[12px] font-semibold text-fg-muted"
            >
              {tNav('accountLabel')}
            </div>
            {user ? (
              <>
                <div className="mb-[4px] flex items-center gap-[8px] rounded-[8px] bg-[var(--rate-bg-elevated)] px-[8px] py-[6px]">
                  <span
                    aria-hidden="true"
                    className="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full bg-[var(--rate-brand-bg)] text-[13px] font-bold text-ink-primary"
                  >
                    {user.initial}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold text-fg-primary">
                      {user.label}
                    </div>
                    {user.email && user.email !== user.label ? (
                      <div className="truncate text-[12px] text-fg-muted">
                        {user.email}
                      </div>
                    ) : null}
                  </div>
                </div>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="user-menu-sign-out"
                  aria-disabled={signingOut}
                  onClick={handleSignOut}
                  className="flex min-h-[36px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 bg-transparent px-[8px] py-[6px] text-left text-[13px] font-semibold text-ink-danger transition-colors hover:bg-[var(--rate-bg-elevated)] aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                >
                  <span>{tNav('signOut')}</span>
                </button>
                {signOutError ? (
                  <p
                    role="alert"
                    data-testid="user-menu-sign-out-error"
                    className="m-[0px] px-[8px] pt-[2px] text-[12px] text-ink-danger"
                  >
                    {tNav('signOutError')}
                  </p>
                ) : null}
              </>
            ) : (
              <div className="grid grid-cols-2 gap-[6px]">
                <IntentLink
                  href="/login"
                  role="menuitem"
                  data-slot="link"
                  data-testid="user-menu-sign-in"
                  onClick={handleLinkClick}
                  className="flex min-h-[36px] items-center justify-center rounded-[var(--rate-radius-btn)] bg-[var(--rate-brand)] px-[10px] py-[6px] text-[13px] font-semibold text-[var(--rate-brand-fg)] no-underline transition-opacity hover:opacity-90"
                >
                  {tNav('signIn')}
                </IntentLink>
                <IntentLink
                  href="/register"
                  role="menuitem"
                  data-slot="link"
                  data-testid="user-menu-register"
                  onClick={handleLinkClick}
                  className="flex min-h-[36px] items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[10px] py-[6px] text-[13px] font-semibold text-fg-primary no-underline transition-colors hover:bg-[var(--rate-bg-elevated)]"
                >
                  {tNav('register')}
                </IntentLink>
              </div>
            )}
          </div>

          <div
            role="separator"
            className="my-[8px] border-t-[1px] border-solid border-[var(--rate-border-subtle)]"
          />

          <IntentLink
            href="/watchlist"
            role="menuitem"
            data-slot="link"
            data-testid="user-menu-watchlist"
            onClick={handleLinkClick}
            className="flex min-h-[36px] w-full items-center gap-[8px] rounded-[8px] px-[8px] py-[6px] text-[13px] font-semibold text-fg-primary no-underline transition-colors hover:bg-[var(--rate-bg-elevated)] hover:text-ink-primary focus-visible:bg-[var(--rate-bg-elevated)]"
          >
            <SpriteIcon
              name="bellFill"
              aria-hidden="true"
              className="shrink-0 text-ink-primary"
            />
            <span>{tNav('priceWatchCta')}</span>
          </IntentLink>

          <div
            role="separator"
            className="my-[8px] border-t-[1px] border-solid border-[var(--rate-border-subtle)]"
          />

          <div
            role="group"
            aria-labelledby={themeGroupId}
            data-testid="user-menu-theme-toggle"
          >
            <div
              id={themeGroupId}
              className="px-[8px] pb-[4px] text-[12px] font-semibold text-fg-muted"
            >
              {tNav('themeLabel')}
            </div>
            <div className="flex flex-col gap-[2px]">
              {THEME_OPTIONS.map(({ choice: option, labelKey, iconName }) => {
                const isSelected = themeChoice === option;
                return (
                  <button
                    key={option}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    data-testid={`user-menu-theme-${option}`}
                    data-theme-choice={option}
                    onClick={() => handleThemeSelect(option)}
                    className={cn(
                      'flex min-h-[34px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 px-[8px] py-[5px] text-left text-[13px] transition-colors',
                      isSelected
                        ? 'bg-[var(--rate-bg-elevated)] font-bold text-ink-primary'
                        : 'bg-transparent font-medium text-fg-primary hover:bg-[var(--rate-bg-elevated)]'
                    )}
                  >
                    <span className="inline-flex items-center gap-[8px]">
                      <SpriteIcon
                        name={iconName}
                        aria-hidden="true"
                        className="shrink-0"
                      />
                      <span>{tNav(labelKey)}</span>
                    </span>
                    {isSelected ? (
                      <SpriteIcon
                        name="checkLg"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            role="separator"
            className="my-[8px] border-t-[1px] border-solid border-[var(--rate-border-subtle)]"
          />

          <div role="group" aria-labelledby={localeGroupId}>
            <div
              id={localeGroupId}
              className="px-[8px] pb-[4px] text-[12px] font-semibold text-fg-muted"
            >
              {tNav('languageLabel')}
            </div>
            <div className="grid grid-cols-2 gap-[4px]">
              {routing.locales.map((loc) => {
                const entry = Object.hasOwn(LOCALE_LABELS, loc)
                  ? LOCALE_LABELS[loc]!
                  : { short: loc.toUpperCase(), label: loc.toUpperCase() };
                const isSelected = loc === currentLocale;
                return (
                  <button
                    key={loc}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    data-testid={`user-menu-locale-${loc}`}
                    onClick={() => handleLocaleSelect(loc)}
                    className={cn(
                      'flex min-h-[34px] cursor-pointer items-center justify-center gap-[6px] rounded-[8px] border-[1px] border-solid px-[8px] py-[5px] text-[13px] transition-colors',
                      isSelected
                        ? 'border-[var(--rate-crimson-text)] bg-[var(--rate-brand-bg)] font-bold text-ink-primary'
                        : 'border-border-subtle bg-transparent font-medium text-fg-primary hover:bg-[var(--rate-bg-elevated)]'
                    )}
                  >
                    <span>{entry.short}</span>
                    {isSelected ? (
                      <SpriteIcon
                        name="checkLg"
                        aria-hidden="true"
                        className="shrink-0 text-[12px]"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface NavbarMobileAuthProps {
  readonly onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Compact auth controls rendered inside the phone off-canvas drawer, sharing
 * the same ref-counted Supabase session store as the desktop User Menu.
 */
export function NavbarMobileAuth({ onNavigate }: NavbarMobileAuthProps) {
  const tNav = useTranslations('rate.nav');
  const router = useRouter();
  const user = useNavbarAuthUser();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const signingOutRef = useRef(false);

  const handleSignOut = () =>
    void runGuardedSignOut(signingOutRef, {
      setSigningOut,
      setSignOutError,
      onSuccess: () => {
        router.refresh();
      },
    });

  if (user) {
    return (
      <div className="flex w-full min-w-0 flex-col gap-[4px]">
        <div className="flex w-full min-w-0 items-center justify-between gap-[8px] rounded-[8px] bg-[var(--rate-bg-elevated)] px-[10px] py-[8px]">
          <div className="flex min-w-0 items-center gap-[8px]">
            <span
              aria-hidden="true"
              className="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full bg-[var(--rate-brand-bg)] text-[13px] font-bold text-ink-primary"
            >
              {user.initial}
            </span>
            <span className="truncate text-[13px] font-semibold text-fg-primary">
              {user.label}
            </span>
          </div>
          <button
            type="button"
            data-testid="mobile-auth-sign-out"
            aria-disabled={signingOut}
            onClick={handleSignOut}
            className="inline-flex min-h-[36px] shrink-0 cursor-pointer items-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[10px] text-[13px] font-semibold text-ink-danger aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {tNav('signOut')}
          </button>
        </div>
        {signOutError ? (
          <p
            role="alert"
            data-testid="mobile-auth-sign-out-error"
            className="m-[0px] px-[4px] text-[12px] text-ink-danger"
          >
            {tNav('signOutError')}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="grid w-full grid-cols-2 gap-[8px]">
      <IntentLink
        href="/login"
        data-slot="link"
        data-testid="mobile-auth-sign-in"
        onClick={onNavigate}
        className="flex min-h-[44px] items-center justify-center rounded-[var(--rate-radius-btn)] bg-[var(--rate-brand)] px-[12px] text-[13px] font-semibold text-[var(--rate-brand-fg)] no-underline"
      >
        {tNav('signIn')}
      </IntentLink>
      <IntentLink
        href="/register"
        data-slot="link"
        data-testid="mobile-auth-register"
        onClick={onNavigate}
        className="flex min-h-[44px] items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[12px] text-[13px] font-semibold text-fg-primary no-underline"
      >
        {tNav('register')}
      </IntentLink>
    </div>
  );
}

export interface NavbarMobileLocaleProps {
  readonly className?: string;
}

/**
 * Inline 2-button language switcher for the phone off-canvas drawer, reusing
 * LocaleSwitcher's sanitization and cookie logic. Avoids popup clipping on
 * 320px/375px left-aligned drawer rows and registers zero document listeners.
 */
export function NavbarMobileLocale({ className }: NavbarMobileLocaleProps) {
  const tNav = useTranslations('rate.nav');
  const contextLocale = useLocale();
  const currentLocale = sanitizeSwitcherLocale(contextLocale, 'vi');
  const pathname = usePathname();
  const router = useRouter();
  const [, startTransition] = useTransition();

  const handleSelect = (nextLocale: string) => {
    applyNavbarLocaleSwitch({
      nextLocale,
      currentLocale,
      pathname,
      router,
      schedule: startTransition,
    });
  };

  return (
    <div
      role="group"
      aria-label={tNav('selectLanguageAria')}
      data-testid="mobile-locale-switcher"
      className={cn('grid w-full grid-cols-2 gap-[6px]', className)}
    >
      {routing.locales.map((loc) => {
        const entry = Object.hasOwn(LOCALE_LABELS, loc)
          ? LOCALE_LABELS[loc]!
          : { short: loc.toUpperCase(), label: loc.toUpperCase() };
        const isSelected = loc === currentLocale;
        return (
          <button
            key={loc}
            type="button"
            aria-pressed={isSelected}
            data-testid={`mobile-locale-${loc}`}
            onClick={() => handleSelect(loc)}
            className={cn(
              'inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid px-[10px] py-[6px] text-[13px] transition-colors',
              isSelected
                ? 'border-[var(--rate-crimson-text)] bg-[var(--rate-brand-bg)] font-bold text-ink-primary'
                : 'border-border-strong bg-surface font-medium text-fg-primary hover:bg-[var(--rate-bg-elevated)]'
            )}
          >
            <span>{entry.label}</span>
            {isSelected ? (
              <SpriteIcon
                name="checkLg"
                aria-hidden="true"
                className="shrink-0 text-[12px]"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export default NavbarUserMenu;
