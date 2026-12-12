'use client';

import { useMemo } from 'react';
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useTimeZone,
} from 'next-intl';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Merges homepage-only HeroSearchInspector translations on top of the shared
 * messages already provided by LocaleLayout so the homepage RSC payload does
 * not re-serialize `rate.nav`, `errors.global`, `compare.*`, `deals.*`,
 * `watchlist.*`, or `starRating` (DOS/Rate#3742).
 */
export default function HomeHeroMessagesProvider({
  messages,
  children,
}: {
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}) {
  const parentMessages = useMessages();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const mergedMessages = useMemo(() => {
    const out: Record<string, unknown> = {};
    if (isPlainRecord(parentMessages)) {
      for (const [key, val] of Object.entries(parentMessages)) {
        if (!UNSAFE_KEYS.has(key)) out[key] = val;
      }
    }
    if (isPlainRecord(messages)) {
      for (const [key, val] of Object.entries(messages)) {
        if (UNSAFE_KEYS.has(key)) continue;
        const existing = out[key];
        if (isPlainRecord(existing) && isPlainRecord(val)) {
          const mergedNs: Record<string, unknown> = { ...existing };
          for (const [subKey, subVal] of Object.entries(val)) {
            if (!UNSAFE_KEYS.has(subKey)) mergedNs[subKey] = subVal;
          }
          out[key] = mergedNs;
        } else {
          out[key] = val;
        }
      }
    }
    return out;
  }, [parentMessages, messages]);

  return (
    <NextIntlClientProvider
      locale={locale}
      timeZone={timeZone}
      messages={mergedMessages}
    >
      {children}
    </NextIntlClientProvider>
  );
}
