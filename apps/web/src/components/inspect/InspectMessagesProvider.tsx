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

const MAX_MERGE_DEPTH = 16;

function safeOwnEntries(
  obj: Record<string, unknown>
): Array<[string, unknown]> {
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return [];
  }
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (Object.hasOwn(obj, key)) {
        entries.push([key, obj[key]]);
      }
    } catch {
      continue;
    }
  }
  return entries;
}

/**
 * Deep-merges `/inspect` delta messages onto the parent provider's shared
 * messages without dropping inherited namespaces (`rate.nav`, `rate.assistant`,
 * `errors.global`, `compare.*`, `deals.radarBadge*`, `watchlist.quickToggle*`,
 * `starRating`) (DOS/Rate#4626).
 */
export function mergeInspectMessages(
  parent: unknown,
  delta: unknown,
  depth = 0,
  seen: Set<object> = new Set()
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isPlainRecord(parent)) {
    for (const [key, val] of safeOwnEntries(parent)) {
      setOwnProperty(out, key, val);
    }
  }
  if (!isPlainRecord(delta) || depth >= MAX_MERGE_DEPTH || seen.has(delta)) {
    return out;
  }
  seen.add(delta);
  try {
    for (const [key, val] of safeOwnEntries(delta)) {
      const existing = Object.hasOwn(out, key) ? out[key] : undefined;
      if (isPlainRecord(val)) {
        if (seen.has(val) || depth + 1 >= MAX_MERGE_DEPTH) continue;
        setOwnProperty(
          out,
          key,
          mergeInspectMessages(
            isPlainRecord(existing) ? existing : undefined,
            val,
            depth + 1,
            seen
          )
        );
      } else {
        setOwnProperty(out, key, val);
      }
    }
  } finally {
    seen.delete(delta);
  }
  return out;
}

/**
 * Merges `/inspect`-only message deltas on top of the shared messages already
 * provided by `LocaleLayout` so `/inspect` RSC Flight HTML does not
 * re-serialize `CLIENT_MESSAGE_SCOPES.shared` (DOS/Rate#4626).
 */
export default function InspectMessagesProvider({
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
    () => mergeInspectMessages(parentMessages, messages),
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
