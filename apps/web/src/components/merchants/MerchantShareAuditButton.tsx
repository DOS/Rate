'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import {
  buildMerchantAuditCsv,
  buildMerchantAuditJson,
  buildMerchantAuditMarkdown,
  computeAuthenticReviewPercentage,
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

  const handleCopyMerchantMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      const runtimeUrl = `${window.location.origin}${window.location.pathname}`;
      const preRendered = readSafeOwnProp(auditProps, 'preRenderedMarkdown');
      const md =
        typeof preRendered === 'string' && preRendered.trim().length > 0
          ? resolvePreRenderedMerchantAuditMarkdown(preRendered, runtimeUrl)
          : translateMarkdown
            ? buildMerchantAuditMarkdown(
                auditProps,
                translateMarkdown,
                runtimeUrl
              )
            : '';
      if (!md) return;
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
    <div className="mt-[8px] flex flex-wrap justify-center gap-[8px]">
      <Button
        type="button"
        variant="primary"
        size="sm"
        wrap
        onClick={handleCopyMerchantMarkdown}
        title={labels[0]}
      >
        {copiedMd ? labels[2] : labels[1]}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        onClick={handleDownloadMerchantCsv}
        data-testid="merchant-export-csv-btn"
      >
        CSV
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        onClick={handleDownloadMerchantJson}
        data-testid="merchant-export-json-btn"
      >
        JSON
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        onClick={handleCopyMerchantUrl}
        title={labels[3]}
      >
        {copiedUrl ? labels[5] : labels[4]}
      </Button>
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
  const { labels, preRenderedMarkdown } = props;
  if (
    Array.isArray(labels) &&
    labels.length === 6 &&
    labels.every(
      (item) => typeof item === 'string' && item.trim().length > 0
    ) &&
    typeof preRenderedMarkdown === 'string' &&
    preRenderedMarkdown.trim().length > 0
  ) {
    return <MerchantShareAuditButtonCore auditProps={props} labels={labels} />;
  }
  return <MerchantShareAuditButtonWithIntl {...props} />;
}
