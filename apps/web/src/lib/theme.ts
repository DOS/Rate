/**
 * Light and dark theme (DOS/Rate#1435). `data-bs-theme` on <html> is always
 * `light` or `dark` once THEME_INIT_SCRIPT has run, before the first paint:
 * the visitor's stored choice, else their `prefers-color-scheme`. The CSS
 * keys off that attribute only (Bootstrap's color modes do the same). The
 * server never reads the choice, so every page keeps one cacheable HTML
 * (ISR). Without JavaScript the page stays light.
 */
export type ThemeChoice = 'light' | 'dark' | 'system';
export type Theme = Exclude<ThemeChoice, 'system'>;

export const THEME_STORAGE_KEY = 'rate-theme';
export const THEME_ATTRIBUTE = 'data-bs-theme';

/** Canvas hexes matching --rate-bg-canvas in _custom.scss and _theme.scss. */
export const THEME_COLOR_LIGHT = '#f8fafc';
export const THEME_COLOR_DARK = '#0b0d11';

/** Browser chrome theme-color descriptors for Next.js viewport metadata. */
export const THEME_VIEWPORT_COLORS: ReadonlyArray<{
  readonly media: string;
  readonly color: string;
}> = [
  { media: '(prefers-color-scheme: light)', color: THEME_COLOR_LIGHT },
  { media: '(prefers-color-scheme: dark)', color: THEME_COLOR_DARK },
];

const DARK_QUERY = '(prefers-color-scheme: dark)';
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function noop(): void {}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  Object.defineProperty(target, key, descriptor);
}

function normalizeThemeChoice(choice: unknown): ThemeChoice {
  if (typeof choice !== 'string' || UNSAFE_KEYS.has(choice)) return 'system';
  return choice === 'light' || choice === 'dark' ? choice : 'system';
}

function safeMatchMediaDark(): MediaQueryList | null {
  try {
    if (typeof window === 'undefined' || window === null) return null;
    const matchMedia = window.matchMedia;
    if (typeof matchMedia !== 'function') return null;
    const query: unknown = matchMedia.call(window, DARK_QUERY);
    if (query === null || typeof query !== 'object') return null;
    return query as MediaQueryList;
  } catch {
    return null;
  }
}

function prefersDarkTheme(): boolean {
  const query = safeMatchMediaDark();
  if (!query) return false;
  try {
    return query.matches === true;
  } catch {
    return false;
  }
}

function safeSetThemeAttribute(theme: Theme): void {
  try {
    if (typeof document === 'undefined' || document === null) return;
    const root = document.documentElement;
    if (
      root === null ||
      typeof root !== 'object' ||
      typeof root.setAttribute !== 'function'
    ) {
      return;
    }
    root.setAttribute(THEME_ATTRIBUTE, theme);
  } catch {
    // Ignore missing/detached DOM or throwing setters.
  }
}

/**
 * Inlined at the top of <head>, so it runs before the body paints. Its text
 * is fixed: the CSP allows it by hash (THEME_INIT_SCRIPT_HASH), not by nonce,
 * because cached pages have no nonce (DOS/Rate#1348). Any edit here must
 * update the hash; csp.test.ts checks the two match.
 */
export const THEME_INIT_SCRIPT =
  'var t;try{t=localStorage.getItem("rate-theme")}catch(e){}if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.setAttribute("data-bs-theme",t)';

/** `'sha256-…'` of THEME_INIT_SCRIPT, for script-src. */
export const THEME_INIT_SCRIPT_HASH =
  "'sha256-hiWmIwJT0Q1kyL2TLtP8vzFIgvesHvawVQyXALgij64='";

/** The stored choice; "system" when there is none or storage is blocked. */
export function readThemeChoice(): ThemeChoice {
  try {
    if (typeof window === 'undefined' || window === null) return 'system';
    const storage = window.localStorage;
    if (
      storage === null ||
      typeof storage !== 'object' ||
      typeof storage.getItem !== 'function'
    ) {
      return 'system';
    }
    const stored: unknown = storage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

/** The theme a choice resolves to now. */
export function resolveTheme(choice: ThemeChoice): Theme {
  if (choice === 'light' || choice === 'dark') return choice;
  return prefersDarkTheme() ? 'dark' : 'light';
}

/** Applies a choice now and keeps it for the next page load. */
export function applyThemeChoice(choice: ThemeChoice): void {
  const normalized = normalizeThemeChoice(choice);
  safeSetThemeAttribute(resolveTheme(normalized));
  try {
    if (typeof window !== 'undefined' && window !== null) {
      const storage = window.localStorage;
      if (storage !== null && typeof storage === 'object') {
        if (normalized === 'system') {
          if (typeof storage.removeItem === 'function') {
            storage.removeItem(THEME_STORAGE_KEY);
          }
        } else if (typeof storage.setItem === 'function') {
          storage.setItem(THEME_STORAGE_KEY, normalized);
        }
      }
    }
  } catch {
    // Storage blocked (private mode): the choice holds for this page only.
  }
  try {
    if (
      typeof window !== 'undefined' &&
      window !== null &&
      typeof window.dispatchEvent === 'function' &&
      typeof CustomEvent === 'function'
    ) {
      const init = Object.create(null) as CustomEventInit<ThemeChoice>;
      setOwnProperty(init, 'detail', normalized);
      window.dispatchEvent(
        new CustomEvent<ThemeChoice>(THEME_CHANGE_EVENT, init)
      );
    }
  } catch {
    // Ignore environments without CustomEvent or throwing dispatchEvent.
  }
}

/** Fired on window when a choice is made, so every toggle shows it. */
export const THEME_CHANGE_EVENT = 'rate-theme-change';

function handleSystemThemeChange(
  getChoice: () => ThemeChoice,
  query: MediaQueryList
): void {
  try {
    if (getChoice() === 'system') {
      safeSetThemeAttribute(query.matches === true ? 'dark' : 'light');
    }
  } catch {
    // Ignore throwing callbacks, revoked proxies, or detached DOM.
  }
}

function detachSystemThemeListener(
  query: MediaQueryList,
  onChange: () => void
): void {
  try {
    if (typeof query.removeEventListener === 'function') {
      query.removeEventListener('change', onChange);
    }
  } catch {
    // Ignore throwing removeEventListener or revoked proxies.
  }
}

/**
 * While the choice is "system", follows a change of the OS setting without
 * a reload. Returns the unsubscribe function.
 */
export function followSystemTheme(getChoice: () => ThemeChoice): () => void {
  if (typeof getChoice !== 'function') return noop;
  const query = safeMatchMediaDark();
  if (!query) return noop;
  const onChange = handleSystemThemeChange.bind(null, getChoice, query);
  try {
    if (typeof query.addEventListener !== 'function') return noop;
    query.addEventListener('change', onChange);
  } catch {
    return noop;
  }
  return detachSystemThemeListener.bind(null, query, onChange);
}
