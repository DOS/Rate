'use client';

import { useMemo } from 'react';
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useTimeZone,
} from 'next-intl';
import { isPlainRecord, setOwnProperty } from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Merges compare-only delta messages onto the parent provider's shared
 * messages without dropping inherited namespaces (`rate.nav`,
 * `rate.assistant`, `errors.global`, `compare.tray*`, `compare.quickToggle*`,
 * `watchlist.quickToggle*`, `deals.radarBadge*`, `starRating`) (DOS/Rate#4625).
 */
export function mergeCompareMessages(
  parent: unknown,
  delta: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isPlainRecord(parent)) {
    for (const [key, val] of Object.entries(parent)) {
      if (!UNSAFE_KEYS.has(key)) {
        setOwnProperty(out, key, val);
      }
    }
  }
  if (isPlainRecord(delta)) {
    for (const [key, val] of Object.entries(delta)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const existing = Object.hasOwn(out, key) ? out[key] : undefined;
      if (isPlainRecord(existing) && isPlainRecord(val)) {
        const mergedNs: Record<string, unknown> = {};
        for (const [subKey, subVal] of Object.entries(existing)) {
          if (!UNSAFE_KEYS.has(subKey)) {
            setOwnProperty(mergedNs, subKey, subVal);
          }
        }
        for (const [subKey, subVal] of Object.entries(val)) {
          if (!UNSAFE_KEYS.has(subKey)) {
            setOwnProperty(mergedNs, subKey, subVal);
          }
        }
        setOwnProperty(out, key, mergedNs);
      } else {
        setOwnProperty(out, key, val);
      }
    }
  }
  return out;
}

/**
 * Client-side delta message provider for `/compare` and `/compare/[versus]`.
 * Merges the route's compare-only message delta on top of `LocaleLayout`'s
 * root `NextIntlClientProvider` so RSC payloads never duplicate
 * `CLIENT_MESSAGE_SCOPES.shared` (DOS/Rate#4625).
 */
export default function CompareMessagesProvider({
  messages,
  children,
}: {
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}) {
  const parentMessages = useMessages();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const mergedMessages = useMemo(
    () => mergeCompareMessages(parentMessages, messages),
    [parentMessages, messages]
  );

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
