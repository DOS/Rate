'use client';

import React, {
  useState,
  useRef,
  useEffect,
  useId,
  useTransition,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';

import { AppLocale } from '@/types/general';
import { Button } from '@/components/ui/button';
import { routing, usePathname, useRouter } from '@/lib/navigation';
import { cn } from '@/lib/utils';

const FlagVN = () => (
  <svg
    width="18"
    height="12"
    viewBox="0 0 3 2"
    aria-hidden="true"
    focusable="false"
    style={{
      borderRadius: '2px',
      display: 'inline-block',
      flexShrink: 0,
      boxShadow: '0 0 1px rgba(0,0,0,0.3)',
    }}
  >
    <rect width="3" height="2" fill="#da251d" />
    <polygon
      points="1.5,0.4 1.635,0.815 2.07,0.815 1.718,1.071 1.853,1.485 1.5,1.229 1.147,1.485 1.282,1.071 0.93,0.815 1.365,0.815"
      fill="#ffff00"
    />
  </svg>
);

// The switcher renders twice (phone and desktop), so the clip ids must be
// unique per instance: fixed ids were duplicated on every page and one copy's
// url(#...) resolved into the other (DOS/Rate#1079).
const FlagEN = () => {
  const clipId = useId();
  return (
    <svg
      width="18"
      height="12"
      viewBox="0 0 60 30"
      aria-hidden="true"
      focusable="false"
      style={{
        borderRadius: '2px',
        display: 'inline-block',
        flexShrink: 0,
        boxShadow: '0 0 1px rgba(0,0,0,0.3)',
      }}
    >
      <clipPath id={`${clipId}s`}>
        <path d="M0,0 v30 h60 v-30 z" />
      </clipPath>
      <clipPath id={`${clipId}t`}>
        <path d="M30,15 h30 v15 z v15 h-30 z h-30 v-15 z v-15 h30 z" />
      </clipPath>
      <g clipPath={`url(#${clipId}s)`}>
        <path d="M0,0 v30 h60 v-30 z" fill="#012169" />
        <path d="M0,0 L60,30 M60,0 L0,30" stroke="#fff" strokeWidth="6" />
        <path
          d="M0,0 L60,30 M60,0 L0,30"
          clipPath={`url(#${clipId}t)`}
          stroke="#C8102E"
          strokeWidth="4"
        />
        <path d="M30,0 v30 M0,15 h60" stroke="#fff" strokeWidth="10" />
        <path d="M30,0 v30 M0,15 h60" stroke="#C8102E" strokeWidth="6" />
      </g>
    </svg>
  );
};

interface LocaleConfig {
  label: string;
  flag: React.ReactNode;
  short: string;
}

const localeConfig: Record<string, LocaleConfig> = {
  vi: { label: 'Tiếng Việt', flag: <FlagVN />, short: 'VI' },
  en: { label: 'English', flag: <FlagEN />, short: 'EN' },
};

interface LocaleSwitcherProps {
  locale?: AppLocale;
  className?: string;
  isDarkHeader?: boolean;
  compact?: boolean;
}

const SUPPORTED_SWITCHER_LOCALES = new Set<string>(routing.locales);
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;

const stripUnsafeText = (value: unknown): string =>
  typeof value === 'string' ? value.replace(UNSAFE_TEXT_RE, '') : '';

export function sanitizeSwitcherLocale(
  value: unknown,
  fallback: AppLocale = 'vi'
): AppLocale {
  const safeFallback: AppLocale =
    typeof fallback === 'string' && SUPPORTED_SWITCHER_LOCALES.has(fallback)
      ? fallback
      : 'vi';
  const cleaned = stripUnsafeText(value).trim().toLowerCase();
  return SUPPORTED_SWITCHER_LOCALES.has(cleaned)
    ? (cleaned as AppLocale)
    : safeFallback;
}

const LOCALE_PREFIX_RE = /^(?:\/(?:vi|en|cs))+(?=\/|$)/i;

export function sanitizeSwitcherPathname(rawPathname: unknown): string {
  const cleaned = stripUnsafeText(rawPathname).trim().slice(0, 1024);
  if (
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.includes('\\')
  ) {
    return '/';
  }
  const pathOnly = (cleaned.split(/[?#]/, 1)[0] || '/').replace(
    LOCALE_PREFIX_RE,
    ''
  );
  // Collapse leading slashes after stripping a locale segment so "/en//host"
  // never becomes a protocol-relative path (matches proxy.ts).
  return `/${pathOnly.replace(/^\/+/, '')}`;
}

export function sanitizeSwitcherQueryString(rawSearch: unknown): string {
  const cleaned = stripUnsafeText(rawSearch)
    .trim()
    .replace(/^\?+/, '')
    .slice(0, 1024);
  if (!cleaned) return '';
  try {
    return new URLSearchParams(cleaned).toString();
  } catch {
    return '';
  }
}

export function getSwitcherShortCode(locale: string): string {
  const safe = sanitizeSwitcherLocale(locale, 'vi');
  return Object.hasOwn(localeConfig, safe)
    ? localeConfig[safe]!.short
    : safe.toUpperCase();
}

// Keep visible button text (e.g. "VI", "EN") inside aria-label without
// parentheses: axe-core 4.14 strips (...) in label-content-name-mismatch
// (WCAG 2.5.3 Label in Name, DOS/Rate#1651).
export function formatSwitcherAriaLabel(
  selectLanguageLabel: string,
  shortCode: string
): string {
  const base = stripUnsafeText(selectLanguageLabel).trim();
  const code = stripUnsafeText(shortCode).trim();
  if (!code) return base;
  if (!base) return code;
  return `${base}: ${code}`;
}

const optionButtons = (menu: HTMLElement | null) =>
  Array.from(menu?.querySelectorAll<HTMLButtonElement>('button') ?? []);

const focusOption = (menu: HTMLElement | null, index: number) => {
  const buttons = optionButtons(menu);
  if (buttons.length === 0) return;
  buttons[(index + buttons.length) % buttons.length]?.focus();
};

export function attachLocaleSwitcherOutsideClick(
  isOpen: boolean,
  getContainer: () => Node | null,
  onOutsideClick: () => void
): () => void {
  if (
    !isOpen ||
    typeof document === 'undefined' ||
    document === null ||
    typeof getContainer !== 'function' ||
    typeof onOutsideClick !== 'function'
  ) {
    return () => {};
  }
  const targetDocument = document;
  const handleClickOutside = (event: MouseEvent) => {
    const container = getContainer();
    if (container && !container.contains(event.target as Node)) {
      onOutsideClick();
    }
  };
  try {
    targetDocument.addEventListener('mousedown', handleClickOutside);
  } catch {
    return () => {};
  }
  return () => {
    try {
      targetDocument.removeEventListener('mousedown', handleClickOutside);
    } catch {
      // Ignore cleanup errors in restricted browser contexts.
    }
  };
}

export function LocaleSwitcher({
  locale: propLocale,
  className,
  isDarkHeader = false,
  compact = false,
}: LocaleSwitcherProps) {
  const contextLocale = useLocale();
  const tNav = useTranslations('rate.nav');
  const currentLocale = sanitizeSwitcherLocale(
    propLocale || contextLocale,
    sanitizeSwitcherLocale(contextLocale, 'vi')
  );
  const [isOpen, setIsOpen] = useState(false);
  const [, startTransition] = useTransition();
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const menuId = useId();

  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (!isOpen) return;
    return attachLocaleSwitcherOutsideClick(
      isOpen,
      () => dropdownRef.current,
      () => setIsOpen(false)
    );
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const buttons = optionButtons(menuRef.current);
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0) return;
      const moves: Record<string, number> = {
        ArrowDown: at + 1,
        ArrowUp: at - 1,
        Home: 0,
        End: buttons.length - 1,
      };
      if (Object.hasOwn(moves, event.key)) {
        event.preventDefault();
        focusOption(menuRef.current, moves[event.key]!);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  const handleTriggerKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>
  ) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIsOpen(true);
      const toLast = event.key === 'ArrowUp';
      requestAnimationFrame(() =>
        focusOption(menuRef.current, toLast ? -1 : 0)
      );
    }
  };

  const handleSelect = (nextLocale: string) => {
    setIsOpen(false);
    const safeNextLocale = sanitizeSwitcherLocale(nextLocale, currentLocale);
    if (safeNextLocale === currentLocale) return;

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

    // Read at click time: useSearchParams would make the switcher
    // client-only on cached pages, so it popped in after hydration and
    // shifted the navbar (DOS/Rate#515).
    let rawSearch = '';
    try {
      rawSearch = typeof window !== 'undefined' ? window.location.search : '';
    } catch {
      rawSearch = '';
    }
    const safePath = sanitizeSwitcherPathname(pathname);
    const queryParams = sanitizeSwitcherQueryString(rawSearch);
    const targetHref =
      queryParams.length > 0 ? `${safePath}?${queryParams}` : safePath;
    startTransition(() => {
      // Omit `{ locale }` after writing NEXT_LOCALE: next-intl's useRouter
      // sets forcePrefix=true whenever options.locale is passed, overriding
      // localePrefix: 'never' and bouncing through /vi/* or /en/* (308).
      if (cookieWriteFailed) {
        router.replace(targetHref, { locale: safeNextLocale });
      } else {
        router.replace(targetHref);
      }
      router.refresh();
    });
  };

  const active = Object.hasOwn(localeConfig, currentLocale)
    ? localeConfig[currentLocale]!
    : {
        label: currentLocale.toUpperCase(),
        flag: '🌐',
        short: currentLocale.toUpperCase(),
      };

  return (
    <div
      className={cn('relative inline-flex items-center', className)}
      ref={dropdownRef}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !dropdownRef.current?.contains(next)) {
          setIsOpen(false);
        }
      }}
    >
      <Button
        ref={triggerRef}
        type="button"
        variant={isDarkHeader ? 'ghost' : 'outline'}
        size="sm"
        onClick={() => setIsOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          // Compact switcher sits in the phone header, which must fit 320px
          // (DOS/Rate#809, #1082) with the widest label ("EN").
          compact
            ? 'h-9 gap-1 px-[6px]'
            : 'h-9 gap-[4px] px-[8px] min-[1400px]:gap-[6px] min-[1400px]:px-[10px]',
          'text-[13px] leading-none font-semibold',
          isDarkHeader &&
            'border-[color:rgba(255,255,255,0.25)] bg-[rgba(255,255,255,0.12)] text-[#ffffff] hover:bg-[rgba(255,255,255,0.2)] hover:text-[#ffffff]'
        )}
        aria-expanded={isOpen}
        aria-controls={menuId}
        aria-label={formatSwitcherAriaLabel(
          tNav('selectLanguageAria'),
          active.short
        )}
      >
        <span className="inline-flex items-center" aria-hidden="true">
          {active.flag}
        </span>
        <span className="tracking-[0.03em]">{active.short}</span>
        <SpriteIcon
          name="chevronDown"
          aria-hidden="true"
          className={cn(
            'text-[12px] opacity-80 transition-transform duration-150',
            isOpen && 'rotate-180'
          )}
        />
      </Button>

      {isOpen && (
        <ul
          ref={menuRef}
          id={menuId}
          className="absolute top-[calc(100%+6px)] right-0 left-auto z-[99999] m-[0px]! flex! min-w-[155px] list-none flex-col! gap-0.5 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]! text-fg-primary shadow-[0_10px_25px_rgba(15,23,42,0.18)]"
        >
          {routing.locales.map((loc) => {
            const item = Object.hasOwn(localeConfig, loc)
              ? localeConfig[loc]!
              : {
                  label: loc.toUpperCase(),
                  flag: '🌐',
                  short: loc.toUpperCase(),
                };
            const isSelected = loc === currentLocale;
            return (
              <li key={loc} className="block! w-full">
                <button
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => handleSelect(loc)}
                  className={cn(
                    'flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[6px] border-0 px-2.5 py-2 text-left text-[13px] transition-colors sm:min-h-[36px]',
                    isSelected
                      ? 'bg-elevated font-bold text-ink-primary'
                      : 'bg-[transparent] font-normal text-fg-primary hover:bg-elevated'
                  )}
                >
                  <span className="inline-flex items-center gap-2">
                    <span
                      className="inline-flex items-center"
                      aria-hidden="true"
                    >
                      {item.flag}
                    </span>
                    <span>{item.label}</span>
                  </span>
                  {isSelected && (
                    <span
                      className="font-bold text-ink-primary"
                      aria-hidden="true"
                    >
                      ✓
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export default LocaleSwitcher;
