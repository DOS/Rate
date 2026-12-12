'use client';

import { useMemo } from 'react';
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useTimeZone,
} from 'next-intl';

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
    const base =
      parentMessages !== null &&
      typeof parentMessages === 'object' &&
      !Array.isArray(parentMessages)
        ? (parentMessages as Record<string, unknown>)
        : {};
    return {
      ...base,
      ...messages,
    };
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
