'use client';

import { useEffect, useState } from 'react';
import { useMessages, useTranslations } from 'next-intl';
import { BsArrowUpRight, BsBuildings, BsChatSquareText } from 'react-icons/bs';
import type {
  RelatedItemSourceSummary,
  RelationTypeCode,
  ReverseItemRelation,
  ReverseItemRelationStats,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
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
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';
import {
  hasReverseRelatedTabParam,
  parseReverseRelatedTabParam,
  syncReverseRelatedTabHistory,
} from '@/lib/reverse-related-url';

const EMPTY_EXCLUDE_RELATION_TYPES: readonly RelationTypeCode[] = [];

function averagePositive(values: readonly (number | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const val of values) {
    if (val != null && Number.isFinite(val) && val > 0) {
      sum += val;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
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
  for (const rel of items) {
    const rawSlug = rel.item.category_slug;
    const slug =
      typeof rawSlug === 'string' ? rawSlug.trim().toLowerCase() : '';
    if (!slug) continue;
    const existing = byCategory.get(slug);
    if (existing) {
      existing.count += 1;
      if (!existing.fallbackName && rel.item.category_name) {
        existing.fallbackName = rel.item.category_name;
      }
    } else {
      byCategory.set(slug, {
        count: 1,
        fallbackName: rel.item.category_name ?? null,
      });
    }
  }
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
  if (!activeCategorySlug) return items;
  const target = activeCategorySlug.trim().toLowerCase();
  if (!target) return items;
  return items.filter(
    (rel) =>
      typeof rel.item.category_slug === 'string' &&
      rel.item.category_slug.trim().toLowerCase() === target
  );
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
  const cat =
    typeof item.category_slug === 'string'
      ? item.category_slug.trim().toLowerCase()
      : '';
  if (cat === 'bank-savings') {
    const rawMin =
      typeof item.min_price === 'number' &&
      Number.isFinite(item.min_price) &&
      item.min_price > 0
        ? sanitizeCurrencyPriceValue(item.min_price, 'PCT')
        : 0;
    const rawMax =
      typeof item.max_price === 'number' &&
      Number.isFinite(item.max_price) &&
      item.max_price > 0
        ? sanitizeCurrencyPriceValue(item.max_price, 'PCT')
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
    const hasValidMin =
      typeof item.min_price === 'number' &&
      Number.isFinite(item.min_price) &&
      item.min_price >= 0;
    const hasValidMax =
      typeof item.max_price === 'number' &&
      Number.isFinite(item.max_price) &&
      item.max_price >= 0;
    if (!hasValidMin && !hasValidMax) return null;

    const rawMin = hasValidMin ? item.min_price! : null;
    const rawMax = hasValidMax ? item.max_price! : null;
    if (
      (rawMin === 0 || rawMin === null) &&
      (rawMax === null || rawMax === 0)
    ) {
      return { kind: 'annual_fee', formatted: labels.freeAnnualFee };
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
        formatted: `${labels.freeAnnualFee} - ${formatListingPrice(max, 'VND', locale, { categorySlug: 'credit-cards' })}`,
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
      typeof item.min_price === 'number' &&
      Number.isFinite(item.min_price) &&
      item.min_price > 0
        ? sanitizeCurrencyPriceValue(item.min_price, 'VND')
        : 0;
    const max =
      typeof item.max_price === 'number' &&
      Number.isFinite(item.max_price) &&
      item.max_price > 0
        ? sanitizeCurrencyPriceValue(item.max_price, 'VND')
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

function sourceHref(
  rel: ReverseItemRelation,
  mode: ReverseRelatedItemsSectionProps['mode']
): string {
  const fallbackCat =
    mode === 'hosting_provider'
      ? 'vps-hosting'
      : mode === 'telecom_provider'
        ? 'internet-telecom'
        : 'real-estate-projects';
  const cat =
    rel.item.category_slug && isCanonicalCategorySlug(rel.item.category_slug)
      ? rel.item.category_slug
      : fallbackCat;
  return `/${cat}/${encodeURIComponent(rel.item.slug)}`;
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
  return locale === 'vi' ? fallbackVi : fallbackEn;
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
  return fallbackName || categorySlug;
}

function readBankDetailString(
  allMessages: unknown,
  key: string,
  fallback: string
): string {
  if (allMessages && typeof allMessages === 'object') {
    const bd = (allMessages as Record<string, unknown>).bankDetail;
    if (bd && typeof bd === 'object') {
      const val = (bd as Record<string, unknown>)[key];
      if (typeof val === 'string' && val) return val;
    }
  }
  return fallback;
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

  const validReverse = Array.isArray(reverse) ? reverse : [];
  const validStats = Array.isArray(reverseStats) ? reverseStats : [];
  const excludedSet = new Set<RelationTypeCode>(excludeListRelationTypes);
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
    const parsedTab = parseReverseRelatedTabParam(
      window.location.search,
      availableSlugs
    );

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
      (hasReverseRelatedTabParam(window.location.search) || parsedTab !== null)
    ) {
      syncReverseRelatedTabHistory(window.location, window.history, parsedTab);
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

  const totalLinkedItems =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.item_count
      : uniqueItems.length;

  const uniqueReviewSum = uniqueItems.reduce(
    (sum, item) => sum + (item.authentic_review_count || 0),
    0
  );
  const totalAuthenticReviews =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.total_authentic_reviews
      : uniqueReviewSum;

  const rawAvgExpert =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.avg_expert_rating
      : averagePositive(uniqueItems.map((item) => item.expert_rating));
  const avgExpertScore10 = resolveCompareExpertRating10({
    expert_rating: rawAvgExpert,
  });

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
      ? t('relatedTrackRecordChainHeading', { name: entityName })
      : mode === 'bank'
        ? interpolateSingleParam(bankHeadingTpl, 'name', entityName)
        : mode === 'hosting_provider'
          ? interpolateSingleParam(hostingHeadingTpl, 'name', entityName)
          : mode === 'telecom_provider'
            ? interpolateSingleParam(telecomHeadingTpl, 'name', entityName)
            : t('relatedTrackRecordHeading', { name: entityName });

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
    setActiveCategoryByRelation((prev) => ({
      ...prev,
      [relationType]: categorySlug,
    }));
    if (typeof window !== 'undefined') {
      syncReverseRelatedTabHistory(
        window.location,
        window.history,
        categorySlug
      );
    }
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
                <BsBuildings className="shrink-0" aria-hidden="true" />
                <span>{countLabelText}</span>
              </div>
              <div className="rate-tabular text-[1.375rem] leading-[1.2] font-bold text-fg-primary">
                {formatNumber(totalLinkedItems, locale)}
              </div>
            </div>

            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <div className="mb-[4px] text-[13px] text-fg-secondary">
                {t('relatedKpiAvgExpertLabel')}
              </div>
              {avgExpertScore10 != null ? (
                <ExpertStarRating score10={avgExpertScore10} size="sm" />
              ) : (
                <span className="font-semibold text-fg-secondary">-</span>
              )}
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
              <div className="mb-[4px] flex items-center gap-[6px] text-[13px] text-fg-secondary">
                <BsChatSquareText className="shrink-0" aria-hidden="true" />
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
                          href={sourceHref(rel, mode)}
                          data-slot="link"
                          data-testid={`reverse-related-item-${rel.item.slug}`}
                          className="flex h-full flex-col justify-between rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-primary! no-underline! transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        >
                          <div>
                            <div className="mb-[4px] flex items-start justify-between gap-[8px]">
                              <span className="font-semibold text-fg-primary">
                                {rel.item.name}
                              </span>
                              <BsArrowUpRight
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
