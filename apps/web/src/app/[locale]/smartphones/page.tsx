import '@/app/style/deal-radar-list.css';
import '@/app/style/scss/catalog.scss';
import '@/components/elementary/export-menu.css';
import { Suspense } from 'react';
import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import {
  formatPlaceBrandLabel,
  formatPlaceLocationDisplay,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  resolveCardPricePair,
  sanitizePlaceAdminCode,
} from '@/lib/place-details';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertReviewCount,
} from '@/lib/expert-citations';
import type { Metadata } from 'next';
import {
  getMessages,
  getTranslations,
  setRequestLocale,
} from 'next-intl/server';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import StoreBadge from '@/components/elementary/StoreBadge';
import ThumbImage from '@/components/elementary/ThumbImage';
import {
  getBankItemIdsByType,
  getCachedBankProductCountsBatch,
  getCachedBankTypeFacets,
  getCachedCategoryDirectoryFacets,
  getCachedCategoryRelationFacets,
  getCachedChainBranchCountsBatch,
  getCachedChainSectorFacets,
  getCachedHostingProviderTypeFacets,
  getCachedMasterPlaceDetailsBatch,
  getCachedMasterProducts,
  getCachedPlaceLocationFacets,
  getCachedProviderServiceCountsBatch,
  getCachedRatePlatformStats,
  getCachedTelecomProviderTypeFacets,
  getChainItemIdsBySector,
  getHostingProviderItemIdsByType,
  getItemCatalogPage,
  getItemIdsByRelationFilters,
  getPlaceItemIdsByLocation,
  getCrossPlatformDealRadar,
  getMasterProducts,
  getTelecomProviderItemIdsByType,
  type MasterProductFilterParams,
} from '@/server/rate';
import { formatBankTypeLabel, sanitizeBankType } from '@/lib/bank-type-format';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from '@/lib/service-provider-type-format';
import {
  EMPTY_PLACE_LOCATION_FACETS,
  intersectItemIdFilters,
} from '@/lib/chain-branches';
import {
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
} from '@/lib/item-relations';
import type { CanonicalCategorySlug } from '@/lib/rate-api';
import {
  CATALOG_PAGE_SIZE,
  catalogPaginatedMetadata,
  catalogRobotsMetadata,
  isPlainListing,
} from '@/lib/catalog-listing';
import {
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  cleanJsonLdText,
  normalizeCanonicalSiteUrl,
  SITE_URL,
} from '@/lib/seo';
import {
  buildRadarIndex,
  getRadarSignal,
  resolveRadarProductHref,
} from '@/lib/deal-radar';
import { deviceImageSrcSet } from '@/lib/device-images';
import { isOfficialLogoUrl, officialLogoUrl } from '@/lib/place-photo-bridge';
import CatalogProductGrid from '@/components/catalog/CatalogProductGrid';
import { toCatalogGridCardItem } from '@/components/catalog/catalog-grid-item';
import {
  compactCatalogCardProduct,
  compactCatalogCardProps,
  compactCatalogSidebarCategories,
  compactCatalogToolbarRadar,
  compactCatalogToolbarRows,
} from '@/components/product/compact-catalog-card';
import { saleStateOfMaster } from '@/lib/sale-state';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  SORT_OPTIONS,
  type ProductSortOption,
} from '@/lib/category-filters';
import { resolveSidebarBrandHeaderKey } from '@/lib/sidebar-copy';
import {
  catalogRowSlug,
  hasDistinctVariantPrices,
  itemSizeChips,
  type ItemVariantChip,
} from '@/lib/item-directory';
import PageShell from '../components/page-shell';
import LazyListSidebarOne from '../components/LazyListSidebarOne';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import LazyCategoryCatalogToolbar from '@/components/leaderboard/LazyCategoryCatalogToolbar';
import JsonLd from '@/components/seo/JsonLd';
import type { ProductSpecifications } from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  relationFilterParamName,
  type RelationTypeCode,
} from '@repo/shared-data/rules';
import CatalogMessages from '@/components/catalog/CatalogMessages';
import CatalogSortDropdown from '../components/catalog-sort-dropdown';
import { productImageUrl, usableImageUrls } from '@/lib/rate-domain-core';
import {
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  sanitizeCurrencyPriceValue,
  formatPlainPercent,
} from '@/lib/locale-format';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import { withoutSpecSheet } from '@/lib/hero-products';
import { toCatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import {
  formatProductDisplayTitle,
  localizedDealProductName,
  withFormattedDisplayName,
} from '@/lib/product-display-title';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
export const dynamic = 'force-dynamic';

type SearchParamsInput = Record<string, string | string[] | undefined>;

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<SearchParamsInput>;
}): Promise<Metadata> {
  const [{ locale }, resolvedSearch, facets] = await Promise.all([
    params,
    searchParams,
    getCachedCategoryDirectoryFacets('smartphones'),
  ]);
  const t = await getTranslations({ locale, namespace: 'catalog' });
  const totalModels = facets.totalUnfiltered;
  const canonicalUrl = catalogCanonicalUrl('/smartphones', resolvedSearch);
  const robots = catalogRobotsMetadata(resolvedSearch, ['page'], {
    totalItems: totalModels,
  });
  const paginatedMeta = catalogPaginatedMetadata({
    locale,
    baseTitle:
      totalModels > 0
        ? t('meta.smartphones.titleCount', { count: totalModels })
        : t('meta.smartphones.titleDefault'),
    baseDescription: t('meta.smartphones.description'),
    rawSearch: resolvedSearch,
    canonicalUrl,
  });

  return {
    title: paginatedMeta.title,
    description: paginatedMeta.description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: paginatedMeta.openGraph,
    twitter: paginatedMeta.twitter,
    ...(robots ? { robots } : {}),
  };
}

/**
 * Canonical URL of a catalogue page: page 2+ of a category is its own page
 * (self-canonical), not a duplicate of page 1 (DOS/Rate#482). Filters still
 * canonicalise to the category.
 */
export function catalogCanonicalUrl(
  basePath: string,
  rawSearch: SearchParamsInput
): string {
  const page = Math.floor(Number(getSingleParam(rawSearch.page)));
  const base = normalizeCanonicalSiteUrl(basePath);
  return Number.isFinite(page) && page > 1 && page <= 500
    ? `${base}?page=${page}`
    : base;
}

export function sanitizeCatalogRadarPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  let raw: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    raw = Number(trimmed);
  } else {
    raw = value;
  }
  if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_VALID_VND_PRICE) {
    return null;
  }
  const sanitized = sanitizeCurrencyPriceValue(raw, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : null;
}

export function formatCatalogRadarPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null,
  priceUnit?: string | null
): string {
  const safe = sanitizeCatalogRadarPriceVnd(value, currency);
  if (safe == null) return '-';
  return hasListingUnitSuffix(currency, categorySlug, priceUnit)
    ? formatListingPrice(safe, currency ?? 'VND', locale, {
        categorySlug,
        priceUnit,
      })
    : formatPriceVnd(safe, locale);
}

const SAFE_PAGE_VERSUS_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_PAGE_VERSUS_SLUG_KEYS = new Set([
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

function isSafePageVersusSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    SAFE_PAGE_VERSUS_SLUG_RE.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_PAGE_VERSUS_SLUG_KEYS.has(slug.toLowerCase())
  );
}

export function lookupCatalogPageOwnSlug(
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

function canBeCatalogPageVersusSide(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slug !== 'string' || !slug) return false;
  const rawItem = lookupCatalogPageOwnSlug(itemSlugBySlug, slug);
  if (rawItem?.toLowerCase().includes('-vs-')) return false;
  const side =
    isSafePageVersusSlug(rawItem) && !rawItem.toLowerCase().includes('-vs-')
      ? rawItem
      : slug;
  return isSafePageVersusSlug(side) && !side.toLowerCase().includes('-vs-');
}

export function isValidCatalogPageVersusPair(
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
    !canBeCatalogPageVersusSide(slugA, itemSlugBySlug) ||
    !canBeCatalogPageVersusSide(slugB, itemSlugBySlug)
  ) {
    return false;
  }
  const rawItemA = lookupCatalogPageOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupCatalogPageOwnSlug(itemSlugBySlug, slugB);
  if (
    rawItemA &&
    rawItemB &&
    rawItemA.toLowerCase() === rawItemB.toLowerCase()
  ) {
    return false;
  }
  const sideA =
    isSafePageVersusSlug(rawItemA) && !rawItemA.toLowerCase().includes('-vs-')
      ? rawItemA
      : slugA;
  const sideB =
    isSafePageVersusSlug(rawItemB) && !rawItemB.toLowerCase().includes('-vs-')
      ? rawItemB
      : slugB;
  if (sideA.toLowerCase() === sideB.toLowerCase()) return false;
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return isParseableVersusPair(first, second);
}

export function pickCatalogVersusPair<T extends { slug: string }>(
  rows: readonly T[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): [T, T] | null {
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (!a || !canBeCatalogPageVersusSide(a.slug, itemSlugBySlug)) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j];
      if (!b || !canBeCatalogPageVersusSide(b.slug, itemSlugBySlug)) continue;
      if (isValidCatalogPageVersusPair(a.slug, b.slug, itemSlugBySlug)) {
        return [a, b];
      }
    }
  }
  return null;
}

export type CatalogPriceChipKey =
  | 'page.chipPrice'
  | 'page.chipPriceZero'
  | 'page.chipPriceThousand'
  | 'page.chipPriceMillion'
  | 'page.chipPriceMillionPlus';

function formatCatalogPriceBound(
  amountVnd: number,
  t: (
    key: CatalogPriceChipKey,
    values?: Record<string, string | number>
  ) => string
): string {
  if (amountVnd > 0 && amountVnd < 1_000_000) {
    return t('page.chipPriceThousand', {
      amount: Math.max(1, Math.round(amountVnd / 1_000)),
    });
  }
  const millions = Math.round((amountVnd / 1_000_000) * 10) / 10;
  return t('page.chipPriceMillion', { amount: millions });
}

export function formatCatalogPriceChip(
  minPrice: number,
  maxPrice: number,
  maxSliderMillion: number,
  t: (
    key: CatalogPriceChipKey,
    values?: Record<string, string | number>
  ) => string
): string {
  const safeMin = Number.isFinite(minPrice) && minPrice > 0 ? minPrice : 0;
  const safeMax = Number.isFinite(maxPrice) && maxPrice > 0 ? maxPrice : 0;
  const minLabel =
    safeMin > 0 ? formatCatalogPriceBound(safeMin, t) : t('page.chipPriceZero');
  const maxLabel =
    safeMax > 0
      ? formatCatalogPriceBound(safeMax, t)
      : t('page.chipPriceMillionPlus', { amount: maxSliderMillion });
  return t('page.chipPrice', { min: minLabel, max: maxLabel });
}

export function buildCatalogPageItemSlugMap(
  rows: readonly { slug: string; item_slug?: string }[]
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    const itemSlug = catalogRowSlug(row);
    if (itemSlug && itemSlug !== row.slug && !Object.hasOwn(map, row.slug)) {
      if (row.slug === '__proto__') {
        Object.defineProperty(map, row.slug, {
          value: itemSlug,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        map[row.slug] = itemSlug;
      }
    }
  }
  return map;
}

const QUICK_COMPARE_PIN_RE =
  /^[a-z0-9][a-z0-9._-]{0,159}@[a-z0-9][a-z0-9-]{0,40}$/i;

export type CatalogQuickCompareRow = {
  id?: string;
  slug: string;
  item_slug?: string;
  item_variants?: readonly ItemVariantChip[];
};

export function buildCatalogQuickCompareSlugs(
  rows: readonly CatalogQuickCompareRow[]
): string[] {
  const seenKeys = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string') continue;
    const rawSlug = row.slug.trim();
    const itemSlug = catalogRowSlug(row).trim();
    const dedupeKey = (itemSlug || rawSlug).toLowerCase();
    if (!dedupeKey || seenKeys.has(dedupeKey)) continue;

    let token = itemSlug || rawSlug;
    if (
      row.item_slug &&
      Array.isArray(row.item_variants) &&
      row.item_variants.length > 1
    ) {
      const matched = row.id
        ? row.item_variants.find((v) => v.id === row.id)
        : undefined;
      const pinned =
        matched && typeof matched.variant_key === 'string'
          ? `${itemSlug}@${matched.variant_key.trim().toLowerCase()}`
          : '';
      token =
        pinned && QUICK_COMPARE_PIN_RE.test(pinned) ? pinned : rawSlug || token;
    }

    if (!token) continue;
    seenKeys.add(dedupeKey);
    out.push(token);
    if (out.length >= 3) break;
  }
  return out;
}

export function buildCatalogQuickCompareHref(
  categorySlug: string,
  rows: readonly CatalogQuickCompareRow[]
): string {
  const slugs = buildCatalogQuickCompareSlugs(rows);
  return `/compare?cat=${encodeURIComponent(categorySlug)}&slugs=${slugs
    .map((s) => encodeURIComponent(s).replace(/%40/gi, '@'))
    .join(',')}`;
}

function getSingleParam(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val[0] || '';
  return val || '';
}

function parseCsvStrings(val: string | string[] | undefined): string[] {
  const raw = getSingleParam(val);
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCsvNumbers(val: string | string[] | undefined): number[] {
  return parseCsvStrings(val)
    .map((s) => Number(s))
    .filter((n) => !Number.isNaN(n) && n > 0);
}

// Products per catalogue page (DOS/Rate#466). One extra row is requested to
// know whether a next page exists.

function buildFilterHref(
  basePath: string,
  currentSearch: SearchParamsInput,
  overrides: Record<string, string | null | undefined>
): string {
  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(currentSearch)) {
    const single = getSingleParam(val);
    if (single) {
      params.set(key, single);
    }
  }
  // Any other change (filter, sort) starts again from the first page.
  if (!('page' in overrides)) params.delete('page');
  for (const [key, val] of Object.entries(overrides)) {
    if (val === null || val === undefined || val === '') {
      params.delete(key);
    } else {
      params.set(key, val);
    }
  }
  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

interface ActiveFilterChip {
  id: string;
  label: string;
  removeHref: string;
}

export async function CategoryCatalogContent({
  locale,
  rawSearch,
  defaultCategorySlug = 'smartphones',
  basePath = '/smartphones',
}: {
  locale: string;
  rawSearch: SearchParamsInput;
  defaultCategorySlug?: string;
  basePath?: string;
}) {
  const categorySlug =
    getSingleParam(rawSearch.category) || defaultCategorySlug;
  const q = getSingleParam(rawSearch.q).trim();
  const requestedPage = Math.floor(Number(getSingleParam(rawSearch.page)));
  const page =
    Number.isFinite(requestedPage) && requestedPage > 1
      ? Math.min(requestedPage, 500)
      : 1;
  const brands = parseCsvStrings(rawSearch.brands);
  const singleBrand = getSingleParam(rawSearch.brand).trim();
  const activeBrands =
    brands.length > 0 ? brands : singleBrand ? [singleBrand] : [];
  const ramGb = parseCsvNumbers(rawSearch.ram);
  const storageGb = parseCsvNumbers(rawSearch.storage);
  const minPrice = Number(getSingleParam(rawSearch.minPrice) || 0);
  const maxPrice = Number(getSingleParam(rawSearch.maxPrice) || 0);
  const minRating = Number(getSingleParam(rawSearch.rating) || 0);
  const has5g = getSingleParam(rawSearch.has5g) === '1';
  const highRefresh = getSingleParam(rawSearch.highRefresh) === '1';
  const bigBattery = getSingleParam(rawSearch.bigBattery) === '1';
  const fastCharge = getSingleParam(rawSearch.fastCharge) === '1';
  const hasNfc = getSingleParam(rawSearch.hasNfc) === '1';
  const compactScreen = getSingleParam(rawSearch.compactScreen) === '1';
  const activeRelationFilters = parseActiveRelationFilters(rawSearch);
  const activeRelationEntries = Object.entries(activeRelationFilters) as Array<
    [RelationTypeCode, string[]]
  >;
  const hasRelationFilter = activeRelationEntries.length > 0;
  const isOrganizationCatalog = isOrganizationCategorySlug(categorySlug);
  const isPlaceCatalog = isPlaceCategorySlug(categorySlug);
  const isChainCatalog = categorySlug === 'chains';
  const isBankCatalog = categorySlug === 'banks';
  const isHostingProviderCatalog = categorySlug === 'hosting-providers';
  const isTelecomProviderCatalog = categorySlug === 'telecom-providers';
  const activeProvince = isPlaceCatalog
    ? sanitizePlaceAdminCode(
        getSingleParam(rawSearch.province).trim().toLowerCase()
      )
    : null;
  const rawDistrict = isPlaceCatalog
    ? sanitizePlaceAdminCode(
        getSingleParam(rawSearch.district).trim().toLowerCase()
      )
    : null;
  // District slugs collide across provinces; ignore district unless province is selected.
  const activeDistrict = activeProvince ? rawDistrict : null;
  const activeSector = isChainCatalog
    ? sanitizeRelationCategorySlug(getSingleParam(rawSearch.sector)) || null
    : null;
  const activeBankType = isBankCatalog
    ? sanitizeBankType(getSingleParam(rawSearch.type))
    : null;
  const activeHostingProviderType = isHostingProviderCatalog
    ? sanitizeHostingProviderType(getSingleParam(rawSearch.type))
    : null;
  const activeTelecomProviderType = isTelecomProviderCatalog
    ? sanitizeTelecomProviderType(getSingleParam(rawSearch.type))
    : null;
  const activeTypeFilter =
    activeBankType ?? activeHostingProviderType ?? activeTelecomProviderType;

  const visibleSortOptions = isOrganizationCatalog
    ? SORT_OPTIONS.filter(
        (opt) =>
          opt.value !== 'price_asc' &&
          opt.value !== 'price_desc' &&
          opt.value !== 'merchants_desc'
      )
    : SORT_OPTIONS;

  const sortParam = (getSingleParam(rawSearch.sort) ||
    'default') as ProductSortOption;
  const matchedSort = visibleSortOptions.find((s) => s.value === sortParam);
  const currentSortValue: ProductSortOption = matchedSort
    ? matchedSort.value
    : 'default';

  const baseFilterParams: Omit<MasterProductFilterParams, 'itemIds'> = {
    categorySlug,
    brands: activeBrands.length > 0 ? activeBrands : undefined,
    search: q || undefined,
    minPrice: minPrice > 0 ? minPrice : undefined,
    maxPrice: maxPrice > 0 ? maxPrice : undefined,
    minRating: minRating > 0 ? minRating : undefined,
    ramGb: ramGb.length > 0 ? ramGb : undefined,
    storageGb: storageGb.length > 0 ? storageGb : undefined,
    minBatteryMah: bigBattery
      ? categorySlug === 'tablets'
        ? 8000
        : 5000
      : undefined,
    minRefreshRateHz: highRefresh ? 120 : undefined,
    minFastChargingW: fastCharge ? 45 : undefined,
    has5g: has5g ? true : undefined,
    hasNfc: hasNfc ? true : undefined,
    maxScreenSizeInch: compactScreen ? 6.2 : undefined,
    sort: currentSortValue,
    limit: CATALOG_PAGE_SIZE + 1,
    offset: (page - 1) * CATALOG_PAGE_SIZE,
  };

  // The plain listing (only the bounded page and a known sort) is most of
  // the traffic and shares the data cache. Filtered reads stay uncached:
  // free-form values (search, prices, brands) would each create an entry
  // (DOS/Rate#495).
  const readVariants = (params: MasterProductFilterParams) =>
    isPlainListing(params)
      ? getCachedMasterProducts(params)
      : getMasterProducts(params);

  const loadPageRows = async () => {
    const hasItemIdFilter =
      hasRelationFilter ||
      (isPlaceCatalog && Boolean(activeProvince)) ||
      (isChainCatalog && Boolean(activeSector)) ||
      (isBankCatalog && Boolean(activeBankType)) ||
      (isHostingProviderCatalog && Boolean(activeHostingProviderType)) ||
      (isTelecomProviderCatalog && Boolean(activeTelecomProviderType));
    let combinedItemIds: string[] | undefined;
    if (hasItemIdFilter) {
      const [
        relationMatchedItemIds,
        locationMatchedItemIds,
        sectorMatchedItemIds,
        bankTypeMatchedItemIds,
        hostingProviderTypeMatchedItemIds,
        telecomProviderTypeMatchedItemIds,
      ] = await Promise.all([
        hasRelationFilter
          ? getItemIdsByRelationFilters(activeRelationFilters)
          : Promise.resolve(undefined),
        isPlaceCatalog && activeProvince
          ? getPlaceItemIdsByLocation(
              categorySlug,
              activeProvince,
              activeDistrict
            )
          : Promise.resolve(undefined),
        isChainCatalog && activeSector
          ? getChainItemIdsBySector(activeSector)
          : Promise.resolve(undefined),
        isBankCatalog && activeBankType
          ? getBankItemIdsByType(activeBankType).catch(() => [])
          : Promise.resolve(undefined),
        isHostingProviderCatalog && activeHostingProviderType
          ? getHostingProviderItemIdsByType(activeHostingProviderType).catch(
              () => []
            )
          : Promise.resolve(undefined),
        isTelecomProviderCatalog && activeTelecomProviderType
          ? getTelecomProviderItemIdsByType(activeTelecomProviderType).catch(
              () => []
            )
          : Promise.resolve(undefined),
      ]);
      combinedItemIds = intersectItemIdFilters(
        relationMatchedItemIds,
        locationMatchedItemIds,
        sectorMatchedItemIds,
        bankTypeMatchedItemIds,
        hostingProviderTypeMatchedItemIds,
        telecomProviderTypeMatchedItemIds
      );
    }
    const filterParams: MasterProductFilterParams = {
      ...baseFilterParams,
      itemIds: combinedItemIds,
    };
    // RATE_ITEM_MODEL on: one card per Item, so the page is cut after
    // grouping every matching variant (DOS/Rate#1155); off: as before.
    return getItemCatalogPage(
      (offset, limit) => readVariants({ ...filterParams, limit, offset }),
      filterParams.offset ?? 0,
      filterParams.limit ?? CATALOG_PAGE_SIZE + 1,
      filterParams.sort
    ).then((itemRows) => itemRows ?? readVariants(filterParams));
  };

  const [
    facets,
    relationFacets,
    locationFacets,
    sectorFacets,
    bankTypeFacets,
    hostingProviderTypeFacets,
    telecomProviderTypeFacets,
    pageRows,
    categoryDealRadar,
    t,
    tNav,
    tDetail,
    tCategories,
    messages,
    platformStats,
  ] = await Promise.all([
    getCachedCategoryDirectoryFacets(categorySlug),
    getCachedCategoryRelationFacets(categorySlug).catch(() => []),
    isPlaceCatalog
      ? getCachedPlaceLocationFacets(categorySlug, activeProvince).catch(
          () => EMPTY_PLACE_LOCATION_FACETS
        )
      : Promise.resolve(EMPTY_PLACE_LOCATION_FACETS),
    isChainCatalog
      ? getCachedChainSectorFacets().catch(() => [])
      : Promise.resolve([]),
    isBankCatalog
      ? getCachedBankTypeFacets().catch(() => [])
      : Promise.resolve([]),
    isHostingProviderCatalog
      ? getCachedHostingProviderTypeFacets().catch(() => [])
      : Promise.resolve([]),
    isTelecomProviderCatalog
      ? getCachedTelecomProviderTypeFacets().catch(() => [])
      : Promise.resolve([]),
    loadPageRows(),
    isOrganizationCatalog || isPlaceCatalog
      ? Promise.resolve(null)
      : getCrossPlatformDealRadar({
          categorySlug: categorySlug as CanonicalCategorySlug,
          // Max page size: card badges and exports need a signal for EVERY product,
          // the feed strips below slice their own top entries.
          limit: 50,
        }),
    getTranslations({ locale, namespace: 'catalog' }),
    getTranslations({ locale, namespace: 'rate.nav' }),
    getTranslations({ locale, namespace: 'productDetail' }),
    getTranslations({ locale, namespace: 'categoriesPage' }),
    getMessages({ locale }),
    getCachedRatePlatformStats().catch(() => null),
  ]);

  const currentSortOption: { value: ProductSortOption; label: string } = {
    value: currentSortValue,
    label: t(`sortOptions.${currentSortValue}`),
  };

  const hasNextPage = pageRows.length > CATALOG_PAGE_SIZE;
  const products = pageRows.slice(0, CATALOG_PAGE_SIZE);
  // Desktop Row 1 renders 3 cards in `.rate-catalog-grid`; target the first
  // renderable thumbnail in 0..2 so fetchPriority="high" is never wasted on a
  // placeholder card (DOS/Rate#4065). ProductImage drops protocol-relative
  // `//...` URLs unless an http(s) or root-relative fallback image exists.
  const firstThumbCardIndex = products.slice(0, 3).findIndex((item) => {
    const thumb = productImageUrl(item);
    return (
      thumb !== null &&
      (!thumb.startsWith('//') ||
        usableImageUrls(item.images).some((url) => !url.startsWith('//')))
    );
  });
  const placeMasterIds = isPlaceCatalog
    ? products.map((p) => p.id)
    : products.filter((p) => p.entity_type === 'place').map((p) => p.id);
  const [
    placeDetailsByMaster,
    chainBranchCounts,
    bankProductCounts,
    providerServiceCounts,
  ] = await Promise.all([
    placeMasterIds.length > 0
      ? getCachedMasterPlaceDetailsBatch(placeMasterIds).catch(() => new Map())
      : Promise.resolve(new Map()),
    isChainCatalog && products.length > 0
      ? getCachedChainBranchCountsBatch(
          products.map((p) => catalogRowSlug(p))
        ).catch((): Record<string, number> => Object.create(null))
      : Promise.resolve<Record<string, number>>(Object.create(null)),
    isBankCatalog && products.length > 0
      ? getCachedBankProductCountsBatch(
          products.map((p) => catalogRowSlug(p))
        ).catch((): Record<string, number> => Object.create(null))
      : Promise.resolve<Record<string, number>>(Object.create(null)),
    (isHostingProviderCatalog || isTelecomProviderCatalog) &&
    products.length > 0
      ? getCachedProviderServiceCountsBatch(
          isHostingProviderCatalog ? 'hosting-providers' : 'telecom-providers',
          products.map((p) => catalogRowSlug(p))
        ).catch((): Record<string, number> => Object.create(null))
      : Promise.resolve<Record<string, number>>(Object.create(null)),
  ]);
  const pageHref = (target: number) =>
    buildFilterHref(basePath, rawSearch, {
      page: target > 1 ? String(target) : null,
    });

  const toolbarRows = compactCatalogToolbarRows(
    products.map((p) =>
      toCatalogToolbarRow(
        withFormattedDisplayName(withoutSpecSheet(p), locale, {
          categorySlug,
        })
      )
    ),
    {
      locale,
      categorySlug,
      preformattedNames: true,
    }
  );
  const toolbarRadar = compactCatalogToolbarRadar(
    categoryDealRadar,
    toolbarRows.map((row) => row.slug)
  );
  const radarIndex = buildRadarIndex(toolbarRadar);
  const itemSlugBySlug = buildCatalogPageItemSlugMap(products);
  const toolbarItemSlugBySlug = buildCatalogPageItemSlugMap(toolbarRows);
  const toolbarValidCandidates = toolbarRows.filter((p) =>
    canBeCatalogPageVersusSide(p.slug, toolbarItemSlugBySlug)
  );
  const toolbarDefaultProductA = toolbarValidCandidates.find((pA) =>
    toolbarValidCandidates.some((pB) =>
      isValidCatalogPageVersusPair(pA.slug, pB.slug, toolbarItemSlugBySlug)
    )
  );
  const toolbarDefaultSlugA = toolbarDefaultProductA?.slug ?? '';
  const toolbarDefaultProductB = toolbarDefaultSlugA
    ? toolbarValidCandidates.find((p) =>
        isValidCatalogPageVersusPair(
          toolbarDefaultSlugA,
          p.slug,
          toolbarItemSlugBySlug
        )
      )
    : undefined;
  const toolbarDefaultSlugB = toolbarDefaultProductB?.slug ?? '';
  const toolbarFacadeSelectWidthClass = toolbarValidCandidates.some(
    (p) => p.name.length >= 22
  )
    ? 'w-[190px] max-w-[190px]'
    : 'w-auto max-w-[190px]';
  const hasToolbarVersusPair =
    Boolean(toolbarDefaultSlugA && toolbarDefaultSlugB) &&
    isValidCatalogPageVersusPair(
      toolbarDefaultSlugA,
      toolbarDefaultSlugB,
      toolbarItemSlugBySlug
    );
  const quickCompareSlugs = buildCatalogQuickCompareSlugs(products);
  const versusPair = pickCatalogVersusPair(products, itemSlugBySlug);
  const versusPairA = versusPair?.[0];
  const versusPairB = versusPair?.[1];

  const validGenuineDeals = Array.isArray(categoryDealRadar?.genuineDeals)
    ? categoryDealRadar.genuineDeals.filter(
        (g) =>
          sanitizeCatalogRadarPriceVnd(g?.priceCurrent, g?.currency) != null
      )
    : [];
  const validFakeSaleTraps = Array.isArray(categoryDealRadar?.fakeSaleTraps)
    ? categoryDealRadar.fakeSaleTraps.filter(
        (trap) =>
          sanitizeCatalogRadarPriceVnd(trap?.priceCurrent, trap?.currency) !=
          null
      )
    : [];
  const validPriceSpreadLeaders = Array.isArray(
    categoryDealRadar?.priceSpreadLeaders
  )
    ? categoryDealRadar.priceSpreadLeaders.filter((sp) => {
        const minP = sanitizeCatalogRadarPriceVnd(sp?.minPrice, sp?.currency);
        const maxP = sanitizeCatalogRadarPriceVnd(sp?.maxPrice, sp?.currency);
        const spread = sanitizeCatalogRadarPriceVnd(
          sp?.spreadVnd,
          sp?.currency
        );
        return minP != null && maxP != null && maxP >= minP && spread != null;
      })
    : [];

  const baseSchema = getCategoryFilterSchema(
    categorySlug,
    facets.brands.map((b) => b.name)
  );
  const schema = localizeCategoryFilterSchema(baseSchema, t);
  const rawToolbarCategoryTitle =
    locale !== 'vi' && isCanonicalCategorySlug(categorySlug)
      ? schema.categoryTitle
      : facets.currentCategory?.name || schema.categoryTitle;
  const safeToolbarCategorySlug =
    categorySlug
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'smartphones';
  const safeToolbarCategoryTitle =
    rawToolbarCategoryTitle
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\|/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || safeToolbarCategorySlug;
  const safeToolbarExportLabel = t('toolbar.exportMenu')
    .replace(/[\p{Cc}\p{Cs}]+/gu, '')
    .trim();
  const clearFiltersHref =
    categorySlug !== defaultCategorySlug
      ? `${basePath}?category=${categorySlug}`
      : basePath;

  // Build dismissible active filter chips
  const activeChips: ActiveFilterChip[] = [];

  if (q) {
    activeChips.push({
      id: 'q',
      label: t('page.chipKeyword', { query: q }),
      removeHref: buildFilterHref(basePath, rawSearch, { q: null }),
    });
  }

  for (const b of activeBrands) {
    const nextBrands = activeBrands.filter(
      (item) => item.toLowerCase() !== b.toLowerCase()
    );
    activeChips.push({
      id: `brand-${b}`,
      label: t('page.chipBrand', { brand: b }),
      removeHref: buildFilterHref(basePath, rawSearch, {
        brands: nextBrands.length > 0 ? nextBrands.join(',') : null,
        brand: null,
      }),
    });
  }

  if (minRating > 0) {
    activeChips.push({
      id: 'rating',
      label: `★ ${formatDecimal(minRating, locale, 1)}+`,
      removeHref: buildFilterHref(basePath, rawSearch, { rating: null }),
    });
  }

  if (minPrice > 0 || maxPrice > 0) {
    activeChips.push({
      id: 'price',
      label: formatCatalogPriceChip(
        minPrice,
        maxPrice,
        schema.priceRangeMillion.max,
        t
      ),
      removeHref: buildFilterHref(basePath, rawSearch, {
        minPrice: null,
        maxPrice: null,
      }),
    });
  }

  for (const r of ramGb) {
    const nextRam = ramGb.filter((x) => x !== r);
    activeChips.push({
      id: `ram-${r}`,
      label: `RAM ${r}GB`,
      removeHref: buildFilterHref(basePath, rawSearch, {
        ram: nextRam.length > 0 ? nextRam.join(',') : null,
      }),
    });
  }

  for (const s of storageGb) {
    const nextStorage = storageGb.filter((x) => x !== s);
    activeChips.push({
      id: `rom-${s}`,
      label: `ROM ${formatStorageLabel(s)}`,
      removeHref: buildFilterHref(basePath, rawSearch, {
        storage: nextStorage.length > 0 ? nextStorage.join(',') : null,
      }),
    });
  }

  const featureKeyFlags: { key: string; active: boolean }[] = [
    { key: 'has5g', active: has5g },
    { key: 'highRefresh', active: highRefresh },
    { key: 'bigBattery', active: bigBattery },
    { key: 'fastCharge', active: fastCharge },
    { key: 'hasNfc', active: hasNfc },
    { key: 'compactScreen', active: compactScreen },
  ];

  for (const flag of featureKeyFlags) {
    if (!flag.active) continue;
    const def = schema.featureCheckboxes.find((f) => f.key === flag.key);
    activeChips.push({
      id: `feat-${flag.key}`,
      label: def ? def.label : flag.key,
      removeHref: buildFilterHref(basePath, rawSearch, { [flag.key]: null }),
    });
  }

  for (const [relationType, values] of activeRelationEntries) {
    const paramName = relationFilterParamName(relationType);
    const facetGroup = relationFacets.find(
      (f) => f.relation_type === relationType
    );
    const groupLabelKey = `sidebar.rel_${relationType}`;
    const groupLabel = t.has(groupLabelKey as never)
      ? t(groupLabelKey as never)
      : facetGroup
        ? locale === 'vi'
          ? facetGroup.forward_label_vi
          : facetGroup.forward_label_en
        : relationType;
    for (const val of values) {
      const targetMatch = facetGroup?.targets.find(
        (target) =>
          target.slug.toLowerCase() === val.toLowerCase() ||
          target.item_id.toLowerCase() === val.toLowerCase()
      );
      const nextValues = values.filter(
        (item) => item.toLowerCase() !== val.toLowerCase()
      );
      activeChips.push({
        id: `rel-${relationType}-${val}`,
        label: `${groupLabel}: ${targetMatch ? targetMatch.name : val}`,
        removeHref: buildFilterHref(basePath, rawSearch, {
          [paramName]: nextValues.length > 0 ? nextValues.join(',') : null,
        }),
      });
    }
  }

  if (activeSector) {
    const sectorFacetMatch = sectorFacets.find(
      (s) => s.sector_slug === activeSector
    );
    const sectorLabel =
      locale !== 'vi' && isCanonicalCategorySlug(activeSector)
        ? tNav(activeSector)
        : sectorFacetMatch?.sector_name || activeSector;
    activeChips.push({
      id: 'sector',
      label: t('page.chipSector', { sector: sectorLabel }),
      removeHref: buildFilterHref(basePath, rawSearch, { sector: null }),
    });
  }

  if (activeBankType) {
    const bankTypeLabel =
      formatBankTypeLabel(activeBankType, locale) ?? activeBankType;
    activeChips.push({
      id: 'type',
      label: t('page.chipBankType', { type: bankTypeLabel }),
      removeHref: buildFilterHref(basePath, rawSearch, { type: null }),
    });
  }

  if (activeHostingProviderType) {
    const hostingTypeLabel =
      formatHostingProviderTypeLabel(activeHostingProviderType, locale) ??
      activeHostingProviderType;
    activeChips.push({
      id: 'type',
      label: t('page.chipBankType', { type: hostingTypeLabel }),
      removeHref: buildFilterHref(basePath, rawSearch, { type: null }),
    });
  }

  if (activeTelecomProviderType) {
    const telecomTypeLabel =
      formatTelecomProviderTypeLabel(activeTelecomProviderType, locale) ??
      activeTelecomProviderType;
    activeChips.push({
      id: 'type',
      label: t('page.chipBankType', { type: telecomTypeLabel }),
      removeHref: buildFilterHref(basePath, rawSearch, { type: null }),
    });
  }

  if (activeProvince) {
    activeChips.push({
      id: 'province',
      label: t('page.chipProvince', {
        province:
          formatVietnamProvinceLabel(activeProvince, locale) ?? activeProvince,
      }),
      removeHref: buildFilterHref(basePath, rawSearch, {
        province: null,
        district: null,
      }),
    });
  }

  if (activeDistrict) {
    activeChips.push({
      id: 'district',
      label: t('page.chipDistrict', {
        district:
          formatVietnamDistrictLabel(activeDistrict, locale) ?? activeDistrict,
      }),
      removeHref: buildFilterHref(basePath, rawSearch, { district: null }),
    });
  }

  // Breadcrumb and a summary ItemList of the listed products, the form Google
  // reads on list pages (DOS/Rate#750).
  const categoryCountBySlug = new Map(
    (platformStats?.categoriesWithCounts ?? []).map((cat) => [
      cat.slug,
      cat.productCount,
    ])
  );
  const visibleSidebarCategories = facets.categories.filter((cat) =>
    isCategoryVisibleInDirectory(
      cat.slug,
      categoryCountBySlug.get(cat.slug) ?? 0,
      categorySlug
    )
  );
  const categoryLabel = tNav.has(categorySlug)
    ? tNav(categorySlug as 'smartphones')
    : categorySlug;
  const canonicalBase = normalizeCanonicalSiteUrl(basePath);
  const canonicalUrl = catalogCanonicalUrl(basePath, rawSearch);
  const safeLocale = locale === 'en' ? 'en' : 'vi';
  const collectionName =
    cleanJsonLdText(schema.categoryTitle, 200) ||
    cleanJsonLdText(categoryLabel, 200);
  const collectionDescription = cleanJsonLdText(schema.categorySubtitle, 500);
  const itemListId = `${canonicalUrl}#itemlist`;
  const breadcrumbId = `${canonicalUrl}#breadcrumb`;
  const catalogSpeakable = buildSpeakableSpecification([
    'h1',
    '[data-testid="catalog-hero-stats"]',
  ]);
  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        '@id': breadcrumbId,
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: tDetail('breadcrumbHome'),
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: categoryLabel,
            item: canonicalBase,
          },
        ],
      },
      {
        '@type': 'CollectionPage',
        '@id': `${canonicalUrl}#webpage`,
        url: canonicalUrl,
        name: collectionName,
        ...(collectionDescription
          ? { description: collectionDescription }
          : {}),
        inLanguage: safeLocale,
        isPartOf: buildRateWebSiteRef(),
        publisher: buildRateOrganizationRef(),
        breadcrumb: { '@id': breadcrumbId },
        ...(catalogSpeakable ? { speakable: catalogSpeakable } : {}),
        ...(products.length > 0 ? { mainEntity: { '@id': itemListId } } : {}),
      },
      // No ItemList while nothing is listed: an empty list is not valid structured
      // data (DOS/Rate#3166).
      ...(products.length > 0
        ? [
            {
              '@type': 'ItemList',
              '@id': itemListId,
              name: categoryLabel,
              // The whole category, only while no search or filter narrows it: the
              // exact size of a filtered list is not read (DOS/Rate#2254).
              ...(activeChips.length === 0 && !q && facets.totalUnfiltered > 0
                ? { numberOfItems: facets.totalUnfiltered }
                : {}),
              itemListElement: products.map((item, index) => ({
                '@type': 'ListItem',
                position: (page - 1) * CATALOG_PAGE_SIZE + index + 1,
                name: formatProductDisplayTitle(item, locale, { categorySlug }),
                url: `${canonicalBase}/${catalogRowSlug(item)}`,
              })),
            },
          ]
        : []),
    ],
  };

  const populatedExtraCategories = (platformStats?.categoriesWithCounts ?? [])
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);

  const brandHeaderKey = resolveSidebarBrandHeaderKey(schema.directorySlug);
  const brandHeaderLabel = t.has(brandHeaderKey)
    ? t(brandHeaderKey)
    : t('page.brandLabel');

  return (
    <CatalogMessages
      messages={messages as Record<string, unknown>}
      categorySlug={categorySlug}
    >
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedExtraCategories}
      >
        <JsonLd data={structuredData} />

        {/* Compact Dark Obsidian Header (DOS/Rate#3792) */}
        <div
          data-testid="catalog-hero"
          className="hero-banner rate-surface-dark rate-ink-on-dark relative overflow-hidden border-b-[1px] border-solid border-[var(--rate-glass-border)] bg-elevated py-[16px]! text-fg-primary md:py-[20px]!"
        >
          <div className="rate-catalog-wide relative z-1">
            <nav
              aria-label={tDetail('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[6px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline! sm:min-h-[24px] lg:min-h-0"
                  >
                    {tDetail('breadcrumbHome')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {categoryLabel}
                </li>
              </ol>
            </nav>

            <div className="flex flex-col gap-[8px] lg:flex-row lg:items-center lg:justify-between lg:gap-[16px]">
              <h1 className="m-[0px]! min-w-0 text-[clamp(1.25rem,2vw,1.625rem)]! leading-[1.2]! font-bold! tracking-[-0.02em]! text-fg-primary!">
                {schema.categoryTitle}
              </h1>

              <div
                data-testid="catalog-hero-stats"
                className="flex flex-col items-start gap-[6px] text-[13px] text-fg-secondary sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-[12px] lg:shrink-0"
              >
                <span className="rate-tabular font-mono text-[14px] font-bold text-ink-info">
                  {tCategories('itemCount', {
                    count: facets.totalUnfiltered,
                    formatted: formatNumber(facets.totalUnfiltered, locale),
                  })}
                </span>
                {!isOrganizationCatalog && facets.brands.length > 0 && (
                  <>
                    <span
                      aria-hidden="true"
                      className="hidden h-[14px] w-[1px] bg-[var(--rate-glass-border)] sm:inline-block"
                    />
                    <span className="inline-flex items-baseline gap-[6px]">
                      <span className="text-fg-secondary">
                        {brandHeaderLabel}:
                      </span>
                      <span className="rate-tabular font-mono text-[14px] font-bold text-ink-success">
                        {formatNumber(facets.brands.length, locale)}
                      </span>
                    </span>
                  </>
                )}
                {schema.directoryName && (
                  <Badge variant="secondary" className="whitespace-normal">
                    {schema.directoryName}
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Top Hero Search Bar */}
        <div className="relative z-2 mt-[12px] flex flex-col">
          <div className="rate-catalog-wide">
            <Card className="p-[12px] shadow-xs">
              <form method="GET" action={basePath}>
                {categorySlug !== defaultCategorySlug && (
                  <input type="hidden" name="category" value={categorySlug} />
                )}
                {sortParam !== 'default' && (
                  <input type="hidden" name="sort" value={sortParam} />
                )}
                {minRating > 0 && (
                  <input
                    type="hidden"
                    name="rating"
                    value={String(minRating)}
                  />
                )}
                {minPrice > 0 && (
                  <input
                    type="hidden"
                    name="minPrice"
                    value={String(minPrice)}
                  />
                )}
                {maxPrice > 0 && (
                  <input
                    type="hidden"
                    name="maxPrice"
                    value={String(maxPrice)}
                  />
                )}
                {ramGb.length > 0 && (
                  <input type="hidden" name="ram" value={ramGb.join(',')} />
                )}
                {storageGb.length > 0 && (
                  <input
                    type="hidden"
                    name="storage"
                    value={storageGb.join(',')}
                  />
                )}
                {has5g && <input type="hidden" name="has5g" value="1" />}
                {highRefresh && (
                  <input type="hidden" name="highRefresh" value="1" />
                )}
                {bigBattery && (
                  <input type="hidden" name="bigBattery" value="1" />
                )}
                {fastCharge && (
                  <input type="hidden" name="fastCharge" value="1" />
                )}
                {hasNfc && <input type="hidden" name="hasNfc" value="1" />}
                {compactScreen && (
                  <input type="hidden" name="compactScreen" value="1" />
                )}
                {activeRelationEntries.map(([relationType, values]) => (
                  <input
                    key={relationType}
                    type="hidden"
                    name={relationFilterParamName(relationType)}
                    value={values.join(',')}
                  />
                ))}
                {activeSector && (
                  <input type="hidden" name="sector" value={activeSector} />
                )}
                {activeTypeFilter && (
                  <input type="hidden" name="type" value={activeTypeFilter} />
                )}
                {activeProvince && (
                  <input type="hidden" name="province" value={activeProvince} />
                )}
                {activeDistrict && (
                  <input type="hidden" name="district" value={activeDistrict} />
                )}
                <div className="grid grid-cols-1 items-center gap-[8px] lg:grid-cols-12">
                  <div className="lg:col-span-5">
                    <div className="flex items-center gap-[8px]">
                      {/* The caption labels the input, not only sits
                          next to it (DOS/Rate#1077). */}
                      <label
                        htmlFor="catalog-search-q"
                        className="mb-[0px]! shrink-0 text-[13px] font-semibold whitespace-nowrap text-fg-primary"
                      >
                        {t('page.searchLabel')}
                      </label>
                      <Input
                        id="catalog-search-q"
                        type="text"
                        name="q"
                        defaultValue={q}
                        className="font-medium placeholder:text-fg-muted!"
                        placeholder={schema.searchPlaceholder}
                      />
                    </div>
                  </div>
                  <div className="lg:col-span-4">
                    <div className="flex items-center gap-[8px]">
                      <label
                        htmlFor="catalog-search-brands"
                        className="mb-[0px]! shrink-0 text-[13px] font-semibold whitespace-nowrap text-fg-primary"
                      >
                        {t('page.brandLabel')}
                      </label>
                      <Input
                        id="catalog-search-brands"
                        type="text"
                        name="brands"
                        defaultValue={activeBrands.join(',')}
                        className="font-medium placeholder:text-fg-muted!"
                        placeholder="Apple, Samsung, Xiaomi..."
                      />
                    </div>
                  </div>
                  <div className="lg:col-span-3">
                    <Button
                      type="submit"
                      variant="primary"
                      size="default"
                      className="w-full"
                    >
                      <CatalogUiIcon name="search" aria-hidden="true" />
                      {t('page.searchBtn')}
                    </Button>
                  </div>
                </div>
              </form>
            </Card>
          </div>
        </div>

        {/* Full-width catalog (DOS/Rate#1132): a fixed-width filter sidebar
        that sticks under the navbar, and results that take the rest of the
        width up to the .rate-catalog-wide cap. */}
        <section className="rate-catalog-section">
          <div className="rate-catalog-wide">
            <div className="rate-catalog-layout">
              {/* Left Sidebar: Dynamic 10-Field-Groups Filter */}
              <div className="rate-catalog-sidebar">
                <Suspense
                  fallback={
                    <div className="hidden rounded-[12px] bg-elevated p-[24px] text-[13px] text-fg-secondary lg:block">
                      {t('page.loadingFilters')}
                    </div>
                  }
                >
                  <LazyListSidebarOne
                    categorySlug={categorySlug}
                    categories={compactCatalogSidebarCategories(
                      visibleSidebarCategories
                    )}
                    brandFacets={facets.brands}
                    relationFacets={relationFacets}
                    locationFacets={locationFacets}
                    sectorFacets={sectorFacets}
                    bankTypeFacets={bankTypeFacets}
                    hostingProviderTypeFacets={hostingProviderTypeFacets}
                    telecomProviderTypeFacets={telecomProviderTypeFacets}
                    initialActiveFilterCount={activeChips.length}
                    filterTitleLabel={t('sidebar.filterTitle')}
                    loadingFiltersLabel={t('page.loadingFilters')}
                  />
                </Suspense>
              </div>

              {/* Right Listing Grid */}
              <div className="rate-catalog-results">
                {/* Active Filter Chips */}
                {activeChips.length > 0 && (
                  <div className="mb-[24px] flex flex-nowrap items-center justify-start gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]">
                    {activeChips.map((chip) => (
                      <Badge
                        key={chip.id}
                        variant="secondary"
                        className="relative shrink-0 snap-start py-[5px] pr-[28px] pl-[10px] font-medium text-fg-primary"
                      >
                        <span>{chip.label}</span>
                        <IntentLink
                          href={chip.removeHref}
                          data-slot="link"
                          className="absolute top-0 right-0 inline-flex h-full w-7 items-center justify-center rounded-[6px] text-fg-secondary no-underline hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          aria-label={t('page.removeFilterAria', {
                            label: chip.label,
                          })}
                        >
                          <CatalogUiIcon
                            name="x"
                            size={16}
                            aria-hidden="true"
                          />
                        </IntentLink>
                      </Badge>
                    ))}

                    <IntentLink
                      href={clearFiltersHref}
                      data-slot="link"
                      className="ml-[8px] inline-flex min-h-[44px] shrink-0 snap-start items-center rounded-[4px] text-[14px] font-medium text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px]"
                    >
                      {t('page.clearAllBtn')}
                    </IntentLink>
                  </div>
                )}

                {/* Results Header + Compare Button + Sort Dropdown */}
                <div className="mb-[24px] flex flex-col gap-[8px] md:flex-row md:items-center md:justify-between">
                  <div className="flex flex-col items-start gap-[6px] md:flex-row md:flex-wrap md:items-center md:gap-[16px]">
                    {/* A polite live region: when a filter changes the list,
                    the new count is read out (DOS/Rate#2307). */}
                    <div
                      role="status"
                      aria-live="polite"
                      aria-atomic="true"
                      data-testid="catalog-results-status"
                    >
                      <h2 className="m-[0px]! text-[16px]! leading-[1.4]! font-semibold! text-fg-primary!">
                        {t('page.foundPrefix')}{' '}
                        <span className="font-bold text-ink-primary">
                          {products.length}
                        </span>{' '}
                        {t('page.foundSuffix', {
                          total: facets.totalUnfiltered,
                        })}
                      </h2>
                    </div>
                    <div className="flex flex-wrap items-center gap-[8px] md:gap-[16px]">
                      {quickCompareSlugs.length >= 2 && (
                        <IntentLink
                          href={buildCatalogQuickCompareHref(
                            categorySlug,
                            products
                          )}
                          className="rate-results-link"
                        >
                          <CatalogUiIcon
                            name="lightningCharge"
                            aria-hidden="true"
                          />
                          {quickCompareSlugs.length >= 3
                            ? t('page.quickCompare3')
                            : t('page.quickCompare2')}
                        </IntentLink>
                      )}
                      {versusPairA && versusPairB && (
                        <IntentLink
                          href={
                            versusPairA === products[0] &&
                            versusPairB === products[1] &&
                            !lookupCatalogPageOwnSlug(
                              itemSlugBySlug,
                              versusPairA.slug
                            ) &&
                            !lookupCatalogPageOwnSlug(
                              itemSlugBySlug,
                              versusPairB.slug
                            )
                              ? versusHref(products[0].slug, products[1].slug)
                              : versusHref(
                                  versusPairA.slug,
                                  versusPairB.slug,
                                  itemSlugBySlug
                                )
                          }
                          className="rate-results-link"
                        >
                          <CatalogUiIcon
                            name="arrowLeftRight"
                            aria-hidden="true"
                          />
                          {t('page.versus1v1Badge', {
                            brandA: formatPlaceBrandLabel(
                              versusPairA.brand,
                              locale
                            ),
                            brandB: formatPlaceBrandLabel(
                              versusPairB.brand,
                              locale
                            ),
                          })}
                        </IntentLink>
                      )}
                      <IntentLink
                        href={`/leaderboard?cat=${categorySlug}`}
                        className="rate-results-link"
                      >
                        <CatalogUiIcon name="trophy" aria-hidden="true" />
                        {t('page.leaderboardBadge')}
                      </IntentLink>
                    </div>
                  </div>

                  <div className="shrink-0 md:text-right">
                    <CatalogSortDropdown
                      label={t('page.sortByPrefix', {
                        label: currentSortOption.label,
                      })}
                      items={visibleSortOptions.map((opt) => ({
                        href: buildFilterHref(basePath, rawSearch, {
                          sort: opt.value === 'default' ? null : opt.value,
                        }),
                        label: t(`sortOptions.${opt.value}`),
                        active: currentSortOption.value === opt.value,
                      }))}
                    />
                  </div>
                </div>

                {isChainCatalog && sectorFacets.length > 0 && (
                  <div
                    className="mb-[24px] flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                    data-testid="chains-sector-strip"
                  >
                    <Button
                      size="sm"
                      variant={!activeSector ? 'primary' : 'outline'}
                      className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                      asChild
                    >
                      <IntentLink
                        href={buildFilterHref(basePath, rawSearch, {
                          sector: null,
                        })}
                      >
                        {t('sidebar.allSectors')}
                      </IntentLink>
                    </Button>
                    {sectorFacets.map((sector) => {
                      const active = activeSector === sector.sector_slug;
                      const sectorLabel =
                        locale !== 'vi' &&
                        isCanonicalCategorySlug(sector.sector_slug)
                          ? tNav(sector.sector_slug)
                          : sector.sector_name;
                      return (
                        <Button
                          key={sector.sector_slug}
                          size="sm"
                          variant={active ? 'primary' : 'outline'}
                          className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                          asChild
                        >
                          <IntentLink
                            href={buildFilterHref(basePath, rawSearch, {
                              sector: active ? null : sector.sector_slug,
                            })}
                          >
                            {sectorLabel} (
                            {formatNumber(sector.chain_count, locale)})
                          </IntentLink>
                        </Button>
                      );
                    })}
                  </div>
                )}

                {isBankCatalog && bankTypeFacets.length > 0 && (
                  <div
                    className="mb-[24px] flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                    data-testid="banks-type-strip"
                  >
                    <Button
                      size="sm"
                      variant={!activeBankType ? 'primary' : 'outline'}
                      className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                      asChild
                    >
                      <IntentLink
                        href={buildFilterHref(basePath, rawSearch, {
                          type: null,
                        })}
                      >
                        {t('sidebar.allBankTypes')}
                      </IntentLink>
                    </Button>
                    {bankTypeFacets.map((facet) => {
                      const active = activeBankType === facet.bank_type;
                      const label =
                        formatBankTypeLabel(facet.bank_type, locale) ??
                        facet.bank_type;
                      return (
                        <Button
                          key={facet.bank_type}
                          size="sm"
                          variant={active ? 'primary' : 'outline'}
                          className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                          asChild
                        >
                          <IntentLink
                            href={buildFilterHref(basePath, rawSearch, {
                              type: active ? null : facet.bank_type,
                            })}
                          >
                            {label} ({formatNumber(facet.bank_count, locale)})
                          </IntentLink>
                        </Button>
                      );
                    })}
                  </div>
                )}

                {isHostingProviderCatalog &&
                  hostingProviderTypeFacets.length > 0 && (
                    <div
                      className="mb-[24px] flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                      data-testid="hosting-providers-type-strip"
                    >
                      <Button
                        size="sm"
                        variant={
                          !activeHostingProviderType ? 'primary' : 'outline'
                        }
                        className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={buildFilterHref(basePath, rawSearch, {
                            type: null,
                          })}
                        >
                          {t('sidebar.allHostingProviderTypes')}
                        </IntentLink>
                      </Button>
                      {hostingProviderTypeFacets.map((facet) => {
                        const active =
                          activeHostingProviderType ===
                          facet.hosting_provider_type;
                        const label =
                          formatHostingProviderTypeLabel(
                            facet.hosting_provider_type,
                            locale
                          ) ?? facet.hosting_provider_type;
                        return (
                          <Button
                            key={facet.hosting_provider_type}
                            size="sm"
                            variant={active ? 'primary' : 'outline'}
                            className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                            asChild
                          >
                            <IntentLink
                              href={buildFilterHref(basePath, rawSearch, {
                                type: active
                                  ? null
                                  : facet.hosting_provider_type,
                              })}
                            >
                              {label} (
                              {formatNumber(facet.provider_count, locale)})
                            </IntentLink>
                          </Button>
                        );
                      })}
                    </div>
                  )}

                {isTelecomProviderCatalog &&
                  telecomProviderTypeFacets.length > 0 && (
                    <div
                      className="mb-[24px] flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                      data-testid="telecom-providers-type-strip"
                    >
                      <Button
                        size="sm"
                        variant={
                          !activeTelecomProviderType ? 'primary' : 'outline'
                        }
                        className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={buildFilterHref(basePath, rawSearch, {
                            type: null,
                          })}
                        >
                          {t('sidebar.allTelecomProviderTypes')}
                        </IntentLink>
                      </Button>
                      {telecomProviderTypeFacets.map((facet) => {
                        const active =
                          activeTelecomProviderType ===
                          facet.telecom_provider_type;
                        const label =
                          formatTelecomProviderTypeLabel(
                            facet.telecom_provider_type,
                            locale
                          ) ?? facet.telecom_provider_type;
                        return (
                          <Button
                            key={facet.telecom_provider_type}
                            size="sm"
                            variant={active ? 'primary' : 'outline'}
                            className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                            asChild
                          >
                            <IntentLink
                              href={buildFilterHref(basePath, rawSearch, {
                                type: active
                                  ? null
                                  : facet.telecom_provider_type,
                              })}
                            >
                              {label} (
                              {formatNumber(facet.provider_count, locale)})
                            </IntentLink>
                          </Button>
                        );
                      })}
                    </div>
                  )}

                {/* toolbarRows preserve item_slug on each row, so CategoryCatalogToolbar derives itemSlugBySlug via buildCatalogItemSlugMap without duplicating it in RSC payload (#3805). LazyCategoryCatalogToolbar defers the client chunk until interaction while rendering a single-option SSR facade and omitting dealRadar from initial Flight so CategoryCatalogToolbar fetches /api/v1/rate/deals lazily on interaction (#3947, #4036). */}
                {toolbarRows.length > 0 && (
                  <LazyCategoryCatalogToolbar
                    categorySlug={categorySlug}
                    categoryTitle={rawToolbarCategoryTitle}
                    products={toolbarRows}
                  >
                    <Card className="rate-catalog-toolbar mb-[16px] px-[16px] py-[14px]">
                      <div className="flex flex-wrap items-center justify-between gap-x-[8px] gap-y-[12px]">
                        {hasToolbarVersusPair &&
                        toolbarDefaultProductA &&
                        toolbarDefaultProductB ? (
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[8px]">
                            <span className="text-[14px] font-semibold text-fg-primary">
                              {t('toolbar.quick1v1Label', {
                                title: safeToolbarCategoryTitle,
                              })}
                            </span>
                            <Select
                              key={toolbarDefaultSlugA}
                              size="sm"
                              className={`${toolbarFacadeSelectWidthClass} text-[14px]`}
                              defaultValue={toolbarDefaultSlugA}
                              aria-label={t('toolbar.selectDeviceAAria')}
                              data-catalog-select="a"
                            >
                              <option value={toolbarDefaultProductA.slug}>
                                {toolbarDefaultProductA.name}
                              </option>
                            </Select>
                            <span
                              className="text-[var(--rate-text-min)] font-bold text-fg-muted uppercase"
                              aria-hidden="true"
                            >
                              vs
                            </span>
                            <Select
                              key={toolbarDefaultSlugB}
                              size="sm"
                              className={`${toolbarFacadeSelectWidthClass} text-[14px]`}
                              defaultValue={toolbarDefaultSlugB}
                              aria-label={t('toolbar.selectDeviceBAria')}
                              data-catalog-select="b"
                            >
                              <option value={toolbarDefaultProductB.slug}>
                                {toolbarDefaultProductB.name}
                              </option>
                            </Select>
                            <Button variant="primary" size="sm" asChild>
                              <IntentLink
                                href={versusHref(
                                  toolbarDefaultSlugA,
                                  toolbarDefaultSlugB,
                                  toolbarItemSlugBySlug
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

                        {safeToolbarExportLabel && (
                          <details className="rate-export-menu ml-auto">
                            <summary
                              data-slot="button"
                              className={cn(
                                buttonVariants({
                                  variant: 'outline',
                                  size: 'sm',
                                }),
                                'min-h-[44px] sm:min-h-9'
                              )}
                            >
                              <CatalogUiIcon
                                name="download"
                                aria-hidden="true"
                                className="shrink-0"
                              />
                              {safeToolbarExportLabel}
                            </summary>
                            <div
                              className="rate-export-menu-list"
                              aria-busy="true"
                            />
                          </details>
                        )}
                      </div>
                    </Card>
                  </LazyCategoryCatalogToolbar>
                )}

                {/* Product Cards Grid (DESIGN.md v3.0 Rating & Review-First .rate-card) */}
                {products.length === 0 ? (
                  <Card
                    tone="elevated"
                    className="p-[32px] text-center shadow-xs sm:p-[48px]"
                  >
                    <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {facets.totalUnfiltered === 0
                        ? t('page.emptySyncingTitle', {
                            title: schema.categoryTitle,
                          })
                        : t('page.emptyMatchingTitle')}
                    </h3>
                    <p className="mb-[16px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                      {facets.totalUnfiltered === 0
                        ? schema.defaultBrands.length > 0
                          ? t('page.emptySyncingDesc', {
                              title: schema.categoryTitle,
                              brands: schema.defaultBrands.join(', '),
                            })
                          : t('page.emptySyncingDescNoBrands', {
                              title: schema.categoryTitle,
                            })
                        : t('page.emptyMatchingDesc')}
                    </p>
                    <div className="flex flex-wrap justify-center gap-[8px]">
                      {activeChips.length > 0 && (
                        <Button variant="primary" size="sm" wrap asChild>
                          <IntentLink href={clearFiltersHref}>
                            {t('page.resetFiltersBtn')}
                          </IntentLink>
                        </Button>
                      )}
                      {facets.totalUnfiltered === 0 ? (
                        <Button variant="primary" size="sm" wrap asChild>
                          <IntentLink href="/leaderboard">
                            {t('page.browseLeaderboardBtn')}
                          </IntentLink>
                        </Button>
                      ) : (
                        categorySlug !== 'smartphones' && (
                          <Button variant="primary" size="sm" wrap asChild>
                            <IntentLink href="/smartphones">
                              {t('page.browseSmartphonesBtn')}
                            </IntentLink>
                          </Button>
                        )
                      )}
                      <Button variant="outline" size="sm" wrap asChild>
                        <IntentLink href="/merchants">
                          {t('page.merchantProfilesBtn')}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                ) : (
                  <CatalogProductGrid
                    categoryPath={basePath}
                    items={products.map((storedItem, cardIndex) => {
                      // Only the specs the category has (DOS/Rate#1142), then
                      // project to the fields catalog cards render (#3805).
                      const item = compactCatalogCardProduct(
                        applyCategorySpecTemplate(categorySlug, storedItem),
                        { categorySlug }
                      );
                      const specs = (item.specifications ||
                        {}) as ProductSpecifications;
                      const thumb = productImageUrl(item);

                      const effectiveRating =
                        resolveCompareEffectiveUserRating(item) || null;
                      const expertScore = resolveCompareExpertRating10(item);

                      const refreshHz = specs.display?.refresh_rate_hz;
                      const memoryLabel = [
                        item.ram_gb ? `${item.ram_gb}GB` : '',
                        item.storage_gb
                          ? formatStorageLabel(Number(item.storage_gb))
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' / ');
                      const placeSummary =
                        placeDetailsByMaster.get(item.id) ?? null;
                      const placeLocTag = placeSummary
                        ? formatPlaceLocationDisplay(
                            placeSummary.district_code,
                            placeSummary.province_code,
                            locale
                          )
                        : null;
                      const chainSlugKey =
                        catalogRowSlug(storedItem).toLowerCase();
                      const chainBranchCount =
                        isChainCatalog &&
                        Object.hasOwn(chainBranchCounts, chainSlugKey)
                          ? (chainBranchCounts[chainSlugKey] ?? 0)
                          : 0;
                      const bankProductCount =
                        isBankCatalog &&
                        Object.hasOwn(bankProductCounts, chainSlugKey)
                          ? (bankProductCounts[chainSlugKey] ?? 0)
                          : 0;
                      const bankTypeTag = isBankCatalog
                        ? formatBankTypeLabel(
                            specs.custom_fields?.bank_type,
                            locale
                          )
                        : null;
                      const providerServiceCount =
                        (isHostingProviderCatalog ||
                          isTelecomProviderCatalog) &&
                        Object.hasOwn(providerServiceCounts, chainSlugKey)
                          ? (providerServiceCounts[chainSlugKey] ?? 0)
                          : 0;
                      const providerTypeTag = isHostingProviderCatalog
                        ? formatHostingProviderTypeLabel(
                            specs.custom_fields?.hosting_provider_type,
                            locale
                          )
                        : isTelecomProviderCatalog
                          ? formatTelecomProviderTypeLabel(
                              specs.custom_fields?.telecom_provider_type,
                              locale
                            )
                          : null;
                      const tags = [
                        ...(chainBranchCount > 0
                          ? [
                              t('page.chainBranchesTag', {
                                count: chainBranchCount,
                              }),
                            ]
                          : []),
                        ...(bankTypeTag ? [bankTypeTag] : []),
                        ...(bankProductCount > 0
                          ? [
                              t('page.bankProductsTag', {
                                count: bankProductCount,
                              }),
                            ]
                          : []),
                        ...(providerTypeTag ? [providerTypeTag] : []),
                        ...(providerServiceCount > 0
                          ? [
                              t('page.providerServicesTag', {
                                count: providerServiceCount,
                              }),
                            ]
                          : []),
                        ...(placeSummary?.price_tier
                          ? [placeSummary.price_tier]
                          : []),
                        ...(placeSummary?.cuisine
                          ? [placeSummary.cuisine]
                          : []),
                        ...(placeLocTag ? [placeLocTag] : []),
                        memoryLabel,
                        item.has_5g ? '5G' : '',
                        refreshHz && refreshHz >= 120 ? `${refreshHz}Hz` : '',
                        specs.connectivity?.nfc ? 'NFC' : '',
                      ].filter(Boolean);

                      const cardPricing = resolveCardPricePair({
                        masterMinPrice: item.min_price,
                        masterMaxPrice: item.max_price,
                        placeSummary,
                      });
                      const cardSaleState = cardPricing.fromPlace
                        ? saleStateOfMaster({
                            min_price:
                              cardPricing.minPrice > 0
                                ? cardPricing.minPrice
                                : cardPricing.maxPrice,
                            metadata: item.metadata,
                            specifications: item.specifications,
                          })
                        : saleStateOfMaster(item);

                      const isLogoThumb = isOfficialLogoUrl(
                        storedItem.metadata,
                        thumb
                      );
                      const logoUrlForCard = officialLogoUrl(
                        storedItem.metadata
                      );
                      const cardFallbacks = Array.isArray(item.images)
                        ? item.images
                        : undefined;
                      const cardProps = compactCatalogCardProps({
                        slug: item.slug,
                        href: `${basePath}/${catalogRowSlug(item)}`,
                        sizeChips: itemSizeChips(
                          item,
                          `${basePath}/${catalogRowSlug(item)}`,
                          formatStorageLabel,
                          storageGb
                        ),
                        hasMultipleVariantPrices: hasDistinctVariantPrices(
                          item,
                          storageGb
                        ),
                        categoryPath: basePath,
                        name: formatProductDisplayTitle(item, locale, {
                          categorySlug,
                        }),
                        brand: item.brand,
                        thumbnail: thumb ?? null,
                        ...(isLogoThumb ? { isLogoThumbnail: true } : {}),
                        imageFallbacks: cardFallbacks,
                        imageLoading:
                          cardIndex === firstThumbCardIndex ||
                          (cardIndex < 3 && deviceImageSrcSet(thumb) !== null)
                            ? 'eager'
                            : undefined,
                        fetchPriority:
                          cardIndex === firstThumbCardIndex
                            ? 'high'
                            : undefined,
                        tags,
                        userScore: effectiveRating,
                        reviewCount: resolveEffectiveReviewCount(item),
                        expertScore,
                        expertReviewCount: readExpertReviewCount(item),
                        isAutomatedBenchmark:
                          isRecordAutomatedBenchmarkOnly(item),
                        minPrice: cardPricing.minPrice,
                        maxPrice: cardPricing.maxPrice,
                        currency: resolveListingPriceCurrency({
                          categorySlug,
                          metadata: item.metadata,
                        }),
                        priceUnit: placeSummary?.price_unit ?? null,
                        merchantCount: item.merchant_count || 0,
                        saleState: cardSaleState,
                        entityType: item.entity_type,
                        verified: true,
                      });

                      // Project to minimal CatalogGridCardItem for <CatalogProductGrid>
                      // so RSC Flight sends ~400 B/card instead of ~8.6 KB/card VDOM (#4598).
                      return toCatalogGridCardItem(
                        item.slug || item.id,
                        {
                          ...cardProps,
                          ...(logoUrlForCard
                            ? { officialLogoUrl: logoUrlForCard }
                            : {}),
                        },
                        getRadarSignal(radarIndex, item.slug),
                        basePath
                      );
                    })}
                  />
                )}
                {(page > 1 || hasNextPage) && (
                  <nav
                    className="mt-[24px] flex flex-wrap items-center justify-center gap-[8px] sm:gap-[16px]"
                    aria-label={t('page.paginationLabel')}
                  >
                    {page > 1 &&
                      (products.length === 0 ? (
                        // Past the last page: go back to the start.
                        <Button variant="outline" size="sm" asChild>
                          <IntentLink href={pageHref(1)}>
                            {t('page.firstPage')}
                          </IntentLink>
                        </Button>
                      ) : (
                        <Button variant="outline" size="sm" asChild>
                          <IntentLink href={pageHref(page - 1)} rel="prev">
                            {t('page.prevPage')}
                          </IntentLink>
                        </Button>
                      ))}
                    <span className="text-[13px] text-fg-secondary">
                      {t('page.pageNumber', { page })}
                    </span>
                    {hasNextPage && (
                      <Button variant="outline" size="sm" asChild>
                        <IntentLink href={pageHref(page + 1)} rel="next">
                          {t('page.nextPage')}
                        </IntentLink>
                      </Button>
                    )}
                  </nav>
                )}
                {/* Deal radar sits after the results so the product list
                starts right under the toolbar (DOS/Rate#1132). */}
                {categoryDealRadar &&
                  (validGenuineDeals.length > 0 ||
                    validFakeSaleTraps.length > 0 ||
                    validPriceSpreadLeaders.length > 0) && (
                    <div
                      className="rate-card rate-home-radar mt-[24px]"
                      data-testid="category-deal-radar"
                    >
                      <div className="rate-radar-spread-head">
                        <div>
                          <span className="rate-eyebrow mb-[8px]">
                            {t('page.radarBannerBadge', {
                              title: schema.categoryTitle,
                            })}
                          </span>
                          <div className="rate-radar-item-meta">
                            {t('page.radarAnalyzedSub', {
                              count: categoryDealRadar.totalOffersAnalyzed,
                            })}
                          </div>
                        </div>
                        <IntentLink href="/deals">
                          {t('page.viewAllRadarBtn')}
                          <CatalogUiIcon name="arrowRight" aria-hidden="true" />
                        </IntentLink>
                      </div>

                      {validGenuineDeals.length > 0 && (
                        <>
                          <h3 className="rate-radar-list-title is-good mt-[16px]!">
                            <CatalogUiIcon
                              name="graphDownArrow"
                              aria-hidden="true"
                            />
                            {t('page.radarDealsTitle')}
                          </h3>
                          <ul className="rate-radar-list rate-cv-auto rate-cv-auto-sm">
                            {validGenuineDeals.slice(0, 2).map((g) => {
                              const dealTitle = localizedDealProductName(
                                g,
                                locale
                              );
                              return (
                                <li key={g.id}>
                                  <ThumbImage
                                    src={g.imageUrl}
                                    alt={dealTitle}
                                    category={g.categorySlug}
                                    className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                                    size={48}
                                  />
                                  <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                                    <IntentLink
                                      href={resolveRadarProductHref(g)}
                                      className="truncate rate-wrap-phone"
                                    >
                                      {dealTitle}
                                    </IntentLink>
                                    <div className="rate-radar-item-meta truncate rate-wrap-phone mt-[2px]">
                                      <StoreBadge
                                        platform={g.platform}
                                        merchantName={g.merchantName}
                                        locale={locale}
                                        size="xs"
                                      />
                                    </div>
                                  </div>
                                  <div className="rate-radar-item-side shrink-0">
                                    <span className="rate-radar-price">
                                      {formatCatalogRadarPriceVnd(
                                        g.priceCurrent,
                                        locale,
                                        g.currency
                                      )}
                                    </span>
                                    <span className="rate-radar-tag is-good">
                                      {t('page.vsMedianBadge', {
                                        pct: formatPlainPercent(
                                          g.savingsVsMedianPct,
                                          locale
                                        ),
                                      })}
                                    </span>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                      {validFakeSaleTraps.length > 0 && (
                        <>
                          <h3 className="rate-radar-list-title is-bad mt-[16px]!">
                            <CatalogUiIcon
                              name="exclamationTriangle"
                              aria-hidden="true"
                            />
                            {t('page.radarTrapsTitle')}
                          </h3>
                          <ul className="rate-radar-list rate-cv-auto rate-cv-auto-sm">
                            {validFakeSaleTraps.slice(0, 2).map((trap) => {
                              const trapTitle = localizedDealProductName(
                                trap,
                                locale
                              );
                              return (
                                <li key={trap.id}>
                                  <ThumbImage
                                    src={trap.imageUrl}
                                    alt={trapTitle}
                                    category={trap.categorySlug}
                                    className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                                    size={48}
                                  />
                                  <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                                    <IntentLink
                                      href={resolveRadarProductHref(trap)}
                                      className="truncate rate-wrap-phone"
                                    >
                                      {trapTitle}
                                    </IntentLink>
                                    <div className="rate-radar-item-meta truncate rate-wrap-phone mt-[2px]">
                                      <StoreBadge
                                        platform={trap.platform}
                                        merchantName={trap.merchantName}
                                        locale={locale}
                                        size="xs"
                                      />
                                    </div>
                                  </div>
                                  <div className="rate-radar-item-side shrink-0">
                                    <span className="rate-radar-price">
                                      {formatCatalogRadarPriceVnd(
                                        trap.priceCurrent,
                                        locale,
                                        trap.currency
                                      )}
                                    </span>
                                    <span className="rate-radar-tag is-bad">
                                      {t('page.fakeMarkupBadge', {
                                        pct: formatPlainPercent(
                                          trap.fakeMarkupPct,
                                          locale
                                        ),
                                      })}
                                    </span>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}

                      {validPriceSpreadLeaders.length > 0 && (
                        <div
                          className="rate-radar-spread"
                          data-testid="category-price-spread-leaders"
                        >
                          <div className="rate-radar-spread-head">
                            <h3 className="rate-radar-list-title">
                              <CatalogUiIcon
                                name="arrowLeftRight"
                                aria-hidden="true"
                              />
                              {t('page.spreadHeader', {
                                title: schema.categoryTitle,
                              })}
                            </h3>
                            <span className="rate-radar-item-meta mb-[16px]">
                              {t('page.spreadSub')}
                            </span>
                          </div>
                          <div className="rate-cv-auto rate-cv-auto-sm grid grid-cols-1 gap-[8px]">
                            {validPriceSpreadLeaders.slice(0, 2).map((sp) => {
                              const safeSpread = sanitizeCatalogRadarPriceVnd(
                                sp.spreadVnd,
                                sp.currency
                              );
                              const spreadAmountText =
                                safeSpread == null
                                  ? '-'
                                  : sp.currency === 'PCT'
                                    ? formatListingPrice(
                                        safeSpread,
                                        sp.currency,
                                        locale,
                                        { includeUnitSuffix: false }
                                      )
                                    : formatNumber(safeSpread, locale);
                              const spTitle = localizedDealProductName(
                                sp,
                                locale
                              );
                              return (
                                <div key={sp.productSlug}>
                                  <div className="rate-radar-spread-item">
                                    <ThumbImage
                                      src={sp.imageUrl}
                                      alt={spTitle}
                                      category={sp.categorySlug}
                                      className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                                      size={48}
                                    />
                                    <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                                      <IntentLink
                                        href={resolveRadarProductHref(sp)}
                                        className="truncate rate-wrap-phone"
                                      >
                                        {spTitle}
                                      </IntentLink>
                                      <div className="rate-radar-item-meta mt-[2px] flex flex-wrap items-center gap-x-[6px] gap-y-[2px]">
                                        <StoreBadge
                                          platform={sp.cheapestPlatform}
                                          locale={locale}
                                          size="xs"
                                          showSeller={false}
                                        />
                                        <span className="text-[12px] text-fg-muted">
                                          vs
                                        </span>
                                        <StoreBadge
                                          platform={sp.priciestPlatform}
                                          locale={locale}
                                          size="xs"
                                          showSeller={false}
                                        />
                                      </div>
                                    </div>
                                    <div className="rate-radar-item-side shrink-0">
                                      <span className="rate-radar-tag is-warn">
                                        {sp.currency === 'PCT'
                                          ? t('page.spreadDiffBadgeCurrency', {
                                              pct: formatPlainPercent(
                                                sp.spreadPct,
                                                locale
                                              ),
                                              amount: spreadAmountText,
                                            })
                                          : t('page.spreadDiffBadge', {
                                              pct: formatPlainPercent(
                                                sp.spreadPct,
                                                locale
                                              ),
                                              amount: spreadAmountText,
                                            })}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
              </div>
            </div>
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </CatalogMessages>
  );
}

export default async function SmartphonesCatalogPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<SearchParamsInput>;
}) {
  const [{ locale }, rawSearch] = await Promise.all([params, searchParams]);
  setRequestLocale(locale);
  return (
    <CategoryCatalogContent
      locale={locale}
      rawSearch={rawSearch}
      defaultCategorySlug="smartphones"
      basePath="/smartphones"
    />
  );
}
