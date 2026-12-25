'use client';
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sanitizeInlineText,
  sliceUtf16Safe,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { usePathname, useRouter } from '@/lib/navigation';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import RangeSlider from './range-slider';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  RATING_FILTER_OPTIONS,
} from '@/lib/category-filters';
import {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProviderTypeSelect,
  applySidebarProvinceSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  resolveSidebarBrandHeaderKey,
  resolveSidebarKeywordHeaderKey,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
} from '@/lib/sidebar-copy';
import { formatBankTypeLabel, sanitizeBankType } from '@/lib/bank-type-format';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from '@/lib/service-provider-type-format';
import {
  formatPlaceBrandLabel,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  sanitizePlaceAdminCode,
} from '@/lib/place-display';
import {
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
} from '@/lib/item-relations-filters';
import type { RateCategoryItem } from '@/lib/rate-domain';
import { isCanonicalCategorySlug } from '@/lib/canonical-category-slugs';
import { isPlaceCategorySlug } from '@/lib/place-category-slugs';
import {
  isRelationTypeCode,
  relationFilterParamName,
  type BankTypeFacet,
  type CategoryRelationFacet,
  type ChainSectorFacet,
  type HostingProviderTypeFacet,
  type PlaceLocationFacetsPayload,
  type TelecomProviderTypeFacet,
} from '@repo/shared-data/rules';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetBody,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import styles from './list-sidebar-one.module.css';

export interface SidebarCategoryItem {
  readonly slug: string;
  readonly name: string;
  readonly id?: string;
  readonly parent_id?: string | null;
  readonly icon?: string | null;
  readonly display_order?: number;
}

export interface ListSidebarOneProps {
  categorySlug?: string;
  categories?: readonly SidebarCategoryItem[];
  brandFacets?: { name: string; count: number }[];
  relationFacets?: CategoryRelationFacet[];
  locationFacets?: PlaceLocationFacetsPayload;
  sectorFacets?: ChainSectorFacet[];
  bankTypeFacets?: BankTypeFacet[];
  hostingProviderTypeFacets?: HostingProviderTypeFacet[];
  telecomProviderTypeFacets?: TelecomProviderTypeFacet[];
  initialDrawerOpen?: boolean;
  initialActiveFilterCount?: number;
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const MAX_SIDEBAR_CSV_LENGTH = 4_096;
const MAX_SIDEBAR_CSV_SEGMENTS = 64;
const MAX_SIDEBAR_CATEGORIES = 64;
const MAX_SIDEBAR_FACETS = 128;
const MAX_SIDEBAR_RELATION_FACETS = 24;
const MAX_SIDEBAR_RELATION_TARGETS = 64;
const MAX_SIDEBAR_PROVINCES = 128;
const MAX_SIDEBAR_DISTRICTS = 1_024;

function sanitizeNonNegativeInt(raw: unknown): number {
  const num = parseSafeDecimalNumber(raw);
  if (num === null || num < 0) return 0;
  return normalizeZero(Math.floor(num));
}

export function sanitizeSidebarRating(value: unknown): number {
  const num = parseSafeDecimalNumber(value);
  if (num === null || num <= 0) return 0;
  return normalizeZero(Number(Math.min(5, num).toFixed(1)));
}

export function sanitizeSidebarPositiveInts(
  csvOrValue: unknown,
  maxItemValue = 65_536
): number[] {
  if (typeof csvOrValue !== 'string') return [];
  const bounded = sliceUtf16Safe(csvOrValue, MAX_SIDEBAR_CSV_LENGTH);
  if (!bounded.trim()) return [];
  const parsedMax = parseSafeDecimalNumber(maxItemValue);
  const safeMax = parsedMax !== null && parsedMax > 0 ? parsedMax : 65_536;
  const seen = new Set<number>();
  const out: number[] = [];
  const parts = bounded.split(',');
  const limit = Math.min(parts.length, MAX_SIDEBAR_CSV_SEGMENTS);
  for (let i = 0; i < limit; i += 1) {
    const cleaned = sanitizeInlineText(parts[i], 32);
    if (!cleaned) continue;
    const num = parseSafeDecimalNumber(cleaned);
    if (num === null || num <= 0) continue;
    const rounded = normalizeZero(Math.round(num));
    if (rounded <= 0 || rounded > safeMax || seen.has(rounded)) continue;
    seen.add(rounded);
    out.push(rounded);
    if (out.length >= 20) break;
  }
  return out;
}

export function sanitizeSidebarBrands(csvOrValue: unknown): string[] {
  if (typeof csvOrValue !== 'string') return [];
  const bounded = sliceUtf16Safe(csvOrValue, MAX_SIDEBAR_CSV_LENGTH);
  if (!bounded.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const parts = bounded.split(',');
  const limit = Math.min(parts.length, MAX_SIDEBAR_CSV_SEGMENTS);
  for (let i = 0; i < limit; i += 1) {
    const cleaned = sanitizeInlineText(parts[i], 64);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 25) break;
  }
  return out;
}

export function resolveSidebarActiveBrands(
  brandsParam: unknown,
  legacyBrandParam?: unknown
): string[] {
  const multi = sanitizeSidebarBrands(brandsParam);
  if (multi.length > 0) return multi;
  const single = sanitizeInlineText(legacyBrandParam, 64);
  if (!single || single.includes(',')) return [];
  return [single];
}

export function applySidebarBrandToggle(
  params: URLSearchParams,
  brand: string
): void {
  if (!params || typeof params.get !== 'function') return;
  const cleanVal = sanitizeInlineText(brand, 64);
  if (!cleanVal || cleanVal.includes(',')) return;
  try {
    const existing = resolveSidebarActiveBrands(
      params.get('brands'),
      params.get('brand')
    );
    params.delete('brand');
    const lower = cleanVal.toLowerCase();
    const has = existing.some((x) => x.toLowerCase() === lower);
    const next = has
      ? existing.filter((x) => x.toLowerCase() !== lower)
      : [...existing, cleanVal];
    if (next.length > 0) {
      params.set('brands', next.join(','));
    } else {
      params.delete('brands');
    }
  } catch {
    // Ignore hostile URLSearchParams implementations.
  }
}

export function sanitizeSidebarPriceMillion(
  rawPriceVnd: unknown,
  sliderMin: number,
  sliderMax: number,
  fallbackMillion: number,
  step = 1
): number {
  const parsedMin = parseSafeDecimalNumber(sliderMin);
  const safeMin =
    parsedMin !== null && parsedMin >= 0 ? normalizeZero(parsedMin) : 0;
  const parsedMax = parseSafeDecimalNumber(sliderMax);
  const safeMax =
    parsedMax !== null && parsedMax >= safeMin
      ? normalizeZero(parsedMax)
      : safeMin;
  const parsedStep = parseSafeDecimalNumber(step);
  const safeStep =
    parsedStep !== null && parsedStep > 0 ? normalizeZero(parsedStep) : 1;
  const parsedFallback = parseSafeDecimalNumber(fallbackMillion);
  const safeFallback = normalizeZero(
    Math.min(
      safeMax,
      Math.max(safeMin, parsedFallback !== null ? parsedFallback : safeMin)
    )
  );
  const num = parseSafeDecimalNumber(rawPriceVnd);
  if (num === null || num <= 0) return safeFallback;
  const stepped = Math.round(num / 1_000_000 / safeStep) * safeStep;
  const million = Math.round(stepped * 1_000_000) / 1_000_000;
  if (!Number.isFinite(million) || million <= 0) return safeFallback;
  return normalizeZero(Math.min(safeMax, Math.max(safeMin, million)));
}

export {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProvinceSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
};

export function sanitizeSidebarKeyword(value: unknown): string {
  return sanitizeInlineText(value, 120, true);
}

export function sanitizeSidebarCategories(raw: unknown): RateCategoryItem[] {
  const out: RateCategoryItem[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_CATEGORIES * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_CATEGORIES) return false;
    if (!isPlainRecord(entry)) return;
    const slug = sanitizeInlineText(readSafeOwnProp(entry, 'slug'), 64);
    const name = sanitizeInlineText(readSafeOwnProp(entry, 'name'), 120, true);
    if (!slug || !name || UNSAFE_OBJECT_KEYS.has(slug.toLowerCase())) return;
    const lowerSlug = slug.toLowerCase();
    if (seen.has(lowerSlug)) return;
    seen.add(lowerSlug);
    const id = sanitizeInlineText(readSafeOwnProp(entry, 'id'), 64) || slug;
    const parentIdRaw = readSafeOwnProp(entry, 'parent_id');
    const parent_id =
      typeof parentIdRaw === 'string'
        ? sanitizeInlineText(parentIdRaw, 64) || null
        : null;
    const iconRaw = readSafeOwnProp(entry, 'icon');
    const icon =
      typeof iconRaw === 'string'
        ? sanitizeInlineText(iconRaw, 64) || null
        : null;
    const display_order = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'display_order')
    );
    out.push({ id, parent_id, name, slug, icon, display_order });
  });
  return out;
}

export function sanitizeSidebarBrandFacets(
  raw: unknown
): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const name = sanitizeInlineText(readSafeOwnProp(entry, 'name'), 64);
    if (!name || name.includes(',')) return;
    const lower = name.toLowerCase();
    if (UNSAFE_OBJECT_KEYS.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    const count = sanitizeNonNegativeInt(readSafeOwnProp(entry, 'count'));
    out.push({ name, count });
  });
  return out;
}

export function sanitizeSidebarSectorFacets(raw: unknown): ChainSectorFacet[] {
  const out: ChainSectorFacet[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const sector_slug = sanitizeInlineText(
      readSafeOwnProp(entry, 'sector_slug'),
      64
    );
    const sector_name = sanitizeInlineText(
      readSafeOwnProp(entry, 'sector_name'),
      120,
      true
    );
    if (
      !sector_slug ||
      !sector_name ||
      UNSAFE_OBJECT_KEYS.has(sector_slug.toLowerCase()) ||
      seen.has(sector_slug)
    ) {
      return;
    }
    seen.add(sector_slug);
    const chain_count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'chain_count')
    );
    const branch_count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'branch_count')
    );
    out.push({ sector_slug, sector_name, chain_count, branch_count });
  });
  return out;
}

export function sanitizeSidebarBankTypeFacets(raw: unknown): BankTypeFacet[] {
  const out: BankTypeFacet[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const bank_type = sanitizeInlineText(
      readSafeOwnProp(entry, 'bank_type'),
      64
    );
    if (
      !bank_type ||
      UNSAFE_OBJECT_KEYS.has(bank_type.toLowerCase()) ||
      seen.has(bank_type)
    ) {
      return;
    }
    seen.add(bank_type);
    const bank_count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'bank_count')
    );
    out.push({ bank_type, bank_count });
  });
  return out;
}

export function sanitizeSidebarHostingProviderTypeFacets(
  raw: unknown
): HostingProviderTypeFacet[] {
  const out: HostingProviderTypeFacet[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const hosting_provider_type = sanitizeInlineText(
      readSafeOwnProp(entry, 'hosting_provider_type'),
      64
    );
    if (
      !hosting_provider_type ||
      UNSAFE_OBJECT_KEYS.has(hosting_provider_type.toLowerCase()) ||
      seen.has(hosting_provider_type)
    ) {
      return;
    }
    seen.add(hosting_provider_type);
    const provider_count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'provider_count')
    );
    out.push({ hosting_provider_type, provider_count });
  });
  return out;
}

export function sanitizeSidebarTelecomProviderTypeFacets(
  raw: unknown
): TelecomProviderTypeFacet[] {
  const out: TelecomProviderTypeFacet[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const telecom_provider_type = sanitizeInlineText(
      readSafeOwnProp(entry, 'telecom_provider_type'),
      64
    );
    if (
      !telecom_provider_type ||
      UNSAFE_OBJECT_KEYS.has(telecom_provider_type.toLowerCase()) ||
      seen.has(telecom_provider_type)
    ) {
      return;
    }
    seen.add(telecom_provider_type);
    const provider_count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'provider_count')
    );
    out.push({ telecom_provider_type, provider_count });
  });
  return out;
}

export function sanitizeSidebarRelationFacets(
  raw: unknown
): CategoryRelationFacet[] {
  const out: CategoryRelationFacet[] = [];
  const seenTypes = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SIDEBAR_RELATION_FACETS * 2, (entry) => {
    if (out.length >= MAX_SIDEBAR_RELATION_FACETS) return false;
    if (!isPlainRecord(entry)) return;
    const rawType = sanitizeInlineText(
      readSafeOwnProp(entry, 'relation_type'),
      64
    );
    if (!rawType || !isRelationTypeCode(rawType) || seenTypes.has(rawType)) {
      return;
    }
    const rawTargets = readSafeOwnProp(entry, 'targets');
    const targets: CategoryRelationFacet['targets'][number][] = [];
    const seenTargetIds = new Set<string>();
    forEachOwnArrayEntry(
      rawTargets,
      MAX_SIDEBAR_RELATION_TARGETS * 2,
      (targetEntry) => {
        if (targets.length >= MAX_SIDEBAR_RELATION_TARGETS) return false;
        if (!isPlainRecord(targetEntry)) return;
        const item_id = sanitizeInlineText(
          readSafeOwnProp(targetEntry, 'item_id'),
          64
        );
        const slug = sanitizeInlineText(
          readSafeOwnProp(targetEntry, 'slug'),
          80
        );
        const name = sanitizeInlineText(
          readSafeOwnProp(targetEntry, 'name'),
          120,
          true
        );
        if (
          !item_id ||
          !slug ||
          !name ||
          UNSAFE_OBJECT_KEYS.has(slug.toLowerCase()) ||
          seenTargetIds.has(item_id)
        ) {
          return;
        }
        seenTargetIds.add(item_id);
        const categorySlugRaw = readSafeOwnProp(targetEntry, 'category_slug');
        const category_slug =
          typeof categorySlugRaw === 'string'
            ? sanitizeInlineText(categorySlugRaw, 64) || null
            : null;
        const expertRaw = parseSafeDecimalNumber(
          readSafeOwnProp(targetEntry, 'expert_rating')
        );
        const ratingRaw = parseSafeDecimalNumber(
          readSafeOwnProp(targetEntry, 'rating_score')
        );
        const count = sanitizeNonNegativeInt(
          readSafeOwnProp(targetEntry, 'count')
        );
        targets.push({
          item_id,
          slug,
          name,
          category_slug,
          expert_rating: expertRaw,
          rating_score: ratingRaw,
          count,
        });
      }
    );
    if (targets.length === 0) return;
    seenTypes.add(rawType);
    const forward_label_vi = sanitizeInlineText(
      readSafeOwnProp(entry, 'forward_label_vi'),
      120,
      true
    );
    const forward_label_en = sanitizeInlineText(
      readSafeOwnProp(entry, 'forward_label_en'),
      120,
      true
    );
    const display_order = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'display_order')
    );
    out.push({
      relation_type: rawType,
      forward_label_vi,
      forward_label_en,
      display_order,
      targets,
    });
  });
  return out;
}

export function sanitizeSidebarLocationFacets(
  raw: unknown
): PlaceLocationFacetsPayload | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const provinces: { code: string; count: number }[] = [];
  const seenProvinces = new Set<string>();
  forEachOwnArrayEntry(
    readSafeOwnProp(raw, 'provinces'),
    MAX_SIDEBAR_PROVINCES * 2,
    (entry) => {
      if (provinces.length >= MAX_SIDEBAR_PROVINCES) return false;
      if (!isPlainRecord(entry)) return;
      const code = sanitizeSidebarAdminCode(
        sanitizeInlineText(readSafeOwnProp(entry, 'code'), 64)
      );
      if (!code || seenProvinces.has(code)) return;
      seenProvinces.add(code);
      const count = sanitizeNonNegativeInt(readSafeOwnProp(entry, 'count'));
      provinces.push({ code, count });
    }
  );
  if (provinces.length === 0) return undefined;

  const districts: { code: string; province_code: string; count: number }[] =
    [];
  const seenDistricts = new Set<string>();
  forEachOwnArrayEntry(
    readSafeOwnProp(raw, 'districts'),
    MAX_SIDEBAR_DISTRICTS * 2,
    (entry) => {
      if (districts.length >= MAX_SIDEBAR_DISTRICTS) return false;
      if (!isPlainRecord(entry)) return;
      const code = sanitizeSidebarAdminCode(
        sanitizeInlineText(readSafeOwnProp(entry, 'code'), 64)
      );
      const province_code = sanitizeSidebarAdminCode(
        sanitizeInlineText(readSafeOwnProp(entry, 'province_code'), 64)
      );
      if (!code || !province_code) return;
      const key = `${province_code}:${code}`;
      if (seenDistricts.has(key)) return;
      seenDistricts.add(key);
      const count = sanitizeNonNegativeInt(readSafeOwnProp(entry, 'count'));
      districts.push({ code, province_code, count });
    }
  );

  return { provinces, districts };
}

type SearchParamsLike = {
  get?: (name: string) => string | null;
  toString?: () => string;
} | null;

function safeGetSearchParam(
  searchParams: SearchParamsLike,
  key: string
): string | null {
  try {
    return typeof searchParams?.get === 'function'
      ? (searchParams.get(key) ?? null)
      : null;
  } catch {
    return null;
  }
}

function safeSearchParamsString(searchParams: SearchParamsLike): string {
  try {
    return typeof searchParams?.toString === 'function'
      ? searchParams.toString() || ''
      : '';
  } catch {
    return '';
  }
}

const SIDEBAR_FEATURE_FLAG_KEYS = [
  'has5g',
  'highRefresh',
  'bigBattery',
  'fastCharge',
  'hasNfc',
  'compactScreen',
] as const;

/**
 * Counts the live number of active filter selections represented in catalog
 * URL search params, aligned with `activeChips` on category pages and capped
 * at 99 for compact badge rendering (DOS/Rate#4233, #4245).
 */
export function countSidebarActiveFilters(
  searchParams: SearchParamsLike,
  categorySlug: string = 'smartphones'
): number {
  if (!searchParams) return 0;
  let total = 0;

  const normalizedCategory =
    typeof categorySlug === 'string'
      ? sanitizeInlineText(categorySlug, 64).trim().toLowerCase() ||
        'smartphones'
      : 'smartphones';
  const isPlaceCatalog = isPlaceCategorySlug(normalizedCategory);
  const isChainCatalog = normalizedCategory === 'chains';
  const isBankCatalog = normalizedCategory === 'banks';
  const isHostingProviderCatalog = normalizedCategory === 'hosting-providers';
  const isTelecomProviderCatalog = normalizedCategory === 'telecom-providers';

  if (sanitizeSidebarKeyword(safeGetSearchParam(searchParams, 'q'))) {
    total += 1;
  }
  total += resolveSidebarActiveBrands(
    safeGetSearchParam(searchParams, 'brands'),
    safeGetSearchParam(searchParams, 'brand')
  ).length;

  if (sanitizeSidebarRating(safeGetSearchParam(searchParams, 'rating')) > 0) {
    total += 1;
  }

  const minPrice =
    parseSafeDecimalNumber(safeGetSearchParam(searchParams, 'minPrice')) ?? 0;
  const maxPrice =
    parseSafeDecimalNumber(safeGetSearchParam(searchParams, 'maxPrice')) ?? 0;
  if (minPrice > 0 || maxPrice > 0) {
    total += 1;
  }

  total += sanitizeSidebarPositiveInts(
    safeGetSearchParam(searchParams, 'ram'),
    1024
  ).length;
  total += sanitizeSidebarPositiveInts(
    safeGetSearchParam(searchParams, 'storage'),
    16_384
  ).length;

  for (const key of SIDEBAR_FEATURE_FLAG_KEYS) {
    if (safeGetSearchParam(searchParams, key) === '1') {
      total += 1;
    }
  }

  if (isPlaceCatalog) {
    const rawProvince = safeGetSearchParam(searchParams, 'province');
    const province = sanitizePlaceAdminCode(
      typeof rawProvince === 'string' ? rawProvince.trim().toLowerCase() : null
    );
    if (province) {
      total += 1;
      const rawDistrict = safeGetSearchParam(searchParams, 'district');
      const district = sanitizePlaceAdminCode(
        typeof rawDistrict === 'string'
          ? rawDistrict.trim().toLowerCase()
          : null
      );
      if (district) {
        total += 1;
      }
    }
  }

  if (
    isChainCatalog &&
    sanitizeRelationCategorySlug(safeGetSearchParam(searchParams, 'sector'))
  ) {
    total += 1;
  }

  const rawType = safeGetSearchParam(searchParams, 'type');
  if (
    (isBankCatalog && sanitizeBankType(rawType)) ||
    (isHostingProviderCatalog && sanitizeHostingProviderType(rawType)) ||
    (isTelecomProviderCatalog && sanitizeTelecomProviderType(rawType))
  ) {
    total += 1;
  }

  try {
    const rawQs = safeSearchParamsString(searchParams);
    if (rawQs.includes('rel_')) {
      const parsed = new URLSearchParams(rawQs);
      const rawRelationSearch: Record<string, string[]> = Object.create(null);
      for (const [key, value] of parsed.entries()) {
        if (!key.startsWith('rel_')) continue;
        const existing = rawRelationSearch[key];
        if (existing) {
          existing.push(value);
        } else {
          rawRelationSearch[key] = [value];
        }
      }
      const activeRelations = parseActiveRelationFilters(rawRelationSearch);
      for (const values of Object.values(activeRelations)) {
        if (Array.isArray(values)) {
          total += values.length;
        }
      }
    }
  } catch {
    // Ignore malformed query strings.
  }

  return Math.min(99, Math.max(0, total));
}

function FilterChip({
  id,
  name,
  type,
  checked,
  onChange,
  label,
}: {
  id: string;
  name?: string;
  type: 'radio' | 'checkbox';
  checked: boolean;
  onChange: () => void;
  label: React.ReactNode;
}) {
  return (
    <div className={styles.chip}>
      <input
        type={type}
        className={styles.chipIn}
        name={name}
        id={id}
        checked={checked}
        onChange={onChange}
      />
      <label className={styles.chipLbl} htmlFor={id}>
        {label}
      </label>
    </div>
  );
}

export default function ListSidebarOne({
  categorySlug = 'smartphones',
  categories = [],
  brandFacets = [],
  relationFacets = [],
  locationFacets,
  sectorFacets = [],
  bankTypeFacets = [],
  hostingProviderTypeFacets = [],
  telecomProviderTypeFacets = [],
  initialDrawerOpen = false,
  initialActiveFilterCount = 0,
}: ListSidebarOneProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const t = useTranslations('catalog');
  const tNav = useTranslations('rate.nav');
  const locale = useLocale();
  // Category names come from the database in Vietnamese; other locales use
  // the navbar labels for the canonical categories (DOS/Rate#646).
  const categoryLabel = (cat: RateCategoryItem) =>
    locale !== 'vi' && isCanonicalCategorySlug(cat.slug)
      ? tNav(cat.slug)
      : cat.name;

  const safeCategories = sanitizeSidebarCategories(categories);
  const safeBrandFacets = sanitizeSidebarBrandFacets(brandFacets);
  const safeRelationFacets = sanitizeSidebarRelationFacets(relationFacets);
  const safeLocationFacets = sanitizeSidebarLocationFacets(locationFacets);
  const safeSectorFacets = sanitizeSidebarSectorFacets(sectorFacets);
  const safeBankTypeFacets = sanitizeSidebarBankTypeFacets(bankTypeFacets);
  const safeHostingProviderTypeFacets =
    sanitizeSidebarHostingProviderTypeFacets(hostingProviderTypeFacets);
  const safeTelecomProviderTypeFacets =
    sanitizeSidebarTelecomProviderTypeFacets(telecomProviderTypeFacets);
  const safeCategorySlug =
    sanitizeInlineText(categorySlug, 64) || 'smartphones';
  const activeCategory = safeCategories.find(
    (cat) => cat.slug === safeCategorySlug
  );

  const baseSchema = getCategoryFilterSchema(
    safeCategorySlug,
    safeBrandFacets.map((b) => b.name)
  );
  const schema = localizeCategoryFilterSchema(baseSchema, t);
  const brandCountMap = new Map(
    safeBrandFacets.map((b) => [b.name.toLowerCase(), b.count])
  );

  // Parse active filter state from URL query params
  const currentQ = sanitizeSidebarKeyword(
    safeGetSearchParam(searchParams, 'q')
  );
  const currentMinRating = sanitizeSidebarRating(
    safeGetSearchParam(searchParams, 'rating')
  );
  const currentBrands = resolveSidebarActiveBrands(
    safeGetSearchParam(searchParams, 'brands'),
    safeGetSearchParam(searchParams, 'brand')
  );
  const currentRams = sanitizeSidebarPositiveInts(
    safeGetSearchParam(searchParams, 'ram'),
    1024
  );
  const currentStorages = sanitizeSidebarPositiveInts(
    safeGetSearchParam(searchParams, 'storage'),
    16_384
  );
  const currentProvince = sanitizeSidebarAdminCode(
    safeGetSearchParam(searchParams, 'province')
  );
  const currentDistrict = currentProvince
    ? sanitizeSidebarAdminCode(safeGetSearchParam(searchParams, 'district'))
    : null;
  const currentSector = sanitizeSidebarAdminCode(
    safeGetSearchParam(searchParams, 'sector')
  );
  const currentBankType = sanitizeBankType(
    safeGetSearchParam(searchParams, 'type')
  );
  const currentHostingProviderType = sanitizeHostingProviderType(
    safeGetSearchParam(searchParams, 'type')
  );
  const currentTelecomProviderType = sanitizeTelecomProviderType(
    safeGetSearchParam(searchParams, 'type')
  );

  const sliderMin = schema.priceRangeMillion.min;
  const sliderMax = schema.priceRangeMillion.max;
  const sliderStep = schema.priceRangeMillion.step;
  const rawMinPriceParam = safeGetSearchParam(searchParams, 'minPrice');
  const rawMaxPriceParam = safeGetSearchParam(searchParams, 'maxPrice');
  const currentMinPriceVnd = parseSafeDecimalNumber(rawMinPriceParam) ?? 0;
  const currentMaxPriceVnd = parseSafeDecimalNumber(rawMaxPriceParam) ?? 0;
  const rawMinMillion = sanitizeSidebarPriceMillion(
    rawMinPriceParam,
    sliderMin,
    sliderMax,
    sliderMin,
    sliderStep
  );
  const rawMaxMillion = sanitizeSidebarPriceMillion(
    rawMaxPriceParam,
    sliderMin,
    sliderMax,
    sliderMax,
    sliderStep
  );
  const urlMinMillion = normalizeZero(Math.min(rawMinMillion, rawMaxMillion));
  const urlMaxMillion = normalizeZero(Math.max(rawMinMillion, rawMaxMillion));

  const [keyword, setKeyword] = useState(currentQ);
  const keywordHeaderId = useId();
  const [priceRange, setPriceRange] = useState<[number, number]>([
    urlMinMillion,
    urlMaxMillion,
  ]);

  useEffect(() => {
    setKeyword(currentQ);
  }, [currentQ]);

  useEffect(() => {
    setPriceRange([urlMinMillion, urlMaxMillion]);
  }, [urlMinMillion, urlMaxMillion]);

  // Mobile filter drawer backed by native <dialog> Sheet (DOS/Rate#3580, #4233).
  // From 992px the sidebar renders inline without opening a modal dialog.
  const shouldOpenDrawerInitially = initialDrawerOpen === true;
  const [hasClientFilterMutation, setHasClientFilterMutation] = useState(false);
  const urlQueryString = safeSearchParamsString(searchParams);
  const liveActiveFilterCount = countSidebarActiveFilters(
    searchParams,
    safeCategorySlug
  );
  const safeActiveFilterCount = hasClientFilterMutation
    ? liveActiveFilterCount
    : urlQueryString.length > 0
      ? liveActiveFilterCount
      : Math.min(99, sanitizeNonNegativeInt(initialActiveFilterCount));
  const hasAnyActiveFilter =
    safeActiveFilterCount > 0 || urlQueryString.length > 0;
  const [drawerOpen, setDrawerOpen] = useState(() => {
    if (!shouldOpenDrawerInitially || typeof window === 'undefined') {
      return false;
    }
    try {
      return !window.matchMedia('(min-width: 992px)')?.matches;
    } catch {
      return true;
    }
  });
  const drawerTriggerRef = useRef<HTMLAnchorElement>(null);
  const drawerApplyBtnRef = useRef<HTMLButtonElement | null>(null);
  const openDrawer = () => {
    try {
      if (window.matchMedia('(min-width: 992px)')?.matches) return;
    } catch {
      // Fall through if matchMedia is unavailable.
    }
    setDrawerOpen(true);
  };
  useEffect(() => {
    if (!shouldOpenDrawerInitially) return;
    try {
      if (window.matchMedia('(min-width: 992px)')?.matches) return;
    } catch {
      // Fall through if matchMedia is unavailable.
    }
    setDrawerOpen(true);
  }, [shouldOpenDrawerInitially]);
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    // Restore focus to the trigger after the modal Sheet unmounts.
    try {
      requestAnimationFrame(() => {
        try {
          drawerTriggerRef.current?.focus();
        } catch {
          // Ignore focus errors if trigger is detached.
        }
      });
    } catch {
      // Ignore if requestAnimationFrame is unavailable.
    }
  }, []);
  // Promote the native <dialog> into the modal top layer before paint so
  // lazy-mounted drawer opens move focus inside #filterSlider immediately.
  // Also preserve trigger focus restoration on Escape/close when mounted
  // lazily from the SSR facade trigger.
  useIsomorphicLayoutEffect(() => {
    if (!drawerOpen || typeof document === 'undefined') return;
    let attachedDialog: HTMLDialogElement | null = null;
    const handleEarlyClose = () => {
      closeDrawer();
    };
    try {
      const dialog = document.getElementById('filterSlider');
      if (
        dialog &&
        dialog.isConnected &&
        typeof HTMLDialogElement !== 'undefined' &&
        dialog instanceof HTMLDialogElement
      ) {
        attachedDialog = dialog;
        dialog.addEventListener('close', handleEarlyClose);
        if (!dialog.open && typeof dialog.showModal === 'function') {
          if (
            drawerTriggerRef.current &&
            (!document.activeElement ||
              document.activeElement === document.body)
          ) {
            try {
              drawerTriggerRef.current.focus({ preventScroll: true });
            } catch {
              // Ignore focus errors if trigger is not focusable.
            }
          }
          dialog.showModal();
        }
      }
    } catch {
      // Fall through to Sheet's useNativeModalDialog effect if showModal fails.
    }
    return () => {
      try {
        attachedDialog?.removeEventListener('close', handleEarlyClose);
      } catch {
        // Ignore listener cleanup errors if dialog is detached.
      }
    };
  }, [drawerOpen, closeDrawer]);
  const handleDrawerOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      openDrawer();
    } else {
      closeDrawer();
    }
  };
  useEffect(() => {
    if (!drawerOpen) return;
    // From 992px the panel is inline: a drawer left open would come back on
    // its own when the window narrows again, so close it without moving focus
    // to the hidden mobile trigger.
    let wide: MediaQueryList | null = null;
    try {
      wide = window.matchMedia('(min-width: 992px)');
    } catch {
      wide = null;
    }
    const onWide = () => {
      try {
        if (wide?.matches) setDrawerOpen(false);
      } catch {
        // Ignore matchMedia errors.
      }
    };
    if (wide?.matches) {
      setDrawerOpen(false);
      return;
    }
    try {
      wide?.addEventListener('change', onWide);
    } catch {
      // Ignore listener registration errors.
    }
    return () => {
      try {
        wide?.removeEventListener('change', onWide);
      } catch {
        // Ignore listener cleanup errors.
      }
    };
  }, [drawerOpen]);

  const updateUrlParams = (updater: (params: URLSearchParams) => void) => {
    setHasClientFilterMutation(true);
    try {
      const nextParams = new URLSearchParams(
        safeSearchParamsString(searchParams)
      );
      // A changed filter starts again from the first catalogue page (#466).
      nextParams.delete('page');
      updater(nextParams);
      const qs = nextParams.toString();
      const targetUrl = qs ? `${pathname}?${qs}` : pathname;
      startTransition(() => {
        try {
          router.replace(targetUrl, { scroll: false });
        } catch {
          // Ignore router navigation failures.
        }
      });
    } catch {
      // Ignore URL parameter construction errors.
    }
  };

  const toggleMultiString = (paramKey: string, val: string) => {
    const cleanVal = sanitizeInlineText(val, 64);
    if (!cleanVal) return;
    if (paramKey === 'brands' && cleanVal.includes(',')) return;
    updateUrlParams((params) => {
      if (paramKey === 'brands') {
        applySidebarBrandToggle(params, cleanVal);
        return;
      }
      const existing = sanitizeSidebarBrands(params.get(paramKey));
      const lower = cleanVal.toLowerCase();
      const has = existing.some((x) => x.toLowerCase() === lower);
      const next = has
        ? existing.filter((x) => x.toLowerCase() !== lower)
        : [...existing, cleanVal];
      if (next.length > 0) {
        params.set(paramKey, next.join(','));
      } else {
        params.delete(paramKey);
      }
    });
  };

  const toggleRelationFilter = (
    paramKey: string,
    targetSlug: string,
    targetItemId: string
  ) => {
    updateUrlParams((params) => {
      applySidebarRelationToggle(params, paramKey, targetSlug, targetItemId);
    });
  };

  const handleProvinceSelect = (provinceCode: string | null) => {
    updateUrlParams((params) => {
      applySidebarProvinceSelect(params, provinceCode);
    });
  };

  const handleDistrictSelect = (districtCode: string | null) => {
    updateUrlParams((params) => {
      applySidebarDistrictSelect(params, districtCode);
    });
  };

  const handleSectorSelect = (sectorSlug: string | null) => {
    updateUrlParams((params) => {
      applySidebarSectorSelect(params, sectorSlug);
    });
  };

  const handleBankTypeSelect = (bankType: string | null) => {
    updateUrlParams((params) => {
      applySidebarBankTypeSelect(params, bankType);
    });
  };

  const handleProviderTypeSelect = (providerType: string | null) => {
    updateUrlParams((params) => {
      applySidebarProviderTypeSelect(params, providerType);
    });
  };

  const toggleMultiNumber = (paramKey: string, val: number) => {
    if (!Number.isFinite(val) || val <= 0) return;
    const cleanVal = Math.round(val);
    updateUrlParams((params) => {
      const existing = sanitizeSidebarPositiveInts(params.get(paramKey));
      const has = existing.includes(cleanVal);
      const next = has
        ? existing.filter((x) => x !== cleanVal)
        : [...existing, cleanVal];
      if (next.length > 0) {
        params.set(paramKey, next.join(','));
      } else {
        params.delete(paramKey);
      }
    });
  };

  const handleRatingChange = (ratingVal: number) => {
    const safeRating = sanitizeSidebarRating(ratingVal);
    updateUrlParams((params) => {
      if (safeRating > 0) {
        params.set('rating', String(safeRating));
      } else {
        params.delete('rating');
      }
    });
  };

  const handlePriceSliderComplete = (values: [number, number]) => {
    updateUrlParams((params) => {
      if (values[0] > sliderMin) {
        params.set('minPrice', String(Math.round(values[0] * 1_000_000)));
      } else {
        params.delete('minPrice');
      }
      if (values[1] < sliderMax) {
        params.set('maxPrice', String(Math.round(values[1] * 1_000_000)));
      } else {
        params.delete('maxPrice');
      }
    });
  };

  const handlePricePresetClick = (minVnd?: number, maxVnd?: number) => {
    const safeMinVnd = parseSafeDecimalNumber(minVnd);
    const safeMaxVnd = parseSafeDecimalNumber(maxVnd);
    const isCurrentlySelected =
      (safeMinVnd && safeMinVnd > 0
        ? currentMinPriceVnd === safeMinVnd
        : !rawMinPriceParam) &&
      (safeMaxVnd && safeMaxVnd > 0 && safeMaxVnd < sliderMax * 1_000_000
        ? currentMaxPriceVnd === safeMaxVnd
        : !rawMaxPriceParam);

    updateUrlParams((params) => {
      if (isCurrentlySelected) {
        params.delete('minPrice');
        params.delete('maxPrice');
      } else {
        if (safeMinVnd && safeMinVnd > 0) {
          params.set('minPrice', String(safeMinVnd));
        } else {
          params.delete('minPrice');
        }
        if (
          safeMaxVnd &&
          safeMaxVnd > 0 &&
          safeMaxVnd < sliderMax * 1_000_000
        ) {
          params.set('maxPrice', String(safeMaxVnd));
        } else {
          params.delete('maxPrice');
        }
      }
    });
  };

  const toggleFeatureCheckbox = (key: string) => {
    updateUrlParams((params) => {
      if (params.get(key) === '1') {
        params.delete(key);
      } else {
        params.set(key, '1');
      }
    });
  };

  const handleApplyForm = (e: React.FormEvent) => {
    e.preventDefault();
    updateUrlParams((params) => {
      const cleanQ = sanitizeSidebarKeyword(keyword);
      if (cleanQ) {
        params.set('q', cleanQ);
      } else {
        params.delete('q');
      }
      if (priceRange[0] > sliderMin) {
        params.set('minPrice', String(Math.round(priceRange[0] * 1_000_000)));
      } else {
        params.delete('minPrice');
      }
      if (priceRange[1] < sliderMax) {
        params.set('maxPrice', String(Math.round(priceRange[1] * 1_000_000)));
      } else {
        params.delete('maxPrice');
      }
    });
    if (drawerOpen) {
      closeDrawer();
    }
  };

  const handleResetAll = () => {
    setHasClientFilterMutation(true);
    setKeyword('');
    setPriceRange([sliderMin, sliderMax]);
    startTransition(() => {
      try {
        router.replace(pathname, { scroll: false });
      } catch {
        // Ignore router navigation failures.
      }
    });
    if (drawerOpen) {
      try {
        drawerApplyBtnRef.current?.focus();
      } catch {
        // Ignore focus errors if button is detached.
      }
    }
  };

  const filterFormContent = (
    <form
      id="filterSliderForm"
      className={styles.form}
      onSubmit={handleApplyForm}
    >
      {/* 1. Keyword Search Box */}
      <div>
        {/* Wraps in the 280px sidebar: the badge drops under the
                title instead of squeezing it onto three lines (#1132). */}
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <h3
            id={keywordHeaderId}
            className={`${styles.h3} mb-[0px]! whitespace-nowrap`}
          >
            {t(resolveSidebarKeywordHeaderKey(categorySlug))}
          </h3>
          <Badge variant="secondary">{schema.directoryName}</Badge>
        </div>
        <div>
          {/* Named by the heading above, not only by the
                      placeholder (DOS/Rate#1077). */}
          <Input
            type="text"
            aria-labelledby={keywordHeaderId}
            placeholder={schema.searchPlaceholder}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </div>

      {/* 2. Rating Filter (JReviews Weighted Score) */}
      <div>
        <h3 className={styles.h3}>{t('sidebar.jreviewsRatingHeader')}</h3>
        <div className={styles.seg}>
          {RATING_FILTER_OPTIONS.map((opt) => {
            const checked = currentMinRating === opt.value;
            return (
              <div className={styles.segItem} key={opt.id}>
                <input
                  type="radio"
                  className={styles.segIn}
                  name="ratingsfilter"
                  id={opt.id}
                  checked={checked}
                  onChange={() => handleRatingChange(opt.value)}
                />
                <label className={styles.segLbl} htmlFor={opt.id}>
                  <CatalogUiIcon
                    name="starFill"
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  {opt.value === 0
                    ? t('sidebar.ratingAll')
                    : // "4,5+" on cs (DOS/Rate#1411).
                      `${formatDecimal(opt.value, locale, 1)}+`}
                </label>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Directory Categories Switcher (collapsed disclosure so filters stay above the fold) */}
      {safeCategories.length > 0 && (
        <div>
          <h3 className={styles.h3}>{t('sidebar.categoryHeader')}</h3>
          <details
            className={styles.categoryDisclosure}
            data-testid="sidebar-category-disclosure"
          >
            <summary className={styles.categorySummary}>
              <span className={styles.categorySummaryMain}>
                <span className={styles.categorySummaryLabel}>
                  {activeCategory
                    ? categoryLabel(activeCategory)
                    : t('sidebar.categoryHeader')}
                </span>
                <span className={styles.categoryCount}>
                  {formatNumber(safeCategories.length, locale)}
                </span>
              </span>
              <CatalogUiIcon
                name="chevronDown"
                className={styles.categoryChevron}
                aria-hidden="true"
              />
            </summary>
            <div className={styles.categoryGrid}>
              {safeCategories.map((cat) => (
                <FilterChip
                  key={cat.id}
                  type="radio"
                  name="categorySwitcher"
                  id={`cat-${cat.slug}`}
                  checked={cat.slug === safeCategorySlug}
                  onChange={() => {
                    const href = isCanonicalCategorySlug(cat.slug)
                      ? `/${cat.slug}`
                      : `/smartphones?category=${encodeURIComponent(cat.slug)}`;
                    // Outside the transition: inside it the bar's
                    // update would wait for the navigation and never show.
                    try {
                      startNavigationProgress(href);
                    } catch {
                      // Ignore progress bar errors.
                    }
                    startTransition(() => {
                      try {
                        router.push(href);
                      } catch {
                        // Ignore router push errors.
                      }
                    });
                  }}
                  label={categoryLabel(cat)}
                />
              ))}
            </div>
          </details>
        </div>
      )}

      {/* 4. Brands Filter (Multi-select pills) */}
      {schema.defaultBrands.length > 0 && (
        <div>
          <h3 className={styles.h3}>
            {t(resolveSidebarBrandHeaderKey(schema.directorySlug))}
          </h3>
          <div className={styles.chips}>
            {schema.defaultBrands.map((brand) => {
              const checked = currentBrands.some(
                (b) => b.toLowerCase() === brand.toLowerCase()
              );
              const count = brandCountMap.get(brand.toLowerCase());
              const inputId = `brand-${brand.toLowerCase().replace(/\s+/g, '-')}`;
              return (
                <FilterChip
                  key={brand}
                  type="checkbox"
                  id={inputId}
                  checked={checked}
                  onChange={() => toggleMultiString('brands', brand)}
                  label={
                    <>
                      {formatPlaceBrandLabel(brand, locale)}
                      {typeof count === 'number' && count > 0
                        ? ` (${count})`
                        : ''}
                    </>
                  }
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 4a. Chain Sector Taxonomy Filter (JReviews sector filter on /chains) */}
      {safeCategorySlug === 'chains' && safeSectorFacets.length > 0 && (
        <div data-testid="sidebar-chain-sector-facets">
          <h3 className={styles.h3}>{t('sidebar.sectorHeader')}</h3>
          <div className={styles.chips}>
            <FilterChip
              type="radio"
              name="chainSectorFilter"
              id="chain-sector-all"
              checked={!currentSector}
              onChange={() => handleSectorSelect(null)}
              label={t('sidebar.allSectors')}
            />
            {safeSectorFacets.map((sector) => {
              const checked = currentSector === sector.sector_slug;
              const label =
                locale !== 'vi' && isCanonicalCategorySlug(sector.sector_slug)
                  ? tNav(sector.sector_slug)
                  : sector.sector_name;
              const inputId = `chain-sector-${sector.sector_slug}`;
              return (
                <FilterChip
                  key={sector.sector_slug}
                  type="radio"
                  name="chainSectorFilter"
                  id={inputId}
                  checked={checked}
                  onChange={() => handleSectorSelect(sector.sector_slug)}
                  label={`${label} (${sector.chain_count})`}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 4a-bis. Bank Type Taxonomy Filter (JReviews bank_type filter on /banks) */}
      {safeCategorySlug === 'banks' && safeBankTypeFacets.length > 0 && (
        <div data-testid="sidebar-bank-type-facets">
          <h3 className={styles.h3}>{t('sidebar.bankTypeHeader')}</h3>
          <div className={styles.chips}>
            <FilterChip
              type="radio"
              name="bankTypeFilter"
              id="bank-type-all"
              checked={!currentBankType}
              onChange={() => handleBankTypeSelect(null)}
              label={t('sidebar.allBankTypes')}
            />
            {safeBankTypeFacets.map((facet) => {
              const checked = currentBankType === facet.bank_type;
              const label =
                formatBankTypeLabel(facet.bank_type, locale) ?? facet.bank_type;
              const inputId = `bank-type-${facet.bank_type}`;
              return (
                <FilterChip
                  key={facet.bank_type}
                  type="radio"
                  name="bankTypeFilter"
                  id={inputId}
                  checked={checked}
                  onChange={() => handleBankTypeSelect(facet.bank_type)}
                  label={`${label} (${formatNumber(facet.bank_count, locale)})`}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 4a-ter. Hosting Provider Type Filter (/hosting-providers) */}
      {safeCategorySlug === 'hosting-providers' &&
        safeHostingProviderTypeFacets.length > 0 && (
          <div data-testid="sidebar-hosting-provider-type-facets">
            <h3 className={styles.h3}>
              {t('sidebar.hostingProviderTypeHeader')}
            </h3>
            <div className={styles.chips}>
              <FilterChip
                type="radio"
                name="hostingProviderTypeFilter"
                id="hosting-provider-type-all"
                checked={!currentHostingProviderType}
                onChange={() => handleProviderTypeSelect(null)}
                label={t('sidebar.allHostingProviderTypes')}
              />
              {safeHostingProviderTypeFacets.map((facet) => {
                const checked =
                  currentHostingProviderType === facet.hosting_provider_type;
                const label =
                  formatHostingProviderTypeLabel(
                    facet.hosting_provider_type,
                    locale
                  ) ?? facet.hosting_provider_type;
                const inputId = `hosting-provider-type-${facet.hosting_provider_type}`;
                return (
                  <FilterChip
                    key={facet.hosting_provider_type}
                    type="radio"
                    name="hostingProviderTypeFilter"
                    id={inputId}
                    checked={checked}
                    onChange={() =>
                      handleProviderTypeSelect(facet.hosting_provider_type)
                    }
                    label={`${label} (${formatNumber(facet.provider_count, locale)})`}
                  />
                );
              })}
            </div>
          </div>
        )}

      {/* 4a-quater. Telecom Provider Type Filter (/telecom-providers) */}
      {safeCategorySlug === 'telecom-providers' &&
        safeTelecomProviderTypeFacets.length > 0 && (
          <div data-testid="sidebar-telecom-provider-type-facets">
            <h3 className={styles.h3}>
              {t('sidebar.telecomProviderTypeHeader')}
            </h3>
            <div className={styles.chips}>
              <FilterChip
                type="radio"
                name="telecomProviderTypeFilter"
                id="telecom-provider-type-all"
                checked={!currentTelecomProviderType}
                onChange={() => handleProviderTypeSelect(null)}
                label={t('sidebar.allTelecomProviderTypes')}
              />
              {safeTelecomProviderTypeFacets.map((facet) => {
                const checked =
                  currentTelecomProviderType === facet.telecom_provider_type;
                const label =
                  formatTelecomProviderTypeLabel(
                    facet.telecom_provider_type,
                    locale
                  ) ?? facet.telecom_provider_type;
                const inputId = `telecom-provider-type-${facet.telecom_provider_type}`;
                return (
                  <FilterChip
                    key={facet.telecom_provider_type}
                    type="radio"
                    name="telecomProviderTypeFilter"
                    id={inputId}
                    checked={checked}
                    onChange={() =>
                      handleProviderTypeSelect(facet.telecom_provider_type)
                    }
                    label={`${label} (${formatNumber(facet.provider_count, locale)})`}
                  />
                );
              })}
            </div>
          </div>
        )}

      {/* 4b. Related-Item Partner Facets (e.g. Developer, Contractor, Management, #2082) */}
      {safeRelationFacets.map((facet) => {
        if (
          !facet.targets ||
          facet.targets.length === 0 ||
          !isRelationTypeCode(facet.relation_type)
        ) {
          return null;
        }
        const paramKey = relationFilterParamName(facet.relation_type);
        const activeValues = sanitizeSidebarRelationValues(
          safeGetSearchParam(searchParams, paramKey)
        );
        const headingKey =
          safeCategorySlug === 'bank-branches' &&
          facet.relation_type === 'part_of_chain' &&
          t.has('sidebar.rel_part_of_bank' as never)
            ? 'sidebar.rel_part_of_bank'
            : `sidebar.rel_${facet.relation_type}`;
        const heading = t.has(headingKey as never)
          ? t(headingKey as never)
          : locale === 'vi'
            ? facet.forward_label_vi
            : facet.forward_label_en;
        return (
          <div
            key={facet.relation_type}
            data-testid={`sidebar-relation-facet-${facet.relation_type}`}
          >
            <h3 className={styles.h3}>{heading}</h3>
            <div className={styles.chips}>
              {facet.targets.map((target) => {
                const checked = activeValues.some(
                  (v) =>
                    v.toLowerCase() === target.slug.toLowerCase() ||
                    v.toLowerCase() === target.item_id.toLowerCase()
                );
                const inputId = `${paramKey}-${target.slug}`;
                return (
                  <FilterChip
                    key={target.item_id}
                    type="checkbox"
                    id={inputId}
                    checked={checked}
                    onChange={() =>
                      toggleRelationFilter(
                        paramKey,
                        target.slug,
                        target.item_id
                      )
                    }
                    label={
                      <>
                        {target.name}
                        {target.count > 0 ? ` (${target.count})` : ''}
                      </>
                    }
                  />
                );
              })}
            </div>
          </div>
        );
      })}

      {/* 4c. Nested Place Location Taxonomy (Province -> District) */}
      {safeLocationFacets &&
        safeLocationFacets.provinces.length > 0 &&
        (() => {
          const scopedDistricts = currentProvince
            ? safeLocationFacets.districts.filter(
                (d) => d.province_code === currentProvince
              )
            : [];
          return (
            <div data-testid="sidebar-place-location-facets">
              <h3 className={styles.h3}>
                {t('sidebar.locationProvinceHeader')}
              </h3>
              <div
                className={styles.chips}
                data-testid="sidebar-place-province-facets"
              >
                <FilterChip
                  type="radio"
                  name="placeProvinceFilter"
                  id="place-province-all"
                  checked={!currentProvince}
                  onChange={() => handleProvinceSelect(null)}
                  label={t('sidebar.allProvinces')}
                />
                {safeLocationFacets.provinces.map((prov) => {
                  const checked = currentProvince === prov.code;
                  const label =
                    formatVietnamProvinceLabel(prov.code, locale) ?? prov.code;
                  const inputId = `place-province-${prov.code}`;
                  return (
                    <FilterChip
                      key={prov.code}
                      type="radio"
                      name="placeProvinceFilter"
                      id={inputId}
                      checked={checked}
                      onChange={() => handleProvinceSelect(prov.code)}
                      label={`${label} (${prov.count})`}
                    />
                  );
                })}
              </div>

              {currentProvince && scopedDistricts.length > 0 && (
                <div
                  className="mt-[12px] border-t-[1px] border-solid border-border-subtle pt-[8px]"
                  data-testid="sidebar-place-district-facets"
                >
                  <h4 className={styles.h3}>
                    {t('sidebar.locationDistrictHeader')}
                  </h4>
                  <div className={styles.chips}>
                    <FilterChip
                      type="radio"
                      name="placeDistrictFilter"
                      id="place-district-all"
                      checked={!currentDistrict}
                      onChange={() => handleDistrictSelect(null)}
                      label={t('sidebar.allDistricts')}
                    />
                    {scopedDistricts.map((dist) => {
                      const checked = currentDistrict === dist.code;
                      const label =
                        formatVietnamDistrictLabel(dist.code, locale) ??
                        dist.code;
                      const inputId = `place-district-${dist.province_code}-${dist.code}`;
                      return (
                        <FilterChip
                          key={`${dist.province_code}:${dist.code}`}
                          type="radio"
                          name="placeDistrictFilter"
                          id={inputId}
                          checked={checked}
                          onChange={() => handleDistrictSelect(dist.code)}
                          label={`${label} (${dist.count})`}
                        />
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

      {/* 5. Price Range in Million VND (Presets + rc-slider RangeSlider) */}
      {(schema.pricePresets.length > 0 || schema.priceRangeMillion.max > 0) && (
        <div>
          <h3 className={styles.h3}>{t('sidebar.priceRangeHeader')}</h3>
          {schema.pricePresets.length > 0 && (
            <div className={`${styles.chips} mb-[12px]`}>
              {schema.pricePresets.map((preset) => {
                const active =
                  (preset.minVnd
                    ? currentMinPriceVnd === preset.minVnd
                    : !rawMinPriceParam) &&
                  (preset.maxVnd && preset.maxVnd < sliderMax * 1_000_000
                    ? currentMaxPriceVnd === preset.maxVnd
                    : !rawMaxPriceParam && Boolean(preset.minVnd));
                return (
                  <FilterChip
                    key={preset.id}
                    type="checkbox"
                    id={`price-${preset.id}`}
                    checked={active}
                    onChange={() =>
                      handlePricePresetClick(preset.minVnd, preset.maxVnd)
                    }
                    label={preset.label}
                  />
                );
              })}
            </div>
          )}
          {schema.priceRangeMillion.max > 0 && (
            <RangeSlider
              min={sliderMin}
              max={sliderMax}
              step={schema.priceRangeMillion.step}
              value={priceRange}
              unitSuffix={t('sidebar.priceMillionUnit')}
              spokenUnit={t('sidebar.priceMillionSpoken')}
              onChange={setPriceRange}
              onChangeComplete={handlePriceSliderComplete}
            />
          )}
        </div>
      )}

      {/* 6. Hardware: RAM Filter */}
      {schema.ramOptionsGb.length > 0 && (
        <div>
          <h3 className={styles.h3}>{t('sidebar.ramHeader')}</h3>
          <div className={styles.chips}>
            {schema.ramOptionsGb.map((ram) => {
              const checked = currentRams.includes(ram);
              const id = `ram-${ram}gb`;
              return (
                <FilterChip
                  key={id}
                  type="checkbox"
                  id={id}
                  checked={checked}
                  onChange={() => toggleMultiNumber('ram', ram)}
                  label={`${ram}GB`}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 7. Hardware: Storage (ROM) Filter */}
      {schema.storageOptionsGb.length > 0 && (
        <div>
          <h3 className={styles.h3}>{t('sidebar.storageHeader')}</h3>
          <div className={styles.chips}>
            {schema.storageOptionsGb.map((rom) => {
              const checked = currentStorages.includes(rom);
              const id = `rom-${rom}gb`;
              return (
                <FilterChip
                  key={id}
                  type="checkbox"
                  id={id}
                  checked={checked}
                  onChange={() => toggleMultiNumber('storage', rom)}
                  label={formatStorageLabel(rom)}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 8. 10 Field Groups Feature Checkboxes (Display, Battery, Cellular, Connectivity) */}
      {schema.featureCheckboxes.length > 0 && (
        <div>
          <h3 className={styles.h3}>{t('sidebar.featuresHeader')}</h3>
          <div className="grid grid-cols-2 gap-[8px]">
            {schema.featureCheckboxes.map((feat) => {
              const checked =
                safeGetSearchParam(searchParams, feat.key) === '1';
              const id = `feat-${feat.key}`;
              return (
                <div
                  className={styles.featRow}
                  key={feat.key}
                  title={feat.description}
                >
                  <input
                    className={styles.featCheck}
                    type="checkbox"
                    id={id}
                    checked={checked}
                    onChange={() => toggleFeatureCheckbox(feat.key)}
                  />
                  <label
                    className="cursor-pointer text-[13px] font-medium text-fg-primary"
                    htmlFor={id}
                  >
                    {feat.label}
                  </label>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 9. Submit / Reset Actions (inline on desktop; pinned inside SheetFooter on mobile drawer) */}
      {!drawerOpen && (
        <div className="grid gap-[8px]">
          <Button
            type="submit"
            variant="primary"
            size="default"
            className="w-full"
            disabled={isPending}
          >
            {isPending
              ? t('sidebar.filteringBtn')
              : t('sidebar.applyFiltersBtn')}
          </Button>
          {hasAnyActiveFilter && (
            <Button
              type="button"
              variant="outline"
              size="default"
              onClick={handleResetAll}
              className="w-full"
            >
              {t('sidebar.clearAllFiltersBtn')}
            </Button>
          )}
        </div>
      )}
    </form>
  );

  return (
    <>
      <div>
        {drawerOpen ? (
          <Sheet
            open={drawerOpen}
            onOpenChange={handleDrawerOpenChange}
            side="left"
            id="filterSlider"
            data-open="true"
            aria-labelledby="filterSliderTitle"
          >
            <SheetHeader className="flex-row items-center justify-between gap-[8px] px-[16px] py-[12px]">
              <div className="flex min-w-0 items-center gap-[8px]">
                <SheetTitle
                  id="filterSliderTitle"
                  className="mb-[0px]! truncate text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
                >
                  {t('sidebar.filterTitle')}
                </SheetTitle>
                {safeActiveFilterCount > 0 && (
                  <span
                    data-testid="filter-sheet-active-count"
                    className="rate-tabular inline-flex shrink-0 items-center justify-center rounded-[999px] bg-brand px-[8px] py-[2px] text-[12px] leading-[1.3] font-bold text-brand-fg"
                  >
                    {t('sidebar.activeFiltersBadge', {
                      count: safeActiveFilterCount,
                    })}
                  </span>
                )}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="filter-drawer-close"
                className={styles.closeBtn}
                aria-label={t('sidebar.closeAria')}
                onClick={closeDrawer}
              >
                <CatalogUiIcon
                  name="xLg"
                  className="text-[16px]"
                  aria-hidden="true"
                />
              </Button>
            </SheetHeader>
            <SheetBody id="filterSliderLabel" className="px-[16px] py-[16px]">
              {filterFormContent}
            </SheetBody>
            <SheetFooter
              data-testid="filter-drawer-footer"
              className="flex-nowrap gap-[8px] px-[16px] pt-[12px] pb-[calc(12px+env(safe-area-inset-bottom,0px))]"
            >
              <Button
                type="button"
                variant="outline"
                size="default"
                data-testid="filter-drawer-reset"
                onClick={handleResetAll}
                disabled={!hasAnyActiveFilter || isPending}
                className="min-h-[44px] flex-1"
              >
                {t('sidebar.clearAllFiltersBtn')}
              </Button>
              <Button
                ref={drawerApplyBtnRef}
                type="submit"
                form="filterSliderForm"
                variant="primary"
                size="default"
                data-testid="filter-drawer-apply"
                className="min-h-[44px] flex-[2]"
                disabled={isPending}
              >
                {isPending
                  ? t('sidebar.filteringBtn')
                  : t('sidebar.applyFiltersBtn')}
              </Button>
            </SheetFooter>
          </Sheet>
        ) : (
          <div id="filterSlider" data-open="false" className={styles.drawer}>
            <div className={styles.head}>
              <h2
                id="filterSliderTitle"
                className="mb-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
              >
                {t('sidebar.filterTitle')}
              </h2>
            </div>
            <div className={styles.body} id="filterSliderLabel">
              {filterFormContent}
            </div>
          </div>
        )}
      </div>
      <a
        ref={drawerTriggerRef}
        data-slot="link"
        data-testid="filter-drawer-trigger"
        href="#filterSlider"
        role="button"
        aria-controls="filterSlider"
        aria-expanded={drawerOpen}
        className={styles.trigger}
        onClick={(e) => {
          e.preventDefault();
          openDrawer();
        }}
        // A link opens on Enter only; as a button it opens on Space too.
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault();
            openDrawer();
          }
        }}
      >
        <CatalogUiIcon name="funnel" className="shrink-0" aria-hidden="true" />
        <span>{t('sidebar.filterTitle')}</span>
        {safeActiveFilterCount > 0 && (
          <span
            data-testid="filter-drawer-active-count"
            className="rate-tabular inline-flex min-w-[20px] items-center justify-center rounded-[999px] bg-brand px-[6px] py-[1px] text-[12px] leading-[1.3] font-bold text-brand-fg"
          >
            {safeActiveFilterCount}
          </span>
        )}
      </a>
    </>
  );
}
