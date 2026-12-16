'use client';

import { useEffect, useState } from 'react';
import { useMessages, useTranslations } from 'next-intl';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import type {
  RelatedItemSourceSummary,
  RelationTypeCode,
  ReverseItemRelation,
  ReverseItemRelationStats,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain-shell';
import {
  hasReverseRelatedTabParam,
  parseReverseRelatedTabParam,
  syncReverseRelatedTabHistory,
} from '@/lib/reverse-related-url';

const EMPTY_EXCLUDE_RELATION_TYPES: readonly RelationTypeCode[] = [];
const MAX_RELATIONS = 500;
const MAX_STATS = 100;
const MAX_EXCLUDED_TYPES = 50;
const MAX_SLUG_LEN = 200;
const MAX_TEXT_LEN = 240;
const MAX_COUNT = 10_000_000;
const UNSAFE_SLUG_CHARS_RE = /[/?#\\]/;

function sanitizeRelationTypeCode(raw: unknown): RelationTypeCode | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed as RelationTypeCode;
}

function sanitizeNonNegativeInt(raw: unknown): number {
  const parsed = parseSafeDecimalNumber(raw);
  if (parsed === null || parsed < 0) return 0;
  return normalizeZero(Math.min(MAX_COUNT, Math.floor(parsed)));
}

function sanitizePositiveNumber(raw: unknown): number | null {
  const parsed = parseSafeDecimalNumber(raw);
  if (parsed === null || parsed <= 0) return null;
  return normalizeZero(parsed);
}

export function sanitizeReverseSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SLUG_LEN ||
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeReverseCategorySlug(raw: unknown): string | null {
  const clean = sanitizeReverseSlug(raw);
  return clean ? clean.toLowerCase() : null;
}

export function averagePositive(
  values: readonly (number | null | undefined)[] | unknown
): number | null {
  let sum = 0;
  let count = 0;
  forEachOwnArrayEntry(values, MAX_RELATIONS, (val) => {
    const parsed = parseSafeDecimalNumber(val);
    if (parsed !== null && parsed > 0) {
      sum += parsed;
      count += 1;
    }
  });
  return count > 0 ? normalizeZero(sum / count) : null;
}

export function sanitizeReverseRelations(raw: unknown): ReverseItemRelation[] {
  const result: ReverseItemRelation[] = [];
  forEachOwnArrayEntry(raw, MAX_RELATIONS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const relationType = sanitizeRelationTypeCode(
      readSafeOwnProp(entry, 'relation_type')
    );
    if (!relationType) return;
    const rawItem = readSafeOwnProp(entry, 'item');
    if (!isPlainRecord(rawItem)) return;

    const slug = sanitizeReverseSlug(readSafeOwnProp(rawItem, 'slug'));
    const name = sanitizeInlineText(
      readSafeOwnProp(rawItem, 'name'),
      MAX_TEXT_LEN,
      true
    );
    if (!slug || !name) return;

    const itemId =
      sanitizeInlineText(readSafeOwnProp(rawItem, 'id'), 128) || slug;
    const categorySlug = sanitizeReverseCategorySlug(
      readSafeOwnProp(rawItem, 'category_slug')
    );
    const categoryName =
      sanitizeInlineText(
        readSafeOwnProp(rawItem, 'category_name'),
        MAX_TEXT_LEN,
        true
      ) || null;
    const itemExpertScoreOrigin = readExpertScoreOrigin(rawItem);

    const item: RelatedItemSourceSummary = {
      id: itemId,
      item_key:
        sanitizeInlineText(readSafeOwnProp(rawItem, 'item_key'), 128) || null,
      slug,
      name,
      brand:
        sanitizeInlineText(readSafeOwnProp(rawItem, 'brand'), 128, true) ||
        null,
      category_slug: categorySlug,
      category_name: categoryName,
      entity_type:
        sanitizeInlineText(readSafeOwnProp(rawItem, 'entity_type'), 64, true) ||
        null,
      thumbnail: null,
      rating_score: parseSafeDecimalNumber(
        readSafeOwnProp(rawItem, 'rating_score')
      ),
      user_rating_weighted: parseSafeDecimalNumber(
        readSafeOwnProp(rawItem, 'user_rating_weighted')
      ),
      authentic_review_count: sanitizeNonNegativeInt(
        readSafeOwnProp(rawItem, 'authentic_review_count')
      ),
      expert_rating: parseSafeDecimalNumber(
        readSafeOwnProp(rawItem, 'expert_rating')
      ),
      ...(itemExpertScoreOrigin
        ? { expert_score_origin: itemExpertScoreOrigin }
        : {}),
      min_price: parseSafeDecimalNumber(readSafeOwnProp(rawItem, 'min_price')),
      max_price: parseSafeDecimalNumber(readSafeOwnProp(rawItem, 'max_price')),
    };

    const id =
      sanitizeInlineText(readSafeOwnProp(entry, 'id'), 128) ||
      `${relationType}:${item.id}`;
    const reverseLabelVi = sanitizeInlineText(
      readSafeOwnProp(entry, 'reverse_label_vi'),
      MAX_TEXT_LEN,
      true
    );
    const reverseLabelEn = sanitizeInlineText(
      readSafeOwnProp(entry, 'reverse_label_en'),
      MAX_TEXT_LEN,
      true
    );
    const roleLabel =
      sanitizeInlineText(
        readSafeOwnProp(entry, 'role_label'),
        MAX_TEXT_LEN,
        true
      ) || null;
    const phaseOrScope =
      sanitizeInlineText(
        readSafeOwnProp(entry, 'phase_or_scope'),
        MAX_TEXT_LEN,
        true
      ) || null;

    result.push({
      id,
      relation_type: relationType,
      reverse_label_vi: reverseLabelVi,
      reverse_label_en: reverseLabelEn,
      display_order: sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'display_order')
      ),
      role_label: roleLabel,
      phase_or_scope: phaseOrScope,
      is_primary: readSafeOwnProp(entry, 'is_primary') === true,
      sort_order: sanitizeNonNegativeInt(readSafeOwnProp(entry, 'sort_order')),
      confidence: parseSafeDecimalNumber(readSafeOwnProp(entry, 'confidence')),
      source_url: null,
      item,
    });
  });
  return result;
}

export function sanitizeReverseStats(raw: unknown): ReverseItemRelationStats[] {
  const result: ReverseItemRelationStats[] = [];
  forEachOwnArrayEntry(raw, MAX_STATS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const relationType = sanitizeRelationTypeCode(
      readSafeOwnProp(entry, 'relation_type')
    );
    if (!relationType) return;
    const statExpertScoreOrigin = readExpertScoreOrigin(entry);
    result.push({
      relation_type: relationType,
      reverse_label_vi: sanitizeInlineText(
        readSafeOwnProp(entry, 'reverse_label_vi'),
        MAX_TEXT_LEN,
        true
      ),
      reverse_label_en: sanitizeInlineText(
        readSafeOwnProp(entry, 'reverse_label_en'),
        MAX_TEXT_LEN,
        true
      ),
      display_order: sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'display_order')
      ),
      item_count: sanitizeNonNegativeInt(readSafeOwnProp(entry, 'item_count')),
      relation_count: sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'relation_count')
      ),
      total_authentic_reviews: sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'total_authentic_reviews')
      ),
      avg_expert_rating: sanitizePositiveNumber(
        readSafeOwnProp(entry, 'avg_expert_rating')
      ),
      ...(statExpertScoreOrigin
        ? { expert_score_origin: statExpertScoreOrigin }
        : {}),
      avg_user_rating: sanitizePositiveNumber(
        readSafeOwnProp(entry, 'avg_user_rating')
      ),
    });
  });
  return result;
}

export interface ReverseRelatedItemsSectionProps {
  readonly reverse: readonly ReverseItemRelation[];
  readonly reverseStats: readonly ReverseItemRelationStats[];
  readonly entityName: string;
  readonly locale?: string;
  readonly excludeListRelationTypes?: readonly RelationTypeCode[];
  readonly mode?:
    'default' | 'chain' | 'bank' | 'hosting_provider' | 'telecom_provider';
}

export interface ReverseCategoryTab {
  readonly categorySlug: string;
  readonly count: number;
  readonly fallbackName: string | null;
}

export type ReverseFormattedPriceInfo =
  | { readonly kind: 'interest_rate'; readonly formatted: string }
  | { readonly kind: 'annual_fee'; readonly formatted: string }
  | { readonly kind: 'monthly_price'; readonly formatted: string };

/**
 * Extracts distinct non-empty source item categories within a reverse relation
 * group, sorted by item count descending then canonical category slug.
 */
export function extractReverseGroupCategoryTabs(
  items: readonly ReverseItemRelation[]
): ReverseCategoryTab[] {
  const byCategory = new Map<
    string,
    { count: number; fallbackName: string | null }
  >();
  forEachOwnArrayEntry(items, MAX_RELATIONS, (rel) => {
    if (!isPlainRecord(rel)) return;
    const item = readSafeOwnProp(rel, 'item');
    if (!isPlainRecord(item)) return;
    const slug = sanitizeReverseCategorySlug(
      readSafeOwnProp(item, 'category_slug')
    );
    if (!slug) return;
    const categoryName =
      sanitizeInlineText(
        readSafeOwnProp(item, 'category_name'),
        MAX_TEXT_LEN,
        true
      ) || null;
    const existing = byCategory.get(slug);
    if (existing) {
      existing.count += 1;
      if (!existing.fallbackName && categoryName) {
        existing.fallbackName = categoryName;
      }
    } else {
      byCategory.set(slug, {
        count: 1,
        fallbackName: categoryName,
      });
    }
  });
  return Array.from(byCategory.entries())
    .map(([categorySlug, meta]) => ({
      categorySlug,
      count: meta.count,
      fallbackName: meta.fallbackName,
    }))
    .sort(
      (a, b) =>
        b.count - a.count || a.categorySlug.localeCompare(b.categorySlug)
    );
}

/**
 * Filters a reverse relation group's linked items by selected category tab.
 */
export function filterReverseGroupItemsByCategory(
  items: readonly ReverseItemRelation[],
  activeCategorySlug: string | null
): readonly ReverseItemRelation[] {
  const safeItems: ReverseItemRelation[] = [];
  forEachOwnArrayEntry(items, MAX_RELATIONS, (rel) => {
    if (!isPlainRecord(rel)) return;
    if (!isPlainRecord(readSafeOwnProp(rel, 'item'))) return;
    safeItems.push(rel as unknown as ReverseItemRelation);
  });
  if (typeof activeCategorySlug !== 'string' || !activeCategorySlug.trim()) {
    return safeItems;
  }
  const target = sanitizeReverseCategorySlug(activeCategorySlug);
  if (!target) return [];
  return safeItems.filter((rel) => {
    const item = readSafeOwnProp(rel, 'item');
    const slug = sanitizeReverseCategorySlug(
      readSafeOwnProp(item, 'category_slug')
    );
    return slug === target;
  });
}

/**
 * Formats linked source item pricing by category (`bank-savings` PCT ranges in
 * `%/năm` without `₫`, `credit-cards` annual fees with `Miễn phí` for 0, and
 * null for Real Estate / other categories to preserve existing card layout).
 */
export function formatReverseItemPriceLabel(
  item: Pick<
    RelatedItemSourceSummary,
    'category_slug' | 'min_price' | 'max_price'
  >,
  locale: string | undefined,
  labels: { readonly freeAnnualFee: string }
): ReverseFormattedPriceInfo | null {
  if (!isPlainRecord(item)) return null;
  const cat =
    sanitizeReverseCategorySlug(readSafeOwnProp(item, 'category_slug')) ?? '';
  const minPrice = parseSafeDecimalNumber(readSafeOwnProp(item, 'min_price'));
  const maxPrice = parseSafeDecimalNumber(readSafeOwnProp(item, 'max_price'));
  const freeAnnualFee = isPlainRecord(labels)
    ? sanitizeInlineText(readSafeOwnProp(labels, 'freeAnnualFee'), 64, true)
    : '';

  if (cat === 'bank-savings') {
    const rawMin =
      minPrice !== null && minPrice > 0
        ? sanitizeCurrencyPriceValue(minPrice, 'PCT')
        : 0;
    const rawMax =
      maxPrice !== null && maxPrice > 0
        ? sanitizeCurrencyPriceValue(maxPrice, 'PCT')
        : 0;
    if (rawMin > 0 && rawMax > rawMin) {
      const minPct = formatPercent(rawMin, locale);
      const maxPct = formatListingPrice(rawMax, 'PCT', locale, {
        categorySlug: 'bank-savings',
      });
      return {
        kind: 'interest_rate',
        formatted: `${minPct} - ${maxPct}`,
      };
    }
    const single = rawMin > 0 ? rawMin : rawMax;
    if (single <= 0) return null;
    return {
      kind: 'interest_rate',
      formatted: formatListingPrice(single, 'PCT', locale, {
        categorySlug: 'bank-savings',
      }),
    };
  }

  if (cat === 'credit-cards') {
    const hasValidMin = minPrice !== null && minPrice >= 0;
    const hasValidMax = maxPrice !== null && maxPrice >= 0;
    if (!hasValidMin && !hasValidMax) return null;

    const rawMin = hasValidMin ? minPrice : null;
    const rawMax = hasValidMax ? maxPrice : null;
    if (
      (rawMin === 0 || rawMin === null) &&
      (rawMax === null || rawMax === 0)
    ) {
      return { kind: 'annual_fee', formatted: freeAnnualFee };
    }

    const min =
      rawMin != null && rawMin > 0
        ? sanitizeCurrencyPriceValue(rawMin, 'VND')
        : 0;
    const max =
      rawMax != null && rawMax > 0
        ? sanitizeCurrencyPriceValue(rawMax, 'VND')
        : 0;
    if (rawMin === 0 && max > 0) {
      return {
        kind: 'annual_fee',
        formatted: `${freeAnnualFee} - ${formatListingPrice(max, 'VND', locale, { categorySlug: 'credit-cards' })}`,
      };
    }
    if (min > 0 && max > min) {
      const minStr = formatListingPrice(min, 'VND', locale, {
        categorySlug: 'credit-cards',
        includeUnitSuffix: false,
      });
      const maxStr = formatListingPrice(max, 'VND', locale, {
        categorySlug: 'credit-cards',
      });
      return {
        kind: 'annual_fee',
        formatted: `${minStr} - ${maxStr}`,
      };
    }
    const single = min > 0 ? min : max;
    if (single <= 0) return null;
    return {
      kind: 'annual_fee',
      formatted: formatListingPrice(single, 'VND', locale, {
        categorySlug: 'credit-cards',
      }),
    };
  }

  if (cat === 'vps-hosting' || cat === 'internet-telecom') {
    const min =
      minPrice !== null && minPrice > 0
        ? sanitizeCurrencyPriceValue(minPrice, 'VND')
        : 0;
    const max =
      maxPrice !== null && maxPrice > 0
        ? sanitizeCurrencyPriceValue(maxPrice, 'VND')
        : 0;
    if (min > 0 && max > min) {
      const minStr = formatListingPrice(min, 'VND', locale, {
        categorySlug: cat,
        includeUnitSuffix: false,
      });
      const maxStr = formatListingPrice(max, 'VND', locale, {
        categorySlug: cat,
      });
      return {
        kind: 'monthly_price',
        formatted: `${minStr} - ${maxStr}`,
      };
    }
    const single = min > 0 ? min : max;
    if (single <= 0) return null;
    return {
      kind: 'monthly_price',
      formatted: formatListingPrice(single, 'VND', locale, {
        categorySlug: cat,
      }),
    };
  }

  return null;
}

export function buildReverseSourceHref(
  rel: ReverseItemRelation,
  mode: ReverseRelatedItemsSectionProps['mode']
): string {
  const item = readSafeOwnProp(rel, 'item');
  const cleanSlug = sanitizeReverseSlug(readSafeOwnProp(item, 'slug'));
  if (!cleanSlug) return '/';
  const fallbackCat =
    mode === 'hosting_provider'
      ? 'vps-hosting'
      : mode === 'telecom_provider'
        ? 'internet-telecom'
        : 'real-estate-projects';
  const cleanCat = sanitizeReverseCategorySlug(
    readSafeOwnProp(item, 'category_slug')
  );
  const cat =
    cleanCat && isCanonicalCategorySlug(cleanCat) ? cleanCat : fallbackCat;
  return `/${cat}/${encodeURIComponent(cleanSlug)}`;
}

function resolveReverseGroupLabel(
  relationType: RelationTypeCode,
  fallbackVi: string,
  fallbackEn: string,
  locale: string | undefined,
  t: ReturnType<typeof useTranslations<'productDetail'>>
): string {
  const msgKey = `relatedReverse_${relationType}` as const;
  if (t.has(msgKey as never)) {
    return t(msgKey as never);
  }
  const fallback = locale === 'vi' ? fallbackVi : fallbackEn;
  return sanitizeInlineText(fallback, MAX_TEXT_LEN, true) || relationType;
}

function resolveReverseCategoryTabLabel(
  categorySlug: string,
  fallbackName: string | null,
  tNav: ReturnType<typeof useTranslations<'rate.nav'>>
): string {
  if (
    isCanonicalCategorySlug(categorySlug) &&
    tNav.has(categorySlug as never)
  ) {
    return tNav(categorySlug as never);
  }
  return sanitizeInlineText(fallbackName, MAX_TEXT_LEN, true) || categorySlug;
}

function readBankDetailString(
  allMessages: unknown,
  key: string,
  fallback: string
): string {
  const bd = readSafeOwnProp(allMessages, 'bankDetail');
  const val = sanitizeInlineText(readSafeOwnProp(bd, key), MAX_TEXT_LEN, true);
  return val || fallback;
}

function readWindowSearchSafely(): string {
  if (typeof window === 'undefined') return '';
  try {
    return typeof window.location.search === 'string'
      ? window.location.search
      : '';
  } catch {
    return '';
  }
}

function syncReverseRelatedTabUrl(categorySlug: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    syncReverseRelatedTabHistory(window.location, window.history, categorySlug);
  } catch {
    // Ignore history API restrictions in sandboxed or private frames.
  }
}

function interpolateSingleParam(
  template: string,
  param: string,
  value: string
): string {
  return template.replaceAll(`{${param}}`, value);
}

/**
 * Reverse-relation Track Record KPI strip + clickable portfolio grid rendered on
 * organization detail pages (developers, contractors, property management, chains, banks).
 * Every score uses 5-star `<StarRating>` / `<ExpertStarRating>` (Rule 8).
 */
export default function ReverseRelatedItemsSection({
  reverse,
  reverseStats,
  entityName,
  locale,
  excludeListRelationTypes = EMPTY_EXCLUDE_RELATION_TYPES,
  mode = 'default',
}: ReverseRelatedItemsSectionProps) {
  const t = useTranslations('productDetail');
  const tNav = useTranslations('rate.nav');
  const allMessages = useMessages();
  const [activeCategoryByRelation, setActiveCategoryByRelation] = useState<
    Partial<Record<RelationTypeCode, string | null>>
  >({});

  const bankHeadingTpl = readBankDetailString(
    allMessages,
    'relatedTrackRecordBankHeading',
    locale === 'vi'
      ? 'Tổng quan hệ sinh thái sản phẩm của {name}'
      : locale === 'cs'
        ? 'Přehled finančních produktů banky {name}'
        : 'Financial product track record for {name}'
  );
  const bankProductCountLabel = readBankDetailString(
    allMessages,
    'relatedKpiBankProductCountLabel',
    locale === 'vi'
      ? 'Sản phẩm phát hành'
      : locale === 'cs'
        ? 'Vydané produkty'
        : 'Issued products'
  );
  const allCategoriesLabel = readBankDetailString(
    allMessages,
    'relatedAllCategories',
    locale === 'vi' ? 'Tất cả' : locale === 'cs' ? 'Vše' : 'All'
  );
  const annualFeeFreeLabel = readBankDetailString(
    allMessages,
    'relatedAnnualFeeFree',
    locale === 'vi' ? 'Miễn phí' : locale === 'cs' ? 'Zdarma' : 'Free'
  );
  const annualFeeTpl = readBankDetailString(
    allMessages,
    'relatedAnnualFeeLabel',
    locale === 'vi'
      ? 'Phí thường niên: {fee}'
      : locale === 'cs'
        ? 'Roční poplatek: {fee}'
        : 'Annual fee: {fee}'
  );
  const interestRateTpl = readBankDetailString(
    allMessages,
    'relatedInterestRateLabel',
    locale === 'vi'
      ? 'Lãi suất: {rate}'
      : locale === 'cs'
        ? 'Úroková sazba: {rate}'
        : 'Interest rate: {rate}'
  );
  const monthlyPriceTpl = readBankDetailString(
    allMessages,
    'relatedMonthlyPriceLabel',
    locale === 'vi'
      ? 'Giá cước: {price}'
      : locale === 'cs'
        ? 'Cena: {price}'
        : 'Price: {price}'
  );
  const hostingHeadingTpl = readBankDetailString(
    allMessages,
    'relatedTrackRecordHostingHeading',
    locale === 'vi'
      ? 'Tổng quan dịch vụ hosting & cloud của {name}'
      : locale === 'cs'
        ? 'Přehled hostingových a cloudových tarifů {name}'
        : 'Hosting & cloud plans for {name}'
  );
  const telecomHeadingTpl = readBankDetailString(
    allMessages,
    'relatedTrackRecordTelecomHeading',
    locale === 'vi'
      ? 'Tổng quan gói cước viễn thông của {name}'
      : locale === 'cs'
        ? 'Přehled telekomunikačních tarifů {name}'
        : 'Telecom & internet plans for {name}'
  );
  const servicePlanCountLabel = readBankDetailString(
    allMessages,
    'relatedKpiServicePlanCountLabel',
    locale === 'vi'
      ? 'Gói dịch vụ cung cấp'
      : locale === 'cs'
        ? 'Poskytované služby'
        : 'Services provided'
  );

  const safeEntityName = sanitizeInlineText(entityName, MAX_TEXT_LEN, true);
  const validReverse = sanitizeReverseRelations(reverse);
  const validStats = sanitizeReverseStats(reverseStats);
  const excludedSet = new Set<RelationTypeCode>();
  forEachOwnArrayEntry(
    excludeListRelationTypes,
    MAX_EXCLUDED_TYPES,
    (entry) => {
      const code = sanitizeRelationTypeCode(entry);
      if (code) excludedSet.add(code);
    }
  );
  const kpiReverse =
    mode === 'bank'
      ? validReverse.filter((rel) => !excludedSet.has(rel.relation_type))
      : validReverse;
  const kpiStats =
    mode === 'bank'
      ? validStats.filter((s) => !excludedSet.has(s.relation_type))
      : validStats;
  const hasPositiveStats = kpiStats.some((s) => s.item_count > 0);

  const grouped = new Map<RelationTypeCode, ReverseItemRelation[]>();
  for (const rel of validReverse) {
    const list = grouped.get(rel.relation_type);
    if (list) list.push(rel);
    else grouped.set(rel.relation_type, [rel]);
  }

  const visibleGroups = Array.from(grouped.entries()).filter(
    ([relationType]) => !excludedSet.has(relationType)
  );

  // Sync ?tab=<category> after mount so SSR HTML stays on default 'all' (ISR-safe, zero hydration mismatch).
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      (kpiReverse.length === 0 && !hasPositiveStats)
    ) {
      setActiveCategoryByRelation({});
      return;
    }

    const groupsWithTabs: Array<{
      relationType: RelationTypeCode;
      tabs: ReverseCategoryTab[];
    }> = [];
    for (const [relationType, items] of visibleGroups) {
      const tabs = extractReverseGroupCategoryTabs(items);
      if (tabs.length >= 2) {
        groupsWithTabs.push({ relationType, tabs });
      }
    }

    const availableSlugs = groupsWithTabs.flatMap((group) =>
      group.tabs.map((tab) => tab.categorySlug)
    );
    const search = readWindowSearchSafely();
    const parsedTab = parseReverseRelatedTabParam(search, availableSlugs);

    if (parsedTab) {
      const nextState: Partial<Record<RelationTypeCode, string | null>> = {};
      for (const { relationType, tabs } of groupsWithTabs) {
        if (tabs.some((tab) => tab.categorySlug === parsedTab)) {
          nextState[relationType] = parsedTab;
        }
      }
      setActiveCategoryByRelation(nextState);
    } else {
      setActiveCategoryByRelation({});
    }

    if (
      (groupsWithTabs.length > 0 || mode === 'bank') &&
      (hasReverseRelatedTabParam(search) || parsedTab !== null)
    ) {
      syncReverseRelatedTabUrl(parsedTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityName, reverse, reverseStats, excludeListRelationTypes, mode]);

  if (kpiReverse.length === 0 && !hasPositiveStats) return null;

  // Deduplicate portfolio-wide KPIs by unique source item ID across all
  // relation types so an organization holding multiple roles on the same
  // project (e.g. developed_by + managed_by) never double-counts that project
  // or its reviews (#2082). For mode === 'bank', exclude part_of_chain
  // branches from KPIs because branches live in ChainBranchesSection (#2276).
  const uniqueItemsById = new Map<string, ReverseItemRelation['item']>();
  for (const rel of kpiReverse) {
    if (!uniqueItemsById.has(rel.item.id)) {
      uniqueItemsById.set(rel.item.id, rel.item);
    }
  }
  const uniqueItems = Array.from(uniqueItemsById.values());

  const kpiRelationCount = new Set(kpiReverse.map((rel) => rel.relation_type))
    .size;
  const singleRoleStat =
    kpiStats.length === 1 && (kpiRelationCount === 1 || kpiReverse.length === 0)
      ? kpiStats[0]
      : undefined;

  const totalLinkedItems = normalizeZero(
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.item_count
      : uniqueItems.length
  );

  const uniqueReviewSum = uniqueItems.reduce(
    (sum, item) => sum + sanitizeNonNegativeInt(item.authentic_review_count),
    0
  );
  const totalAuthenticReviews = normalizeZero(
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.total_authentic_reviews
      : uniqueReviewSum
  );

  const rawAvgExpert =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.avg_expert_rating
      : averagePositive(uniqueItems.map((item) => item.expert_rating));
  const avgExpertScore10 = resolveCompareExpertRating10({
    expert_rating: rawAvgExpert,
  });
  const expertScoredUniqueItems = uniqueItems.filter(
    (item) =>
      resolveCompareExpertRating10({ expert_rating: item.expert_rating }) !=
      null
  );
  const allUniqueExpertItemsAutomated =
    expertScoredUniqueItems.length > 0 &&
    expertScoredUniqueItems.every(
      (item) => item.expert_score_origin === 'automated_benchmark'
    );
  const isAutomatedPortfolio =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.expert_score_origin === 'automated_benchmark' ||
        (singleRoleStat.expert_score_origin == null &&
          allUniqueExpertItemsAutomated)
      : allUniqueExpertItemsAutomated;

  const rawAvgUser =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.avg_user_rating
      : averagePositive(
          uniqueItems.map(
            (item) => item.rating_score ?? item.user_rating_weighted
          )
        );
  const avgUserStars =
    rawAvgUser != null ? normalizeCompareFiveStarRating(rawAvgUser) : 0;

  const headingText =
    mode === 'chain'
      ? t('relatedTrackRecordChainHeading', { name: safeEntityName })
      : mode === 'bank'
        ? interpolateSingleParam(bankHeadingTpl, 'name', safeEntityName)
        : mode === 'hosting_provider'
          ? interpolateSingleParam(hostingHeadingTpl, 'name', safeEntityName)
          : mode === 'telecom_provider'
            ? interpolateSingleParam(telecomHeadingTpl, 'name', safeEntityName)
            : t('relatedTrackRecordHeading', { name: safeEntityName });

  const countLabelText =
    mode === 'chain'
      ? t('relatedKpiBranchCountLabel')
      : mode === 'bank'
        ? bankProductCountLabel
        : mode === 'hosting_provider' || mode === 'telecom_provider'
          ? servicePlanCountLabel
          : t('relatedKpiCountLabel');

  const selectCategory = (
    relationType: RelationTypeCode,
    categorySlug: string | null
  ) => {
    const cleanRelationType = sanitizeRelationTypeCode(relationType);
    if (!cleanRelationType) return;
    const cleanSlug =
      categorySlug === null ? null : sanitizeReverseCategorySlug(categorySlug);
    setActiveCategoryByRelation((prev) => ({
      ...prev,
      [cleanRelationType]: cleanSlug,
    }));
    syncReverseRelatedTabUrl(cleanSlug);
  };

  return (
    <section
      id="related-portfolio-section"
      className="mb-[24px] py-[0px]!"
      data-testid="reverse-related-items-section"
      aria-labelledby="related-portfolio-heading"
    >
      <Card>
        <CardContent className="p-[20px] sm:p-[24px]">
          <div className="mb-[16px] flex flex-col justify-between gap-[8px] md:flex-row md:items-center">
            <div>
              <span className="rate-eyebrow mb-[6px]">
                {t('relatedTrackRecordEyebrow')}
              </span>
              <h2
                id="related-portfolio-heading"
                className="mb-[0px]! text-[1.25rem]! leading-[1.3]! font-bold! text-fg-primary!"
              >
                {headingText}
              </h2>
            </div>
          </div>

          {/* Track Record KPI strip */}
          <div
            className={
              visibleGroups.length > 0
                ? 'mb-[20px] grid grid-cols-2 gap-[12px] md:grid-cols-4'
                : 'grid grid-cols-2 gap-[12px] md:grid-cols-4'
            }
          >
            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <div className="mb-[4px] flex items-center gap-[6px] text-[13px] text-fg-secondary">
                <RouteUiIcon
                  name="buildings"
                  className="shrink-0"
                  aria-hidden="true"
                />
                <span>{countLabelText}</span>
              </div>
              <div className="rate-tabular text-[1.375rem] leading-[1.2] font-bold text-fg-primary">
                {formatNumber(totalLinkedItems, locale)}
              </div>
            </div>

            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <div className="mb-[4px] text-[13px] text-fg-secondary">
                {t('relatedKpiAvgUserLabel')}
              </div>
              {avgUserStars > 0 ? (
                <StarRating value={avgUserStars} size="sm" />
              ) : (
                <span className="font-semibold text-fg-secondary">-</span>
              )}
            </div>

            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <div className="mb-[4px] text-[13px] text-fg-secondary">
                {isAutomatedPortfolio
                  ? t('relatedKpiAvgAutomatedBenchmarkLabel')
                  : t('relatedKpiAvgExpertLabel')}
              </div>
              {avgExpertScore10 != null ? (
                !isAutomatedPortfolio ? (
                  <ExpertStarRating score10={avgExpertScore10} size="sm" />
                ) : (
                  <ExpertStarRating
                    score10={avgExpertScore10}
                    size="sm"
                    isAutomatedBenchmark
                  />
                )
              ) : (
                <span className="font-semibold text-fg-secondary">-</span>
              )}
            </div>

            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <div className="mb-[4px] flex items-center gap-[6px] text-[13px] text-fg-secondary">
                <RouteUiIcon
                  name="chatSquareText"
                  className="shrink-0"
                  aria-hidden="true"
                />
                <span>{t('relatedKpiReviewsLabel')}</span>
              </div>
              <div className="rate-tabular text-[1.375rem] leading-[1.2] font-bold text-fg-primary">
                {formatNumber(totalAuthenticReviews, locale)}
              </div>
            </div>
          </div>

          {/* Linked source items grouped by relation type */}
          {visibleGroups.map(([relationType, items]) => {
            const first = items[0]!;
            const groupTitle = resolveReverseGroupLabel(
              relationType,
              first.reverse_label_vi,
              first.reverse_label_en,
              locale,
              t
            );
            const categoryTabs = extractReverseGroupCategoryTabs(items);
            const showCategoryTabs = categoryTabs.length >= 2;
            const requestedTab = activeCategoryByRelation[relationType] ?? null;
            const activeCategory =
              showCategoryTabs &&
              requestedTab &&
              categoryTabs.some((tab) => tab.categorySlug === requestedTab)
                ? requestedTab
                : null;
            const visibleItems = showCategoryTabs
              ? filterReverseGroupItemsByCategory(items, activeCategory)
              : items;

            return (
              <div key={relationType} className="mb-[16px] last:mb-[0px]">
                <h3 className="mb-[8px]! text-[15px]! leading-[1.4]! font-semibold! text-fg-secondary!">
                  {groupTitle} ({formatNumber(items.length, locale)})
                </h3>

                {showCategoryTabs && (
                  <div
                    role="group"
                    aria-label={groupTitle}
                    className="mb-[14px] flex flex-wrap gap-[8px]"
                    data-testid={`reverse-relation-tabs-${relationType}`}
                  >
                    <Button
                      type="button"
                      size="sm"
                      wrap
                      className="min-h-11 sm:min-h-9"
                      aria-pressed={activeCategory === null}
                      variant={activeCategory === null ? 'primary' : 'outline'}
                      data-testid={`reverse-relation-tab-${relationType}-all`}
                      onClick={() => selectCategory(relationType, null)}
                    >
                      {allCategoriesLabel} ({formatNumber(items.length, locale)}
                      )
                    </Button>
                    {categoryTabs.map((tab) => {
                      const selected = activeCategory === tab.categorySlug;
                      const tabLabel = resolveReverseCategoryTabLabel(
                        tab.categorySlug,
                        tab.fallbackName,
                        tNav
                      );
                      return (
                        <Button
                          key={tab.categorySlug}
                          type="button"
                          size="sm"
                          wrap
                          className="min-h-11 sm:min-h-9"
                          aria-pressed={selected}
                          variant={selected ? 'primary' : 'outline'}
                          data-testid={`reverse-relation-tab-${relationType}-${tab.categorySlug}`}
                          onClick={() =>
                            selectCategory(
                              relationType,
                              selected ? null : tab.categorySlug
                            )
                          }
                        >
                          {tabLabel} ({formatNumber(tab.count, locale)})
                        </Button>
                      );
                    })}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-[12px] md:grid-cols-2">
                  {visibleItems.map((rel) => {
                    const userStars = normalizeCompareFiveStarRating(
                      rel.item.rating_score ?? rel.item.user_rating_weighted
                    );
                    const expertScore10 = resolveCompareExpertRating10({
                      expert_rating: rel.item.expert_rating,
                    });
                    const roleScope = [rel.role_label, rel.phase_or_scope]
                      .filter(Boolean)
                      .join(' - ');
                    const priceInfo = formatReverseItemPriceLabel(
                      rel.item,
                      locale,
                      { freeAnnualFee: annualFeeFreeLabel }
                    );
                    const itemCatSlug =
                      typeof rel.item.category_slug === 'string'
                        ? rel.item.category_slug.trim().toLowerCase()
                        : '';
                    const categoryBadgeLabel =
                      showCategoryTabs && itemCatSlug
                        ? resolveReverseCategoryTabLabel(
                            itemCatSlug,
                            rel.item.category_name,
                            tNav
                          )
                        : null;

                    return (
                      <div key={rel.id}>
                        <IntentLink
                          href={buildReverseSourceHref(rel, mode)}
                          data-slot="link"
                          data-testid={`reverse-related-item-${rel.item.slug}`}
                          className="flex h-full flex-col justify-between rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-primary! no-underline! transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        >
                          <div>
                            <div className="mb-[4px] flex items-start justify-between gap-[8px]">
                              <span className="font-semibold text-fg-primary">
                                {rel.item.name}
                              </span>
                              <RouteUiIcon
                                name="arrowUpRight"
                                aria-hidden="true"
                                className="mt-[4px] shrink-0 text-[13px] text-fg-secondary"
                              />
                            </div>
                            {(categoryBadgeLabel || roleScope) && (
                              <div className="mb-[8px] flex flex-wrap gap-[4px]">
                                {categoryBadgeLabel && (
                                  <Badge variant="outline">
                                    {categoryBadgeLabel}
                                  </Badge>
                                )}
                                {roleScope && (
                                  <Badge variant="secondary">{roleScope}</Badge>
                                )}
                              </div>
                            )}
                          </div>

                          <div>
                            {priceInfo && (
                              <div
                                className="rate-tabular mb-[8px] text-[13px] font-semibold text-fg-primary"
                                data-testid={`reverse-related-price-${rel.item.slug}`}
                              >
                                {priceInfo.kind === 'interest_rate'
                                  ? interpolateSingleParam(
                                      interestRateTpl,
                                      'rate',
                                      priceInfo.formatted
                                    )
                                  : priceInfo.kind === 'monthly_price'
                                    ? interpolateSingleParam(
                                        monthlyPriceTpl,
                                        'price',
                                        priceInfo.formatted
                                      )
                                    : interpolateSingleParam(
                                        annualFeeTpl,
                                        'fee',
                                        priceInfo.formatted
                                      )}
                              </div>
                            )}
                            <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                              <StarRating
                                value={userStars > 0 ? userStars : null}
                                count={rel.item.authentic_review_count}
                                size="sm"
                              />
                              {expertScore10 != null && (
                                <ExpertStarRating
                                  score10={expertScore10}
                                  size="sm"
                                  isAutomatedBenchmark={
                                    rel.item.expert_score_origin ===
                                    'automated_benchmark'
                                  }
                                />
                              )}
                            </div>
                          </div>
                        </IntentLink>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>
    </section>
  );
}
