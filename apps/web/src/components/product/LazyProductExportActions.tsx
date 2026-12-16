'use client';

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Button } from '@/components/ui/button';
import type ProductShareAuditButton from '@/components/leaderboard/ProductShareAuditButton';
import type ProductSpecsExportToolbar from '@/components/leaderboard/ProductSpecsExportToolbar';

function triggerTextDownload(
  filename: string,
  content: string,
  mimeType: string
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([content], { type: mimeType });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
  } catch {
    // Ignore Blob/download/DOM failures in restricted environments.
  } finally {
    if (anchor && anchor.parentNode) {
      try {
        anchor.parentNode.removeChild(anchor);
      } catch {
        // Ignore cleanup failure.
      }
    }
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke failure.
      }
    }
  }
}

/**
 * Lightweight SSR-compatible shell for `ProductSpecsExportToolbar`
 * (DOS/Rate#3740). Renders the exact closed `<ExportMenu>` DOM and `data-testid`
 * triggers immediately while deferring the 795-line spec export module and
 * `@repo/shared-data/rules` spec templates until user interaction.
 */
export function LazyProductSpecsExportToolbar({
  productName,
  productSlug,
  brand,
  specifications,
  keySpecs,
  categorySlug,
  radarSignal,
  customExportRows,
}: ComponentProps<typeof ProductSpecsExportToolbar>) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const [copiedSpecsMd, setCopiedSpecsMd] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modulesPromiseRef = useRef<Promise<
    [
      typeof import('@/components/leaderboard/ProductSpecsExportToolbar'),
      typeof import('@/lib/deal-radar-format'),
    ]
  > | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const loadModules = () => {
    if (!modulesPromiseRef.current) {
      modulesPromiseRef.current = Promise.all([
        import('@/components/leaderboard/ProductSpecsExportToolbar'),
        import('@/lib/deal-radar-format'),
      ]).catch((err) => {
        modulesPromiseRef.current = null;
        throw err;
      });
    }
    return modulesPromiseRef.current;
  };

  const preload = () => {
    void loadModules().catch(() => {
      // Ignore speculative preload errors; click handler retries.
    });
  };

  const handleCopySpecsMarkdown = async () => {
    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        return;
      }
      const [toolbarMod, radarMod] = await loadModules();
      const safeProductName = toolbarMod.sanitizeSpecExportText(
        productName,
        'Unknown',
        160
      );
      const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
      const rows = toolbarMod.buildProductSpecExportRows(
        specifications,
        keySpecs,
        categorySlug,
        customExportRows
      );
      const md = toolbarMod.formatSpecsMarkdownTable(
        safeProductName,
        safeBrand,
        radarMod.radarMarkdownCell(radarSignal, locale),
        rows
      );
      await navigator.clipboard.writeText(md);
      if (!mountedRef.current) return;
      setCopiedSpecsMd(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedSpecsMd(false);
      }, 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadSpecsCsv = async (close: () => void) => {
    try {
      const [toolbarMod] = await loadModules();
      const safeProductName = toolbarMod.sanitizeSpecExportText(
        productName,
        'Unknown',
        160
      );
      const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
      const safeSlug = toolbarMod.sanitizeSpecDownloadSlug(
        productSlug,
        'product'
      );
      const rows = toolbarMod.buildProductSpecExportRows(
        specifications,
        keySpecs,
        categorySlug,
        customExportRows
      );
      const csv = toolbarMod.buildSpecsCsvContent(
        safeSlug,
        safeProductName,
        safeBrand,
        rows,
        radarSignal
      );
      triggerTextDownload(
        `rate-specs-${safeSlug}.csv`,
        csv,
        'text/csv;charset=utf-8;'
      );
    } catch {
      // Ignore CSV export failure
    } finally {
      close();
    }
  };

  const handleDownloadSpecsJson = async (close: () => void) => {
    try {
      const [toolbarMod] = await loadModules();
      const safeProductName = toolbarMod.sanitizeSpecExportText(
        productName,
        'Unknown',
        160
      );
      const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
      const safeSlug = toolbarMod.sanitizeSpecDownloadSlug(
        productSlug,
        'product'
      );
      const payload = toolbarMod.buildSpecsJsonPayload(
        safeSlug,
        safeProductName,
        safeBrand,
        specifications,
        keySpecs,
        categorySlug,
        radarSignal
      );
      triggerTextDownload(
        `rate-specs-${safeSlug}.json`,
        JSON.stringify(payload, null, 2),
        'application/json;charset=utf-8;'
      );
    } catch {
      // Ignore JSON export failure
    } finally {
      close();
    }
  };

  return (
    <div
      className="flex flex-wrap items-center gap-[8px]"
      onPointerDown={preload}
      onFocus={preload}
    >
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                void handleCopySpecsMarkdown();
              }}
              data-testid="copy-specs-md-btn"
            >
              {copiedSpecsMd
                ? t('specsToolbarCopiedMd')
                : t('specsToolbarCopyMd')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadSpecsCsv(close);
              }}
              data-testid="download-specs-csv-btn"
            >
              {t('specsToolbarExportCsv')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadSpecsJson(close);
              }}
              data-testid="download-specs-json-btn"
            >
              {t('specsToolbarExportJson')}
            </button>
          </>
        )}
      </ExportMenu>
    </div>
  );
}

/**
 * Lightweight SSR-compatible shell for `ProductShareAuditButton`
 * (DOS/Rate#3740). Renders the exact `<ExportMenu>` and copy-link button DOM
 * immediately while deferring Markdown/CSV/JSON/PNG share helpers until
 * interaction.
 */
export function LazyProductShareAuditButton({
  slug,
  name,
  brand,
  modelKey,
  userScore5,
  expertScore10,
  isAutomatedBenchmark = false,
  expertScoreOrigin,
  authenticReviews,
  minPriceVnd,
  currency,
  categorySlug,
  offerCount,
  keySpecLine,
  radarSignal,
}: ComponentProps<typeof ProductShareAuditButton>) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modulesPromiseRef = useRef<Promise<
    [
      typeof import('@/components/leaderboard/ProductShareAuditButton'),
      typeof import('@/lib/deal-radar-format'),
      typeof import('@/lib/csv-safe'),
      typeof import('@/lib/rating-display'),
    ]
  > | null>(null);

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

  const loadModules = () => {
    if (!modulesPromiseRef.current) {
      modulesPromiseRef.current = Promise.all([
        import('@/components/leaderboard/ProductShareAuditButton'),
        import('@/lib/deal-radar-format'),
        import('@/lib/csv-safe'),
        import('@/lib/rating-display'),
      ]).catch((err) => {
        modulesPromiseRef.current = null;
        throw err;
      });
    }
    return modulesPromiseRef.current;
  };

  const preload = () => {
    void loadModules().catch(() => {
      // Ignore speculative preload errors; click handler retries.
    });
  };

  const handleCopyMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      const [shareMod] = await loadModules();
      const md = shareMod.buildShareAuditMarkdown({
        name,
        brand,
        modelKey,
        userScore5,
        expertScore10,
        isAutomatedBenchmark,
        authenticReviews,
        minPriceVnd,
        currency,
        categorySlug,
        offerCount,
        keySpecLine,
        radarSignal,
        url: shareMod.sanitizeShareAuditUrl(window.location.href),
        locale,
        t,
      });
      await navigator.clipboard.writeText(md);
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

  const handleCopyLink = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      const [shareMod] = await loadModules();
      await navigator.clipboard.writeText(
        shareMod.sanitizeShareAuditUrl(window.location.href)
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

  const handleDownloadProductCsv = async (close: () => void) => {
    if (typeof window === 'undefined') {
      close();
      return;
    }
    try {
      const [shareMod, radarMod, csvMod, ratingMod] = await loadModules();
      const {
        safeUserScore5,
        safeExpertScore10,
        safeAuthenticReviews,
        safeMinPriceVnd,
        safeOfferCount,
        safeModelKeyToken,
      } = shareMod.normalizeShareAuditFields({
        modelKey,
        userScore5,
        expertScore10,
        authenticReviews,
        minPriceVnd,
        currency,
        offerCount,
      });
      const safeName = shareMod.sanitizeShareAuditText(name, 160);
      const safeBrand = shareMod.sanitizeShareAuditText(brand, 80);
      const safeModelKey = shareMod.sanitizeShareAuditText(modelKey, 120);
      const safeKeySpecLine = keySpecLine
        ? shareMod.sanitizeShareAuditText(keySpecLine, 240)
        : '';
      const headers = [
        t('shareAuditCsvColDevice'),
        t('shareAuditCsvColBrand'),
        t('shareAuditCsvColModelKey'),
        t('shareAuditCsvColUserScore'),
        t(
          isAutomatedBenchmark
            ? 'shareAuditCsvColAutomatedBenchmarkScore'
            : 'shareAuditCsvColExpertScore'
        ),
        t('shareAuditCsvColAuthenticReviews'),
        t('shareAuditCsvColMinPrice'),
        t('shareAuditCsvColOfferCount'),
        t('shareAuditCsvColKeySpecs'),
        ...(radarSignal ? radarMod.RADAR_CSV_HEADERS : []),
      ];
      // Users read the CSV too: the expert score is in stars, like the page.
      const expertStars5 = ratingMod.expertScore10ToStars5(safeExpertScore10);
      const row = [
        safeName,
        safeBrand,
        safeModelKey,
        safeUserScore5 > 0 ? ratingMod.formatScoreFixed(safeUserScore5, 2) : '',
        expertStars5 != null ? ratingMod.formatScoreFixed(expertStars5, 1) : '',
        safeAuthenticReviews,
        safeMinPriceVnd > 0 ? safeMinPriceVnd : '',
        safeOfferCount,
        safeKeySpecLine,
        ...(radarSignal ? radarMod.radarCsvCells(radarSignal) : []),
      ];
      const csvContent = `\uFEFF${headers.map(csvMod.escapeCsvCell).join(',')}\n${row.map(csvMod.escapeCsvCell).join(',')}`;
      triggerTextDownload(
        `rate-product-${safeModelKeyToken}.csv`,
        csvContent,
        'text/csv;charset=utf-8;'
      );
    } catch {
      // Ignore browser download / Blob API errors
    } finally {
      close();
    }
  };

  const handleDownloadProductJson = async (close: () => void) => {
    if (typeof window === 'undefined') {
      close();
      return;
    }
    try {
      const [shareMod, radarMod] = await loadModules();
      const {
        safeUserScore5,
        safeExpertScore10,
        safeAuthenticReviews,
        safeMinPriceVnd,
        safeOfferCount,
        safeModelKeyToken,
      } = shareMod.normalizeShareAuditFields({
        modelKey,
        userScore5,
        expertScore10,
        authenticReviews,
        minPriceVnd,
        currency,
        offerCount,
      });
      const safeName = shareMod.sanitizeShareAuditText(name, 160);
      const safeBrand = shareMod.sanitizeShareAuditText(brand, 80);
      const safeModelKey = shareMod.sanitizeShareAuditText(modelKey, 120);
      const safeKeySpecLine = keySpecLine
        ? shareMod.sanitizeShareAuditText(keySpecLine, 240)
        : '';
      const payload = {
        source: 'Rate.vn product summary',
        exportedAt: new Date().toISOString(),
        product: {
          name: safeName,
          brand: safeBrand,
          modelKey: safeModelKey,
          userScore5: safeUserScore5 > 0 ? safeUserScore5 : null,
          expertScore10: safeExpertScore10,
          expertScoreOrigin:
            safeExpertScore10 === null
              ? null
              : expertScoreOrigin === 'external_expert' ||
                  expertScoreOrigin === 'automated_benchmark' ||
                  expertScoreOrigin === 'mixed'
                ? expertScoreOrigin
                : isAutomatedBenchmark
                  ? 'automated_benchmark'
                  : 'external_expert',
          authenticReviews: safeAuthenticReviews,
          currency: currency ?? 'VND',
          minPrice: safeMinPriceVnd,
          minPriceVnd: safeMinPriceVnd,
          offerCount: safeOfferCount,
          keySpecLine: safeKeySpecLine || null,
          dealRadar: radarSignal
            ? radarMod.radarExportFields(radarSignal)
            : null,
        },
      };
      triggerTextDownload(
        `rate-product-${safeModelKeyToken}.json`,
        JSON.stringify(payload, null, 2),
        'application/json;charset=utf-8;'
      );
    } catch {
      // Ignore browser download / Blob API errors
    } finally {
      close();
    }
  };

  const handleDownloadTruthCardPng = async (close: () => void) => {
    if (typeof window === 'undefined') {
      close();
      return;
    }
    try {
      const [shareMod] = await loadModules();
      const { safeModelKeyToken } = shareMod.normalizeShareAuditFields({
        modelKey,
        userScore5,
        expertScore10,
        authenticReviews,
        minPriceVnd,
        currency,
        offerCount,
      });
      const downloadUrl = shareMod.resolveShareAuditOgDownloadUrl({
        slug,
        pathname: window.location.pathname,
        search: window.location.search,
        locale,
      });
      if (!downloadUrl) return;
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `rate-truth-card-${safeModelKeyToken}-4x5.png`;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      // Ignore browser download errors
    } finally {
      close();
    }
  };

  return (
    <div
      className="inline-flex flex-wrap items-center gap-2"
      onPointerDown={preload}
      onFocus={preload}
    >
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                void handleDownloadTruthCardPng(close);
              }}
              title={t('shareAuditDownloadPngTitle')}
              data-testid="product-export-og-png-btn"
            >
              {t('shareAuditDownloadPngBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleCopyMarkdown();
              }}
              title={t('shareAuditCopyMdTitle')}
            >
              {copiedMd ? t('shareAuditCopiedMdBtn') : t('shareAuditCopyMdBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadProductCsv(close);
              }}
              data-testid="product-export-csv-btn"
            >
              CSV
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadProductJson(close);
              }}
              data-testid="product-export-json-btn"
            >
              JSON
            </button>
          </>
        )}
      </ExportMenu>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          void handleCopyLink();
        }}
        title={t('shareAuditCopyLinkTitle')}
      >
        {copiedUrl ? t('shareAuditCopiedLinkBtn') : t('shareAuditCopyLinkBtn')}
      </Button>
    </div>
  );
}
