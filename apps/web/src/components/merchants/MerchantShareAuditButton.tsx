'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import {
  buildMerchantAuditCsv,
  buildMerchantAuditJson,
  buildMerchantAuditMarkdown,
  computeAuthenticReviewPercentage,
  createMerchantAuditTranslator,
  MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER,
  readSafeOwnProp,
  resolvePreRenderedMerchantAuditMarkdown,
  sanitizeMerchantAuditProfileUrl,
  sanitizeMerchantAuditText,
  sanitizeMerchantCount,
  sanitizeMerchantDownloadSlug,
  sanitizeMerchantScore100,
  sanitizeNullableMerchantScore100,
  type MerchantAuditTranslateFn,
  type MerchantShareAuditButtonProps,
  type MerchantShareAuditLabelsTuple,
} from './merchant-audit-export';

export {
  buildMerchantAuditCsv,
  buildMerchantAuditJson,
  buildMerchantAuditMarkdown,
  computeAuthenticReviewPercentage,
  MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER,
  resolvePreRenderedMerchantAuditMarkdown,
  sanitizeMerchantAuditProfileUrl,
  sanitizeMerchantAuditText,
  sanitizeMerchantCount,
  sanitizeMerchantDownloadSlug,
  sanitizeMerchantScore100,
  sanitizeNullableMerchantScore100,
  type MerchantAuditTranslateFn,
  type MerchantShareAuditButtonProps,
  type MerchantShareAuditLabelsTuple,
};

type SupportedAuditLocale = 'vi' | 'en' | 'cs';

const cachedTranslators: Partial<
  Record<SupportedAuditLocale, MerchantAuditTranslateFn>
> = {};
const inflightTranslators: Partial<
  Record<SupportedAuditLocale, Promise<MerchantAuditTranslateFn>>
> = {};

function normalizeAuditLocale(rawLocale: unknown): SupportedAuditLocale {
  return rawLocale === 'en' || rawLocale === 'cs' ? rawLocale : 'vi';
}

function loadMerchantAuditTranslator(
  rawLocale: unknown
): Promise<MerchantAuditTranslateFn> {
  const locale = normalizeAuditLocale(rawLocale);
  const existing = cachedTranslators[locale];
  if (existing) return Promise.resolve(existing);
  const inflight = inflightTranslators[locale];
  if (inflight) return inflight;

  const loader =
    locale === 'en'
      ? import('./merchant-audit-locale-en')
      : locale === 'cs'
        ? import('./merchant-audit-locale-cs')
        : import('./merchant-audit-locale-vi');

  const promise = loader
    .then((mod) => {
      const fn = createMerchantAuditTranslator(
        locale,
        mod.merchantAuditMessages
      );
      cachedTranslators[locale] = fn;
      return fn;
    })
    .finally(() => {
      delete inflightTranslators[locale];
    });

  inflightTranslators[locale] = promise;
  return promise;
}

function MerchantShareAuditButtonCore({
  auditProps,
  labels,
  translateMarkdown,
}: {
  readonly auditProps: MerchantShareAuditButtonProps;
  readonly labels: MerchantShareAuditLabelsTuple;
  readonly translateMarkdown?: MerchantAuditTranslateFn;
}) {
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedMdTimerRef.current !== null) {
        clearTimeout(copiedMdTimerRef.current);
        copiedMdTimerRef.current = null;
      }
      if (copiedUrlTimerRef.current !== null) {
        clearTimeout(copiedUrlTimerRef.current);
        copiedUrlTimerRef.current = null;
      }
    };
  }, []);

  const safePlatform = sanitizeMerchantAuditText(
    readSafeOwnProp(auditProps, 'platform'),
    'shopee',
    32
  );
  const safeShopId = sanitizeMerchantAuditText(
    readSafeOwnProp(auditProps, 'platformShopId'),
    'shop',
    80
  );
  const downloadFileBase = `rate-merchant-${sanitizeMerchantDownloadSlug(safePlatform, 'platform')}-${sanitizeMerchantDownloadSlug(safeShopId, 'shop')}`;

  const preloadMarkdownLocale = () => {
    if (translateMarkdown) return;
    const preRendered = readSafeOwnProp(auditProps, 'preRenderedMarkdown');
    if (typeof preRendered === 'string' && preRendered.trim().length > 0) {
      return;
    }
    const loc = readSafeOwnProp(auditProps, 'locale');
    void loadMerchantAuditTranslator(loc).catch(() => {
      // Retry on click if background preload fails
    });
  };

  const handleCopyMerchantMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText && !clipboard?.write) return;
      const runtimeUrl = `${window.location.origin}${window.location.pathname}`;
      const preRendered = readSafeOwnProp(auditProps, 'preRenderedMarkdown');
      let syncMd = '';
      if (typeof preRendered === 'string' && preRendered.trim().length > 0) {
        syncMd = resolvePreRenderedMerchantAuditMarkdown(
          preRendered,
          runtimeUrl
        );
      } else if (translateMarkdown) {
        syncMd = buildMerchantAuditMarkdown(
          auditProps,
          translateMarkdown,
          runtimeUrl
        );
      } else {
        const locale = normalizeAuditLocale(
          readSafeOwnProp(auditProps, 'locale')
        );
        const cached = cachedTranslators[locale];
        if (cached) {
          syncMd = buildMerchantAuditMarkdown(auditProps, cached, runtimeUrl);
        }
      }

      if (syncMd) {
        if (typeof clipboard.writeText === 'function') {
          await clipboard.writeText(syncMd);
        } else if (
          typeof ClipboardItem !== 'undefined' &&
          typeof clipboard.write === 'function'
        ) {
          await clipboard.write([
            new ClipboardItem({
              'text/plain': new Blob([syncMd], { type: 'text/plain' }),
            }),
          ]);
        } else {
          return;
        }
      } else {
        const locale = normalizeAuditLocale(
          readSafeOwnProp(auditProps, 'locale')
        );
        const mdPromise = loadMerchantAuditTranslator(locale).then((fn) =>
          buildMerchantAuditMarkdown(auditProps, fn, runtimeUrl)
        );
        if (
          typeof ClipboardItem !== 'undefined' &&
          typeof clipboard.write === 'function'
        ) {
          try {
            // Invoke clipboard.write synchronously with a Promise-backed Blob so
            // Safari/iOS WebKit preserves transient user activation across the
            // lazy locale chunk fetch on a cold first tap.
            await clipboard.write([
              new ClipboardItem({
                'text/plain': mdPromise.then((text) => {
                  if (!text) throw new Error('empty');
                  return new Blob([text], { type: 'text/plain' });
                }),
              }),
            ]);
          } catch {
            if (!clipboard.writeText) return;
            const md = await mdPromise;
            if (!md) return;
            await clipboard.writeText(md);
          }
        } else {
          if (!clipboard.writeText) return;
          const md = await mdPromise;
          if (!md) return;
          await clipboard.writeText(md);
        }
      }
      if (!mountedRef.current) return;
      setCopiedMd(true);
      if (copiedMdTimerRef.current !== null) {
        clearTimeout(copiedMdTimerRef.current);
      }
      copiedMdTimerRef.current = setTimeout(() => {
        copiedMdTimerRef.current = null;
        if (mountedRef.current) setCopiedMd(false);
      }, 2200);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleCopyMerchantUrl = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(
        sanitizeMerchantAuditProfileUrl(
          `${window.location.origin}${window.location.pathname}`
        )
      );
      if (!mountedRef.current) return;
      setCopiedUrl(true);
      if (copiedUrlTimerRef.current !== null) {
        clearTimeout(copiedUrlTimerRef.current);
      }
      copiedUrlTimerRef.current = setTimeout(() => {
        copiedUrlTimerRef.current = null;
        if (mountedRef.current) setCopiedUrl(false);
      }, 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleDownloadMerchantCsv = () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const csvContent = buildMerchantAuditCsv(auditProps);
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `${downloadFileBase}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      // Ignore browser download / Blob API errors
    } finally {
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
  };

  const handleDownloadMerchantJson = () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const payload = buildMerchantAuditJson(auditProps);
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8;',
      });
      objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `${downloadFileBase}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      // Ignore browser download / Blob API errors
    } finally {
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
  };

  return (
    <div className={styles.shareBar}>
      <button
        type="button"
        data-slot="button"
        data-v="p"
        onPointerEnter={preloadMarkdownLocale}
        onTouchStart={preloadMarkdownLocale}
        onFocus={preloadMarkdownLocale}
        onClick={handleCopyMerchantMarkdown}
        title={labels[0]}
      >
        {copiedMd ? labels[2] : labels[1]}
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onClick={handleDownloadMerchantCsv}
        data-testid="merchant-export-csv-btn"
      >
        CSV
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onClick={handleDownloadMerchantJson}
        data-testid="merchant-export-json-btn"
      >
        JSON
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onClick={handleCopyMerchantUrl}
        title={labels[3]}
      >
        {copiedUrl ? labels[5] : labels[4]}
      </button>
    </div>
  );
}

function MerchantShareAuditButtonWithIntl(
  props: MerchantShareAuditButtonProps
) {
  const t = useTranslations('merchants');
  const labels: MerchantShareAuditLabelsTuple = [
    t('shareBtnTitle'),
    t('shareCopyMd'),
    t('shareCopiedMd'),
    t('shareCopyUrlTitle'),
    t('shareCopyUrl'),
    t('shareCopiedUrl'),
  ];
  return (
    <MerchantShareAuditButtonCore
      auditProps={props}
      labels={labels}
      translateMarkdown={(key, values) => t(key, values)}
    />
  );
}

export default function MerchantShareAuditButton(
  props: MerchantShareAuditButtonProps
) {
  const { labels, preRenderedMarkdown, locale } = props;
  const hasLabels =
    Array.isArray(labels) &&
    labels.length === 6 &&
    labels.every((item) => typeof item === 'string' && item.trim().length > 0);
  const hasMarkdownSource =
    (typeof preRenderedMarkdown === 'string' &&
      preRenderedMarkdown.trim().length > 0) ||
    (typeof locale === 'string' && locale.trim().length > 0);
  if (hasLabels && hasMarkdownSource) {
    return <MerchantShareAuditButtonCore auditProps={props} labels={labels} />;
  }
  return <MerchantShareAuditButtonWithIntl {...props} />;
}
