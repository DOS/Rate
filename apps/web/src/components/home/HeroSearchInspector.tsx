'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useLocale, useTranslations } from 'next-intl';
import {
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { useRouter } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import type { EntityType, KeySpecs } from '@repo/shared-data';
import type { HeroProductSuggestion } from '@/lib/hero-products';
import type { UrlInspectionResult } from '@/lib/rate-domain';
import {
  MAX_VALID_VND_PRICE,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  productImageUrl,
  resolveListingPriceCurrency,
  resolveMarketplaceAverageRating5,
} from '@/lib/rate-domain-shell';
import {
  toHeroMerchantSuggestions,
  type HeroMerchantSuggestion,
} from '@/lib/hero-merchants';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import { getRadarSignal } from '@/lib/deal-radar-client';
import { HomeCategoryIcon, HomeSpriteIcon } from './HomeIcon';
import ContentText from '@/components/elementary/ContentText';
import ProductImage from '@/components/elementary/ProductImage';
import SpecText from '@/components/elementary/SpecText';
import {
  formatListingPrice,
  formatPriceVnd,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import StarRating from '@/components/elementary/StarRating';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ListGroup, ListGroupItem } from '@/components/ui/list-group';
import type { HeroInspectPendingRequest } from './HeroInspectPanel';

export const HERO_SEARCH_LISTBOX_ID = 'hero-search-suggestions-listbox';
export const HERO_SEARCH_LISTBOX_HEADING_ID = 'hero-search-suggestions-heading';
export const HERO_SEARCH_MERCHANTS_HEADING_ID = 'hero-search-merchants-heading';
export const heroSearchOptionId = (index: number): string =>
  `hero-search-option-${index}`;

const LazyHeroInspectPanel = dynamic(() => import('./HeroInspectPanel'), {
  ssr: false,
  loading: () => (
    <div aria-busy="true">
      <div className="search-wrap min-h-[62px] rounded-[12px] border-[1px] border-solid border-ink-danger bg-surface p-[8px] shadow-md" />
      <div className="mt-[8px] min-h-[36px]" />
    </div>
  ),
});

interface HeroSearchInspectorProps {
  initialProducts: HeroProductSuggestion[];
  initialMerchants: HeroMerchantSuggestion[];
  initialMode?: 'search' | 'inspect';
  initialDropdownOpen?: boolean;
  initialInspectResult?: UrlInspectionResult | null;
}

const HERO_INSPECTOR_CONTROL_CHARS_RE = /\p{Cc}+/gu;
export const JSON_CONTENT_TYPE_RE = /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i;
const EXPLICIT_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const SHOPEE_ITEM_TOKEN_RE = /(?:^|[^a-z0-9])i\.\d+\.\d+(?:$|[^0-9])/i;
const UNSAFE_HERO_ID_CHAR_RE = /[/?#\\\s]/;

export const MAX_HERO_QUERY_LENGTH = 512;
export const MAX_HERO_INSPECT_INPUT_LENGTH = 2_048;
export const MAX_HERO_RESPONSE_BYTES = 1_048_576;
const MAX_HERO_CONTENT_TYPE_LEN = 512;
const MAX_HERO_EMPTY_STREAM_CHUNKS = 64;
const STRICT_HERO_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_HERO_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_HERO_READ = Symbol('aborted_hero_read');
const MAX_HERO_INITIAL_PRODUCTS = 500;
const MAX_HERO_INITIAL_MERCHANTS = 100;
const MAX_HERO_COUNT = 10_000_000;

/**
 * Known category slugs whose spec template omits `chip` in keySpecs.
 * Mirrors `@repo/shared-data/rules` `getCategorySpecTemplate` without pulling
 * the full shared-data rules bundle into the homepage initial JS chunk
 * (DOS/Rate#3826). Parity is locked by `home-cwv-payload.test.ts`.
 */
const HERO_NON_CHIP_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

/**
 * Known category slugs whose spec template sets `storage: false`.
 * Unknown slugs fall back to the smartphone template (`chip: true, storage: true`).
 */
const HERO_NON_STORAGE_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  ...HERO_NON_CHIP_CATEGORY_SLUGS,
  'earbuds',
  'tvs',
]);

export function heroCategoryShowsChipSpec(categorySlug: unknown): boolean {
  if (typeof categorySlug !== 'string') return true;
  const normalized = categorySlug.trim().toLowerCase();
  return !HERO_NON_CHIP_CATEGORY_SLUGS.has(normalized);
}

export function heroCategoryShowsStorageSpec(categorySlug: unknown): boolean {
  if (typeof categorySlug !== 'string') return true;
  const normalized = categorySlug.trim().toLowerCase();
  return !HERO_NON_STORAGE_CATEGORY_SLUGS.has(normalized);
}

const KNOWN_ECOMMERCE_HOSTS: ReadonlySet<string> = new Set([
  'shopee.vn',
  'lazada.vn',
  'tiki.vn',
  'tiktok.com',
  'cellphones.com.vn',
  'thegioididong.com',
  'dienmayxanh.com',
  'topzone.vn',
  'fptshop.com.vn',
  'hoanghamobile.com',
  'didongviet.vn',
  'phongvu.vn',
  'gearvn.com',
  'nguyenkim.com',
  'shopdunk.com',
  'hacom.vn',
  'clickbuy.com.vn',
  'viettelstore.vn',
  'pico.vn',
  'mediamart.vn',
  'memoryzone.com.vn',
  'anphatpc.com.vn',
]);

function isKnownEcommerceHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (KNOWN_ECOMMERCE_HOSTS.has(host)) return true;
  for (const domain of KNOWN_ECOMMERCE_HOSTS) {
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

export function sanitizeHeroSearchInput(
  value: unknown,
  maxLen = MAX_HERO_QUERY_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), MAX_HERO_INSPECT_INPUT_LENGTH)
      : MAX_HERO_QUERY_LENGTH;
  const bounded = sliceUtf16Safe(value, Math.max(limit * 4, 4_096));
  // Strip lone surrogates before control chars so sequences like
  // \uD800\u0000\uDC00 cannot recombine into an unintended surrogate pair.
  const cleaned = stripLoneSurrogates(bounded).replace(
    HERO_INSPECTOR_CONTROL_CHARS_RE,
    ''
  );
  return sliceUtf16Safe(cleaned, limit);
}

export function sanitizeHeroInspectInput(
  value: unknown,
  maxLen = MAX_HERO_INSPECT_INPUT_LENGTH
): string {
  return sanitizeHeroSearchInput(value, maxLen).trim();
}

export function parseSafeHeroHttpUrl(input: unknown): URL | null {
  const cleaned = sanitizeHeroInspectInput(
    input,
    MAX_HERO_INSPECT_INPUT_LENGTH
  );
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeHeroId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    trimmed === '.' ||
    trimmed === '..' ||
    UNSAFE_HERO_ID_CHAR_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function isLikelyEcommerceUrl(input: unknown): boolean {
  const cleaned = sanitizeHeroInspectInput(
    input,
    MAX_HERO_INSPECT_INPUT_LENGTH
  );
  if (!cleaned) return false;
  if (EXPLICIT_URL_SCHEME_RE.test(cleaned)) {
    return parseSafeHeroHttpUrl(cleaned) !== null;
  }
  if (cleaned.startsWith('//')) {
    const parsed = parseSafeHeroHttpUrl(`https:${cleaned}`);
    return (
      parsed !== null &&
      isKnownEcommerceHost(parsed.hostname) &&
      parsed.pathname.length > 1
    );
  }
  if (cleaned.includes('/')) {
    const parsed = parseSafeHeroHttpUrl(`https://${cleaned}`);
    if (
      parsed !== null &&
      isKnownEcommerceHost(parsed.hostname) &&
      parsed.pathname.length > 1
    ) {
      return true;
    }
  }
  return SHOPEE_ITEM_TOKEN_RE.test(cleaned);
}

export function sanitizeHeroInspectorCount(
  value: unknown,
  max = MAX_HERO_COUNT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed === null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? Math.floor(max)
      : MAX_HERO_COUNT;
  return normalizeZero(Math.min(safeMax, Math.floor(parsed)));
}

export function sanitizeHeroInspectorPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  const num = parseSafeDecimalNumber(value);
  if (num === null || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const safeCurrency =
    typeof currency === 'string'
      ? sanitizeInlineText(currency, 16, true)
      : null;
  const sanitized = sanitizeCurrencyPriceValue(num, safeCurrency);
  return Number.isFinite(sanitized) && sanitized > 0
    ? normalizeZero(sanitized)
    : 0;
}

export function formatHeroInspectorPriceVnd(
  value: unknown,
  locale?: string | null,
  options?: {
    currency?: string | null;
    categorySlug?: string | null;
    priceUnit?: string | null;
  }
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawCurrency = readSafeOwnProp(safeOptions, 'currency');
  const rawCategorySlug = readSafeOwnProp(safeOptions, 'categorySlug');
  const rawPriceUnit = readSafeOwnProp(safeOptions, 'priceUnit');
  const currencyInput = typeof rawCurrency === 'string' ? rawCurrency : null;
  const categorySlugInput =
    typeof rawCategorySlug === 'string'
      ? sanitizeInlineText(rawCategorySlug, 80, true) || null
      : null;
  const priceUnitInput =
    typeof rawPriceUnit === 'string'
      ? sanitizeInlineText(rawPriceUnit, 40, true) || null
      : null;
  const currency = normalizePriceCurrency(currencyInput);
  const safePrice = sanitizeHeroInspectorPriceVnd(value, currency);
  if (safePrice <= 0) return '-';
  const safeLocale =
    typeof locale === 'string' ? sanitizeInlineText(locale, 32, true) : null;
  if (currencyInput || categorySlugInput || priceUnitInput) {
    return formatListingPrice(safePrice, currency, safeLocale, {
      categorySlug: categorySlugInput,
      priceUnit: priceUnitInput,
    });
  }
  return formatPriceVnd(safePrice, safeLocale);
}

export function resolveHeroItemEntityType(
  item:
    | ({ entity_type?: string | null } & Parameters<
        typeof getMasterProductCategorySlug
      >[0])
    | null
    | undefined
): EntityType {
  if (!isPlainRecord(item)) return 'product';
  const entityType = readSafeOwnProp(item, 'entity_type');
  if (
    entityType === 'service' ||
    entityType === 'place' ||
    entityType === 'organization'
  ) {
    return entityType;
  }
  try {
    const categorySlug = getMasterProductCategorySlug(
      item as Parameters<typeof getMasterProductCategorySlug>[0]
    );
    if (isOrganizationCategorySlug(categorySlug)) return 'organization';
    if (isPlaceCategorySlug(categorySlug)) return 'place';
    if (isServiceCategorySlug(categorySlug)) return 'service';
  } catch {
    return 'product';
  }
  return 'product';
}

function renderHeroCategoryIcon(categorySlug: string) {
  return <HomeCategoryIcon slug={categorySlug} className="text-fg-muted" />;
}

function parseHeroTrustScore(value: unknown): number | null {
  if (typeof value === 'string') {
    const cleaned = stripLoneSurrogates(sliceUtf16Safe(value, 64))
      .replace(HERO_INSPECTOR_CONTROL_CHARS_RE, '')
      .trim();
    return parseSafeDecimalNumber(cleaned);
  }
  return parseSafeDecimalNumber(value);
}

export function resolveHeroMerchantTrustBadge(
  merchant:
    | {
        trust_score?: number | string | null;
        risk_score?: number | string | null;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  variant: NonNullable<BadgeProps['variant']>;
} | null {
  if (!isPlainRecord(merchant)) return null;
  const rawTrust = parseHeroTrustScore(
    readSafeOwnProp(merchant, 'trust_score')
  );
  if (rawTrust === null) return null;
  const clampedTrust = normalizeZero(Math.min(100, Math.max(0, rawTrust)));
  const rawRisk = parseHeroTrustScore(readSafeOwnProp(merchant, 'risk_score'));
  const riskScore =
    rawRisk === null
      ? null
      : normalizeZero(Math.min(100, Math.max(0, rawRisk)));
  const tone = merchantRiskTone(riskScore ?? 100 - clampedTrust);
  const variant: NonNullable<BadgeProps['variant']> =
    tone === 'good' ? 'success' : tone === 'warn' ? 'warning' : 'danger';
  return {
    score: normalizeZero(Math.round(clampedTrust)),
    tone,
    variant,
  };
}

export function sanitizeHeroInspectorRating(
  userRatingWeighted: unknown,
  averageRating: unknown,
  totalReviews?: unknown,
  authenticReviews?: unknown
): number {
  const w = parseSafeDecimalNumber(userRatingWeighted);
  if (w !== null && w > 0) {
    return normalizeZero(Math.min(5, w));
  }
  const parsedAvg = parseSafeDecimalNumber(averageRating);
  const parsedReviews = parseSafeDecimalNumber(totalReviews);
  if (parsedAvg === null || parsedReviews === null || parsedReviews <= 0) {
    return 0;
  }
  // The marketplace average counts only with reviews behind it (DOS/Rate#2872).
  const avg = resolveMarketplaceAverageRating5({
    average_rating: parsedAvg,
    total_reviews: Math.floor(parsedReviews),
    ...(authenticReviews !== undefined && authenticReviews !== null
      ? {
          authentic_review_count:
            parseSafeDecimalNumber(authenticReviews) ?? undefined,
        }
      : {}),
  });
  return Number.isFinite(avg) && avg > 0 ? normalizeZero(Math.min(5, avg)) : 0;
}

export interface HeroProductTitleInput {
  readonly name?: string | null;
  readonly brand?: string | null;
  readonly model?: string | null;
  readonly slug?: string | null;
  readonly category_id?: string | null;
  readonly category_slug?: string | null;
  readonly screen_size_inch?: number | null;
  readonly ram_gb?: number | null;
  readonly storage_gb?: number | null;
  readonly has_5g?: boolean | null;
  readonly metadata?: Record<string, unknown> | null;
  readonly specifications?: Record<string, unknown> | null;
  readonly display_name?: string | null;
}

export interface HeroProductTitleOptions {
  readonly categorySlug?: string | null;
}

const HERO_TV_PREFIX_RE =
  /^(?:(?:smart|android|google)\s+)?(?:tivi|tv|televize)\b\s*/iu;
const HERO_TV_PANEL_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])neo[\s-]*qled(?![\p{L}\d])/iu, 'Neo QLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]*)?mini[\s-]*led(?![\p{L}\d])/iu, 'Mini LED'],
  [/(?<![\p{L}\d])qd[\s-]*oled(?![\p{L}\d])/iu, 'QD-OLED'],
  [/(?<![\p{L}\d])micro[\s-]*led(?![\p{L}\d])/iu, 'Micro LED'],
  [/(?<![\p{L}\d])oled(?![\p{L}\d])/iu, 'OLED'],
  [/(?<![\p{L}\d])qled(?![\p{L}\d])/iu, 'QLED'],
  [/(?<![\p{L}\d])qned(?![\p{L}\d])/iu, 'QNED'],
  [/(?<![\p{L}\d])nano[\s-]*cell(?![\p{L}\d])/iu, 'NanoCell'],
  [/(?<![\p{L}\d])crystal[\s-]*uhd(?![\p{L}\d])/iu, 'Crystal UHD'],
  [/(?<![\p{L}\d])uled(?![\p{L}\d])/iu, 'ULED'],
  [/(?<![\p{L}\d])led(?![\p{L}\d])/iu, 'LED'],
];
const HERO_TV_RESOLUTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:8k|7680\s*[x×]\s*4320|4320p)(?![\p{L}\d])/iu, '8K'],
  [
    /(?<![\p{L}\d])(?:4k|ultra[\s-]*hd|(?<!crystal\s)uhd|3840\s*[x×]\s*2160|2160p)(?![\p{L}\d])/iu,
    '4K',
  ],
  [
    /(?<![\p{L}\d])(?:full[\s-]*hd|fhd|1920\s*[x×]\s*1080|1080p)(?![\p{L}\d])/iu,
    'Full HD',
  ],
  [/(?<![\p{L}\d])(?:2k|qhd|2560\s*[x×]\s*1440|1440p)(?![\p{L}\d])/iu, '2K'],
  [
    /(?<![\p{L}\d])(?:hd|1366\s*[x×]\s*768|1280\s*[x×]\s*720|720p)(?![\p{L}\d])/iu,
    'HD',
  ],
];

function formatHeroTvFallbackTitle(
  product: Record<string, unknown>,
  locale?: string | null
): string {
  const fmtLocale = toFormatLocale(
    typeof locale === 'string'
      ? sanitizeInlineText(locale, 32, true)
      : undefined
  );
  const rawName = sanitizeInlineText(
    readSafeOwnProp(product, 'name'),
    240,
    true
  );
  const brand = sanitizeInlineText(
    readSafeOwnProp(product, 'brand'),
    120,
    true
  );
  const rawModel = sanitizeInlineText(
    readSafeOwnProp(product, 'model'),
    160,
    true
  );
  const rawSpecs = readSafeOwnProp(product, 'specifications');
  const specs = isPlainRecord(rawSpecs) ? rawSpecs : null;
  const rawCustom = specs ? readSafeOwnProp(specs, 'custom_fields') : undefined;
  const custom = isPlainRecord(rawCustom) ? rawCustom : null;
  const rawDisplay = specs ? readSafeOwnProp(specs, 'display') : undefined;
  const display = isPlainRecord(rawDisplay) ? rawDisplay : null;

  const explicitPanel = custom
    ? sanitizeInlineText(readSafeOwnProp(custom, 'panel_tech'), 64, true)
    : '';
  const panelTech =
    explicitPanel ||
    HERO_TV_PANEL_RULES.find(([re]) => re.test(rawName))?.[1] ||
    '';

  const rawResolution =
    (custom ? readSafeOwnProp(custom, 'resolution') : undefined) ??
    (display ? readSafeOwnProp(display, 'resolution') : undefined);
  const explicitResolutionStr =
    typeof rawResolution === 'string'
      ? sanitizeInlineText(rawResolution, 64, true)
      : '';
  const resolution =
    HERO_TV_RESOLUTION_RULES.find(([re]) =>
      re.test(explicitResolutionStr)
    )?.[1] ||
    explicitResolutionStr ||
    HERO_TV_RESOLUTION_RULES.find(([re]) => re.test(rawName))?.[1] ||
    '';

  const rawSize =
    parseSafeDecimalNumber(readSafeOwnProp(product, 'screen_size_inch')) ??
    (custom
      ? parseSafeDecimalNumber(
          readSafeOwnProp(custom, 'screen_size_inch') ??
            readSafeOwnProp(custom, 'size_inch')
        )
      : null);
  const sizeInch =
    rawSize !== null && rawSize >= 20 && rawSize <= 120
      ? Math.round(rawSize)
      : null;
  const sizeToken =
    sizeInch !== null
      ? fmtLocale === 'vi'
        ? `${sizeInch} inch`
        : `${sizeInch}"`
      : '';

  let model = (rawModel || rawName).replace(HERO_TV_PREFIX_RE, '').trim();
  if (brand && model.toLowerCase().startsWith(`${brand.toLowerCase()} `)) {
    model = model.slice(brand.length).trim();
  }
  const modelLower = model.toLowerCase();
  const hasInModel = (token: string) =>
    Boolean(token) && modelLower.includes(token.toLowerCase());

  if (!brand && !panelTech && !resolution && !sizeToken && !model) {
    return '';
  }

  const parts: string[] = [];
  if (fmtLocale === 'vi') {
    parts.push('Tivi');
  }
  if (brand) parts.push(brand);
  if (panelTech && !hasInModel(panelTech)) parts.push(panelTech);
  if (resolution && !hasInModel(resolution)) parts.push(resolution);
  if (
    sizeInch !== null &&
    sizeToken &&
    !new RegExp(
      `(?<![A-Za-z0-9])${sizeInch}\\s*(?:inch|inches|in|")(?![A-Za-z0-9])`,
      'i'
    ).test(model)
  ) {
    parts.push(sizeToken);
  }
  if (fmtLocale === 'en') {
    parts.push('TV');
  }
  if (model && modelLower !== brand.toLowerCase()) {
    parts.push(model);
  }
  return sanitizeInlineText(parts.join(' '), 240, true);
}

/**
 * Prefers the server-computed localized `display_name` when present, falling
 * back to a lightweight zero-rules formatter for server-hydrated or mock
 * records so `@repo/shared-data/rules` stays out of the Home shell JS bundle
 * (DOS/Rate#3848).
 */
export function resolveHeroProductDisplayName(
  product: HeroProductTitleInput | null | undefined,
  locale?: string | null,
  options?: HeroProductTitleOptions
): string {
  if (!isPlainRecord(product)) return '';
  const rawDisplayName = readSafeOwnProp(product, 'display_name');
  const apiDisplayName =
    typeof rawDisplayName === 'string'
      ? sanitizeInlineText(rawDisplayName, 240, true)
      : '';
  if (apiDisplayName) return apiDisplayName;
  try {
    const safeOptions = isPlainRecord(options) ? options : null;
    const optionSlug = sanitizeInlineText(
      readSafeOwnProp(safeOptions, 'categorySlug'),
      64,
      true
    );
    const directSlug = sanitizeInlineText(
      readSafeOwnProp(product, 'category_slug'),
      64,
      true
    );
    const rawMeta = readSafeOwnProp(product, 'metadata');
    const metaSlug = isPlainRecord(rawMeta)
      ? sanitizeInlineText(readSafeOwnProp(rawMeta, 'category_slug'), 64, true)
      : '';
    const rawSpecs = readSafeOwnProp(product, 'specifications');
    const specsSlug = isPlainRecord(rawSpecs)
      ? sanitizeInlineText(readSafeOwnProp(rawSpecs, 'category_slug'), 64, true)
      : '';
    const explicitCategory = optionSlug || directSlug || metaSlug || specsSlug;
    const categorySlug =
      explicitCategory.toLowerCase() ||
      getMasterProductCategorySlug(
        product as Parameters<typeof getMasterProductCategorySlug>[0]
      );
    if (categorySlug === 'tvs') {
      const tvTitle = formatHeroTvFallbackTitle(product, locale);
      if (tvTitle) return tvTitle;
    }
    const rawName = sanitizeInlineText(
      readSafeOwnProp(product, 'name'),
      240,
      true
    );
    if (rawName) return rawName;
    const brand = sanitizeInlineText(
      readSafeOwnProp(product, 'brand'),
      120,
      true
    );
    const model = sanitizeInlineText(
      readSafeOwnProp(product, 'model'),
      160,
      true
    );
    const combined = sanitizeInlineText(
      [brand, model].filter(Boolean).join(' '),
      240,
      true
    );
    if (combined) return combined;
    return sanitizeInlineText(readSafeOwnProp(product, 'slug'), 240, true);
  } catch {
    return '';
  }
}

export function buildHeroCompareItem(
  item: HeroProductSuggestion,
  thumb?: string | null,
  locale?: string | null,
  options?: {
    entityType?: EntityType | null;
    currency?: string | null;
  }
) {
  const safeItem = isPlainRecord(item) ? item : null;
  const safeOptions = isPlainRecord(options) ? options : null;
  const resolvedThumb =
    thumb === undefined ? (safeItem ? productImageUrl(item) : null) : thumb;
  const categorySlug = safeItem
    ? getMasterProductCategorySlug(item)
    : 'smartphones';
  const rawOptionEntityType = readSafeOwnProp(safeOptions, 'entityType');
  const entityType =
    (rawOptionEntityType === 'product' ||
    rawOptionEntityType === 'service' ||
    rawOptionEntityType === 'place' ||
    rawOptionEntityType === 'organization'
      ? rawOptionEntityType
      : null) ?? resolveHeroItemEntityType(item);
  const rawOptionCurrency = readSafeOwnProp(safeOptions, 'currency');
  const rawItemCurrency = readSafeOwnProp(safeItem, 'currency');
  const rawMetadata = readSafeOwnProp(safeItem, 'metadata');
  const currency = resolveListingPriceCurrency({
    currency:
      typeof rawOptionCurrency === 'string'
        ? rawOptionCurrency
        : typeof rawItemCurrency === 'string'
          ? rawItemCurrency
          : undefined,
    categorySlug,
    metadata: isPlainRecord(rawMetadata) ? rawMetadata : undefined,
    master: safeItem ? item : undefined,
  });
  const slug = sanitizeInlineText(readSafeOwnProp(safeItem, 'slug'), 200, true);
  const brand = sanitizeInlineText(
    readSafeOwnProp(safeItem, 'brand'),
    120,
    true
  );
  return {
    slug,
    name: resolveHeroProductDisplayName(item, locale, { categorySlug }),
    brand,
    thumbnail: typeof resolvedThumb === 'string' ? resolvedThumb : null,
    min_price:
      entityType === 'organization'
        ? 0
        : sanitizeHeroInspectorPriceVnd(
            readSafeOwnProp(safeItem, 'min_price'),
            currency
          ),
    currency,
    entityType,
    categorySlug,
    categoryPath: getCategoryRouteHref(categorySlug),
  };
}

export function sanitizeHeroPlainRecord(
  raw: unknown,
  maxEntries = 64
): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  const out: Record<string, unknown> = {};
  let copied = 0;
  for (let i = 0; i < keys.length && copied < maxEntries; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) continue;
    const val = readSafeOwnProp(raw, key);
    if (val === undefined) continue;
    out[key] = val;
    copied += 1;
  }
  return out;
}

export function sanitizeHeroStringList(
  raw: unknown,
  maxItems = 32,
  maxLen = 2_048
): string[] {
  const out: string[] = [];
  forEachOwnArrayEntry(raw, maxItems, (entry) => {
    if (typeof entry !== 'string') return;
    const cleaned = sanitizeHeroInspectInput(entry, maxLen);
    if (cleaned) out.push(cleaned);
  });
  return out;
}

export function sanitizeHeroProductSuggestions(
  raw: unknown
): HeroProductSuggestion[] {
  const out: HeroProductSuggestion[] = [];
  forEachOwnArrayEntry(raw, MAX_HERO_INITIAL_PRODUCTS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawId = readSafeOwnProp(entry, 'id');
    const rawSlug = readSafeOwnProp(entry, 'slug');
    const id =
      typeof rawId === 'string' ? sanitizeInlineText(rawId, 160, true) : '';
    const slug =
      typeof rawSlug === 'string' ? sanitizeInlineText(rawSlug, 200, true) : '';
    if (!id && !slug) return;
    const clean = sanitizeHeroPlainRecord(entry, 48);
    if (!clean) return;
    const name = sanitizeInlineText(readSafeOwnProp(entry, 'name'), 240, true);
    const displayNameRaw = readSafeOwnProp(entry, 'display_name');
    const brand = sanitizeInlineText(
      readSafeOwnProp(entry, 'brand'),
      120,
      true
    );
    const model = sanitizeInlineText(
      readSafeOwnProp(entry, 'model'),
      160,
      true
    );
    const modelKey = sanitizeInlineText(
      readSafeOwnProp(entry, 'model_key'),
      160,
      true
    );
    const variantNameRaw = readSafeOwnProp(entry, 'variant_name');
    const rawKeySpecs = readSafeOwnProp(entry, 'key_specs');
    const safeKeySpecs = sanitizeHeroPlainRecord(rawKeySpecs, 24) ?? {};
    const rawMetadata = readSafeOwnProp(entry, 'metadata');
    const safeMetadata = sanitizeHeroPlainRecord(rawMetadata, 32);
    const rawSpecs = readSafeOwnProp(entry, 'specifications');
    const safeSpecs = sanitizeHeroPlainRecord(rawSpecs, 32);
    const rawImages = readSafeOwnProp(entry, 'images');
    const safeImages = safeIsArray(rawImages)
      ? sanitizeHeroStringList(rawImages, 16)
      : undefined;
    const rawThumb = readSafeOwnProp(entry, 'thumbnail');
    const storageGb = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'storage_gb')
    );
    const merchantCount = sanitizeHeroInspectorCount(
      readSafeOwnProp(entry, 'merchant_count')
    );
    const minPrice = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'min_price')
    );
    const ratingScore = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'rating_score')
    );
    const userRatingWeighted = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'user_rating_weighted')
    );
    const averageRating = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'average_rating')
    );
    const totalReviews = sanitizeHeroInspectorCount(
      readSafeOwnProp(entry, 'total_reviews')
    );
    const authenticReviews = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'authentic_review_count')
    );
    out.push({
      ...clean,
      id: id || slug,
      slug: slug || id,
      name,
      ...(typeof displayNameRaw === 'string'
        ? { display_name: sanitizeInlineText(displayNameRaw, 240, true) }
        : {}),
      brand,
      model,
      model_key: modelKey,
      variant_name:
        typeof variantNameRaw === 'string'
          ? sanitizeInlineText(variantNameRaw, 160, true)
          : null,
      key_specs: safeKeySpecs,
      ...(safeMetadata ? { metadata: safeMetadata } : { metadata: null }),
      ...(safeSpecs ? { specifications: safeSpecs } : {}),
      ...(safeImages !== undefined ? { images: safeImages } : {}),
      ...(typeof rawThumb === 'string'
        ? {
            thumbnail:
              sanitizeHeroInspectInput(
                rawThumb,
                MAX_HERO_INSPECT_INPUT_LENGTH
              ) || null,
          }
        : {}),
      storage_gb:
        storageGb !== null && storageGb > 0
          ? normalizeZero(Math.floor(storageGb))
          : null,
      merchant_count: merchantCount,
      min_price:
        minPrice !== null && minPrice > 0 && minPrice <= MAX_VALID_VND_PRICE
          ? normalizeZero(minPrice)
          : 0,
      rating_score:
        ratingScore !== null && ratingScore > 0
          ? normalizeZero(Math.min(5, ratingScore))
          : null,
      user_rating_weighted:
        userRatingWeighted !== null && userRatingWeighted > 0
          ? normalizeZero(Math.min(5, userRatingWeighted))
          : null,
      average_rating:
        averageRating !== null && averageRating > 0
          ? normalizeZero(Math.min(5, averageRating))
          : null,
      total_reviews: totalReviews,
      ...(authenticReviews !== null
        ? { authentic_review_count: authenticReviews }
        : {}),
    } as unknown as HeroProductSuggestion);
  });
  return out;
}

export function sanitizeHeroMerchantSuggestions(
  raw: unknown
): HeroMerchantSuggestion[] {
  const candidates: Record<string, unknown>[] = [];
  forEachOwnArrayEntry(raw, MAX_HERO_INITIAL_MERCHANTS, (entry) => {
    const clean = sanitizeHeroPlainRecord(entry, 16);
    if (clean) candidates.push(clean);
  });
  return toHeroMerchantSuggestions(
    candidates as unknown as Parameters<typeof toHeroMerchantSuggestions>[0]
  );
}

function noopHero(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isHeroSignalAborted(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function hasUnsafeOwnKey(record: Record<string, unknown>): boolean {
  try {
    if (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    ) {
      return true;
    }
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (
        typeof key === 'string' &&
        UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function readHeroHeaderChecked(
  headers: unknown,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (typeof headers !== 'object') {
      return { ok: false };
    }
    const get = (headers as { get?: unknown }).get;
    if (typeof get !== 'function') {
      return { ok: false };
    }
    const val = (get as (this: unknown, headerName: string) => unknown).call(
      headers,
      name
    );
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasInvalidHeroJsonContentType(headers: unknown): boolean {
  const header = readHeroHeaderChecked(headers, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_HERO_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !STRICT_HERO_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedHeroContentLength(
  headers: unknown,
  maxBytes: number
): boolean {
  const header = readHeroHeaderChecked(headers, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  if (
    HAS_CONTROL_CHAR_RE.test(header.value) ||
    HAS_LONE_SURROGATE_RE.test(header.value)
  ) {
    return true;
  }
  const trimmed = header.value.trim();
  if (trimmed === '') return false;
  if (!STRICT_HERO_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

async function raceHeroPromiseWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopHero, noopHero);
  if (isHeroSignalAborted(signal)) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  let abortPromise: Promise<typeof ABORTED_HERO_READ>;
  try {
    abortPromise = new Promise<typeof ABORTED_HERO_READ>((resolve) => {
      if (isHeroSignalAborted(signal)) {
        resolve(ABORTED_HERO_READ);
        return;
      }
      onAbort = () => resolve(ABORTED_HERO_READ);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  } catch {
    return { aborted: true };
  }
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_HERO_READ || isHeroSignalAborted(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore abort listener cleanup failures.
      }
    }
  }
}

export function readSafeResponseHeader(
  resp: Response,
  name: string
): string | null {
  try {
    if (resp === null || typeof resp !== 'object') return null;
    const headers = resp.headers;
    if (!headers || typeof headers.get !== 'function') return null;
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export async function readBoundedHeroJson(
  resp: Response,
  maxBytes = MAX_HERO_RESPONSE_BYTES,
  signal?: AbortSignal
): Promise<unknown> {
  if (resp === null || typeof resp !== 'object') {
    return null;
  }
  if (isHeroSignalAborted(signal)) {
    cancelUnreadResponseBody(resp);
    return null;
  }
  const safeMax =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 1
      ? Math.floor(maxBytes)
      : MAX_HERO_RESPONSE_BYTES;

  let rawStatus: unknown;
  try {
    rawStatus = resp.status;
  } catch {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (rawStatus !== undefined) {
    if (
      typeof rawStatus !== 'number' ||
      !Number.isInteger(rawStatus) ||
      rawStatus < 200 ||
      rawStatus > 599 ||
      rawStatus === 204 ||
      rawStatus === 205 ||
      (rawStatus >= 300 && rawStatus < 400)
    ) {
      cancelUnreadResponseBody(resp);
      return null;
    }
  }

  let headers: unknown;
  try {
    headers = resp.headers;
  } catch {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (hasInvalidHeroJsonContentType(headers)) {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (hasInvalidOrOversizedHeroContentLength(headers, safeMax)) {
    cancelUnreadResponseBody(resp);
    return null;
  }

  let body: unknown;
  try {
    body = resp.body;
  } catch {
    cancelUnreadResponseBody(resp);
    return null;
  }

  let getReader: unknown;
  if (body !== null && body !== undefined) {
    if (typeof body !== 'object') {
      cancelUnreadResponseBody(resp);
      return null;
    }
    try {
      getReader = (body as { getReader?: unknown }).getReader;
    } catch {
      cancelUnreadResponseBody(resp);
      return null;
    }
    if (getReader !== undefined && typeof getReader !== 'function') {
      cancelUnreadResponseBody(resp);
      return null;
    }
  }

  if (typeof getReader === 'function') {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = (
        getReader as (this: unknown) => ReadableStreamDefaultReader<Uint8Array>
      ).call(body);
      if (
        !reader ||
        typeof reader !== 'object' ||
        typeof reader.read !== 'function'
      ) {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(resp);
        return null;
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(resp);
      return null;
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    let abortPromise: Promise<typeof ABORTED_HERO_READ> | null = null;
    if (signal) {
      try {
        abortPromise = new Promise<typeof ABORTED_HERO_READ>((resolve) => {
          if (isHeroSignalAborted(signal)) {
            cancelOnce();
            resolve(ABORTED_HERO_READ);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_HERO_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
      } catch {
        cancelOnce();
        releaseStreamReaderLockBestEffort(reader);
        return null;
      }
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let emptyChunkCount = 0;
    try {
      for (;;) {
        if (isHeroSignalAborted(signal)) {
          cancelOnce();
          return null;
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noopHero, noopHero);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_HERO_READ || isHeroSignalAborted(signal)) {
          cancelOnce();
          return null;
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return null;
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return null;
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return null;
        }
        if (totalBytes + chunkLen > safeMax) {
          cancelOnce();
          return null;
        }
        if (chunkLen === 0) {
          emptyChunkCount += 1;
          if (emptyChunkCount > MAX_HERO_EMPTY_STREAM_CHUNKS) {
            cancelOnce();
            return null;
          }
          continue;
        }
        const copy = chunk.slice();
        if (copy.byteLength !== chunkLen) {
          cancelOnce();
          return null;
        }
        totalBytes += chunkLen;
        chunks.push(copy);
      }
    } catch {
      cancelOnce();
      return null;
    } finally {
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore abort listener cleanup failures.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (isHeroSignalAborted(signal) || totalBytes === 0) {
      return null;
    }

    try {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
        combined
      );
      if (decoded.length === 0) {
        return null;
      }
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }

  let textFn: unknown;
  try {
    textFn = resp.text;
  } catch {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (textFn !== undefined && typeof textFn !== 'function') {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (typeof textFn === 'function') {
    try {
      const textPromise = Promise.resolve().then(() =>
        (textFn as (this: unknown) => Promise<unknown>).call(resp)
      );
      const raced = await raceHeroPromiseWithSignal(textPromise, signal);
      if (raced.aborted) {
        cancelUnreadResponseBody(resp);
        return null;
      }
      const rawText = raced.value;
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > safeMax ||
        utf8ByteLength(rawText) > safeMax
      ) {
        return null;
      }
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = resp.json;
  } catch {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (jsonFn !== undefined && typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(resp);
    return null;
  }
  if (typeof jsonFn === 'function') {
    try {
      const jsonPromise = Promise.resolve().then(() =>
        (jsonFn as (this: unknown) => Promise<unknown>).call(resp)
      );
      const raced = await raceHeroPromiseWithSignal(jsonPromise, signal);
      if (raced.aborted) {
        cancelUnreadResponseBody(resp);
        return null;
      }
      const parsed = raced.value;
      const serialized = JSON.stringify(parsed);
      if (
        typeof serialized !== 'string' ||
        serialized.length === 0 ||
        serialized.length > safeMax ||
        utf8ByteLength(serialized) > safeMax
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  cancelUnreadResponseBody(resp);
  return null;
}

export async function fetchHeroMerchantSuggestions(
  rawQuery: string,
  controller: AbortController
): Promise<HeroMerchantSuggestion[] | null> {
  const safeQuery = sanitizeHeroInspectInput(rawQuery, MAX_HERO_QUERY_LENGTH);
  if (!safeQuery || !controller || isHeroSignalAborted(controller.signal)) {
    return null;
  }
  try {
    const resp = await fetch(
      `/api/v1/rate/merchants?q=${encodeURIComponent(safeQuery)}&limit=3`,
      { redirect: 'error', signal: controller.signal }
    );
    if (isHeroSignalAborted(controller.signal)) {
      cancelUnreadResponseBody(resp);
      return null;
    }
    if (resp === null || typeof resp !== 'object') {
      return null;
    }
    let isOk: unknown;
    let status: unknown;
    let respType: unknown;
    let respRedirected: unknown;
    try {
      isOk = resp.ok;
      status = resp.status;
      respType = resp.type;
      respRedirected = resp.redirected;
    } catch {
      cancelUnreadResponseBody(resp);
      return null;
    }
    if (
      isOk !== true ||
      typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 200 ||
      status >= 300 ||
      status === 204 ||
      status === 205 ||
      respRedirected === true ||
      respType === 'opaque' ||
      respType === 'opaqueredirect'
    ) {
      cancelUnreadResponseBody(resp);
      return null;
    }
    const body = await readBoundedHeroJson(
      resp,
      MAX_HERO_RESPONSE_BYTES,
      controller.signal
    );
    if (
      isHeroSignalAborted(controller.signal) ||
      !isPlainRecord(body) ||
      hasUnsafeOwnKey(body)
    ) {
      return null;
    }
    if (Object.hasOwn(body, 'ok') && readSafeOwnProp(body, 'ok') !== true) {
      return null;
    }
    const rawData = readSafeOwnProp(body, 'data');
    if (!safeIsArray(rawData)) {
      return null;
    }
    return sanitizeHeroMerchantSuggestions(rawData);
  } catch {
    return null;
  }
}

export type HeroSearchSubmitAction =
  | { readonly kind: 'navigate'; readonly href: string }
  | { readonly kind: 'inspect'; readonly query: string };

export interface HeroSearchComboboxState {
  readonly hasFreshMerchantMatches: boolean;
  readonly isMerchantOnlyGrid: boolean;
  readonly selectableCount: number;
  readonly isListboxVisible: boolean;
  readonly activeOptionId: string | undefined;
}

export function resolveHeroSearchComboboxState(params: {
  readonly trimmedQuery: string;
  readonly merchantMatchesQuery: string | null | undefined;
  readonly isDropdownOpen: boolean;
  readonly activeIndex: number;
  readonly filteredProductsCount: number;
  readonly filteredMerchantsCount: number;
}): HeroSearchComboboxState {
  const safeTrimmedQuery = sanitizeHeroInspectInput(
    params.trimmedQuery,
    MAX_HERO_QUERY_LENGTH
  );
  const hasFreshMerchantMatches =
    safeTrimmedQuery === '' ||
    (typeof params.merchantMatchesQuery === 'string' &&
      params.merchantMatchesQuery === safeTrimmedQuery);
  const safeProductsCount =
    Number.isSafeInteger(params.filteredProductsCount) &&
    params.filteredProductsCount > 0
      ? params.filteredProductsCount
      : 0;
  const safeMerchantsCount =
    hasFreshMerchantMatches &&
    Number.isSafeInteger(params.filteredMerchantsCount) &&
    params.filteredMerchantsCount > 0
      ? params.filteredMerchantsCount
      : 0;
  const isMerchantOnlyGrid = safeProductsCount === 0 && safeMerchantsCount > 0;
  const selectableCount =
    safeProductsCount > 0 ? safeProductsCount : safeMerchantsCount;
  const isListboxVisible =
    Boolean(params.isDropdownOpen) && selectableCount > 0;
  const activeOptionId =
    isListboxVisible &&
    Number.isSafeInteger(params.activeIndex) &&
    params.activeIndex >= 0 &&
    params.activeIndex < selectableCount
      ? heroSearchOptionId(params.activeIndex)
      : undefined;
  return {
    hasFreshMerchantMatches,
    isMerchantOnlyGrid,
    selectableCount,
    isListboxVisible,
    activeOptionId,
  };
}

export function resolveHeroSearchNextActiveIndex(
  prev: number,
  key: 'ArrowDown' | 'ArrowUp',
  selectableCount: number
): number {
  if (!Number.isSafeInteger(selectableCount) || selectableCount <= 0) {
    return -1;
  }
  const safePrev = Number.isSafeInteger(prev) ? prev : -1;
  if (key === 'ArrowDown') {
    return safePrev >= 0 && safePrev < selectableCount - 1 ? safePrev + 1 : 0;
  }
  return safePrev > 0 && safePrev < selectableCount
    ? safePrev - 1
    : selectableCount - 1;
}

export function resolveHeroSearchSubmitAction(params: {
  readonly query: string;
  readonly isListboxVisible: boolean;
  readonly activeIndex: number;
  readonly filteredProducts: readonly HeroProductSuggestion[];
  readonly filteredMerchants?: readonly HeroMerchantSuggestion[];
  readonly hasFreshMerchantMatches?: boolean;
  readonly activeCategorySlug: string | null;
  readonly heroFilterHref: string;
}): HeroSearchSubmitAction {
  if (
    params.isListboxVisible &&
    Number.isSafeInteger(params.activeIndex) &&
    params.activeIndex >= 0
  ) {
    if (
      params.filteredProducts.length > 0 &&
      params.activeIndex < params.filteredProducts.length
    ) {
      const target = params.filteredProducts[params.activeIndex];
      if (target) {
        return { kind: 'navigate', href: getMasterProductHref(target) };
      }
    } else if (
      params.filteredProducts.length === 0 &&
      params.hasFreshMerchantMatches !== false &&
      params.filteredMerchants &&
      params.activeIndex < params.filteredMerchants.length
    ) {
      const targetMerchant = params.filteredMerchants[params.activeIndex];
      const safeMerchantId = sanitizeHeroId(targetMerchant?.id);
      if (safeMerchantId) {
        return { kind: 'navigate', href: `/merchants/${safeMerchantId}` };
      }
    }
  }
  const trimmed = sanitizeHeroInspectInput(params.query, MAX_HERO_QUERY_LENGTH);
  if (!trimmed) {
    return { kind: 'navigate', href: params.heroFilterHref };
  }
  if (isLikelyEcommerceUrl(trimmed)) {
    return { kind: 'inspect', query: trimmed };
  }
  const searchTargetBase = params.activeCategorySlug
    ? getCategoryRouteHref(params.activeCategorySlug)
    : '/smartphones';
  return {
    kind: 'navigate',
    href: `${searchTargetBase}?q=${encodeURIComponent(trimmed)}`,
  };
}

export default function HeroSearchInspector({
  initialProducts,
  initialMerchants,
  initialMode = 'search',
  initialDropdownOpen = false,
  initialInspectResult = null,
}: HeroSearchInspectorProps) {
  const router = useRouter();
  const t = useTranslations('heroSearch');
  const locale = useLocale();
  const radarIndex = useDealRadarIndex();
  const safeInitialProducts = useMemo(
    () => sanitizeHeroProductSuggestions(initialProducts),
    [initialProducts]
  );
  const safeInitialMerchants = useMemo(
    () => sanitizeHeroMerchantSuggestions(initialMerchants),
    [initialMerchants]
  );
  const [mode, setMode] = useState<'search' | 'inspect'>(
    initialMode === 'inspect' ? 'inspect' : 'search'
  );
  // Phones get a hint short enough to read whole: the long one needs about
  // 460px and the input has about 160px at 360 (DOS/Rate#1488). Wider
  // screens, and the server render, keep the long hint with its examples.
  const [narrowHint, setNarrowHint] = useState(false);
  useEffect(() => {
    try {
      if (
        typeof window === 'undefined' ||
        typeof window.matchMedia !== 'function'
      ) {
        return;
      }
      const query = window.matchMedia('(max-width: 575.98px)');
      const sync = () => {
        if (mountedRef.current) {
          setNarrowHint(Boolean(query.matches));
        }
      };
      sync();
      query.addEventListener?.('change', sync);
      return () => {
        try {
          query.removeEventListener?.('change', sync);
        } catch {
          // Ignore media listener cleanup failures.
        }
      };
    } catch {
      return;
    }
  }, []);
  const [query, setQuery] = useState('');
  const [isDropdownOpen, setIsDropdownOpen] = useState(
    Boolean(initialDropdownOpen)
  );
  const [activeIndex, setActiveIndex] = useState(-1);

  const [inspectQueryDraft, setInspectQueryDraft] = useState('');
  const [inspectResultCache, setInspectResultCache] =
    useState<UrlInspectionResult | null>(initialInspectResult);
  const [pendingInspectRequest, setPendingInspectRequest] =
    useState<HeroInspectPendingRequest | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const hasFilteredProductsRef = useRef(false);
  const merchantAbortRef = useRef<AbortController | null>(null);
  const merchantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inspectSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      try {
        if (merchantTimerRef.current !== null) {
          clearTimeout(merchantTimerRef.current);
          merchantTimerRef.current = null;
        }
      } catch {
        // Ignore timer cleanup failures on unmount.
      }
      try {
        merchantAbortRef.current?.abort();
        merchantAbortRef.current = null;
      } catch {
        // Ignore merchant abort failures on unmount.
      }
    };
  }, []);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      try {
        if (
          containerRef.current &&
          !containerRef.current.contains(event.target as Node)
        ) {
          setIsDropdownOpen(false);
          setActiveIndex(-1);
        }
      } catch {
        // Ignore DOM containment failures.
      }
    };
    try {
      document.addEventListener('mousedown', handleClickOutside);
      return () => {
        try {
          document.removeEventListener('mousedown', handleClickOutside);
        } catch {
          // Ignore document listener cleanup failures.
        }
      };
    } catch {
      return;
    }
  }, []);

  const filteredProducts = useMemo(() => {
    const q = sanitizeHeroInspectInput(
      query,
      MAX_HERO_QUERY_LENGTH
    ).toLowerCase();
    if (!q) return safeInitialProducts.slice(0, 5);
    return safeInitialProducts
      .filter((item) => {
        const keySpecs = (item.key_specs || {}) as KeySpecs;
        const displayName = resolveHeroProductDisplayName(item, locale, {
          categorySlug: getMasterProductCategorySlug(item),
        });
        const haystacks = [
          displayName,
          item.name,
          item.brand,
          item.model,
          item.variant_name || '',
          item.model_key,
          typeof keySpecs.chip === 'string' ? keySpecs.chip : '',
          typeof keySpecs.screen === 'string' ? keySpecs.screen : '',
        ];
        return haystacks.some(
          (h) => typeof h === 'string' && h.toLowerCase().includes(q)
        );
      })
      .slice(0, 6);
  }, [query, safeInitialProducts, locale]);

  useEffect(() => {
    hasFilteredProductsRef.current = filteredProducts.length > 0;
  }, [filteredProducts.length]);

  // Merchant suggestions come from the merchants API as the user types: the
  // page ships only the first few stores, not the whole directory (#452).
  const [merchantMatches, setMerchantMatches] = useState<{
    q: string;
    items: HeroMerchantSuggestion[];
  } | null>(null);
  const trimmedQuery = sanitizeHeroInspectInput(query, MAX_HERO_QUERY_LENGTH);
  useEffect(() => {
    if (!trimmedQuery) {
      try {
        if (merchantTimerRef.current !== null) {
          clearTimeout(merchantTimerRef.current);
          merchantTimerRef.current = null;
        }
        merchantAbortRef.current?.abort();
        merchantAbortRef.current = null;
      } catch {
        // Ignore cleanup failures.
      }
      return;
    }
    const controller = new AbortController();
    try {
      merchantAbortRef.current?.abort();
    } catch {
      // Ignore abort failures on previous controller.
    }
    merchantAbortRef.current = controller;
    const timer = setTimeout(async () => {
      merchantTimerRef.current = null;
      const items = await fetchHeroMerchantSuggestions(
        trimmedQuery,
        controller
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        merchantAbortRef.current !== controller ||
        items === null
      ) {
        return;
      }
      setMerchantMatches({
        q: trimmedQuery,
        items,
      });
      if (!hasFilteredProductsRef.current) {
        setActiveIndex(-1);
      }
    }, 200);
    merchantTimerRef.current = timer;
    return () => {
      try {
        clearTimeout(timer);
        if (merchantTimerRef.current === timer) {
          merchantTimerRef.current = null;
        }
      } catch {
        // Ignore timer cleanup failures.
      }
      try {
        controller.abort();
        if (merchantAbortRef.current === controller) {
          merchantAbortRef.current = null;
        }
      } catch {
        // Ignore abort failures.
      }
    };
  }, [trimmedQuery]);
  const filteredMerchants = useMemo(() => {
    if (!trimmedQuery) return safeInitialMerchants.slice(0, 2);
    // Until the current query's answer arrives, keep the last list so the
    // dropdown does not flash empty on every keystroke.
    return merchantMatches?.items ?? [];
  }, [trimmedQuery, safeInitialMerchants, merchantMatches]);

  const navigateSafely = (href: string) => {
    try {
      startNavigationProgress(href);
    } catch {
      // Ignore navigation progress failures.
    }
    try {
      router.push(href);
    } catch {
      // Ignore router navigation failures.
    }
  };

  const triggerUrlInspection = (targetInput: string) => {
    const cleaned = sanitizeHeroInspectInput(
      targetInput,
      MAX_HERO_INSPECT_INPUT_LENGTH
    );
    if (!cleaned) return;
    const seq = inspectSeqRef.current + 1;
    inspectSeqRef.current = seq;
    setInspectQueryDraft(cleaned);
    setPendingInspectRequest({ query: cleaned, seq });
    setMode('inspect');
  };

  const activeCategorySlug = useMemo(() => {
    if (filteredProducts.length === 0) return null;
    const slugs = new Set(
      filteredProducts.map((item) => getMasterProductCategorySlug(item))
    );
    return slugs.size === 1 ? (slugs.values().next().value ?? null) : null;
  }, [filteredProducts]);

  const heroFilterHref = activeCategorySlug
    ? getCategoryRouteHref(activeCategorySlug)
    : '/leaderboard';

  const {
    hasFreshMerchantMatches,
    isMerchantOnlyGrid,
    selectableCount,
    isListboxVisible,
    activeOptionId,
  } = resolveHeroSearchComboboxState({
    trimmedQuery,
    merchantMatchesQuery: merchantMatches?.q,
    isDropdownOpen,
    activeIndex,
    filteredProductsCount: filteredProducts.length,
    filteredMerchantsCount: filteredMerchants.length,
  });

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const action = resolveHeroSearchSubmitAction({
      query,
      isListboxVisible,
      activeIndex,
      filteredProducts,
      filteredMerchants: hasFreshMerchantMatches ? filteredMerchants : [],
      hasFreshMerchantMatches,
      activeCategorySlug,
      heroFilterHref,
    });
    setIsDropdownOpen(false);
    setActiveIndex(-1);
    if (action.kind === 'inspect') {
      triggerUrlInspection(action.query);
      return;
    }
    navigateSafely(action.href);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isDropdownOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setIsDropdownOpen(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (selectableCount === 0) return;
      setActiveIndex((prev) =>
        resolveHeroSearchNextActiveIndex(prev, 'ArrowDown', selectableCount)
      );
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (selectableCount === 0) return;
      setActiveIndex((prev) =>
        resolveHeroSearchNextActiveIndex(prev, 'ArrowUp', selectableCount)
      );
    } else if (e.key === 'Escape') {
      setIsDropdownOpen(false);
      setActiveIndex(-1);
    }
  };

  const renderMerchantLink = (
    m: HeroMerchantSuggestion,
    isSelected = false
  ) => {
    const trustBadge = resolveHeroMerchantTrustBadge(m);
    const safeMerchantId = sanitizeHeroId(m.id);
    const merchantHref = safeMerchantId
      ? `/merchants/${safeMerchantId}`
      : '/merchants';
    return (
      <IntentLink
        href={merchantHref}
        data-slot="link"
        onClick={() => setIsDropdownOpen(false)}
        className={`flex min-h-[44px] flex-wrap items-center justify-between gap-[8px] rounded-[var(--rate-radius-btn)] px-[8px] py-[8px] text-fg-primary no-underline transition-colors ${
          isSelected ? 'bg-brand-bg' : 'hover:bg-elevated'
        }`}
      >
        <div className="flex flex-wrap items-center gap-[8px]">
          <Badge variant="brand" className="uppercase">
            {m.platform}
          </Badge>
          <span className="text-[13px] font-semibold text-fg-primary">
            <ContentText text={m.name} locale={locale} />
          </span>
          {m.is_official && (
            <Badge variant="success">{t('officialMallBadge')}</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-[8px] text-[13px]">
          {trustBadge == null ? (
            <Badge variant="secondary">{t('trustBadgeNoData')}</Badge>
          ) : (
            <Badge variant={trustBadge.variant}>
              {t('trustBadge', {
                score: trustBadge.score,
              })}
            </Badge>
          )}
          <span className="text-[13px] text-fg-muted">
            {knownDosafeRiskScore(m) == null
              ? t('scamRiskShortNoData')
              : t('scamRiskShort', {
                  score: knownDosafeRiskScore(m) ?? 0,
                })}
          </span>
        </div>
      </IntentLink>
    );
  };

  return (
    <div ref={containerRef} className="relative text-left">
      {/* Mode Switcher */}
      <div className="mb-[16px] flex flex-wrap justify-center gap-[8px]">
        <Button
          type="button"
          variant={mode === 'search' ? 'primary' : 'outline'}
          size="sm"
          wrap
          aria-pressed={mode === 'search'}
          className="min-h-[44px] sm:min-h-9"
          onClick={() => {
            setPendingInspectRequest(null);
            setMode('search');
          }}
        >
          <HomeSpriteIcon name="search" aria-hidden="true" />
          {t('modeSearchBtn')}
        </Button>
        <Button
          type="button"
          variant={mode === 'inspect' ? 'primary' : 'outline'}
          size="sm"
          wrap
          aria-pressed={mode === 'inspect'}
          className="min-h-[44px] sm:min-h-9"
          onClick={() => {
            setPendingInspectRequest(null);
            setMode('inspect');
          }}
        >
          <HomeSpriteIcon name="shieldCheck" aria-hidden="true" />
          {t('modeInspectBtn')}
        </Button>
      </div>

      {/* Mode 1: Autocomplete Product & Spec Search */}
      {mode === 'search' ? (
        <div className="relative">
          <form
            onSubmit={handleSearchSubmit}
            className="search-wrap rounded-[12px] border-[1px] border-solid border-border-strong bg-surface p-[8px] shadow-md"
          >
            <div className="flex items-center gap-[8px]">
              <div className="hidden shrink-0 items-center pl-[8px] sm:flex">
                <HomeSpriteIcon
                  name="search"
                  aria-hidden="true"
                  className="text-[20px] text-ink-primary"
                />
              </div>
              <div className="min-w-0 flex-1">
                <Input
                  type="text"
                  value={query}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-haspopup="grid"
                  aria-expanded={isListboxVisible}
                  aria-controls={
                    isListboxVisible ? HERO_SEARCH_LISTBOX_ID : undefined
                  }
                  aria-activedescendant={activeOptionId}
                  onFocus={() => setIsDropdownOpen(true)}
                  onChange={(e) => {
                    setQuery(
                      sanitizeHeroSearchInput(
                        e.target.value,
                        MAX_HERO_QUERY_LENGTH
                      )
                    );
                    setActiveIndex(-1);
                    setIsDropdownOpen(true);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  className="font-medium placeholder:text-fg-muted!"
                  placeholder={t(
                    narrowHint ? 'searchPlaceholderShort' : 'searchPlaceholder'
                  )}
                  aria-label={t('searchAriaLabel')}
                  autoComplete="off"
                />
              </div>
              {query && (
                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-[44px] w-[44px] sm:h-9 sm:w-9"
                    onClick={() => {
                      setQuery('');
                      setActiveIndex(-1);
                    }}
                    aria-label={t('clearKeywordAria')}
                  >
                    <HomeSpriteIcon name="xLg" aria-hidden="true" />
                  </Button>
                </div>
              )}
              <div className="shrink-0">
                <Button
                  type="submit"
                  variant="primary"
                  size="default"
                  className="min-h-[44px] sm:min-h-10"
                >
                  {t('searchSubmitBtn')}
                </Button>
              </div>
            </div>
          </form>

          {/* Autocomplete Dropdown Panel */}
          {isDropdownOpen && (
            <Card className="absolute inset-x-[0px] z-[1050] mt-[8px] overflow-hidden shadow-xl">
              <CardContent>
                {isLikelyEcommerceUrl(query) && (
                  <div
                    role="alert"
                    className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[16px] py-[8px] text-[13px] text-status-bad-fg"
                  >
                    <div>
                      <strong>{t('urlDetectedStrong')}</strong>{' '}
                      {t('urlDetectedSub')}
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      wrap
                      onClick={() => {
                        setIsDropdownOpen(false);
                        triggerUrlInspection(query);
                      }}
                      className="shrink-0"
                    >
                      {t('inspectLinkBtn')}
                    </Button>
                  </div>
                )}

                <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] px-[8px]">
                  <span
                    id={HERO_SEARCH_LISTBOX_HEADING_ID}
                    className="text-[13px] font-bold tracking-[0.02em] text-fg-muted uppercase"
                  >
                    {t('normalizedProductsHeader', {
                      count: filteredProducts.length,
                    })}
                  </span>
                  <IntentLink
                    href={heroFilterHref}
                    data-slot="link"
                    onClick={() => setIsDropdownOpen(false)}
                    className="inline-flex min-h-[24px] items-center text-[13px] font-semibold text-ink-primary no-underline hover:underline"
                  >
                    {t('specFilterLink')}
                  </IntentLink>
                </div>

                {filteredProducts.length === 0 ? (
                  <div className="px-[8px] py-[16px] text-[13px] text-fg-muted">
                    <div>{t('noMatchPrefix', { query })}</div>
                    <div className="mt-[8px]">
                      <Button
                        type="button"
                        variant="outline-primary"
                        size="sm"
                        wrap
                        onClick={() => {
                          setIsDropdownOpen(false);
                          triggerUrlInspection(query);
                        }}
                      >
                        {t('inspectTabLinkBtn')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <ListGroup
                    id={HERO_SEARCH_LISTBOX_ID}
                    role="grid"
                    aria-labelledby={HERO_SEARCH_LISTBOX_HEADING_ID}
                  >
                    {filteredProducts.map((item, idx) => {
                      const keySpecs = (item.key_specs || {}) as KeySpecs;
                      const thumb = productImageUrl(item);
                      const categorySlug = getMasterProductCategorySlug(item);
                      const entityType = resolveHeroItemEntityType(item);
                      const isOrganization = entityType === 'organization';
                      const isPlace = entityType === 'place';
                      const isService = entityType === 'service';
                      const itemCurrency = resolveListingPriceCurrency({
                        currency: item.currency,
                        categorySlug,
                        metadata: item.metadata,
                        master: item,
                      });
                      const safeMinPrice = isOrganization
                        ? 0
                        : sanitizeHeroInspectorPriceVnd(
                            item.min_price,
                            itemCurrency
                          );
                      const minPriceLabel = formatHeroInspectorPriceVnd(
                        safeMinPrice,
                        locale,
                        {
                          currency: itemCurrency,
                          categorySlug,
                          priceUnit: item.price_unit,
                        }
                      );
                      const safeMerchantCount = sanitizeHeroInspectorCount(
                        item.merchant_count
                      );
                      const safeStorageGb = sanitizeHeroInspectorCount(
                        item.storage_gb,
                        1_000_000
                      );
                      const showPriceBlock =
                        !isOrganization &&
                        (!isPlace ||
                          safeMinPrice > 0 ||
                          safeMerchantCount > 0) &&
                        (!isService ||
                          safeMinPrice > 0 ||
                          safeMerchantCount > 0);
                      const showMerchantsCount =
                        !isOrganization &&
                        ((!isPlace && !isService) || safeMerchantCount > 0);
                      const rating = sanitizeHeroInspectorRating(
                        item.rating_score || item.user_rating_weighted,
                        item.average_rating,
                        item.total_reviews,
                        item.authentic_review_count
                      );

                      const itemDisplayName = resolveHeroProductDisplayName(
                        item,
                        locale,
                        { categorySlug }
                      );

                      // The price and compare buttons wrap under the name on
                      // a phone instead of overflowing the clipped panel
                      // (DOS/Rate#2306).
                      return (
                        <ListGroupItem
                          key={item.id}
                          role="row"
                          aria-selected={idx === activeIndex}
                          density="compact"
                          tone={idx === activeIndex ? 'active' : 'default'}
                          className="flex-wrap"
                        >
                          <div
                            id={heroSearchOptionId(idx)}
                            role="gridcell"
                            className="flex min-w-0 flex-[1_1_12rem] items-center"
                          >
                            <IntentLink
                              href={getMasterProductHref(item)}
                              data-slot="link"
                              onClick={() => setIsDropdownOpen(false)}
                              className="flex w-full min-w-0 items-center gap-[16px] text-fg-primary no-underline"
                            >
                              <div className="flex h-[48px] w-[48px] shrink-0 items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated">
                                <ProductImage
                                  loading="lazy"
                                  decoding="async"
                                  src={thumb}
                                  alt={itemDisplayName}
                                  className="max-h-[40px] max-w-[40px] object-contain"
                                  fallback={renderHeroCategoryIcon(
                                    categorySlug
                                  )}
                                />
                              </div>
                              <div className="min-w-0">
                                <div className="text-[13px] font-bold text-fg-primary">
                                  {itemDisplayName}
                                </div>
                                <div className="flex flex-wrap items-center gap-[8px] text-[13px] text-fg-muted">
                                  <Badge variant="secondary">
                                    {item.brand}
                                  </Badge>
                                  {heroCategoryShowsChipSpec(categorySlug) &&
                                    keySpecs.chip && (
                                      <span>
                                        <HomeSpriteIcon
                                          name="cpu"
                                          aria-hidden="true"
                                          className="mr-[4px] inline"
                                        />
                                        <SpecText
                                          text={keySpecs.chip}
                                          locale={locale}
                                        />
                                      </span>
                                    )}
                                  {heroCategoryShowsStorageSpec(categorySlug) &&
                                    safeStorageGb > 0 && (
                                      <span>
                                        <HomeSpriteIcon
                                          name="deviceSsd"
                                          aria-hidden="true"
                                          className="mr-[4px] inline"
                                        />
                                        {safeStorageGb}GB
                                      </span>
                                    )}
                                  {rating > 0 && (
                                    <StarRating value={rating} size="sm" />
                                  )}
                                  <RadarBadge
                                    signal={getRadarSignal(
                                      radarIndex,
                                      item.slug
                                    )}
                                  />
                                </div>
                              </div>
                            </IntentLink>
                          </div>

                          <div
                            role="gridcell"
                            className="ml-auto flex shrink-0 items-center gap-[8px]"
                          >
                            {showPriceBlock && (
                              <div className="mr-[4px] text-right">
                                <div
                                  className={`rate-tabular text-[13px] font-bold ${
                                    safeMinPrice > 0
                                      ? 'text-ink-danger'
                                      : 'text-fg-muted'
                                  }`}
                                >
                                  {minPriceLabel}
                                </div>
                                {showMerchantsCount && (
                                  <div className="rate-tabular text-[13px] text-fg-muted">
                                    {t('merchantsCount', {
                                      count: safeMerchantCount,
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                            <CompareQuickToggle
                              includeWatchlist={!isOrganization}
                              item={buildHeroCompareItem(item, thumb, locale, {
                                entityType,
                                currency: itemCurrency,
                              })}
                            />
                          </div>
                        </ListGroupItem>
                      );
                    })}
                  </ListGroup>
                )}

                {filteredMerchants.length > 0 && (
                  <div className="mt-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                    <div className="mb-[4px] flex flex-wrap items-center justify-between gap-[8px] px-[8px]">
                      <span
                        id={HERO_SEARCH_MERCHANTS_HEADING_ID}
                        className="text-[13px] font-bold text-fg-muted uppercase"
                      >
                        {t('merchantsHeader', {
                          count: filteredMerchants.length,
                        })}
                      </span>
                      <IntentLink
                        href="/merchants"
                        data-slot="link"
                        onClick={() => setIsDropdownOpen(false)}
                        className="inline-flex min-h-[24px] items-center text-[13px] text-ink-primary no-underline hover:underline"
                      >
                        {t('viewAllMerchantsLink')}
                      </IntentLink>
                    </div>
                    {isMerchantOnlyGrid ? (
                      <div
                        id={HERO_SEARCH_LISTBOX_ID}
                        role="grid"
                        aria-labelledby={HERO_SEARCH_MERCHANTS_HEADING_ID}
                      >
                        {filteredMerchants.map((m, idx) => {
                          const isSelected = idx === activeIndex;
                          return (
                            <div
                              key={m.id}
                              role="row"
                              aria-selected={isSelected}
                            >
                              <div id={heroSearchOptionId(idx)} role="gridcell">
                                {renderMerchantLink(m, isSelected)}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      filteredMerchants.map((m) => (
                        <React.Fragment key={m.id}>
                          {renderMerchantLink(m)}
                        </React.Fragment>
                      ))
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      ) : (
        /* Mode 2: URL / Link Inspector (lazy-loaded on demand, DOS/Rate#3826) */
        <LazyHeroInspectPanel
          initialInspectResult={inspectResultCache}
          initialQuery={inspectQueryDraft}
          pendingRequest={pendingInspectRequest}
          onPendingRequestConsumed={(seq) => {
            setPendingInspectRequest((prev) =>
              prev?.seq === seq ? null : prev
            );
          }}
          onInspectResultChange={setInspectResultCache}
          onQueryChange={setInspectQueryDraft}
        />
      )}
    </div>
  );
}
