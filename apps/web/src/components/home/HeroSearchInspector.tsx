'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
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
import { Link, useRouter } from '@/lib/navigation';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import type { EntityType, KeySpecs } from '@repo/shared-data';
import {
  IMPLAUSIBLY_LOW_RATIO,
  MINIMUM_DEVICE_PRICE_FLOOR_VND,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  getCategorySpecTemplate,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleMinPrice,
  plausibleOffers,
} from '@repo/shared-data/rules';
import type { HeroProductSuggestion } from '@/lib/hero-products';
import {
  isOfferCurrent,
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  MAX_VALID_VND_PRICE,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  resolveListingPriceCurrency,
  resolveMarketplaceAverageRating5,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '@/lib/rate-domain';
import {
  toHeroMerchantSuggestions,
  type HeroMerchantSuggestion,
} from '@/lib/hero-merchants';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import { getRadarSignal } from '@/lib/deal-radar';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import {
  BsArrowRight,
  BsBank,
  BsBoxSeam,
  BsBuilding,
  BsBuildings,
  BsCamera,
  BsCapsule,
  BsCheckCircleFill,
  BsClipboardCheck,
  BsCpu,
  BsCreditCard2Front,
  BsCupHot,
  BsDeviceSsd,
  BsDisplay,
  BsDroplet,
  BsExclamationTriangleFill,
  BsForkKnife,
  BsHammer,
  BsHeadphones,
  BsHeartPulse,
  BsHospital,
  BsHouseHeart,
  BsLaptop,
  BsLightningChargeFill,
  BsLink45Deg,
  BsMortarboard,
  BsPersonArmsUp,
  BsPhone,
  BsSearch,
  BsServer,
  BsShieldCheck,
  BsShop,
  BsSmartwatch,
  BsSnow,
  BsStars,
  BsTabletLandscape,
  BsTv,
  BsWifi,
  BsWind,
  BsXLg,
} from 'react-icons/bs';
import ContentText from '@/components/elementary/ContentText';
import ProductImage from '@/components/elementary/ProductImage';
import SpecText from '@/components/elementary/SpecText';
import {
  firstImageUrl,
  productImageUrl,
  usableImageUrls,
} from '@/lib/rate-domain-core';
import {
  formatListingPrice,
  formatNumber,
  formatPlainPercent,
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

interface HeroSearchInspectorProps {
  initialProducts: HeroProductSuggestion[];
  initialMerchants: HeroMerchantSuggestion[];
  initialMode?: 'search' | 'inspect';
  initialDropdownOpen?: boolean;
  initialInspectResult?: UrlInspectionResult | null;
}

const SAMPLE_INSPECT_LINKS = [
  {
    label: 'iPhone 16 128GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-16-128GB-i.88201679.27110898667',
  },
  {
    label: 'iPhone 16 Plus 256GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-16-Plus-256GB-i.88201679.29410893286',
  },
  {
    label: 'iPhone 15 128GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-15-128GB-i.88201679.18093055535',
  },
  {
    label: 'Shop: Apple Flagship Store',
    value: 'https://shopee.vn/shop/88201679',
  },
];

const HERO_INSPECTOR_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const JSON_CONTENT_TYPE_RE = /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i;
const EXPLICIT_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const SHOPEE_ITEM_TOKEN_RE = /(?:^|[^a-z0-9])i\.\d+\.\d+(?:$|[^0-9])/i;
const UNSAFE_HERO_ID_CHAR_RE = /[/?#\\\s]/;

export const MAX_HERO_QUERY_LENGTH = 512;
export const MAX_HERO_INSPECT_INPUT_LENGTH = 2_048;
export const MAX_HERO_RESPONSE_BYTES = 1_048_576;
const MAX_HERO_INITIAL_PRODUCTS = 500;
const MAX_HERO_INITIAL_MERCHANTS = 100;
const MAX_HERO_OFFERS = 250;
const MAX_HERO_COUNT = 10_000_000;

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
  const props = { 'aria-hidden': true as const, className: 'text-fg-muted' };
  switch (categorySlug) {
    case 'smartphones':
      return <BsPhone {...props} />;
    case 'laptops':
      return <BsLaptop {...props} />;
    case 'tablets':
      return <BsTabletLandscape {...props} />;
    case 'smartwatches':
      return <BsSmartwatch {...props} />;
    case 'earbuds':
      return <BsHeadphones {...props} />;
    case 'tvs':
      return <BsTv {...props} />;
    case 'air-conditioners':
      return <BsSnow {...props} />;
    case 'refrigerators':
      return <BsBoxSeam {...props} />;
    case 'washing-machines':
      return <BsDroplet {...props} />;
    case 'air-purifiers':
      return <BsWind {...props} />;
    case 'bank-savings':
    case 'banks':
    case 'bank-branches':
      return <BsBank {...props} />;
    case 'internet-telecom':
    case 'telecom-providers':
      return <BsWifi {...props} />;
    case 'supplements':
      return <BsCapsule {...props} />;
    case 'cosmetics':
    case 'spas-aesthetics':
      return <BsStars {...props} />;
    case 'mother-baby':
      return <BsHeartPulse {...props} />;
    case 'restaurants':
      return <BsForkKnife {...props} />;
    case 'cafes':
      return <BsCupHot {...props} />;
    case 'hotels':
    case 'real-estate-developers':
      return <BsBuilding {...props} />;
    case 'homestays':
      return <BsHouseHeart {...props} />;
    case 'dental-clinics':
    case 'hospitals-clinics':
      return <BsHospital {...props} />;
    case 'gyms-fitness':
      return <BsPersonArmsUp {...props} />;
    case 'english-centers':
    case 'schools':
      return <BsMortarboard {...props} />;
    case 'credit-cards':
      return <BsCreditCard2Front {...props} />;
    case 'monitors':
      return <BsDisplay {...props} />;
    case 'cameras':
      return <BsCamera {...props} />;
    case 'vps-hosting':
    case 'hosting-providers':
      return <BsServer {...props} />;
    case 'real-estate-projects':
      return <BsBuildings {...props} />;
    case 'real-estate-contractors':
      return <BsHammer {...props} />;
    case 'property-management':
      return <BsClipboardCheck {...props} />;
    case 'chains':
      return <BsShop {...props} />;
    default:
      return <BsCpu {...props} />;
  }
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

export function resolveHeroReviewAuthenticityDisplay(
  reviewSummary:
    | {
        authentic_pct?: number | string | null;
        total_analyzed?: number | string | null;
      }
    | null
    | undefined,
  locale: string,
  copy: {
    formatAuthentic: (values: { pct: string; total: number }) => string;
    emptyLabel: string;
  }
): {
  hasAnalyzedReviews: boolean;
  text: string;
  className: string;
} | null {
  if (!isPlainRecord(reviewSummary)) return null;
  const total = sanitizeHeroInspectorCount(
    readSafeOwnProp(reviewSummary, 'total_analyzed')
  );
  if (total <= 0) {
    return {
      hasAnalyzedReviews: false,
      text: copy.emptyLabel,
      className: 'text-fg-secondary',
    };
  }
  const rawPct = parseSafeDecimalNumber(
    readSafeOwnProp(reviewSummary, 'authentic_pct')
  );
  const safePct =
    rawPct !== null ? normalizeZero(Math.min(100, Math.max(0, rawPct))) : 0;
  const safeLocale =
    typeof locale === 'string'
      ? sanitizeInlineText(locale, 32, true) || 'vi'
      : 'vi';
  return {
    hasAnalyzedReviews: true,
    text: copy.formatAuthentic({
      pct: formatPlainPercent(safePct, safeLocale),
      total,
    }),
    className: 'font-bold text-ink-success',
  };
}

export type HeroProductTitleInput = Parameters<
  typeof formatProductDisplayTitle
>[0] & {
  readonly display_name?: string | null;
};

/**
 * Prefers the API-supplied localized `display_name` when present, falling back
 * to `formatProductDisplayTitle` for server-hydrated or mock records.
 */
export function resolveHeroProductDisplayName(
  product: HeroProductTitleInput | null | undefined,
  locale?: string | null,
  options?: Parameters<typeof formatProductDisplayTitle>[2]
): string {
  if (!isPlainRecord(product)) return '';
  const rawDisplayName = readSafeOwnProp(product, 'display_name');
  const apiDisplayName =
    typeof rawDisplayName === 'string'
      ? sanitizeInlineText(rawDisplayName, 240, true)
      : '';
  if (apiDisplayName) return apiDisplayName;
  try {
    return sanitizeInlineText(
      formatProductDisplayTitle(product, locale, options),
      240,
      true
    );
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

function sanitizeHeroPlainRecord(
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

function sanitizeHeroStringList(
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

type HeroInspectOfferShape = {
  id: string;
  price_current: number;
  currency?: string | null;
  availability?: OfferAvailability | null;
  implausiblyLow?: boolean | null;
  title?: string | null;
  url?: string | null;
};

function sanitizeHeroInspectOffer(raw: unknown): HeroInspectOfferShape | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = readSafeOwnProp(raw, 'id');
  const id =
    typeof rawId === 'string' ? sanitizeInlineText(rawId, 160, true) : '';
  const price = parseSafeDecimalNumber(readSafeOwnProp(raw, 'price_current'));
  const rawCurrency = readSafeOwnProp(raw, 'currency');
  const currency =
    typeof rawCurrency === 'string'
      ? sanitizeInlineText(rawCurrency, 16, true) || null
      : null;
  const rawAvailability = readSafeOwnProp(raw, 'availability');
  const availability =
    typeof rawAvailability === 'string'
      ? (sanitizeInlineText(rawAvailability, 40, true) as OfferAvailability)
      : null;
  const rawImplausiblyLow = readSafeOwnProp(raw, 'implausiblyLow');
  const rawTitle = readSafeOwnProp(raw, 'title');
  const rawUrl = readSafeOwnProp(raw, 'url');
  return {
    id,
    price_current: price !== null && price >= 0 ? price : 0,
    currency,
    availability,
    implausiblyLow:
      typeof rawImplausiblyLow === 'boolean' ? rawImplausiblyLow : null,
    title:
      typeof rawTitle === 'string'
        ? sanitizeInlineText(rawTitle, 240, true)
        : null,
    url:
      typeof rawUrl === 'string'
        ? sanitizeHeroInspectInput(rawUrl, MAX_HERO_INSPECT_INPUT_LENGTH) ||
          null
        : null,
  };
}

function collectSafeHeroOffers(raw: unknown): HeroInspectOfferShape[] {
  const out: HeroInspectOfferShape[] = [];
  forEachOwnArrayEntry(raw, MAX_HERO_OFFERS, (entry) => {
    const clean = sanitizeHeroInspectOffer(entry);
    if (clean) out.push(clean);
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

export function sanitizeHeroInspectResult(
  raw: unknown
): UrlInspectionResult | null {
  if (!isPlainRecord(raw)) return null;
  const cleanRoot = sanitizeHeroPlainRecord(raw, 24);
  if (!cleanRoot) return null;

  const query = sanitizeHeroInspectInput(
    readSafeOwnProp(raw, 'query'),
    MAX_HERO_INSPECT_INPUT_LENGTH
  );

  const rawParsedUrl = readSafeOwnProp(raw, 'parsedUrl');
  const parsedUrlRecord = sanitizeHeroPlainRecord(rawParsedUrl, 16);
  const rawPlatform = readSafeOwnProp(parsedUrlRecord, 'platform');
  const parsedUrl = {
    ...(parsedUrlRecord ?? {}),
    platform:
      typeof rawPlatform === 'string'
        ? sanitizeInlineText(rawPlatform, 40, true) || null
        : null,
  };

  const rawMaster = readSafeOwnProp(raw, 'masterProduct');
  let masterProduct: UrlInspectionResult['masterProduct'] = null;
  if (isPlainRecord(rawMaster)) {
    const cleanMaster = sanitizeHeroPlainRecord(rawMaster, 48);
    if (cleanMaster) {
      const rawImages = readSafeOwnProp(rawMaster, 'images');
      const rawMetadata = readSafeOwnProp(rawMaster, 'metadata');
      const rawSpecs = readSafeOwnProp(rawMaster, 'specifications');
      const rawDisplayName = readSafeOwnProp(rawMaster, 'display_name');
      masterProduct = {
        ...cleanMaster,
        id: sanitizeInlineText(readSafeOwnProp(rawMaster, 'id'), 160, true),
        slug: sanitizeInlineText(readSafeOwnProp(rawMaster, 'slug'), 200, true),
        name: sanitizeInlineText(readSafeOwnProp(rawMaster, 'name'), 240, true),
        ...(typeof rawDisplayName === 'string'
          ? { display_name: sanitizeInlineText(rawDisplayName, 240, true) }
          : {}),
        brand: sanitizeInlineText(
          readSafeOwnProp(rawMaster, 'brand'),
          120,
          true
        ),
        images: safeIsArray(rawImages)
          ? sanitizeHeroStringList(rawImages, 16)
          : [],
        metadata: sanitizeHeroPlainRecord(rawMetadata, 32),
        specifications: sanitizeHeroPlainRecord(rawSpecs, 32),
      } as unknown as UrlInspectionResult['masterProduct'];
    }
  }

  const rawMerchant = readSafeOwnProp(raw, 'merchantProfile');
  let merchantProfile: UrlInspectionResult['merchantProfile'] = null;
  if (isPlainRecord(rawMerchant)) {
    const cleanMerchant = sanitizeHeroPlainRecord(rawMerchant, 32);
    const merchantId = sanitizeHeroId(readSafeOwnProp(rawMerchant, 'id'));
    if (cleanMerchant && merchantId) {
      const rawBreakdown = readSafeOwnProp(
        rawMerchant,
        'review_risk_breakdown'
      );
      const safeBreakdown = isPlainRecord(rawBreakdown)
        ? {
            total_reviews: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'total_reviews')
            ),
            authentic_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'authentic_count')
            ),
            coin_spam_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'coin_spam_count')
            ),
            seeding_fake_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'seeding_fake_count')
            ),
            sabotage_or_bombing_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'sabotage_or_bombing_count')
            ),
            suspicious_ratio_pct: (() => {
              const v = parseSafeDecimalNumber(
                readSafeOwnProp(rawBreakdown, 'suspicious_ratio_pct')
              );
              return v !== null
                ? normalizeZero(Math.min(100, Math.max(0, v)))
                : 0;
            })(),
          }
        : undefined;
      const reviewRisk = parseSafeDecimalNumber(
        readSafeOwnProp(rawMerchant, 'review_risk_score')
      );
      merchantProfile = {
        ...cleanMerchant,
        id: merchantId,
        name: sanitizeInlineText(
          readSafeOwnProp(rawMerchant, 'name'),
          160,
          true
        ),
        platform: sanitizeInlineText(
          readSafeOwnProp(rawMerchant, 'platform'),
          32,
          true
        ),
        is_official: readSafeOwnProp(rawMerchant, 'is_official') === true,
        product_count: sanitizeHeroInspectorCount(
          readSafeOwnProp(rawMerchant, 'product_count')
        ),
        review_risk_score:
          reviewRisk !== null
            ? normalizeZero(Math.min(100, Math.max(0, reviewRisk)))
            : 0,
        ...(safeBreakdown ? { review_risk_breakdown: safeBreakdown } : {}),
      } as unknown as UrlInspectionResult['merchantProfile'];
    }
  }

  const matchedOffer = sanitizeHeroInspectOffer(
    readSafeOwnProp(raw, 'matchedOffer')
  ) as unknown as UrlInspectionResult['matchedOffer'];
  const allOffers = collectSafeHeroOffers(
    readSafeOwnProp(raw, 'allOffers')
  ) as unknown as UrlInspectionResult['allOffers'];

  const rawDiscount = readSafeOwnProp(raw, 'discountAnalysis');
  const discountAnalysis = sanitizeHeroPlainRecord(
    rawDiscount,
    24
  ) as unknown as UrlInspectionResult['discountAnalysis'];

  const rawPriceHistory = readSafeOwnProp(raw, 'priceHistory');
  const priceHistory = sanitizeHeroPlainRecord(
    rawPriceHistory,
    16
  ) as unknown as UrlInspectionResult['priceHistory'];

  const rawReviewSummary = readSafeOwnProp(raw, 'reviewSummary');
  const reviewSummary = sanitizeHeroPlainRecord(
    rawReviewSummary,
    16
  ) as unknown as UrlInspectionResult['reviewSummary'];

  const rawRadar = readSafeOwnProp(raw, 'radarSignal');
  const radarSignal = sanitizeHeroPlainRecord(
    rawRadar,
    16
  ) as unknown as UrlInspectionResult['radarSignal'];

  return {
    ...cleanRoot,
    query,
    parsedUrl: parsedUrl as UrlInspectionResult['parsedUrl'],
    masterProduct,
    merchantProfile,
    matchedOffer,
    allOffers,
    discountAnalysis,
    priceHistory,
    reviewSummary,
    radarSignal,
  } as UrlInspectionResult;
}

function resolveHeroListingPriceFloorVnd(params: {
  masterProduct?: {
    name?: string | null;
    slug?: string | null;
    category_id?: string | null;
    entity_type?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?: Record<string, unknown> | null;
  } | null;
  offerTitle?: string | null;
  offerUrl?: string | null;
  currency?: string | null;
}): number {
  const { masterProduct, offerTitle, offerUrl, currency } = params;
  if (!isPlainRecord(masterProduct)) {
    return MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  }
  const categorySlug = getMasterProductCategorySlug(
    masterProduct as Parameters<typeof getMasterProductCategorySlug>[0]
  );
  if (categorySlug === 'earbuds') {
    return MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  }
  const rawName = readSafeOwnProp(masterProduct, 'name');
  const rawSlug = readSafeOwnProp(masterProduct, 'slug');
  const rawMetadata = readSafeOwnProp(masterProduct, 'metadata');
  const texts = [
    typeof rawName === 'string' ? rawName : '',
    typeof rawSlug === 'string' ? rawSlug : '',
    typeof offerTitle === 'string' ? offerTitle : '',
    typeof offerUrl === 'string' ? offerUrl : '',
  ].filter(Boolean);
  return texts.length > 0
    ? minimumListingPriceVnd(texts, {
        categorySlug,
        entityType: resolveHeroItemEntityType(
          masterProduct as Parameters<typeof resolveHeroItemEntityType>[0]
        ),
        currency: resolveListingPriceCurrency({
          currency,
          categorySlug,
          metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
          master: masterProduct,
        }),
      })
    : MINIMUM_DEVICE_PRICE_FLOOR_VND;
}

export function resolveHeroInspectBestPriceVnd(
  inspectResult:
    | {
        masterProduct?: {
          min_price?: unknown;
          name?: string | null;
          slug?: string | null;
          category_id?: string | null;
          entity_type?: string | null;
          metadata?: Record<string, unknown> | null;
          specifications?: Record<string, unknown> | null;
        } | null;
        allOffers?:
          | readonly {
              id: string;
              price_current: number;
              currency?: string | null;
              availability?: OfferAvailability | null;
              implausiblyLow?: boolean | null;
              title?: string | null;
              url?: string | null;
            }[]
          | null;
      }
    | null
    | undefined
): number {
  if (!isPlainRecord(inspectResult)) return 0;
  const safeOffers = collectSafeHeroOffers(
    readSafeOwnProp(inspectResult, 'allOffers')
  );
  const rawMaster = readSafeOwnProp(inspectResult, 'masterProduct');
  const master = isPlainRecord(rawMaster) ? rawMaster : null;
  const categorySlug = master
    ? getMasterProductCategorySlug(
        master as Parameters<typeof getMasterProductCategorySlug>[0]
      )
    : null;
  const rawMetadata = readSafeOwnProp(master, 'metadata');
  const currency = resolveListingPriceCurrency({
    categorySlug,
    offers: safeOffers,
    metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
    master: master as Parameters<
      typeof resolveListingPriceCurrency
    >[0]['master'],
  });
  const minFloor = resolveHeroListingPriceFloorVnd({
    masterProduct: master as Parameters<
      typeof resolveHeroListingPriceFloorVnd
    >[0]['masterProduct'],
    currency,
  });
  const rawMasterMin = sanitizeHeroInspectorPriceVnd(
    readSafeOwnProp(master, 'min_price'),
    currency
  );
  if (safeOffers.length === 0) {
    return rawMasterMin >= minFloor ? rawMasterMin : 0;
  }
  const pricedInStockOffers = safeOffers.filter((o) => {
    if (!isOfferCurrent(o) || o.implausiblyLow === true) return false;
    const price = sanitizeHeroInspectorPriceVnd(o.price_current, currency);
    return price >= minFloor;
  });
  if (pricedInStockOffers.length === 0) {
    return 0;
  }
  const best = plausibleMinPrice(0, pricedInStockOffers);
  return Number.isFinite(best) && best > 0 ? normalizeZero(best) : 0;
}

export function resolveHeroInspectDiscountAnalysis(
  inspectResult:
    | {
        masterProduct?: {
          min_price?: unknown;
          name?: string | null;
          slug?: string | null;
          category_id?: string | null;
          entity_type?: string | null;
          metadata?: Record<string, unknown> | null;
          specifications?: Record<string, unknown> | null;
        } | null;
        matchedOffer?: {
          id?: string | null;
          price_current?: unknown;
          currency?: string | null;
          availability?: OfferAvailability | null;
          implausiblyLow?: boolean | null;
          title?: string | null;
          url?: string | null;
        } | null;
        allOffers?:
          | readonly {
              id: string;
              price_current: number;
              currency?: string | null;
              availability?: OfferAvailability | null;
              implausiblyLow?: boolean | null;
              title?: string | null;
              url?: string | null;
            }[]
          | null;
        discountAnalysis?: OfferDiscountAnalysis | null;
      }
    | null
    | undefined
): OfferDiscountAnalysis | null {
  if (!isPlainRecord(inspectResult)) return null;
  const rawAnalysis = readSafeOwnProp(inspectResult, 'discountAnalysis');
  if (!isPlainRecord(rawAnalysis)) return null;
  const analysis = rawAnalysis as unknown as OfferDiscountAnalysis;

  const rawMatchedOffer = readSafeOwnProp(inspectResult, 'matchedOffer');
  const matchedOffer = sanitizeHeroInspectOffer(rawMatchedOffer);
  const safeOffers = collectSafeHeroOffers(
    readSafeOwnProp(inspectResult, 'allOffers')
  );
  const rawMaster = readSafeOwnProp(inspectResult, 'masterProduct');
  const master = isPlainRecord(rawMaster) ? rawMaster : null;
  const categorySlug = master
    ? getMasterProductCategorySlug(
        master as Parameters<typeof getMasterProductCategorySlug>[0]
      )
    : null;
  const rawMetadata = readSafeOwnProp(master, 'metadata');
  const currency = resolveListingPriceCurrency({
    categorySlug,
    currency: matchedOffer?.currency,
    offers: safeOffers,
    metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
    master: master as Parameters<
      typeof resolveListingPriceCurrency
    >[0]['master'],
  });
  const minFloor = resolveHeroListingPriceFloorVnd({
    masterProduct: master as Parameters<
      typeof resolveHeroListingPriceFloorVnd
    >[0]['masterProduct'],
    offerTitle: matchedOffer?.title,
    offerUrl: matchedOffer?.url,
    currency,
  });
  const safeAnalysisPrice = sanitizeHeroInspectorPriceVnd(
    readSafeOwnProp(rawAnalysis, 'price_current'),
    currency
  );
  if (safeAnalysisPrice < minFloor) {
    return null;
  }

  const inStockOffers = safeOffers.filter((o) => isOfferCurrent(o));
  const plausibilityOffers =
    inStockOffers.length > 0 ? inStockOffers : safeOffers;
  const implausibleOfferIds = implausiblyLowOfferIds(plausibilityOffers);

  const safeBestPrice = resolveHeroInspectBestPriceVnd(inspectResult);
  if (
    safeBestPrice >= MINIMUM_EARBUDS_PRICE_FLOOR_VND &&
    safeAnalysisPrice < safeBestPrice * IMPLAUSIBLY_LOW_RATIO
  ) {
    return null;
  }
  const rawAnalysisProductId = readSafeOwnProp(rawAnalysis, 'product_id');
  const analysisProductId =
    typeof rawAnalysisProductId === 'string' ? rawAnalysisProductId : '';
  if (
    isOfferImplausiblyLowAgainstInStock(
      {
        id: analysisProductId,
        price_current: safeAnalysisPrice,
      },
      plausibilityOffers,
      implausibleOfferIds
    )
  ) {
    return null;
  }

  if (!matchedOffer) {
    const pricedPlausibleInStock = plausibleOffers(inStockOffers).filter(
      (o) =>
        o.implausiblyLow !== true &&
        sanitizeHeroInspectorPriceVnd(o.price_current, currency) >= minFloor
    );
    if (safeOffers.length > 0 && pricedPlausibleInStock.length === 0) {
      return null;
    }
    const analysisCanonicalId = normalizeOfferId(analysisProductId);
    const linkedOffer = safeOffers.find(
      (o) =>
        o.id === analysisProductId ||
        (analysisCanonicalId !== '' &&
          normalizeOfferId(o.id) === analysisCanonicalId)
    );
    if (
      linkedOffer &&
      (isOfferUnavailable(linkedOffer) ||
        linkedOffer.implausiblyLow === true ||
        sanitizeHeroInspectorPriceVnd(linkedOffer.price_current, currency) <
          minFloor ||
        isOfferImplausiblyLowAgainstInStock(
          linkedOffer,
          plausibilityOffers,
          implausibleOfferIds
        ))
    ) {
      return null;
    }
    return analysis;
  }

  if (isOfferUnavailable(matchedOffer)) {
    return null;
  }
  const safeOfferPrice = sanitizeHeroInspectorPriceVnd(
    matchedOffer.price_current,
    currency
  );
  if (safeOfferPrice < minFloor) {
    return null;
  }
  if (matchedOffer.implausiblyLow === true) {
    return null;
  }
  if (
    safeBestPrice >= MINIMUM_EARBUDS_PRICE_FLOOR_VND &&
    safeOfferPrice < safeBestPrice * IMPLAUSIBLY_LOW_RATIO
  ) {
    return null;
  }

  const candidate = {
    id: matchedOffer.id,
    price_current: safeOfferPrice,
    availability: matchedOffer.availability ?? null,
  };
  if (
    isOfferImplausiblyLowAgainstInStock(
      candidate,
      plausibilityOffers,
      implausibleOfferIds
    )
  ) {
    return null;
  }

  const matchedCanonicalId = normalizeOfferId(matchedOffer.id);
  const peerReferenceOffers = plausibleOffers(
    plausibilityOffers.filter((o) => {
      if (
        (o.id === matchedOffer.id ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId)) &&
        sanitizeHeroInspectorPriceVnd(o.price_current, currency) ===
          safeOfferPrice
      ) {
        return false;
      }
      return true;
    })
  );
  if (isImplausiblyLowPrice(safeOfferPrice, peerReferenceOffers)) {
    return null;
  }

  return analysis;
}

export interface HeroUrlLookupCallbacks {
  readonly isMounted?: () => boolean;
  readonly onStart: () => void;
  readonly onSuccess: (data: UrlInspectionResult) => void;
  readonly onError: (message: string) => void;
  readonly onClearLoading: () => void;
  readonly fallbackLookupFailedMessage: string;
  readonly fallbackConnectionMessage: string;
}

function isHeroAbortError(err: unknown): boolean {
  try {
    return (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError'
    );
  } catch {
    return false;
  }
}

function readSafeResponseHeader(resp: Response, name: string): string | null {
  try {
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
  maxBytes = MAX_HERO_RESPONSE_BYTES
): Promise<unknown> {
  const safeMax =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : MAX_HERO_RESPONSE_BYTES;
  const contentType = readSafeResponseHeader(resp, 'content-type');
  if (contentType && !JSON_CONTENT_TYPE_RE.test(contentType)) {
    cancelUnreadResponseBody(resp);
    return null;
  }
  const contentLength = readSafeResponseHeader(resp, 'content-length');
  if (contentLength) {
    const parsedLength = parseSafeDecimalNumber(contentLength);
    if (parsedLength !== null && parsedLength > safeMax) {
      cancelUnreadResponseBody(resp);
      return null;
    }
  }
  if (typeof resp.text === 'function') {
    try {
      const rawText = await resp.text();
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > safeMax
      ) {
        return null;
      }
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  }
  if (typeof resp.json === 'function') {
    try {
      return await resp.json();
    } catch {
      return null;
    }
  }
  return null;
}

export async function fetchHeroMerchantSuggestions(
  rawQuery: string,
  controller: AbortController
): Promise<HeroMerchantSuggestion[] | null> {
  const safeQuery = sanitizeHeroInspectInput(rawQuery, MAX_HERO_QUERY_LENGTH);
  if (!safeQuery || controller.signal.aborted) return null;
  try {
    const resp = await fetch(
      `/api/v1/rate/merchants?q=${encodeURIComponent(safeQuery)}&limit=3`,
      { redirect: 'error', signal: controller.signal }
    );
    if (controller.signal.aborted) {
      cancelUnreadResponseBody(resp);
      return null;
    }
    if (!resp.ok) {
      cancelUnreadResponseBody(resp);
      return null;
    }
    const body = await readBoundedHeroJson(resp);
    if (controller.signal.aborted || !isPlainRecord(body)) return null;
    return sanitizeHeroMerchantSuggestions(readSafeOwnProp(body, 'data'));
  } catch {
    return null;
  }
}

/**
 * Fetches URL lookup results for the hero inspector with redirect error mode,
 * abort tracking, bounded JSON reading, JSON error extraction on non-OK
 * responses, unread non-JSON/oversized/aborted stream cancellation, and
 * stale-request guards.
 */
export async function startHeroUrlLookupFetch(
  rawInput: string,
  locale: string,
  lookupAbortRef: { current: AbortController | null },
  callbacks: HeroUrlLookupCallbacks
): Promise<void> {
  const cleaned = sanitizeHeroInspectInput(
    rawInput,
    MAX_HERO_INSPECT_INPUT_LENGTH
  );
  if (!cleaned) return;
  try {
    lookupAbortRef.current?.abort();
  } catch {
    // Ignore abort failures on already-settled controllers.
  }
  const controller = new AbortController();
  lookupAbortRef.current = controller;

  const isCurrent = () =>
    (callbacks.isMounted ? callbacks.isMounted() : true) &&
    !controller.signal.aborted &&
    lookupAbortRef.current === controller;

  callbacks.onStart();

  try {
    const resp = await fetch(
      `/api/v1/rate/lookup?q=${encodeURIComponent(cleaned)}&locale=${encodeURIComponent(toFormatLocale(locale))}`,
      { redirect: 'error', signal: controller.signal }
    );
    if (!isCurrent()) {
      cancelUnreadResponseBody(resp);
      return;
    }
    if (!resp.ok) {
      const contentType = readSafeResponseHeader(resp, 'content-type') ?? '';
      if (JSON_CONTENT_TYPE_RE.test(contentType)) {
        const errPayload = await readBoundedHeroJson(resp);
        if (!isCurrent()) {
          return;
        }
        const errText = isPlainRecord(errPayload)
          ? sanitizeInlineText(readSafeOwnProp(errPayload, 'error'), 300, true)
          : '';
        throw new Error(errText || callbacks.fallbackLookupFailedMessage);
      }
      cancelUnreadResponseBody(resp);
      throw new Error(callbacks.fallbackLookupFailedMessage);
    }
    const json = await readBoundedHeroJson(resp);
    if (!isCurrent()) {
      return;
    }
    if (!isPlainRecord(json) || readSafeOwnProp(json, 'ok') !== true) {
      const errText = isPlainRecord(json)
        ? sanitizeInlineText(readSafeOwnProp(json, 'error'), 300, true)
        : '';
      throw new Error(errText || callbacks.fallbackLookupFailedMessage);
    }
    const sanitizedData = sanitizeHeroInspectResult(
      readSafeOwnProp(json, 'data')
    );
    if (!sanitizedData) {
      throw new Error(callbacks.fallbackLookupFailedMessage);
    }
    callbacks.onSuccess(sanitizedData);
  } catch (err) {
    if (
      (callbacks.isMounted && !callbacks.isMounted()) ||
      controller.signal.aborted ||
      isHeroAbortError(err) ||
      lookupAbortRef.current !== controller
    ) {
      return;
    }
    callbacks.onError(
      err instanceof Error ? err.message : callbacks.fallbackConnectionMessage
    );
  } finally {
    if (lookupAbortRef.current === controller) {
      lookupAbortRef.current = null;
      if (!callbacks.isMounted || callbacks.isMounted()) {
        callbacks.onClearLoading();
      }
    }
  }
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
  const tVerdict = useTranslations('priceVerdict');
  const tStarRating = useTranslations('starRating');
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

  const [inspectQuery, setInspectQuery] = useState('');
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectResult, setInspectResult] =
    useState<UrlInspectionResult | null>(() =>
      sanitizeHeroInspectResult(initialInspectResult)
    );
  const heroDiscountAnalysis =
    resolveHeroInspectDiscountAnalysis(inspectResult);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const merchantAbortRef = useRef<AbortController | null>(null);
  const merchantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      try {
        lookupAbortRef.current?.abort();
        lookupAbortRef.current = null;
      } catch {
        // Ignore lookup abort failures on unmount.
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

  const runUrlInspection = async (targetInput: string) => {
    const cleaned = sanitizeHeroInspectInput(
      targetInput,
      MAX_HERO_INSPECT_INPUT_LENGTH
    );
    if (!cleaned) return;
    await startHeroUrlLookupFetch(cleaned, locale, lookupAbortRef, {
      isMounted: () => mountedRef.current,
      onStart: () => {
        setMode('inspect');
        setInspectQuery(cleaned);
        setIsInspecting(true);
        setInspectError(null);
      },
      onSuccess: (data) => {
        setInspectResult(data);
      },
      onError: (message) => {
        setInspectError(message);
      },
      onClearLoading: () => {
        setIsInspecting(false);
      },
      fallbackLookupFailedMessage: t('errLookupFailed'),
      fallbackConnectionMessage: t('errServerConnection'),
    });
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

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = sanitizeHeroInspectInput(query, MAX_HERO_QUERY_LENGTH);
    if (!trimmed) {
      navigateSafely(heroFilterHref);
      return;
    }
    // If user pasted a Shopee/Lazada URL directly into the search box, switch to URL Inspector automatically!
    if (isLikelyEcommerceUrl(trimmed)) {
      setIsDropdownOpen(false);
      void runUrlInspection(trimmed);
      return;
    }
    if (activeIndex >= 0 && activeIndex < filteredProducts.length) {
      const target = filteredProducts[activeIndex];
      if (target) {
        setIsDropdownOpen(false);
        navigateSafely(getMasterProductHref(target));
        return;
      }
    }
    const searchTargetBase = activeCategorySlug
      ? getCategoryRouteHref(activeCategorySlug)
      : '/smartphones';
    const searchTarget = `${searchTargetBase}?q=${encodeURIComponent(trimmed)}`;
    setIsDropdownOpen(false);
    navigateSafely(searchTarget);
  };

  const handleInspectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runUrlInspection(inspectQuery);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isDropdownOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setIsDropdownOpen(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredProducts.length === 0) return;
      setActiveIndex((prev) =>
        prev < filteredProducts.length - 1 ? prev + 1 : 0
      );
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredProducts.length === 0) return;
      setActiveIndex((prev) =>
        prev > 0 ? prev - 1 : filteredProducts.length - 1
      );
    } else if (e.key === 'Escape') {
      setIsDropdownOpen(false);
      setActiveIndex(-1);
    }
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
          onClick={() => setMode('search')}
        >
          <BsSearch aria-hidden="true" />
          {t('modeSearchBtn')}
        </Button>
        <Button
          type="button"
          variant={mode === 'inspect' ? 'primary' : 'outline'}
          size="sm"
          wrap
          aria-pressed={mode === 'inspect'}
          onClick={() => setMode('inspect')}
        >
          <BsShieldCheck aria-hidden="true" />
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
                <BsSearch
                  aria-hidden="true"
                  className="text-[20px] text-ink-primary"
                />
              </div>
              <div className="min-w-0 flex-1">
                <Input
                  type="text"
                  value={query}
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
                    onClick={() => {
                      setQuery('');
                      setActiveIndex(-1);
                    }}
                    aria-label={t('clearKeywordAria')}
                  >
                    <BsXLg aria-hidden="true" />
                  </Button>
                </div>
              )}
              <div className="shrink-0">
                <Button type="submit" variant="primary" size="default">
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
                        void runUrlInspection(query);
                      }}
                      className="shrink-0"
                    >
                      {t('inspectLinkBtn')}
                    </Button>
                  </div>
                )}

                <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] px-[8px]">
                  <span className="text-[13px] font-bold tracking-[0.02em] text-fg-muted uppercase">
                    {t('normalizedProductsHeader', {
                      count: filteredProducts.length,
                    })}
                  </span>
                  <Link
                    href={heroFilterHref}
                    data-slot="link"
                    onClick={() => setIsDropdownOpen(false)}
                    className="inline-flex min-h-[24px] items-center text-[13px] font-semibold text-ink-primary no-underline hover:underline"
                  >
                    {t('specFilterLink')}
                  </Link>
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
                          void runUrlInspection(query);
                        }}
                      >
                        {t('inspectTabLinkBtn')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <ListGroup>
                    {filteredProducts.map((item, idx) => {
                      const keySpecs = (item.key_specs || {}) as KeySpecs;
                      const thumb = productImageUrl(item);
                      const categorySlug = getMasterProductCategorySlug(item);
                      const specTemplate =
                        getCategorySpecTemplate(categorySlug);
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

                      return (
                        <ListGroupItem
                          key={item.id}
                          density="compact"
                          tone={idx === activeIndex ? 'active' : 'default'}
                          // The price and compare buttons wrap under the name on
                          // a phone instead of overflowing the clipped panel
                          // (DOS/Rate#2306).
                          className="flex-wrap"
                        >
                          <Link
                            href={getMasterProductHref(item)}
                            data-slot="link"
                            onClick={() => setIsDropdownOpen(false)}
                            className="flex min-w-0 flex-[1_1_12rem] items-center gap-[16px] text-fg-primary no-underline"
                          >
                            <div className="flex h-[48px] w-[48px] shrink-0 items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated">
                              <ProductImage
                                loading="lazy"
                                decoding="async"
                                src={thumb}
                                alt={itemDisplayName}
                                className="max-h-[40px] max-w-[40px] object-contain"
                                fallback={renderHeroCategoryIcon(categorySlug)}
                              />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[13px] font-bold text-fg-primary">
                                {itemDisplayName}
                              </div>
                              <div className="flex flex-wrap items-center gap-[8px] text-[13px] text-fg-muted">
                                <Badge variant="secondary">{item.brand}</Badge>
                                {specTemplate.keySpecs.includes('chip') &&
                                  keySpecs.chip && (
                                    <span>
                                      <BsCpu
                                        aria-hidden="true"
                                        className="mr-[4px] inline"
                                      />
                                      <SpecText
                                        text={keySpecs.chip}
                                        locale={locale}
                                      />
                                    </span>
                                  )}
                                {specTemplate.storage && safeStorageGb > 0 && (
                                  <span>
                                    <BsDeviceSsd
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
                                  signal={getRadarSignal(radarIndex, item.slug)}
                                />
                              </div>
                            </div>
                          </Link>

                          <div className="ml-auto flex shrink-0 items-center gap-[8px]">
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
                      <span className="text-[13px] font-bold text-fg-muted uppercase">
                        {t('merchantsHeader', {
                          count: filteredMerchants.length,
                        })}
                      </span>
                      <Link
                        href="/merchants"
                        data-slot="link"
                        onClick={() => setIsDropdownOpen(false)}
                        className="inline-flex min-h-[24px] items-center text-[13px] text-ink-primary no-underline hover:underline"
                      >
                        {t('viewAllMerchantsLink')}
                      </Link>
                    </div>
                    {filteredMerchants.map((m) => {
                      const trustBadge = resolveHeroMerchantTrustBadge(m);
                      return (
                        <Link
                          key={m.id}
                          href={`/merchants/${m.id}`}
                          data-slot="link"
                          onClick={() => setIsDropdownOpen(false)}
                          className="flex min-h-[44px] flex-wrap items-center justify-between gap-[8px] rounded-[var(--rate-radius-btn)] px-[8px] py-[8px] text-fg-primary no-underline transition-colors hover:bg-elevated"
                        >
                          <div className="flex flex-wrap items-center gap-[8px]">
                            <Badge variant="brand" className="uppercase">
                              {m.platform}
                            </Badge>
                            <span className="text-[13px] font-semibold text-fg-primary">
                              <ContentText text={m.name} locale={locale} />
                            </span>
                            {m.is_official && (
                              <Badge variant="success">
                                {t('officialMallBadge')}
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-[8px] text-[13px]">
                            {trustBadge == null ? (
                              <Badge variant="secondary">
                                {t('trustBadgeNoData')}
                              </Badge>
                            ) : (
                              <Badge variant={trustBadge.variant}>
                                {t('trustBadge', { score: trustBadge.score })}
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
                        </Link>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      ) : (
        /* Mode 2: URL / Link Inspector */
        <div>
          <form
            onSubmit={handleInspectSubmit}
            className="search-wrap rounded-[12px] border-[1px] border-solid border-ink-danger bg-surface p-[8px] shadow-md"
          >
            <div className="flex items-center gap-[8px]">
              <div className="hidden shrink-0 items-center pl-[8px] sm:flex">
                <BsLink45Deg
                  aria-hidden="true"
                  className="text-[24px] text-ink-danger"
                />
              </div>
              <div className="min-w-0 flex-1">
                <Input
                  type="text"
                  value={inspectQuery}
                  onChange={(e) =>
                    setInspectQuery(
                      sanitizeHeroSearchInput(
                        e.target.value,
                        MAX_HERO_INSPECT_INPUT_LENGTH
                      )
                    )
                  }
                  className="font-medium placeholder:text-fg-muted!"
                  placeholder={t('inspectPlaceholder')}
                  aria-label={t('inspectAriaLabel')}
                />
              </div>
              {inspectQuery && (
                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      setInspectQuery('');
                      setInspectResult(null);
                      setInspectError(null);
                    }}
                    aria-label={t('clearUrlAria')}
                  >
                    <BsXLg aria-hidden="true" />
                  </Button>
                </div>
              )}
              <div className="shrink-0">
                <Button
                  type="submit"
                  variant="primary"
                  size="default"
                  disabled={isInspecting}
                >
                  {isInspecting ? t('inspectingBtn') : t('inspectNowBtn')}
                </Button>
              </div>
            </div>
          </form>

          {/* Sample One-Click Inspection Chips */}
          <div className="mt-[8px] flex flex-wrap items-center justify-center gap-[8px]">
            <span className="text-[13px] text-fg-secondary">
              {t('sampleLinksLabel')}
            </span>
            {SAMPLE_INSPECT_LINKS.map((sample) => (
              <Button
                key={sample.label}
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => void runUrlInspection(sample.value)}
              >
                <BsLightningChargeFill
                  aria-hidden="true"
                  className="text-ink-warning"
                />
                {sample.label}
              </Button>
            ))}
          </div>

          {inspectError && (
            <div
              role="alert"
              className="mt-[16px] mb-[0px] rounded-[14px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[16px] py-[12px] text-[14px] font-medium text-status-bad-fg"
            >
              {inspectError}
            </div>
          )}

          {/* Instant URL Inspection Result Card */}
          {inspectResult && (
            <Card className="mt-[16px] overflow-hidden shadow-xl">
              <div className="flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle bg-elevated px-[24px] py-[16px]">
                <div className="flex items-center gap-[8px]">
                  <BsShieldCheck
                    aria-hidden="true"
                    className="text-[20px] text-ink-success"
                  />
                  <span className="font-bold text-fg-primary">
                    {t('resultCardHeader')}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setInspectResult(null)}
                >
                  {t('closeBtn')}
                </Button>
              </div>

              <div className="p-[24px]">
                {inspectResult.masterProduct ? (
                  <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
                    <div className="min-w-0 lg:col-span-7">
                      <div className="flex items-start gap-[16px]">
                        {firstImageUrl(inspectResult.masterProduct.images) && (
                          <ProductImage
                            src={
                              firstImageUrl(
                                inspectResult.masterProduct.images
                              ) ?? undefined
                            }
                            fallbackSrcs={usableImageUrls(
                              inspectResult.masterProduct.images
                            )}
                            fallback={null}
                            alt={resolveHeroProductDisplayName(
                              inspectResult.masterProduct,
                              locale,
                              {
                                categorySlug: getMasterProductCategorySlug(
                                  inspectResult.masterProduct
                                ),
                              }
                            )}
                            className="h-[84px] w-[84px] shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated object-contain p-[8px]"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                            <Badge variant="brand">
                              {inspectResult.masterProduct.brand}
                            </Badge>
                            {inspectResult.parsedUrl?.platform && (
                              <Badge variant="danger" className="uppercase">
                                {inspectResult.parsedUrl.platform}
                              </Badge>
                            )}
                            {heroDiscountAnalysis && (
                              <Badge
                                variant={
                                  heroDiscountAnalysis.verdict ===
                                  'fake_discount'
                                    ? 'danger'
                                    : heroDiscountAnalysis.verdict ===
                                        'suspicious_discount'
                                      ? 'warning'
                                      : heroDiscountAnalysis.verdict ===
                                          'genuine_deal'
                                        ? 'success'
                                        : 'secondary'
                                }
                              >
                                {
                                  discountVerdictCopy(
                                    tVerdict,
                                    heroDiscountAnalysis,
                                    locale
                                  ).label
                                }
                              </Badge>
                            )}
                            <RadarBadge
                              signal={
                                inspectResult.radarSignal ??
                                getRadarSignal(
                                  radarIndex,
                                  inspectResult.masterProduct.slug
                                )
                              }
                            />
                          </div>

                          <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                            <Link
                              href={getMasterProductHref(
                                inspectResult.masterProduct
                              )}
                              data-slot="link"
                              className="inline-flex min-h-[24px] items-center text-fg-primary no-underline hover:text-ink-primary"
                            >
                              {resolveHeroProductDisplayName(
                                inspectResult.masterProduct,
                                locale,
                                {
                                  categorySlug: getMasterProductCategorySlug(
                                    inspectResult.masterProduct
                                  ),
                                }
                              )}
                            </Link>
                          </h2>

                          {(() => {
                            const inspectMaster = inspectResult.masterProduct;
                            const inspectCategorySlug =
                              getMasterProductCategorySlug(inspectMaster);
                            const inspectEntityType =
                              resolveHeroItemEntityType(inspectMaster);
                            if (inspectEntityType === 'organization') {
                              return null;
                            }
                            const inspectCurrency = resolveListingPriceCurrency(
                              {
                                categorySlug: inspectCategorySlug,
                                currency:
                                  inspectResult.matchedOffer?.currency ??
                                  inspectResult.allOffers?.find(
                                    (o) => o?.currency
                                  )?.currency,
                                metadata: inspectMaster.metadata,
                                master: inspectMaster,
                              }
                            );
                            const safeBestPrice =
                              resolveHeroInspectBestPriceVnd(inspectResult);
                            const safeLowestEver =
                              inspectCurrency === 'VND'
                                ? sanitizeHeroInspectorPriceVnd(
                                    inspectResult.priceHistory?.lowestEverPrice,
                                    inspectCurrency
                                  )
                                : 0;
                            return (
                              <div
                                className={`rate-tabular mb-[4px] text-[20px] font-bold ${
                                  safeBestPrice > 0
                                    ? 'text-ink-danger'
                                    : 'text-fg-muted'
                                }`}
                              >
                                {t('bestPriceLabel')}{' '}
                                {formatHeroInspectorPriceVnd(
                                  safeBestPrice,
                                  locale,
                                  {
                                    currency: inspectCurrency,
                                    categorySlug: inspectCategorySlug,
                                    priceUnit:
                                      (
                                        inspectMaster as {
                                          price_unit?: string | null;
                                        }
                                      ).price_unit ?? undefined,
                                  }
                                )}
                                {safeLowestEver > 0 && (
                                  <span className="ml-[8px] text-[13px] font-semibold text-ink-success">
                                    {t('lowestEverPriceLabel', {
                                      price: formatNumber(
                                        safeLowestEver,
                                        locale
                                      ),
                                    })}
                                  </span>
                                )}
                              </div>
                            );
                          })()}

                          {heroDiscountAnalysis && (
                            <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                              {
                                discountVerdictCopy(
                                  tVerdict,
                                  heroDiscountAnalysis,
                                  locale
                                ).explanation
                              }
                            </p>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="min-w-0 lg:col-span-5">
                      <Card tone="elevated" className="p-[16px]">
                        {inspectResult.merchantProfile &&
                          (() => {
                            const trustBadge = resolveHeroMerchantTrustBadge(
                              inspectResult.merchantProfile
                            );
                            return (
                              <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[8px]">
                                <div className="text-[13px]">
                                  <span className="text-fg-muted">
                                    {t('merchantLabel')}{' '}
                                  </span>
                                  <Link
                                    href={`/merchants/${inspectResult.merchantProfile.id}`}
                                    data-slot="link"
                                    className="inline-flex min-h-[24px] items-center font-bold text-fg-primary no-underline hover:text-ink-primary"
                                  >
                                    <ContentText
                                      text={inspectResult.merchantProfile.name}
                                      locale={locale}
                                    />
                                  </Link>
                                  {inspectResult.merchantProfile
                                    .is_official && (
                                    <BsCheckCircleFill
                                      role="img"
                                      aria-label={t('officialMallBadge')}
                                      className="ml-[4px] inline text-ink-success"
                                    />
                                  )}
                                </div>
                                {trustBadge == null ? (
                                  <Badge variant="secondary">
                                    {t('trustBadgeNoData')}
                                  </Badge>
                                ) : (
                                  <Badge variant={trustBadge.variant}>
                                    {t('trustBadge', {
                                      score: trustBadge.score,
                                    })}
                                  </Badge>
                                )}
                              </div>
                            );
                          })()}

                        {inspectResult.reviewSummary &&
                          (() => {
                            const reviewAuth =
                              resolveHeroReviewAuthenticityDisplay(
                                inspectResult.reviewSummary,
                                locale,
                                {
                                  formatAuthentic: (values) =>
                                    t('aiReviewAuthValue', values),
                                  emptyLabel: tStarRating('empty'),
                                }
                              );
                            if (!reviewAuth) return null;
                            return (
                              <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] text-[13px]">
                                <span className="text-fg-muted">
                                  {t('aiReviewAuthLabel')}
                                </span>
                                <span className={reviewAuth.className}>
                                  {reviewAuth.text}
                                </span>
                              </div>
                            );
                          })()}

                        <div className="flex flex-wrap gap-[8px]">
                          <Button
                            variant="primary"
                            size="sm"
                            wrap
                            asChild
                            className="flex-1"
                          >
                            <Link
                              href={getMasterProductHref(
                                inspectResult.masterProduct
                              )}
                            >
                              {t('viewSpecsAndHistoryBtn')}
                              <BsArrowRight aria-hidden="true" />
                            </Link>
                          </Button>
                          <Button
                            variant="outline-primary"
                            size="sm"
                            wrap
                            asChild
                          >
                            <Link
                              href={`/inspect?q=${encodeURIComponent(inspectQuery)}`}
                            >
                              {t('auditReportBtn')}
                            </Link>
                          </Button>
                          {inspectResult.merchantProfile && (
                            <Button variant="outline" size="sm" wrap asChild>
                              <Link
                                href={`/merchants/${inspectResult.merchantProfile.id}`}
                              >
                                {t('shopProfileBtn')}
                              </Link>
                            </Button>
                          )}
                        </div>
                      </Card>
                    </div>
                  </div>
                ) : inspectResult.merchantProfile ? (
                  <div className="flex flex-col items-start justify-between gap-[16px] md:flex-row md:items-center">
                    <div>
                      <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                        <Badge variant="brand" className="uppercase">
                          {inspectResult.merchantProfile.platform}
                        </Badge>
                        {inspectResult.merchantProfile.is_official && (
                          <Badge variant="success">
                            {t('officialMallBadge')}
                          </Badge>
                        )}
                        {(() => {
                          const trustBadge = resolveHeroMerchantTrustBadge(
                            inspectResult.merchantProfile
                          );
                          return trustBadge == null ? (
                            <Badge variant="secondary">
                              {t('trustBadgeNoData')}
                            </Badge>
                          ) : (
                            <Badge variant={trustBadge.variant}>
                              {t('trustBadge', { score: trustBadge.score })}
                            </Badge>
                          );
                        })()}
                      </div>
                      <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                        <BsShop
                          aria-hidden="true"
                          className="shrink-0 text-ink-primary"
                        />
                        <ContentText
                          text={inspectResult.merchantProfile.name}
                          locale={locale}
                        />
                      </h2>
                      <div className="text-[13px] text-fg-muted">
                        {/* No analysed reviews: no review risk number
                            (DOS/Rate#1258). */}
                        {/* No DOSafe score: no number either (DOS/Rate#1465). */}
                        {(() => {
                          const profile = inspectResult.merchantProfile;
                          const scam = knownDosafeRiskScore(profile);
                          const b = (chunks: React.ReactNode) => (
                            <strong>{chunks}</strong>
                          );
                          if (
                            hasReviewRiskEvidence(profile.review_risk_breakdown)
                          ) {
                            return scam == null
                              ? t.rich('merchantRiskLineNoScam', {
                                  review: profile.review_risk_score,
                                  b,
                                })
                              : t.rich('merchantRiskLine', {
                                  scam,
                                  review: profile.review_risk_score,
                                  b,
                                });
                          }
                          return scam == null
                            ? t.rich('merchantRiskLineNoData', { b })
                            : t.rich('merchantRiskLineNoReviews', { scam, b });
                        })()}{' '}
                        •{' '}
                        <strong>
                          {t('trackingProductsCount', {
                            count: sanitizeHeroInspectorCount(
                              inspectResult.merchantProfile.product_count
                            ),
                          })}
                        </strong>
                      </div>
                    </div>
                    <Button variant="primary" size="default" wrap asChild>
                      <Link
                        href={`/merchants/${inspectResult.merchantProfile.id}`}
                      >
                        {t('openMerchantProfileBtn')}
                      </Link>
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-col items-start justify-between gap-[16px] md:flex-row md:items-center">
                    <div>
                      <h5 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                        <BsExclamationTriangleFill
                          aria-hidden="true"
                          className="shrink-0 text-ink-warning"
                        />
                        {t('unmatchedHeading')}
                      </h5>
                      <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                        {t('unmatchedDesc')}
                      </p>
                    </div>
                    <Button
                      variant="outline-primary"
                      size="default"
                      wrap
                      asChild
                    >
                      <Link
                        href={`/smartphones?q=${encodeURIComponent(sanitizeHeroInspectInput(inspectResult.query, MAX_HERO_QUERY_LENGTH))}`}
                      >
                        {t('searchInSmartphonesBtn')}
                      </Link>
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
