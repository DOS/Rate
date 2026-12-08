'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Button } from '@/components/ui/button';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
} from '@/lib/rate-domain';
import {
  collapseWhitespace,
  formatListingPrice,
  formatNumber,
  hasListingUnitSuffix,
  formatPlainDecimal,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
  roundScore,
} from '@/lib/rating-display';
import {
  buildOgTruthCardPath,
  isValidOgSlug,
  isValidOgVariantKey,
} from '@/lib/seo';

interface ProductShareAuditButtonProps {
  readonly slug?: string;
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: 'VND' | 'PCT';
  readonly categorySlug?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal;
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LONE_SURROGATE_TEST_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const CONTROL_CHAR_TEST_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const DEFAULT_SHARE_AUDIT_URL = 'https://rate.vn';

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

function toSafeFiniteNonNeg(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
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
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

export function sanitizeShareAuditUrl(
  rawUrl: unknown,
  fallback = DEFAULT_SHARE_AUDIT_URL
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback
      ? fallback
      : DEFAULT_SHARE_AUDIT_URL;
  if (
    typeof rawUrl !== 'string' ||
    LONE_SURROGATE_TEST_RE.test(rawUrl) ||
    /[\s\p{Cc}\\]/u.test(rawUrl)
  ) {
    return safeFallback;
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    trimmed.startsWith('//') ||
    /(?:^|\/)\.\.(?:\/|$|[?#])/i.test(trimmed) ||
    /%2e%2e|%5c/i.test(trimmed)
  ) {
    return safeFallback;
  }
  try {
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    if (!isAbsolute && !trimmed.startsWith('/')) {
      return safeFallback;
    }
    const parsed = isAbsolute
      ? new URL(trimmed)
      : new URL(trimmed, DEFAULT_SHARE_AUDIT_URL);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return safeFallback;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return safeFallback;
    }
    return isAbsolute
      ? parsed.href
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return safeFallback;
  }
}

const PRODUCT_DETAIL_PATH_SLUG_RE = new RegExp(
  `^\\/(?:(?:vi|en|cs)\\/)?(?:${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([^/?#]+)\\/?$`,
  'i'
);

export function resolveShareAuditOgDownloadUrl(input: {
  readonly slug?: string | null;
  readonly pathname?: string | null;
  readonly search?: string | null;
  readonly locale?: string | null;
}): string | null {
  const rawSlug = readSafeOwnProp(input, 'slug');
  const rawPathname = readSafeOwnProp(input, 'pathname');
  const rawSearch = readSafeOwnProp(input, 'search');
  const rawLocale = readSafeOwnProp(input, 'locale');

  const explicitSlug =
    typeof rawSlug === 'string'
      ? rawSlug
          .replace(LONE_SURROGATE_RE, '')
          .replace(CONTROL_CHARS_RE, '')
          .trim()
      : '';
  let resolvedSlug = isValidOgSlug(explicitSlug, 120) ? explicitSlug : '';
  let resolvedVariant: string | null = null;

  if (!resolvedSlug && typeof rawPathname === 'string') {
    const cleanPathname = rawPathname
      .replace(LONE_SURROGATE_RE, '')
      .replace(CONTROL_CHARS_RE, '')
      .trim();
    const match = cleanPathname.match(PRODUCT_DETAIL_PATH_SLUG_RE);
    if (match?.[1]) {
      try {
        const decoded = decodeURIComponent(match[1])
          .replace(LONE_SURROGATE_RE, '')
          .replace(CONTROL_CHARS_RE, '')
          .trim();
        if (isValidOgSlug(decoded, 120)) {
          resolvedSlug = decoded;
        }
      } catch {
        // Ignore malformed percent-encoding in pathname.
      }
    }
    if (resolvedSlug && typeof rawSearch === 'string' && rawSearch) {
      const cleanSearch = rawSearch
        .replace(LONE_SURROGATE_RE, '')
        .replace(CONTROL_CHARS_RE, '');
      const rawVar = new URLSearchParams(cleanSearch).get('v');
      const cleanVar =
        typeof rawVar === 'string' ? rawVar.trim().toLowerCase() : '';
      if (isValidOgVariantKey(cleanVar)) {
        resolvedVariant = cleanVar;
      }
    }
  }

  if (!resolvedSlug) return null;
  return buildOgTruthCardPath({
    type: 'product',
    slug: resolvedSlug,
    variant: resolvedVariant,
    locale: typeof rawLocale === 'string' ? rawLocale : null,
    format: 'social',
    download: true,
  });
}

export function sanitizeShareAuditText(
  value: unknown,
  maxLength = 200,
  locale?: string | null
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : 200;
  const cleaned = collapseWhitespace(
    value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHARS_RE, ' '),
    locale
  ).trim();
  return sliceUtf16Safe(cleaned, safeMax);
}

// Markdown code spans cannot escape a backtick, so one in the text would end
// the span early; a straight quote keeps the value readable (#1099).
export function sanitizeShareAuditCodeSpan(
  value: unknown,
  maxLength = 200
): string {
  return sanitizeShareAuditText(value, maxLength).replace(/`/g, "'");
}

export type ShareAuditMarkdownTranslatorKey =
  | 'shareAuditPriceSources'
  | 'shareAuditPriceSourcesCurrency'
  | 'shareAuditUpdating'
  | 'shareAuditMdUserScoreVal'
  | 'shareAuditMdNoReviews'
  | 'shareAuditMdNoExpert'
  | 'shareAuditMdTitle'
  | 'shareAuditMdUserScore'
  | 'shareAuditMdExpertScore'
  | 'shareAuditMdKeySpecs'
  | 'shareAuditMdMinPrice'
  | 'shareAuditMdRadar'
  | 'shareAuditMdModelKey'
  | 'shareAuditMdUrl';

export function buildShareAuditMarkdown(params: {
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly categorySlug?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal | null;
  readonly url: string;
  readonly locale?: string | null;
  readonly t: (
    key: ShareAuditMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ) => string;
}): string {
  const rawLocale = readSafeOwnProp(params, 'locale');
  const locale =
    typeof rawLocale === 'string' && rawLocale.trim() ? rawLocale : 'vi';
  const rawName = readSafeOwnProp(params, 'name');
  const rawBrand = readSafeOwnProp(params, 'brand');
  const rawModelKey = readSafeOwnProp(params, 'modelKey');
  const rawKeySpecLine = readSafeOwnProp(params, 'keySpecLine');
  const rawCurrency = readSafeOwnProp(params, 'currency');
  const rawCategorySlug = readSafeOwnProp(params, 'categorySlug');
  const rawRadarSignal = readSafeOwnProp(params, 'radarSignal') as
    RadarSignal | null | undefined;
  const rawUrl = readSafeOwnProp(params, 'url');
  const t = readSafeOwnProp(params, 't') as typeof params.t;
  if (typeof t !== 'function') return '';

  const {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
  } = normalizeShareAuditFields(params);
  const safeName = sanitizeShareAuditText(rawName, 160, locale);
  const safeBrand = sanitizeShareAuditText(rawBrand, 80, locale);
  const safeKeySpecLine = rawKeySpecLine
    ? sanitizeShareAuditText(rawKeySpecLine, 240, locale)
    : '';
  const safeCurrency = typeof rawCurrency === 'string' ? rawCurrency : null;
  const safeCategorySlug =
    typeof rawCategorySlug === 'string' ? rawCategorySlug : null;
  const safeUrl = sanitizeShareAuditUrl(rawUrl);
  const hasCustomUnit = hasListingUnitSuffix(safeCurrency, safeCategorySlug);
  const priceStr =
    safeMinPriceVnd > 0
      ? hasCustomUnit
        ? t('shareAuditPriceSourcesCurrency', {
            price: formatListingPrice(safeMinPriceVnd, safeCurrency, locale, {
              categorySlug: safeCategorySlug,
            }),
            count: safeOfferCount,
          })
        : t('shareAuditPriceSources', {
            price: formatNumber(safeMinPriceVnd, locale),
            count: safeOfferCount,
          })
      : t('shareAuditUpdating');
  const userScoreStr =
    safeUserScore5 > 0
      ? t('shareAuditMdUserScoreVal', {
          score: formatPlainDecimal(
            formatScoreFixed(safeUserScore5, 2),
            locale
          ),
          count: safeAuthenticReviews,
        })
      : t('shareAuditMdNoReviews');
  const expertScoreStr =
    formatExpertStarsText(safeExpertScore10, locale) ??
    t('shareAuditMdNoExpert');
  const radarSignalLabel = rawRadarSignal
    ? radarLabel(rawRadarSignal, 0, locale)
    : '';
  const lines = [
    t('shareAuditMdTitle', { name: safeName, brand: safeBrand }),
    t('shareAuditMdUserScore', { score: userScoreStr }),
    t('shareAuditMdExpertScore', { score: expertScoreStr }),
    ...(safeKeySpecLine
      ? [t('shareAuditMdKeySpecs', { specs: safeKeySpecLine })]
      : []),
    t('shareAuditMdMinPrice', { price: priceStr }),
    ...(radarSignalLabel
      ? [t('shareAuditMdRadar', { signal: radarSignalLabel })]
      : []),
    t('shareAuditMdModelKey', {
      modelKey: sanitizeShareAuditCodeSpan(rawModelKey, 120),
    }),
    t('shareAuditMdUrl', { url: safeUrl }),
  ];
  return lines.join('\n');
}

export function normalizeShareAuditFields(input: {
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly offerCount: number;
}) {
  const rawUser = toSafeFiniteNonNeg(readSafeOwnProp(input, 'userScore5'));
  const safeUserScore5 =
    rawUser !== null && rawUser > 0 ? Math.min(5, rawUser) : 0;
  const rawExpert = toSafeFiniteNonNeg(readSafeOwnProp(input, 'expertScore10'));
  const safeExpertScore10 =
    rawExpert !== null && rawExpert > 0
      ? roundScore(Math.min(10, rawExpert <= 5 ? rawExpert * 2 : rawExpert), 1)
      : null;
  const rawReviews = toSafeFiniteNonNeg(
    readSafeOwnProp(input, 'authenticReviews')
  );
  const safeAuthenticReviews =
    rawReviews !== null && rawReviews > 0
      ? Math.min(10_000_000, Math.floor(rawReviews))
      : 0;
  const rawPrice = toSafeFiniteNonNeg(readSafeOwnProp(input, 'minPriceVnd'));
  const rawCurrency = readSafeOwnProp(input, 'currency');
  const safeMinPriceVnd =
    rawPrice !== null && rawPrice > 0 && rawPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(
          rawPrice,
          typeof rawCurrency === 'string' ? rawCurrency : null
        )
      : 0;
  const rawOffers = toSafeFiniteNonNeg(readSafeOwnProp(input, 'offerCount'));
  const safeOfferCount =
    rawOffers !== null && rawOffers > 0
      ? Math.min(10_000_000, Math.floor(rawOffers))
      : 0;
  const rawModelKey = readSafeOwnProp(input, 'modelKey');
  const normalizedModelKeyToken = (
    typeof rawModelKey === 'string'
      ? rawModelKey.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHARS_RE, '')
      : ''
  )
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const safeModelKeyToken =
    trimTrailingChars(
      trimOuterChars(normalizedModelKeyToken, '-').slice(0, 80),
      '-'
    ) || 'audit';

  return {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
    safeModelKeyToken,
  };
}

export default function ProductShareAuditButton({
  slug,
  name,
  brand,
  modelKey,
  userScore5,
  expertScore10,
  authenticReviews,
  minPriceVnd,
  currency,
  categorySlug,
  offerCount,
  keySpecLine,
  radarSignal,
}: ProductShareAuditButtonProps) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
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

  const {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
    safeModelKeyToken,
  } = normalizeShareAuditFields({
    modelKey,
    userScore5,
    expertScore10,
    authenticReviews,
    minPriceVnd,
    currency,
    offerCount,
  });

  const safeName = sanitizeShareAuditText(name, 160);
  const safeBrand = sanitizeShareAuditText(brand, 80);
  const safeModelKey = sanitizeShareAuditText(modelKey, 120);
  const safeKeySpecLine = keySpecLine
    ? sanitizeShareAuditText(keySpecLine, 240)
    : '';

  const handleCopyMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      if (!navigator.clipboard?.writeText) return;
      const md = buildShareAuditMarkdown({
        name,
        brand,
        modelKey,
        userScore5,
        expertScore10,
        authenticReviews,
        minPriceVnd,
        currency,
        categorySlug,
        offerCount,
        keySpecLine,
        radarSignal,
        url: sanitizeShareAuditUrl(window.location.href),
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
      await navigator.clipboard.writeText(
        sanitizeShareAuditUrl(window.location.href)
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

  const handleDownloadProductCsv = () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const headers = [
        t('shareAuditCsvColDevice'),
        t('shareAuditCsvColBrand'),
        t('shareAuditCsvColModelKey'),
        t('shareAuditCsvColUserScore'),
        t('shareAuditCsvColExpertScore'),
        t('shareAuditCsvColAuthenticReviews'),
        t('shareAuditCsvColMinPrice'),
        t('shareAuditCsvColOfferCount'),
        t('shareAuditCsvColKeySpecs'),
        ...(radarSignal ? RADAR_CSV_HEADERS : []),
      ];
      // Users read the CSV too: the expert score is in stars, like the page.
      const expertStars5 = expertScore10ToStars5(safeExpertScore10);
      const row = [
        safeName,
        safeBrand,
        safeModelKey,
        safeUserScore5 > 0 ? formatScoreFixed(safeUserScore5, 2) : '',
        expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
        safeAuthenticReviews,
        safeMinPriceVnd > 0 ? safeMinPriceVnd : '',
        safeOfferCount,
        safeKeySpecLine,
        ...(radarSignal ? radarCsvCells(radarSignal) : []),
      ];
      const csvContent = `\uFEFF${headers.map(escapeCsvCell).join(',')}\n${row.map(escapeCsvCell).join(',')}`;
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `rate-product-${safeModelKeyToken}.csv`;
      a.click();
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

  const handleDownloadProductJson = () => {
    if (typeof window === 'undefined') return;
    let objectUrl: string | null = null;
    try {
      const payload = {
        source: 'Rate.vn product summary',
        exportedAt: new Date().toISOString(),
        product: {
          name: safeName,
          brand: safeBrand,
          modelKey: safeModelKey,
          userScore5: safeUserScore5 > 0 ? safeUserScore5 : null,
          expertScore10: safeExpertScore10,
          authenticReviews: safeAuthenticReviews,
          currency: currency ?? 'VND',
          minPrice: safeMinPriceVnd,
          minPriceVnd: safeMinPriceVnd,
          offerCount: safeOfferCount,
          keySpecLine: safeKeySpecLine || null,
          dealRadar: radarSignal ? radarExportFields(radarSignal) : null,
        },
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8;',
      });
      objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `rate-product-${safeModelKeyToken}.json`;
      a.click();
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

  const handleDownloadTruthCardPng = () => {
    if (typeof window === 'undefined') return;
    try {
      const downloadUrl = resolveShareAuditOgDownloadUrl({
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
    }
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                handleDownloadTruthCardPng();
                close();
              }}
              title={t('shareAuditDownloadPngTitle')}
              data-testid="product-export-og-png-btn"
            >
              {t('shareAuditDownloadPngBtn')}
            </button>
            <button
              type="button"
              onClick={handleCopyMarkdown}
              title={t('shareAuditCopyMdTitle')}
            >
              {copiedMd ? t('shareAuditCopiedMdBtn') : t('shareAuditCopyMdBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadProductCsv();
                close();
              }}
              data-testid="product-export-csv-btn"
            >
              CSV
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadProductJson();
                close();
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
        onClick={handleCopyLink}
        title={t('shareAuditCopyLinkTitle')}
      >
        {copiedUrl ? t('shareAuditCopiedLinkBtn') : t('shareAuditCopyLinkBtn')}
      </Button>
    </div>
  );
}
