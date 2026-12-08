'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { trimOuterChars } from '@/lib/string-trim';
import { escapeCsvCell } from '@/lib/csv-safe';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LONE_SURROGATE_TEST_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const CONTROL_CHAR_TEST_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0 || value.length === 0) return '';
  if (value.length <= maxLength) return value;
  const lastCode = value.charCodeAt(maxLength - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? value.slice(0, maxLength - 1)
    : value.slice(0, maxLength);
}

function readSafeOwnProp(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined;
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

function toSafeFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    if (
      LONE_SURROGATE_TEST_RE.test(value) ||
      CONTROL_CHAR_TEST_RE.test(value)
    ) {
      return null;
    }
    const trimmed = value.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      RADIX_PREFIX_RE.test(trimmed) ||
      !STRICT_DECIMAL_RE.test(trimmed)
    ) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

export function sanitizeMerchantAuditText(
  value: unknown,
  fallback = '',
  maxLen = 160
): string {
  const safeFallback = typeof fallback === 'string' ? fallback : '';
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 160;
  if (typeof value !== 'string') return safeFallback;
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return safeFallback;
  return sliceUtf16Safe(cleaned, safeMax);
}

export function sanitizeMerchantScore100(value: unknown): number {
  const num = toSafeFiniteNumber(value);
  if (num === null) return 0;
  const clamped = Math.min(100, Math.max(0, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

export function sanitizeNullableMerchantScore100(
  value: unknown
): number | null {
  const num = toSafeFiniteNumber(value);
  if (num === null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

const DEFAULT_MERCHANT_AUDIT_URL = 'https://rate.vn/merchants';

export function sanitizeMerchantAuditProfileUrl(rawUrl: unknown): string {
  if (
    typeof rawUrl !== 'string' ||
    LONE_SURROGATE_TEST_RE.test(rawUrl) ||
    /[\s\p{Cc}\\]/u.test(rawUrl)
  ) {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    trimmed.startsWith('//') ||
    /(?:^|\/)\.\.(?:\/|$|[?#])/i.test(trimmed) ||
    /%2e%2e|%5c/i.test(trimmed)
  ) {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
  try {
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    if (!isAbsolute && !trimmed.startsWith('/')) {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    const parsed = isAbsolute
      ? new URL(trimmed)
      : new URL(trimmed, 'https://rate.vn');
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
}

export function sanitizeMerchantCount(value: unknown): number {
  const num = toSafeFiniteNumber(value);
  if (num === null || num <= 0) return 0;
  const rounded = Math.min(10_000_000, Math.round(num));
  return rounded === 0 ? 0 : rounded;
}

export function computeAuthenticReviewPercentage(
  authenticReviews: unknown,
  totalReviews: unknown
): number {
  const total = sanitizeMerchantCount(totalReviews);
  if (total <= 0) return 100;
  const authentic = Math.min(total, sanitizeMerchantCount(authenticReviews));
  return Math.min(100, Math.max(0, Math.round((authentic / total) * 100)));
}

export function sanitizeMerchantDownloadSlug(
  value: unknown,
  fallback = 'merchant'
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback ? fallback : 'merchant';
  if (typeof value !== 'string') return safeFallback;
  const normalized = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const slug = trimOuterChars(normalized, '-').slice(0, 80);
  return slug || safeFallback;
}

export interface MerchantShareAuditButtonProps {
  readonly merchantName: string;
  readonly platform: string;
  readonly platformShopId: string;
  readonly isOfficial: boolean;
  /** Null for a store with no data to score (DOS/Rate#1484). */
  readonly trustScore: number | null;
  readonly trustLevelLabel: string;
  /** Null when the seller has no DOSafe score (DOS/Rate#1479). */
  readonly dosafeRiskScore: number | null;
  /** Null when the seller has no measured review seeding risk (DOS/Rate#1821). */
  readonly reviewSeedingRiskScore: number | null;
  readonly authenticReviews: number;
  readonly totalReviews: number;
  readonly flaggedReviews: number;
  readonly productCount: number;
  readonly genuineDealCount?: number;
  readonly fakeSaleTrapCount?: number;
}

type SanitizedMerchantAuditFields = {
  safeMerchantName: string;
  safePlatform: string;
  safeShopId: string;
  isOfficial: boolean;
  safeTrustScore: number | null;
  safeTrustLevelLabel: string;
  safeDosafeRisk: number | null;
  safeSeedingRisk: number | null;
  safeTotalReviews: number;
  safeAuthenticReviews: number;
  safeFlaggedReviews: number;
  safeProductCount: number;
  safeGenuineDeals: number;
  safeFakeTraps: number;
};

function sanitizeMerchantAuditFields(
  props: MerchantShareAuditButtonProps
): SanitizedMerchantAuditFields {
  const safeMerchantName = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'merchantName'),
    'Unknown'
  );
  const safePlatform = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'platform'),
    'shopee',
    32
  );
  const safeShopId = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'platformShopId'),
    'shop',
    80
  );
  const safeTrustLevelLabel = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'trustLevelLabel'),
    '-',
    80
  );
  const safeTrustScore = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'trustScore')
  );
  const safeDosafeRisk = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'dosafeRiskScore')
  );
  const safeSeedingRisk = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'reviewSeedingRiskScore')
  );
  const safeTotalReviews = sanitizeMerchantCount(
    readSafeOwnProp(props, 'totalReviews')
  );
  const rawAuthenticCount = sanitizeMerchantCount(
    readSafeOwnProp(props, 'authenticReviews')
  );
  const safeAuthenticReviews = Math.min(
    safeTotalReviews > 0 ? safeTotalReviews : rawAuthenticCount,
    rawAuthenticCount
  );
  const safeFlaggedReviews = sanitizeMerchantCount(
    readSafeOwnProp(props, 'flaggedReviews')
  );
  const safeProductCount = sanitizeMerchantCount(
    readSafeOwnProp(props, 'productCount')
  );
  const safeGenuineDeals = sanitizeMerchantCount(
    readSafeOwnProp(props, 'genuineDealCount') ?? 0
  );
  const safeFakeTraps = sanitizeMerchantCount(
    readSafeOwnProp(props, 'fakeSaleTrapCount') ?? 0
  );
  return {
    safeMerchantName,
    safePlatform,
    safeShopId,
    isOfficial: readSafeOwnProp(props, 'isOfficial') === true,
    safeTrustScore,
    safeTrustLevelLabel,
    safeDosafeRisk,
    safeSeedingRisk,
    safeTotalReviews,
    safeAuthenticReviews,
    safeFlaggedReviews,
    safeProductCount,
    safeGenuineDeals,
    safeFakeTraps,
  };
}

export type MerchantAuditTranslateFn = (
  key:
    | 'mdHeading'
    | 'mdCategoryLine'
    | 'officialMallLabel'
    | 'standardShopLabel'
    | 'mdTrustLineNoData'
    | 'mdTrustLine'
    | 'mdDosafeLineNoData'
    | 'mdDosafeLine'
    | 'mdSeedingLine'
    | 'mdSeedingLineNoReviews'
    | 'riskReviewLabel'
    | 'reviewRiskNoDataShort'
    | 'mdRadarLine'
    | 'mdAuthenticLine'
    | 'mdAuthenticLineNoReviews'
    | 'mdProductsLine'
    | 'mdUrlLine',
  values?: Record<string, string | number>
) => string;

export function buildMerchantAuditMarkdown(
  props: MerchantShareAuditButtonProps,
  t: MerchantAuditTranslateFn,
  profileUrl: string
): string {
  if (typeof t !== 'function') return '';
  const f = sanitizeMerchantAuditFields(props);
  const safeProfileUrl = sanitizeMerchantAuditProfileUrl(profileUrl);
  const authenticPct = computeAuthenticReviewPercentage(
    f.safeAuthenticReviews,
    f.safeTotalReviews
  );
  const lines = [
    t('mdHeading', {
      name: f.safeMerchantName,
      platform: f.safePlatform.toUpperCase(),
    }),
    t('mdCategoryLine', {
      type: f.isOfficial ? t('officialMallLabel') : t('standardShopLabel'),
      shopId: f.safeShopId,
    }),
    f.safeTrustScore == null
      ? t('mdTrustLineNoData')
      : t('mdTrustLine', {
          score: f.safeTrustScore,
          label: f.safeTrustLevelLabel,
        }),
    f.safeDosafeRisk == null
      ? t('mdDosafeLineNoData')
      : t('mdDosafeLine', { score: f.safeDosafeRisk }),
    // Never coerce null/unknown review seeding risk to 0/100 (DOS/Rate#1249, #1821).
    f.safeSeedingRisk == null
      ? f.safeTotalReviews > 0
        ? `- **${t('riskReviewLabel')}:** ${t('reviewRiskNoDataShort').toLowerCase()}`
        : t('mdSeedingLineNoReviews')
      : t('mdSeedingLine', { score: f.safeSeedingRisk }),
    t('mdRadarLine', {
      genuine: f.safeGenuineDeals,
      traps: f.safeFakeTraps,
    }),
    f.safeTotalReviews > 0
      ? t('mdAuthenticLine', {
          pct: authenticPct,
          auth: f.safeAuthenticReviews,
          total: f.safeTotalReviews,
          flagged: f.safeFlaggedReviews,
        })
      : t('mdAuthenticLineNoReviews'),
    t('mdProductsLine', { count: f.safeProductCount }),
    t('mdUrlLine', { url: safeProfileUrl }),
  ];
  return lines.join('\n');
}

export function buildMerchantAuditCsv(
  props: MerchantShareAuditButtonProps
): string {
  const f = sanitizeMerchantAuditFields(props);
  const headers = [
    'MerchantName',
    'Platform',
    'ShopID',
    'Tier',
    'TrustScore(/100)',
    'TrustLevel',
    'DOSafeRisk(/100)',
    'SeedingRisk(/100)',
    'GenuineDeals60D',
    'FakeSaleTraps60D',
    'AuthenticReviews',
    'TotalReviews',
    'FlaggedReviews',
    'TrackedProducts',
  ];
  const row = [
    f.safeMerchantName,
    f.safePlatform.toUpperCase(),
    f.safeShopId,
    f.isOfficial ? 'Official Mall' : 'Standard',
    // Empty for a store with no data (DOS/Rate#1484).
    f.safeTrustScore ?? '',
    f.safeTrustLevelLabel,
    // Empty without a DOSafe score (DOS/Rate#1479).
    f.safeDosafeRisk ?? '',
    // Empty without measured review seeding risk (DOS/Rate#1258, #1821).
    f.safeSeedingRisk ?? '',
    f.safeGenuineDeals,
    f.safeFakeTraps,
    f.safeAuthenticReviews,
    f.safeTotalReviews,
    f.safeFlaggedReviews,
    f.safeProductCount,
  ];
  return `\uFEFF${headers.map(escapeCsvCell).join(',')}\n${row.map(escapeCsvCell).join(',')}`;
}

export function buildMerchantAuditJson(
  props: MerchantShareAuditButtonProps,
  exportedAt = new Date().toISOString()
) {
  const f = sanitizeMerchantAuditFields(props);
  return {
    source: 'Rate.vn seller risk summary',
    exportedAt,
    merchant: {
      name: f.safeMerchantName,
      platform: f.safePlatform,
      platformShopId: f.safeShopId,
      isOfficial: f.isOfficial,
      trustScore: f.safeTrustScore,
      trustLevelLabel: f.safeTrustLevelLabel,
      dosafeRiskScore: f.safeDosafeRisk,
      reviewSeedingRiskScore: f.safeSeedingRisk,
      genuineDealCount: f.safeGenuineDeals,
      fakeSaleTrapCount: f.safeFakeTraps,
      authenticReviews: f.safeAuthenticReviews,
      totalReviews: f.safeTotalReviews,
      flaggedReviews: f.safeFlaggedReviews,
      productCount: f.safeProductCount,
    },
  };
}

export default function MerchantShareAuditButton(
  props: MerchantShareAuditButtonProps
) {
  const t = useTranslations('merchants');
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
    readSafeOwnProp(props, 'platform'),
    'shopee',
    32
  );
  const safeShopId = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'platformShopId'),
    'shop',
    80
  );
  const downloadFileBase = `rate-merchant-${sanitizeMerchantDownloadSlug(safePlatform, 'platform')}-${sanitizeMerchantDownloadSlug(safeShopId, 'shop')}`;

  const handleCopyMerchantMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      const md = buildMerchantAuditMarkdown(
        props,
        (key, values) => t(key, values),
        `${window.location.origin}${window.location.pathname}`
      );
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
      const csvContent = buildMerchantAuditCsv(props);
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
      const payload = buildMerchantAuditJson(props);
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
        title={t('shareBtnTitle')}
      >
        {copiedMd ? t('shareCopiedMd') : t('shareCopyMd')}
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
        title={t('shareCopyUrlTitle')}
      >
        {copiedUrl ? t('shareCopiedUrl') : t('shareCopyUrl')}
      </Button>
    </div>
  );
}
