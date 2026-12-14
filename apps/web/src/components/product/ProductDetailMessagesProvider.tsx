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

const MAX_MERGE_DEPTH = 16;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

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

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

/**
 * Deep-merges product-detail delta messages onto the parent provider's shared
 * messages without dropping inherited namespaces or nested keys (DOS/Rate#3827).
 */
export function mergeProductDetailMessages(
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
          mergeProductDetailMessages(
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
 * Merges product-detail-only message deltas on top of the shared messages
 * already provided by LocaleLayout so product detail RSC HTML does not
 * re-serialize `CLIENT_MESSAGE_SCOPES.shared` (`rate.nav`, `errors.global`,
 * `compare.*`, `deals.radarBadge*`, `watchlist.quickToggle*`, `starRating`)
 * (DOS/Rate#3827).
 */
export default function ProductDetailMessagesProvider({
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
    () => mergeProductDetailMessages(parentMessages, messages),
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
