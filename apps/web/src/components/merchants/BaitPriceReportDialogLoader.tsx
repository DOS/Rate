'use client';

import { useEffect, useState } from 'react';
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
  const [messages, setMessages] = useState<BaitReportMessages | null>(
    () => localeCache.get(safeLocale) ?? null
  );

  useEffect(() => {
    let cancelled = false;
    if (localeCache.has(safeLocale)) {
      setMessages(localeCache.get(safeLocale) ?? null);
      return;
    }
    void loadBaitReportMessages(safeLocale)
      .then((loaded) => {
        if (!cancelled) setMessages(loaded);
      })
      .catch(() => {
        if (!cancelled) onClose();
      });
    return () => {
      cancelled = true;
    };
  }, [safeLocale, onClose]);

  if (!messages) return null;

  return (
    <NextIntlClientProvider
      locale={safeLocale}
      messages={{ baitReport: messages }}
    >
      <BaitPriceReportDialog {...dialogProps} onClose={onClose} />
    </NextIntlClientProvider>
  );
}
