import { cookies } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';

import { routing } from './navigation';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const SUPPORTED_LOCALE_SET: ReadonlySet<string> = new Set(['vi', 'en', 'cs']);
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_LOCALE_RAW_LEN = 32;

function isSupportedLocale(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (
    value.length === 0 ||
    value.length > MAX_LOCALE_RAW_LEN ||
    UNSAFE_KEYS.has(value) ||
    CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value)
  ) {
    return false;
  }
  return SUPPORTED_LOCALE_SET.has(value);
}

export default getRequestConfig(async (params) => {
  // Resolved by next-intl middleware from NEXT_LOCALE cookie (localePrefix: "never")
  let rawLocale: unknown;
  try {
    if (params !== null && typeof params === 'object') {
      rawLocale = await (params as { requestLocale?: Promise<unknown> })
        .requestLocale;
    }
  } catch {
    rawLocale = undefined;
  }

  let locale: string | undefined =
    typeof rawLocale === 'string' && rawLocale.length > 0
      ? rawLocale
      : undefined;

  // Only a request without a [locale] segment falls back to the cookie. A
  // segment that is not a locale (e.g. "/foo.png", which the proxy skips) is
  // a 404 on a static route, and reading cookies there turned it into a 500
  // (DOS/Rate#732).
  if (!locale) {
    try {
      const cookieStore = await cookies();
      const cookieLocale = cookieStore.get('NEXT_LOCALE')?.value;
      if (isSupportedLocale(cookieLocale)) {
        locale = cookieLocale;
      }
    } catch {
      // Static generation fallback
    }
  }

  // Ensure that a valid locale is used
  if (!isSupportedLocale(locale)) {
    locale = routing.defaultLocale;
  }

  const messagesModule =
    locale === 'en'
      ? await import('../../locales/en.json')
      : locale === 'cs'
        ? await import('../../locales/cs.json')
        : await import('../../locales/vi.json');

  return {
    locale,
    messages: messagesModule.default,
    timeZone: 'Asia/Ho_Chi_Minh',
  };
});
