import { getMessages } from 'next-intl/server';
import { pickClientMessages } from '@/lib/client-messages';
import { isPlainRecord, setOwnProperty } from '@/lib/client-guards';
import CompareMessagesProvider from './CompareMessagesProvider';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Picks ONLY the compare-specific client message delta (`compare` keys not
 * already provided in `LocaleLayout`'s `CLIENT_MESSAGE_SCOPES.shared`).
 *
 * Shared namespaces (`rate.nav`, `rate.assistant`, `errors.global`,
 * `compare.tray*`, `compare.quickToggle*`, `watchlist.quickToggle*`,
 * `deals.radarBadge*`, `starRating`) stay on `LocaleLayout`'s root
 * `NextIntlClientProvider` and are merged on the client via
 * `CompareMessagesProvider` (DOS/Rate#4625).
 */
export function pickCompareClientMessages(
  messages: Record<string, unknown>
): Record<string, unknown> {
  if (!isPlainRecord(messages)) return {};
  const picked = pickClientMessages(messages, 'compare');
  const shared = pickClientMessages(messages, 'shared');
  const compareNs = isPlainRecord(picked.compare) ? picked.compare : null;
  if (!compareNs) return {};

  const sharedCompare = isPlainRecord(shared.compare) ? shared.compare : null;
  const deltaCompare: Record<string, unknown> = {};
  let count = 0;

  for (const [key, val] of Object.entries(compareNs)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (
      sharedCompare &&
      Object.hasOwn(sharedCompare, key) &&
      Object.is(sharedCompare[key], val)
    ) {
      continue;
    }
    setOwnProperty(deltaCompare, key, val);
    count += 1;
  }

  return count > 0 ? { compare: deltaCompare } : {};
}

/**
 * Scoped delta message provider for `/compare` and `/compare/[versus]`.
 * Avoids re-serializing `LocaleLayout`'s ~7.4 KB shared message bundle in RSC
 * Flight while supplying the full `compare` namespace to client components
 * (DOS/Rate#4625).
 */
export default async function CompareMessages({
  children,
}: {
  readonly children?: React.ReactNode;
}) {
  const messages = (await getMessages()) as Record<string, unknown>;
  return (
    <CompareMessagesProvider messages={pickCompareClientMessages(messages)}>
      {children}
    </CompareMessagesProvider>
  );
}
