'use client';

import { useEffect } from 'react';
import type viMessages from '../../locales/vi.json';
import { env } from '@/env.mjs';
import { PAGE_META_CSP } from '@/lib/csp';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  THEME_ATTRIBUTE,
  THEME_COLOR_DARK,
  THEME_COLOR_LIGHT,
  THEME_INIT_SCRIPT,
  THEME_STORAGE_KEY,
  type Theme,
} from '@/lib/theme';

const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]+/gu;
const MAX_DIGEST_LENGTH = 128;
const MAX_MESSAGE_LENGTH = 500;

export const GLOBAL_ERROR_CATALOG: Record<
  SupportedRateLocale,
  typeof viMessages.errors.global
> = {
  vi: {
    title: 'Đã xảy ra lỗi không xác định',
    tryAgain: 'Thử lại',
    invalidContent: 'Không thể hiển thị nội dung này',
    somethingWentWrong: 'Đã xảy ra sự cố ngoài ý muốn',
    goHome: 'Về trang chủ Rate.vn',
  },
  en: {
    title: 'An unknown error occurred',
    tryAgain: 'Try again',
    invalidContent: 'This content could not be displayed',
    somethingWentWrong: 'Something went wrong',
    goHome: 'Rate.vn home',
  },
};

function stripLoneSurrogates(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i];
    }
  }
  return out;
}

export function sanitizeErrorText(
  value: unknown,
  maxLength = MAX_MESSAGE_LENGTH
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripLoneSurrogates(value)
    .replace(CONTROL_OR_FORMAT_RE, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxLength) return cleaned;
  const truncated = stripLoneSurrogates(cleaned.slice(0, maxLength)).trim();
  return truncated || undefined;
}

export function extractSafeErrorDigest(error: unknown): string | undefined {
  try {
    if (
      error === null ||
      (typeof error !== 'object' && typeof error !== 'function')
    ) {
      return undefined;
    }
    const rawDigest = (error as { digest?: unknown }).digest;
    return sanitizeErrorText(rawDigest, MAX_DIGEST_LENGTH);
  } catch {
    return undefined;
  }
}

export function extractSafeErrorMessage(error: unknown): string | undefined {
  try {
    if (typeof error === 'string') {
      return sanitizeErrorText(error, MAX_MESSAGE_LENGTH);
    }
    if (
      error === null ||
      (typeof error !== 'object' && typeof error !== 'function')
    ) {
      return undefined;
    }
    const rawMessage = (error as { message?: unknown }).message;
    return sanitizeErrorText(rawMessage, MAX_MESSAGE_LENGTH);
  } catch {
    return undefined;
  }
}

export function toSafeCaptureError(error: unknown): Error {
  const safeMessage =
    extractSafeErrorMessage(error) ?? 'Unknown application error';
  const safeDigest = extractSafeErrorDigest(error);

  try {
    if (error instanceof Error) {
      const rawName = error.name;
      const rawMessage = error.message;
      const rawStack = error.stack;
      const rawDigest = (error as { digest?: unknown }).digest;
      const nameClean =
        typeof rawName === 'string' && stripLoneSurrogates(rawName) === rawName;
      const messageClean =
        typeof rawMessage === 'string' &&
        stripLoneSurrogates(rawMessage) === rawMessage;
      const stackClean =
        rawStack === undefined ||
        (typeof rawStack === 'string' &&
          stripLoneSurrogates(rawStack) === rawStack);
      const digestClean =
        rawDigest === undefined ||
        (typeof rawDigest === 'string' &&
          stripLoneSurrogates(rawDigest) === rawDigest);
      if (nameClean && messageClean && stackClean && digestClean) {
        return error;
      }
    }
  } catch {
    // Fall through to build a plain Error when inspecting `error` throws.
  }

  const normalized = new Error(safeMessage) as Error & { digest?: string };
  if (safeDigest) {
    normalized.digest = safeDigest;
  }
  return normalized;
}

export function invokeSafeReset(reset: unknown): void {
  if (typeof reset !== 'function') return;
  try {
    (reset as () => void)();
  } catch {
    // Ignore errors thrown by the recovery callback.
  }
}

export function captureSafeGlobalError(
  error: unknown,
  captureFn: (err: Error) => void
): void {
  if (typeof captureFn !== 'function') return;
  const safeError = toSafeCaptureError(error);
  try {
    captureFn(safeError);
  } catch {
    // Ignore error reporting failures inside the global error boundary.
  }
}

function detectBrowserLocale(): SupportedRateLocale {
  try {
    if (typeof document !== 'undefined') {
      const match = document.cookie.match(/(?:^|;\s*)NEXT_LOCALE=(vi|en)\b/);
      if (match?.[1]) {
        return normalizeRateLocale(match[1]);
      }
    }
  } catch {
    // Ignore cookie access errors in restricted browser contexts.
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.language) {
      const lang = navigator.language.toLowerCase();
      if (lang.startsWith('en')) return 'en';
    }
  } catch {
    // Ignore navigator access errors in restricted browser contexts.
  }
  return 'vi';
}

const GLOBAL_ERROR_DARK_TOKENS = `
  --ge-bg-canvas: ${THEME_COLOR_DARK};
  --ge-bg-surface: #12161f;
  --ge-border-subtle: rgba(255, 255, 255, 0.08);
  --ge-fg-primary: #f8fafc;
  --ge-fg-secondary: #a3b0c2;
  --ge-badge-bg: rgba(216, 48, 48, 0.14);
  --ge-badge-fg: #ff6b6b;
  --ge-focus-ring: #ff6b6b;
`;

export const GLOBAL_ERROR_STYLES = `
:root {
  color-scheme: light dark;
  --ge-bg-canvas: ${THEME_COLOR_LIGHT};
  --ge-bg-surface: #ffffff;
  --ge-border-subtle: #e2e8f0;
  --ge-fg-primary: #0f172a;
  --ge-fg-secondary: #475569;
  --ge-badge-bg: #fff1f2;
  --ge-badge-fg: #b42828;
  --ge-btn-bg: #d83030;
  --ge-btn-bg-hover: #b42828;
  --ge-btn-fg: #ffffff;
  --ge-focus-ring: #d83030;
}
:root[data-bs-theme='light'] {
  color-scheme: light;
}
:root[data-bs-theme='dark'] {
  color-scheme: dark;
  ${GLOBAL_ERROR_DARK_TOKENS}
}
@media (prefers-color-scheme: dark) {
  :root:not([data-bs-theme='light']) {
    ${GLOBAL_ERROR_DARK_TOKENS}
  }
}
.ge-body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--ge-bg-canvas);
  color: var(--ge-fg-primary);
  font-family: system-ui, -apple-system, sans-serif;
  padding: 24px;
  box-sizing: border-box;
}
.ge-card {
  max-width: 520px;
  width: 100%;
  background-color: var(--ge-bg-surface);
  border: 1px solid var(--ge-border-subtle);
  border-radius: 16px;
  padding: 32px;
  text-align: center;
  box-sizing: border-box;
}
.ge-badge {
  display: inline-block;
  background-color: var(--ge-badge-bg);
  color: var(--ge-badge-fg);
  font-weight: 700;
  font-size: 0.8125rem;
  padding: 6px 12px;
  border-radius: 999px;
  margin-bottom: 16px;
}
.ge-title {
  font-size: 22px;
  margin: 0 0 12px;
  color: var(--ge-fg-primary);
}
.ge-desc {
  font-size: 14px;
  line-height: 1.6;
  color: var(--ge-fg-secondary);
  margin: 0 0 20px;
}
.ge-btn {
  background-color: var(--ge-btn-bg);
  color: var(--ge-btn-fg);
  border: none;
  border-radius: 8px;
  padding: 10px 24px;
  font-weight: 600;
  font-size: 14px;
  cursor: pointer;
}
.ge-btn:hover {
  background-color: var(--ge-btn-bg-hover);
}
.ge-btn:focus-visible {
  outline: 2px solid var(--ge-focus-ring);
  outline-offset: 2px;
}
`.trim();

export function readStoredGlobalErrorTheme(): Theme | null {
  try {
    if (typeof window === 'undefined' || window === null) return null;
    const storage = window.localStorage;
    if (
      storage === null ||
      typeof storage !== 'object' ||
      typeof storage.getItem !== 'function'
    ) {
      return null;
    }
    const stored: unknown = storage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : null;
  } catch {
    return null;
  }
}

export function syncGlobalErrorTheme(): void {
  try {
    if (typeof document === 'undefined' || document === null) return;
    const root = document.documentElement;
    if (root === null || typeof root !== 'object') return;
    const stored = readStoredGlobalErrorTheme();
    if (stored) {
      if (typeof root.setAttribute === 'function') {
        root.setAttribute(THEME_ATTRIBUTE, stored);
      }
    } else if (typeof root.removeAttribute === 'function') {
      root.removeAttribute(THEME_ATTRIBUTE);
    }
  } catch {
    // Ignore storage or DOM failures inside the global error boundary.
  }
}

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const locale = detectBrowserLocale();
  const copy = GLOBAL_ERROR_CATALOG[locale] ?? GLOBAL_ERROR_CATALOG.vi;
  const safeDigest = extractSafeErrorDigest(error);

  useEffect(() => {
    syncGlobalErrorTheme();
  }, []);

  useEffect(() => {
    if (!env.NEXT_PUBLIC_SENTRY_DSN) return;
    void import('@sentry/nextjs')
      .then((Sentry) => {
        captureSafeGlobalError(error, (safeError) => {
          Sentry.captureException(safeError);
        });
      })
      .catch(() => {
        // Ignore dynamic import failures in the global error boundary.
      });
  }, [error]);

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="Content-Security-Policy" content={PAGE_META_CSP} />
        <meta name="color-scheme" content="light dark" />
        {/* Sets data-bs-theme before first paint: stored choice, else prefers-color-scheme. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <meta
          name="theme-color"
          media="(prefers-color-scheme: light)"
          content={THEME_COLOR_LIGHT}
        />
        <meta
          name="theme-color"
          media="(prefers-color-scheme: dark)"
          content={THEME_COLOR_DARK}
        />
        <title>{`${copy.title} - Rate.vn`}</title>
        <style dangerouslySetInnerHTML={{ __html: GLOBAL_ERROR_STYLES }} />
      </head>
      <body className="ge-body">
        <div className="ge-card">
          <div className="ge-badge">RATE.VN</div>
          <h1 className="ge-title">{copy.somethingWentWrong}</h1>
          <p className="ge-desc">
            {copy.invalidContent}
            {safeDigest ? ` (${safeDigest})` : ''}
          </p>
          <button
            type="button"
            onClick={() => invokeSafeReset(reset)}
            className="ge-btn"
          >
            {copy.tryAgain}
          </button>
        </div>
      </body>
    </html>
  );
}
