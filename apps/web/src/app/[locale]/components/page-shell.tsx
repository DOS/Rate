import { getLocale, getTranslations } from 'next-intl/server';
import NavbarDarkDynamic from './navbar/NavbarDarkDynamic';
import FooterTop from './footer-top';
import FooterDynamic from './footer/FooterDynamic';
import BackToTop from './back-to-top';
import CompareTraySkipLink from '@/components/compare/CompareTraySkipLink';
import LazyAssistantHost from '@/components/assistant/LazyAssistantHost';
import CommandPaletteHost from '@/components/command/CommandPaletteHost';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  sanitizeInlineText,
} from '@/lib/client-guards';

/** The id the skip link targets; E2E specs select the landmark by it. */
export const MAIN_CONTENT_ID = 'main-content';

const DEFAULT_PAGE_SHELL_LOCALE = 'vi';
const DEFAULT_SKIP_TO_CONTENT_LABEL = 'Skip to main content';
const DEFAULT_COMPARE_TRAY_JUMP_LABEL = 'Jump to compare tray';
const LOCALE_CODE_RE = /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i;
const SAFE_CLASS_TOKEN_RE = /^[a-zA-Z0-9_:/!.,%#()@[\]-]+$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CLASS_TOKENS = 64;
const MAX_CLASS_TOKEN_LENGTH = 128;
const MAX_CATEGORY_SLUGS = 128;

export function sanitizePageShellLocale(raw: unknown): string | undefined {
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

export function sanitizeSkipLinkLabel(raw: unknown, fallback: string): string {
  const cleaned = sanitizeInlineText(raw, 120, true);
  if (cleaned.length > 0) return cleaned;
  return sanitizeInlineText(fallback, 120, true);
}

export function sanitizeMainClassName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeInlineText(raw, 1024, true);
  if (cleaned.length === 0) return undefined;
  const rawTokens = cleaned.split(' ');
  const safeTokens: string[] = [];
  for (const token of rawTokens) {
    if (safeTokens.length >= MAX_CLASS_TOKENS) break;
    if (
      token.length === 0 ||
      token.length > MAX_CLASS_TOKEN_LENGTH ||
      UNSAFE_OBJECT_KEYS.has(token.toLowerCase()) ||
      !SAFE_CLASS_TOKEN_RE.test(token)
    ) {
      continue;
    }
    safeTokens.push(token);
  }
  return safeTokens.length > 0 ? safeTokens.join(' ') : undefined;
}

export function sanitizePageShellCategorySlugs(raw: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  forEachOwnArrayEntry(raw, MAX_CATEGORY_SLUGS, (entry) => {
    const slug = sanitizeInlineText(entry, 64, false);
    if (
      slug.length === 0 ||
      UNSAFE_OBJECT_KEYS.has(slug.toLowerCase()) ||
      !SAFE_SLUG_RE.test(slug) ||
      seen.has(slug)
    ) {
      return;
    }
    seen.add(slug);
    out.push(slug);
  });
  return out;
}

async function resolveSafePageShellLocale(
  localeProp: unknown
): Promise<string> {
  const fromProp = sanitizePageShellLocale(localeProp);
  if (fromProp) return fromProp;
  try {
    const fromRequest = sanitizePageShellLocale(await getLocale());
    if (fromRequest) return fromRequest;
  } catch {
    // Fallback to default locale when request context is unavailable.
  }
  return DEFAULT_PAGE_SHELL_LOCALE;
}

async function getSafePageShellTranslator(
  locale: string,
  namespace: string,
  fallbacks: Readonly<Record<string, string>>
): Promise<(key: string) => string> {
  let rawT: ((key: string) => string) | null = null;
  try {
    const t = await getTranslations({ locale, namespace });
    rawT = (key) => t(key as never) as unknown as string;
  } catch {
    rawT = null;
  }
  return (key: string) => {
    const fallback = fallbacks[key] ?? key;
    if (!rawT) return sanitizeSkipLinkLabel(fallback, fallback);
    try {
      return sanitizeSkipLinkLabel(rawT(key), fallback);
    } catch {
      return sanitizeSkipLinkLabel(fallback, fallback);
    }
  };
}

/**
 * The frame every page shares: skip link, navbar, the page's own content in
 * the one <main> landmark, then the footer CTA and footer (DOS/Rate#764).
 * Pages pass their content as children, so none of them renders its own
 * <main>.
 */
export default async function PageShell({
  children,
  // Without a locale the request locale is used, as in FooterTop.
  locale,
  footerTop = true,
  mainClassName,
  populatedCategorySlugs = [],
}: {
  readonly children: React.ReactNode;
  readonly locale?: string;
  /** The footer call-to-action band above the footer. */
  readonly footerTop?: boolean;
  readonly mainClassName?: string;
  readonly populatedCategorySlugs?: readonly string[];
}) {
  const explicitLocale = sanitizePageShellLocale(locale);
  const resolvedLocale = await resolveSafePageShellLocale(explicitLocale);
  const [tNav, tCompare] = await Promise.all([
    getSafePageShellTranslator(resolvedLocale, 'rate.nav', {
      skipToContent: DEFAULT_SKIP_TO_CONTENT_LABEL,
    }),
    getSafePageShellTranslator(resolvedLocale, 'compare', {
      trayJump: DEFAULT_COMPARE_TRAY_JUMP_LABEL,
    }),
  ]);
  const safeMainClassName = sanitizeMainClassName(mainClassName);
  const safeCategorySlugs = sanitizePageShellCategorySlugs(
    populatedCategorySlugs
  );
  const showFooterTop = typeof footerTop === 'boolean' ? footerTop : true;

  return (
    <>
      <div className="min-w-0 [padding-right:var(--rate-assistant-width,0px)] motion-safe:transition-[padding-right] motion-safe:duration-200">
        {/* First focusable element on the page; hidden until it has focus. */}
        <a
          href={`#${MAIN_CONTENT_ID}`}
          className="rate-skip-link sr-only focus:not-sr-only focus:fixed! focus:top-[12px] focus:left-[12px] focus:z-[1000000] focus:rounded-[var(--rate-radius-btn)] focus:bg-[var(--rate-bg-dark)] focus:px-[16px] focus:py-[10px] focus:font-semibold focus:text-white focus:no-underline"
        >
          {tNav('skipToContent')}
        </a>
        <CompareTraySkipLink label={tCompare('trayJump')} />
        <NavbarDarkDynamic
          links={[]}
          populatedCategorySlugs={safeCategorySlugs}
        />
        {/* tabIndex -1: following the skip link moves focus here, so the next
        Tab continues inside the content instead of in the navbar. */}
        <main id={MAIN_CONTENT_ID} tabIndex={-1} className={safeMainClassName}>
          {children}
        </main>
        {showFooterTop ? <FooterTop locale={explicitLocale} /> : null}
        <FooterDynamic
          sections={[]}
          links={[]}
          locale={explicitLocale}
          populatedCategorySlugs={safeCategorySlugs}
        />
        <BackToTop />
      </div>
      <CommandPaletteHost />
      <LazyAssistantHost />
    </>
  );
}
