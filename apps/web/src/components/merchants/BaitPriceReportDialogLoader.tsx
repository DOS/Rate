'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import {
  BaitPriceReportDialog,
  type BaitPriceReportDialogProps,
} from './BaitPriceReportModal';

type BaitReportMessages = Record<string, string>;

const localeCache = new Map<string, BaitReportMessages>();

async function loadBaitReportMessages(
  locale: string
): Promise<BaitReportMessages> {
  const safeLocale = locale === 'en' || locale === 'cs' ? locale : 'vi';
  const cached = localeCache.get(safeLocale);
  if (cached) return cached;

  const mod =
    safeLocale === 'en'
      ? await import('./bait-report-locale-en')
      : safeLocale === 'cs'
        ? await import('./bait-report-locale-cs')
        : await import('./bait-report-locale-vi');

  const messages = mod.baitReport as BaitReportMessages;
  localeCache.set(safeLocale, messages);
  return messages;
}

export interface BaitPriceReportDialogLoaderProps extends BaitPriceReportDialogProps {
  readonly locale: string;
}

/**
 * Dynamically loaded dialog host for `/merchants/[id]` so the native `<Dialog>`
 * chunk and the 25-key `baitReport` translation bundle stay out of initial SSR
 * HTML and mobile JS until a visitor actually opens the modal (DOS/Rate#3741).
 */
export default function BaitPriceReportDialogLoader({
  locale,
  onClose,
  ...dialogProps
}: BaitPriceReportDialogLoaderProps) {
  const safeLocale = locale === 'en' || locale === 'cs' ? locale : 'vi';
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [loaded, setLoaded] = useState<{
    locale: string;
    messages: BaitReportMessages;
  } | null>(() => {
    const cached = localeCache.get(safeLocale);
    return cached ? { locale: safeLocale, messages: cached } : null;
  });

  useEffect(() => {
    let cancelled = false;
    const cached = localeCache.get(safeLocale);
    if (cached) {
      setLoaded({ locale: safeLocale, messages: cached });
      return;
    }
    void loadBaitReportMessages(safeLocale)
      .then((messages) => {
        if (!cancelled) setLoaded({ locale: safeLocale, messages });
      })
      .catch(() => {
        if (!cancelled) onCloseRef.current();
      });
    return () => {
      cancelled = true;
    };
  }, [safeLocale]);

  const providerMessages = useMemo(
    () =>
      loaded && loaded.locale === safeLocale
        ? { baitReport: loaded.messages }
        : null,
    [loaded, safeLocale]
  );

  if (!providerMessages) return null;

  return (
    <NextIntlClientProvider locale={safeLocale} messages={providerMessages}>
      <BaitPriceReportDialog {...dialogProps} onClose={onClose} />
    </NextIntlClientProvider>
  );
}
