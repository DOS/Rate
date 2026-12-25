'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import type {
  MerchantAuditTranslateFn,
  MerchantShareAuditButtonProps,
  MerchantShareAuditLabelsTuple,
} from './merchant-audit-export';

export type {
  MerchantAuditTranslateFn,
  MerchantShareAuditButtonProps,
  MerchantShareAuditLabelsTuple,
};

type MerchantAuditExportModule = typeof import('./merchant-audit-export');

export type MerchantAuditExportLoader =
  () => Promise<MerchantAuditExportModule>;

export interface RetryableMerchantAuditExportLoader {
  readonly load: MerchantAuditExportLoader;
  readonly getCached: () => MerchantAuditExportModule | null;
  readonly reset: () => void;
}

/**
 * Deduplicated, retryable dynamic loader for `./merchant-audit-export`.
 * Keeps the 19.5 KB Markdown/CSV/JSON serializer out of the initial
 * `/merchants/[id]` JS bundle until the visitor interacts with an export
 * action, and clears failed chunk promises so subsequent clicks recover.
 */
export function createRetryableMerchantAuditExportLoader(
  importer: MerchantAuditExportLoader
): RetryableMerchantAuditExportLoader {
  let cachedModule: MerchantAuditExportModule | null = null;
  let inFlightPromise: Promise<MerchantAuditExportModule> | null = null;

  const load: MerchantAuditExportLoader = () => {
    if (cachedModule) return Promise.resolve(cachedModule);
    if (!inFlightPromise) {
      const pending = importer()
        .then((mod) => {
          if (inFlightPromise === pending) {
            cachedModule = mod;
            inFlightPromise = null;
          }
          return mod;
        })
        .catch((err) => {
          if (inFlightPromise === pending) {
            inFlightPromise = null;
          }
          throw err;
        });
      inFlightPromise = pending;
    }
    return inFlightPromise;
  };

  const getCached = () => cachedModule;

  const reset = () => {
    cachedModule = null;
    inFlightPromise = null;
  };

  return { load, getCached, reset };
}

const defaultExportLoader = createRetryableMerchantAuditExportLoader(
  () => import('./merchant-audit-export')
);

type SupportedAuditLocale = 'vi' | 'en';

const cachedTranslators: Partial<
  Record<SupportedAuditLocale, MerchantAuditTranslateFn>
> = {};
const inflightTranslators: Partial<
  Record<SupportedAuditLocale, Promise<MerchantAuditTranslateFn>>
> = {};

function normalizeAuditLocale(rawLocale: unknown): SupportedAuditLocale {
  return rawLocale === 'en' ? 'en' : 'vi';
}

function readOwnProp(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    typeof obj !== 'object' ||
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype'
  ) {
    return undefined;
  }
  try {
    if (Array.isArray(obj)) return undefined;
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return undefined;
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function loadMerchantAuditTranslator(
  rawLocale: unknown
): Promise<MerchantAuditTranslateFn> {
  const locale = normalizeAuditLocale(rawLocale);
  const existing = cachedTranslators[locale];
  if (existing) return Promise.resolve(existing);
  const inflight = inflightTranslators[locale];
  if (inflight) return inflight;

  const localeLoader =
    locale === 'en'
      ? import('./merchant-audit-locale-en')
      : import('./merchant-audit-locale-vi');

  const promise = Promise.all([defaultExportLoader.load(), localeLoader])
    .then(([exportMod, localeMod]) => {
      const fn = exportMod.createMerchantAuditTranslator(
        locale,
        localeMod.merchantAuditMessages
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

async function writeLazyTextToClipboard(
  clipboard: Clipboard,
  textPromise: Promise<string>
): Promise<boolean> {
  if (
    typeof ClipboardItem !== 'undefined' &&
    typeof clipboard.write === 'function'
  ) {
    try {
      // Invoke clipboard.write synchronously with a Promise-backed Blob so
      // Safari/iOS WebKit preserves transient user activation across lazy
      // serializer/locale chunk fetches on a cold first tap.
      await clipboard.write([
        new ClipboardItem({
          'text/plain': textPromise.then((text) => {
            if (!text) throw new Error('empty');
            return new Blob([text], { type: 'text/plain' });
          }),
        }),
      ]);
      return true;
    } catch {
      if (!clipboard.writeText) return false;
      const text = await textPromise;
      if (!text) return false;
      await clipboard.writeText(text);
      return true;
    }
  }
  if (!clipboard.writeText) return false;
  const text = await textPromise;
  if (!text) return false;
  await clipboard.writeText(text);
  return true;
}

async function writeSyncTextToClipboard(
  clipboard: Clipboard,
  text: string
): Promise<boolean> {
  if (!text) return false;
  if (typeof clipboard.writeText === 'function') {
    await clipboard.writeText(text);
    return true;
  }
  if (
    typeof ClipboardItem !== 'undefined' &&
    typeof clipboard.write === 'function'
  ) {
    await clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
      }),
    ]);
    return true;
  }
  return false;
}

function buildDownloadFileBase(
  exportMod: MerchantAuditExportModule,
  auditProps: MerchantShareAuditButtonProps
): string {
  const safePlatform = exportMod.sanitizeMerchantAuditText(
    exportMod.readSafeOwnProp(auditProps, 'platform'),
    'shopee',
    32
  );
  const safeShopId = exportMod.sanitizeMerchantAuditText(
    exportMod.readSafeOwnProp(auditProps, 'platformShopId'),
    'shop',
    80
  );
  return `rate-merchant-${exportMod.sanitizeMerchantDownloadSlug(safePlatform, 'platform')}-${exportMod.sanitizeMerchantDownloadSlug(safeShopId, 'shop')}`;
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

  const preloadAuditExport = () => {
    void defaultExportLoader.load().catch(() => {
      // Retry on click if background preload fails
    });
  };

  const preloadMarkdownLocale = () => {
    preloadAuditExport();
    if (translateMarkdown) return;
    const preRendered = readOwnProp(auditProps, 'preRenderedMarkdown');
    if (typeof preRendered === 'string' && preRendered.trim().length > 0) {
      return;
    }
    const loc = readOwnProp(auditProps, 'locale');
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
      const preRendered = readOwnProp(auditProps, 'preRenderedMarkdown');
      const hasPreRendered =
        typeof preRendered === 'string' && preRendered.trim().length > 0;
      const cachedExport = defaultExportLoader.getCached();
      let syncMd = '';

      if (cachedExport) {
        if (hasPreRendered) {
          syncMd = cachedExport.resolvePreRenderedMerchantAuditMarkdown(
            preRendered,
            runtimeUrl
          );
        } else if (translateMarkdown) {
          syncMd = cachedExport.buildMerchantAuditMarkdown(
            auditProps,
            translateMarkdown,
            runtimeUrl
          );
        } else {
          const locale = normalizeAuditLocale(
            readOwnProp(auditProps, 'locale')
          );
          const cached = cachedTranslators[locale];
          if (cached) {
            syncMd = cachedExport.buildMerchantAuditMarkdown(
              auditProps,
              cached,
              runtimeUrl
            );
          }
        }
      }

      const copied = syncMd
        ? await writeSyncTextToClipboard(clipboard, syncMd)
        : await writeLazyTextToClipboard(
            clipboard,
            (async () => {
              const exportMod = await defaultExportLoader.load();
              if (hasPreRendered) {
                return exportMod.resolvePreRenderedMerchantAuditMarkdown(
                  preRendered,
                  runtimeUrl
                );
              }
              if (translateMarkdown) {
                return exportMod.buildMerchantAuditMarkdown(
                  auditProps,
                  translateMarkdown,
                  runtimeUrl
                );
              }
              const locale = normalizeAuditLocale(
                readOwnProp(auditProps, 'locale')
              );
              const fn = await loadMerchantAuditTranslator(locale);
              return exportMod.buildMerchantAuditMarkdown(
                auditProps,
                fn,
                runtimeUrl
              );
            })()
          );

      if (!copied || !mountedRef.current) return;
      setCopiedMd(true);
      if (copiedMdTimerRef.current !== null) {
        clearTimeout(copiedMdTimerRef.current);
      }
      copiedMdTimerRef.current = setTimeout(() => {
        copiedMdTimerRef.current = null;
        if (mountedRef.current) setCopiedMd(false);
      }, 2200);
    } catch {
      // Ignore chunk load or clipboard permission errors
    }
  };

  const handleCopyMerchantUrl = async () => {
    if (typeof window === 'undefined') return;
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText && !clipboard?.write) return;
      const rawUrl = `${window.location.origin}${window.location.pathname}`;
      const cachedExport = defaultExportLoader.getCached();
      const copied = cachedExport
        ? await writeSyncTextToClipboard(
            clipboard,
            cachedExport.sanitizeMerchantAuditProfileUrl(rawUrl)
          )
        : await writeLazyTextToClipboard(
            clipboard,
            defaultExportLoader
              .load()
              .then((exportMod) =>
                exportMod.sanitizeMerchantAuditProfileUrl(rawUrl)
              )
          );
      if (!copied || !mountedRef.current) return;
      setCopiedUrl(true);
      if (copiedUrlTimerRef.current !== null) {
        clearTimeout(copiedUrlTimerRef.current);
      }
      copiedUrlTimerRef.current = setTimeout(() => {
        copiedUrlTimerRef.current = null;
        if (mountedRef.current) setCopiedUrl(false);
      }, 2000);
    } catch {
      // Ignore chunk load or clipboard permission errors
    }
  };

  const handleDownloadMerchantCsv = async () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const exportMod = await defaultExportLoader.load();
      if (!mountedRef.current) return;
      const downloadFileBase = buildDownloadFileBase(exportMod, auditProps);
      const blob = exportMod.buildMerchantAuditCsvBlob(auditProps);
      objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `${downloadFileBase}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      // Ignore chunk load or browser download / Blob API errors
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

  const handleDownloadMerchantJson = async () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const exportMod = await defaultExportLoader.load();
      if (!mountedRef.current) return;
      const downloadFileBase = buildDownloadFileBase(exportMod, auditProps);
      const payload = exportMod.buildMerchantAuditJson(auditProps);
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
      // Ignore chunk load or browser download / Blob API errors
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
        onClick={() => void handleCopyMerchantMarkdown()}
        title={labels[0]}
      >
        {copiedMd ? labels[2] : labels[1]}
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleDownloadMerchantCsv()}
        data-testid="merchant-export-csv-btn"
      >
        CSV
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleDownloadMerchantJson()}
        data-testid="merchant-export-json-btn"
      >
        JSON
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleCopyMerchantUrl()}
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
