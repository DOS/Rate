'use client';

import { useEffect } from 'react';
import type viMessages from '../../locales/vi.json';
import { env } from '@/env.mjs';
import { PAGE_META_CSP } from '@/lib/csp';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';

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
  cs: {
    title: 'Nastala neznámá chyba',
    tryAgain: 'Zkusit znovu',
    invalidContent: 'Tenhle obsah se nepodařilo načíst',
    somethingWentWrong: 'Něco se pokazilo',
    goHome: 'Domů na Rate.vn',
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
      const match = document.cookie.match(/(?:^|;\s*)NEXT_LOCALE=(vi|en|cs)\b/);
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
      if (lang.startsWith('cs')) return 'cs';
      if (lang.startsWith('en')) return 'en';
    }
  } catch {
    // Ignore navigator access errors in restricted browser contexts.
  }
  return 'vi';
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
    <html lang={locale}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="Content-Security-Policy" content={PAGE_META_CSP} />
        <meta name="color-scheme" content="dark" />
        <title>{`${copy.title} - Rate.vn`}</title>
      </head>
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: '#0f1113',
          color: '#f1f5f9',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          padding: '24px',
        }}
      >
        <div
          style={{
            maxWidth: '520px',
            width: '100%',
            backgroundColor: '#16191d',
            border: '1px solid #262b33',
            borderRadius: '16px',
            padding: '32px',
            textAlign: 'center',
          }}
        >
          <div
            style={{
              display: 'inline-block',
              backgroundColor: 'rgba(216, 48, 48, 0.15)',
              color: '#ff6b6b',
              fontWeight: 700,
              fontSize: '0.8125rem',
              padding: '6px 12px',
              borderRadius: '999px',
              marginBottom: '16px',
            }}
          >
            RATE.VN
          </div>
          <h1
            style={{ fontSize: '22px', margin: '0 0 12px', color: '#ffffff' }}
          >
            {copy.somethingWentWrong}
          </h1>
          <p
            style={{
              fontSize: '14px',
              lineHeight: 1.6,
              color: '#94a3b8',
              margin: '0 0 20px',
            }}
          >
            {copy.invalidContent}
            {safeDigest ? ` (${safeDigest})` : ''}
          </p>
          <button
            type="button"
            onClick={() => invokeSafeReset(reset)}
            style={{
              backgroundColor: '#d83030',
              color: '#ffffff',
              border: 'none',
              borderRadius: '999px',
              padding: '10px 24px',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
            }}
          >
            {copy.tryAgain}
          </button>
        </div>
      </body>
    </html>
  );
}
