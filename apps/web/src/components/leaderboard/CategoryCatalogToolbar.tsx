'use client';

import '@/components/elementary/export-menu.css';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExportMenu from '@/components/elementary/ExportMenu';
import { trimOuterChars } from '@/lib/string-trim';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  formatListingPrice,
  formatNumber,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
  formatStarsText,
} from '@/lib/rating-display';
import type { MasterProduct } from '@/lib/rate-domain';
import {
  MAX_VALID_VND_PRICE,
  catalogRowSlug,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import {
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  RADAR_CSV_HEADERS,
  type CrossPlatformDealRadarResponse,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import type { CatalogToolbarRow } from '@/lib/catalog-toolbar-row';

const CATALOG_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const SAFE_CATALOG_VERSUS_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_CATALOG_VERSUS_SLUG_KEYS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'false',
  'true',
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);

function isSafeCatalogVersusSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    SAFE_CATALOG_VERSUS_SLUG_RE.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_CATALOG_VERSUS_SLUG_KEYS.has(slug.toLowerCase())
  );
}

export function lookupCatalogOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (
    !map ||
    typeof map !== 'object' ||
    Array.isArray(map) ||
    typeof slug !== 'string' ||
    !slug ||
    !Object.hasOwn(map, slug)
  ) {
    return undefined;
  }
  const val = map[slug];
  return typeof val === 'string' && val ? val : undefined;
}

function setCatalogOwnSlug(
  map: Record<string, string>,
  slug: string,
  value: string
): void {
  if (slug === '__proto__') {
    Object.defineProperty(map, slug, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    map[slug] = value;
  }
}

function resolveCatalogVersusSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (typeof slug !== 'string' || !slug) return '';
  const mapped = lookupCatalogOwnSlug(itemSlugBySlug, slug);
  return isSafeCatalogVersusSlug(mapped) &&
    !mapped.toLowerCase().includes('-vs-')
    ? mapped
    : slug;
}

function canBeCatalogVersusSide(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slug !== 'string' || !slug) return false;
  if (
    lookupCatalogOwnSlug(itemSlugBySlug, slug)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const side = resolveCatalogVersusSideSlug(slug, itemSlugBySlug);
  return isSafeCatalogVersusSlug(side) && !side.toLowerCase().includes('-vs-');
}

export function isValidCatalogVersusPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (
    typeof slugA !== 'string' ||
    typeof slugB !== 'string' ||
    !slugA ||
    !slugB ||
    slugA.toLowerCase() === slugB.toLowerCase()
  ) {
    return false;
  }
  if (
    !canBeCatalogVersusSide(slugA, itemSlugBySlug) ||
    !canBeCatalogVersusSide(slugB, itemSlugBySlug)
  ) {
    return false;
  }
  const rawItemA = lookupCatalogOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupCatalogOwnSlug(itemSlugBySlug, slugB);
  if (
    rawItemA &&
    rawItemB &&
    rawItemA.toLowerCase() === rawItemB.toLowerCase()
  ) {
    return false;
  }
  const sideA = resolveCatalogVersusSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveCatalogVersusSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return false;
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return isParseableVersusPair(first, second);
}

export function sanitizeCatalogToolbarText(
  value: unknown,
  fallback = '',
  maxLen = 160
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replace(CATALOG_CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function sanitizeCatalogPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const sanitized = sanitizeCurrencyPriceValue(num, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : 0;
}

export function sanitizeCatalogCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

export function sanitizeCatalogDownloadSlug(
  value: unknown,
  fallback = 'catalog'
): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value
    .replace(CATALOG_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const slug = trimOuterChars(normalized, '-').slice(0, 80);
  return slug || fallback;
}

export function resolveCatalogExportSlug(
  p: { slug: string; item_slug?: string },
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  const mapped = lookupCatalogOwnSlug(itemSlugBySlug, p.slug);
  const raw = mapped || catalogRowSlug(p);
  return sanitizeCatalogToolbarText(raw, '', 120);
}

export function buildCatalogJsonProductEntry(
  p: CatalogToolbarRow,
  rank: number,
  signal: RadarSignal | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  fallbackCategorySlug?: string | null
) {
  const rawUser = resolveCompareEffectiveUserRating(p);
  const expertScore10 = resolveCompareExpertRating10(p);
  const expertScoreOrigin = readExpertScoreOrigin(p);
  const currency = resolveCatalogExportCurrency(p, fallbackCategorySlug);
  const minPrice = sanitizeCatalogPriceVnd(p.min_price, currency);
  return {
    rank,
    slug: resolveCatalogExportSlug(p, itemSlugBySlug),
    name: sanitizeCatalogToolbarText(p.name, 'Unknown'),
    brand: sanitizeCatalogToolbarText(p.brand, '', 80),
    userRating: rawUser > 0 ? rawUser : null,
    ratingScore5: rawUser > 0 ? displayedScore5(rawUser) : null,
    expertRating: expertScore10,
    ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
    currency,
    minPrice,
    minPriceVnd: minPrice,
    dealRadar: radarExportFields(signal),
  };
}

export function buildCatalogItemSlugMap(
  products: readonly CatalogToolbarRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map: Record<string, string> = {};
  if (
    itemSlugBySlug &&
    typeof itemSlugBySlug === 'object' &&
    !Array.isArray(itemSlugBySlug)
  ) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setCatalogOwnSlug(map, slug, itemSlug);
      }
    }
  }
  for (const p of products) {
    if (!p || typeof p.slug !== 'string' || !p.slug) continue;
    const rowSlug = catalogRowSlug(p);
    if (rowSlug && rowSlug !== p.slug && !Object.hasOwn(map, p.slug)) {
      setCatalogOwnSlug(map, p.slug, rowSlug);
    }
  }
  return map;
}

export type CatalogExportCurrencyMode = 'VND' | 'PCT' | 'MIXED';

function resolveExplicitMasterCategorySlug(
  p: Pick<MasterProduct, 'category_id' | 'metadata' | 'specifications'>
): string | null {
  const meta =
    p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)
      ? (p.metadata as Record<string, unknown>)
      : null;
  const specs =
    p.specifications &&
    typeof p.specifications === 'object' &&
    !Array.isArray(p.specifications)
      ? (p.specifications as Record<string, unknown>)
      : null;
  for (const candidate of [
    meta?.category_slug,
    specs?.category_slug,
    p.category_id,
  ]) {
    if (typeof candidate !== 'string') continue;
    const cleaned = candidate
      .replace(CATALOG_CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (isCanonicalCategorySlug(cleaned)) return cleaned;
  }
  return null;
}

function resolveCatalogExportCurrency(
  p: Pick<
    MasterProduct,
    'slug' | 'name' | 'model' | 'category_id' | 'metadata' | 'specifications'
  >,
  fallbackCategorySlug?: string | null
): 'VND' | 'PCT' {
  const direct = resolveListingPriceCurrency({ master: p });
  if (direct === 'PCT') return 'PCT';
  const meta =
    p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)
      ? (p.metadata as Record<string, unknown>)
      : null;
  const hasExplicitCurrency =
    typeof meta?.currency === 'string' && meta.currency.trim().length > 0;
  const hasExplicitMasterCategory = Boolean(
    hasExplicitCurrency || resolveExplicitMasterCategorySlug(p)
  );
  if (!hasExplicitMasterCategory && fallbackCategorySlug) {
    return resolveListingPriceCurrency({
      categorySlug: fallbackCategorySlug,
      master: p,
    });
  }
  return direct;
}

export function resolveCatalogCsvCurrencyMode(
  products: readonly CatalogToolbarRow[],
  fallbackCategorySlug?: string | null
): CatalogExportCurrencyMode {
  if (products.length === 0) {
    return fallbackCategorySlug
      ? resolveListingPriceCurrency({ categorySlug: fallbackCategorySlug })
      : 'VND';
  }
  let hasVnd = false;
  let hasPct = false;
  for (const p of products) {
    const cur = resolveCatalogExportCurrency(p, fallbackCategorySlug);
    if (cur === 'PCT') hasPct = true;
    else hasVnd = true;
    if (hasVnd && hasPct) return 'MIXED';
  }
  return hasPct ? 'PCT' : 'VND';
}

export function buildCatalogCsvHeaders(
  currencyMode: CatalogExportCurrencyMode = 'VND',
  options?: { readonly isAutomatedBenchmarkOnly?: boolean }
): string[] {
  const minPriceHeader =
    currencyMode === 'PCT'
      ? 'MinPricePCT'
      : currencyMode === 'MIXED'
        ? 'MinPrice'
        : 'MinPriceVND';
  const maxPriceHeader =
    currencyMode === 'PCT'
      ? 'MaxPricePCT'
      : currencyMode === 'MIXED'
        ? 'MaxPrice'
        : 'MaxPriceVND';
  return [
    'Rank',
    'Slug',
    'Name',
    'Brand',
    'Category',
    'UserRating5',
    options?.isAutomatedBenchmarkOnly
      ? 'AutomatedBenchmarkRating5'
      : 'ExpertRating5',
    'AuthenticReviewCount',
    'MerchantCount',
    minPriceHeader,
    maxPriceHeader,
    ...RADAR_CSV_HEADERS,
    'PriceCurrency',
  ];
}

export function buildCatalogCsvRow(
  p: CatalogToolbarRow,
  rank: number,
  safeCategorySlug: string,
  radar: RadarSignal | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string[] {
  const rawUser = resolveCompareEffectiveUserRating(p);
  const userRating = rawUser > 0 ? rawUser : null;
  const expertStars5 = expertScore10ToStars5(resolveCompareExpertRating10(p));
  const currency = resolveCatalogExportCurrency(p, safeCategorySlug);
  const minPrice = sanitizeCatalogPriceVnd(p.min_price, currency);
  const maxPrice = sanitizeCatalogPriceVnd(p.max_price, currency);
  return [
    String(rank),
    resolveCatalogExportSlug(p, itemSlugBySlug),
    sanitizeCatalogToolbarText(p.name, 'Unknown'),
    sanitizeCatalogToolbarText(p.brand, '', 80),
    safeCategorySlug,
    userRating != null ? formatScoreFixed(displayedScore5(userRating), 1) : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    String(
      sanitizeCatalogCount(p.authentic_review_count || p.total_reviews || 0)
    ),
    String(sanitizeCatalogCount(p.merchant_count)),
    minPrice > 0 ? String(minPrice) : '',
    maxPrice > 0 ? String(maxPrice) : '',
    ...radarCsvCells(radar),
    currency,
  ];
}

export type CatalogMarkdownKey =
  | 'toolbar.mdTitle'
  | 'toolbar.mdColModel'
  | 'toolbar.mdColBrand'
  | 'toolbar.mdColUserRating'
  | 'toolbar.mdColExpertScore'
  | 'toolbar.mdColAutomatedBenchmarkScore'
  | 'toolbar.mdColAuthenticReviews'
  | 'toolbar.mdColMinPrice'
  | 'toolbar.mdColPriceSignal'
  | 'toolbar.unratedText';

export function formatCatalogMarkdownPriceHeader(
  rawVndHeader: string,
  currencyMode: CatalogExportCurrencyMode
): string {
  if (currencyMode === 'VND') return rawVndHeader;
  const trimmed = rawVndHeader.trim();
  const base =
    trimmed.replace(/(?<!\s)\s*\((?:VND|VNĐ)\)$/i, '').trim() || rawVndHeader;
  return currencyMode === 'PCT' ? `${base} (PCT)` : base;
}

export function buildCatalogMarkdown(
  products: readonly CatalogToolbarRow[],
  categoryTitle: string,
  radarFor: (slug: string) => RadarSignal | null | undefined,
  locale: string,
  t: (
    key: CatalogMarkdownKey,
    values?: Record<string, string | number>
  ) => string,
  fallbackCategorySlug?: string | null
): string {
  const safeTitle = sanitizeCatalogToolbarText(
    categoryTitle,
    'smartphones',
    120
  );
  const currencyMode = resolveCatalogCsvCurrencyMode(
    products,
    fallbackCategorySlug
  );
  const minPriceHeader = formatCatalogMarkdownPriceHeader(
    sanitizeCatalogToolbarText(t('toolbar.mdColMinPrice'), 'Min price (VND)'),
    currencyMode
  );
  const expertScoredRows = products.filter(
    (p) => resolveCompareExpertRating10(p) != null
  );
  const allAutomatedBenchmark =
    expertScoredRows.length > 0 &&
    expertScoredRows.every((p) => isRecordAutomatedBenchmarkOnly(p));
  const headers = [
    '#',
    sanitizeCatalogToolbarText(t('toolbar.mdColModel'), 'Item'),
    sanitizeCatalogToolbarText(t('toolbar.mdColBrand'), 'Brand'),
    sanitizeCatalogToolbarText(
      t('toolbar.mdColUserRating'),
      'User rating (/5.0)'
    ),
    sanitizeCatalogToolbarText(
      allAutomatedBenchmark
        ? t('toolbar.mdColAutomatedBenchmarkScore')
        : t('toolbar.mdColExpertScore'),
      allAutomatedBenchmark
        ? 'Automated benchmark score (5-star scale)'
        : 'Expert score (5-star scale)'
    ),
    sanitizeCatalogToolbarText(
      t('toolbar.mdColAuthenticReviews'),
      'Authentic reviews'
    ),
    minPriceHeader,
    sanitizeCatalogToolbarText(t('toolbar.mdColPriceSignal'), 'Price signal'),
  ];
  const sep = headers.map(() => '---');
  const rows = products.map((p, idx) => {
    const rawUser = resolveCompareEffectiveUserRating(p);
    const userRating = rawUser > 0 ? rawUser : null;
    const expertScore10 = resolveCompareExpertRating10(p);
    const radar = radarFor(p.slug);
    const cleanFallback =
      typeof fallbackCategorySlug === 'string'
        ? fallbackCategorySlug
            .replace(CATALOG_CONTROL_CHARS_RE, '')
            .trim()
            .toLowerCase()
        : '';
    const productCategorySlug =
      resolveExplicitMasterCategorySlug(p) ||
      (isCanonicalCategorySlug(cleanFallback)
        ? cleanFallback
        : getMasterProductCategorySlug(p));
    const currency = resolveCatalogExportCurrency(p, fallbackCategorySlug);
    const minPrice = sanitizeCatalogPriceVnd(p.min_price, currency);
    const authReviews = sanitizeCatalogCount(
      p.authentic_review_count || p.total_reviews || 0
    );
    return [
      String(idx + 1),
      sanitizeCatalogToolbarText(p.name, 'Unknown'),
      sanitizeCatalogToolbarText(p.brand, '-', 80),
      userRating != null
        ? formatStarsText(displayedScore5(userRating), locale)
        : t('toolbar.unratedText'),
      formatExpertStarsText(expertScore10, locale) ?? t('toolbar.unratedText'),
      formatNumber(authReviews, locale),
      minPrice > 0
        ? formatListingPrice(minPrice, currency, locale, {
            categorySlug: productCategorySlug,
          })
        : '-',
      radarMarkdownCell(radar, locale),
    ];
  });

  return [
    t('toolbar.mdTitle', { title: safeTitle, count: products.length }),
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

interface CategoryCatalogToolbarProps {
  readonly categorySlug: string;
  readonly categoryTitle: string;
  readonly products: readonly CatalogToolbarRow[];
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
}

export default function CategoryCatalogToolbar({
  categorySlug,
  categoryTitle,
  products,
  dealRadar,
  itemSlugBySlug,
}: CategoryCatalogToolbarProps) {
  const t = useTranslations('catalog');
  const locale = useLocale();
  const [slugA, setSlugA] = useState<string>('');
  const [slugB, setSlugB] = useState<string>('');
  const [copiedCatalogMd, setCopiedCatalogMd] = useState(false);

  const radarIndex = useDealRadarIndex(dealRadar);
  const radarFor = (slug: string) => getRadarSignal(radarIndex, slug);

  const safeCategorySlug = sanitizeCatalogDownloadSlug(
    categorySlug,
    'smartphones'
  );
  const safeCategoryTitle = sanitizeCatalogToolbarText(
    categoryTitle,
    safeCategorySlug,
    120
  );

  const resolvedItemSlugBySlug = useMemo(
    () => buildCatalogItemSlugMap(products, itemSlugBySlug),
    [products, itemSlugBySlug]
  );

  const validCandidates = useMemo(
    () =>
      products.filter((p) =>
        canBeCatalogVersusSide(p.slug, resolvedItemSlugBySlug)
      ),
    [products, resolvedItemSlugBySlug]
  );

  const selectableProductsA = useMemo(
    () =>
      validCandidates.filter((pA) =>
        validCandidates.some((pB) =>
          isValidCatalogVersusPair(pA.slug, pB.slug, resolvedItemSlugBySlug)
        )
      ),
    [validCandidates, resolvedItemSlugBySlug]
  );

  const effectiveSlugA = useMemo(() => {
    if (slugA && selectableProductsA.some((p) => p.slug === slugA)) {
      return slugA;
    }
    return selectableProductsA[0]?.slug ?? '';
  }, [slugA, selectableProductsA]);

  const selectableProductsB = useMemo(() => {
    if (!effectiveSlugA) return [];
    return validCandidates.filter((p) =>
      isValidCatalogVersusPair(effectiveSlugA, p.slug, resolvedItemSlugBySlug)
    );
  }, [effectiveSlugA, validCandidates, resolvedItemSlugBySlug]);

  const effectiveSlugB = useMemo(() => {
    if (slugB && selectableProductsB.some((p) => p.slug === slugB)) {
      return slugB;
    }
    return selectableProductsB[0]?.slug ?? '';
  }, [slugB, selectableProductsB]);

  const handleCopyCatalogMarkdown = async () => {
    if (typeof navigator === 'undefined' || products.length === 0) return;
    const md = buildCatalogMarkdown(
      products,
      safeCategoryTitle,
      radarFor,
      locale,
      t,
      safeCategorySlug
    );

    try {
      await navigator.clipboard.writeText(md);
      setCopiedCatalogMd(true);
      setTimeout(() => setCopiedCatalogMd(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadCatalogCsv = () => {
    if (typeof document === 'undefined' || products.length === 0) return;
    const expertScored = products.filter(
      (p) => resolveCompareExpertRating10(p) !== null
    );
    const allAutomated =
      expertScored.length > 0 &&
      expertScored.every((p) => isRecordAutomatedBenchmarkOnly(p));
    const headers = buildCatalogCsvHeaders(
      resolveCatalogCsvCurrencyMode(products, safeCategorySlug),
      { isAutomatedBenchmarkOnly: allAutomated }
    );
    const rows = products.map((p, idx) =>
      buildCatalogCsvRow(
        p,
        idx + 1,
        safeCategorySlug,
        radarFor(p.slug),
        resolvedItemSlugBySlug
      )
    );

    const csvContent =
      '\uFEFF' +
      [
        headers.map(escapeCsvCell).join(','),
        ...rows.map((r) => r.map(escapeCsvCell).join(',')),
      ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-catalog-${safeCategorySlug}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadCategoryJson = () => {
    if (typeof document === 'undefined' || products.length === 0) return;
    const payload = {
      source: 'Rate.vn Category Catalog',
      categorySlug: safeCategorySlug,
      categoryTitle: safeCategoryTitle,
      exportedAt: new Date().toISOString(),
      productCount: products.length,
      products: products.map((p, idx) =>
        buildCatalogJsonProductEntry(
          p,
          idx + 1,
          radarFor(p.slug),
          resolvedItemSlugBySlug,
          safeCategorySlug
        )
      ),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-catalog-${safeCategorySlug}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  if (products.length === 0) return null;

  return (
    <Card className="rate-catalog-toolbar mb-[16px] px-[16px] py-[14px]">
      <div className="flex flex-wrap items-center justify-between gap-x-[8px] gap-y-[12px]">
        {effectiveSlugA &&
        effectiveSlugB &&
        isValidCatalogVersusPair(
          effectiveSlugA,
          effectiveSlugB,
          resolvedItemSlugBySlug
        ) ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[8px]">
            <span className="text-[14px] font-semibold text-fg-primary">
              {t('toolbar.quick1v1Label', { title: safeCategoryTitle })}
            </span>
            <Select
              size="sm"
              className="w-auto max-w-[190px] text-[14px]"
              value={effectiveSlugA}
              onChange={(e) => setSlugA(e.target.value)}
              aria-label={t('toolbar.selectDeviceAAria')}
            >
              {selectableProductsA.map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </Select>
            <span
              className="text-[var(--rate-text-min)] font-bold text-fg-muted uppercase"
              aria-hidden="true"
            >
              vs
            </span>
            <Select
              size="sm"
              className="w-auto max-w-[190px] text-[14px]"
              value={effectiveSlugB}
              onChange={(e) => setSlugB(e.target.value)}
              aria-label={t('toolbar.selectDeviceBAria')}
            >
              {selectableProductsB.map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </Select>
            <Button variant="primary" size="sm" asChild>
              <IntentLink
                href={versusHref(
                  effectiveSlugA,
                  effectiveSlugB,
                  resolvedItemSlugBySlug
                )}
                data-testid="catalog-1v1-go-btn"
              >
                {t('toolbar.versusGoBtn')}
              </IntentLink>
            </Button>
          </div>
        ) : (
          <div />
        )}

        <ExportMenu label={t('toolbar.exportMenu')} className="ml-auto">
          {(close) => (
            <>
              <button
                type="button"
                onClick={handleCopyCatalogMarkdown}
                data-testid="copy-catalog-md-btn"
              >
                {copiedCatalogMd
                  ? t('toolbar.copiedMdBtn')
                  : t('toolbar.copyMdBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  handleDownloadCatalogCsv();
                  close();
                }}
                data-testid="download-catalog-csv-btn"
              >
                {t('toolbar.exportCsvBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  handleDownloadCategoryJson();
                  close();
                }}
                data-testid="download-catalog-json-btn"
              >
                {t('toolbar.exportJsonBtn')}
              </button>
            </>
          )}
        </ExportMenu>
      </div>
    </Card>
  );
}
