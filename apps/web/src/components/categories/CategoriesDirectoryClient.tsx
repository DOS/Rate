'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  BsArrowRight,
  BsBank,
  BsBook,
  BsBuilding,
  BsCamera,
  BsCreditCard,
  BsCupHot,
  BsDisplay,
  BsEarbuds,
  BsGrid,
  BsHddNetwork,
  BsHeartPulse,
  BsHospital,
  BsHouseDoor,
  BsLaptop,
  BsPhone,
  BsSearch,
  BsShop,
  BsSmartwatch,
  BsSnow,
  BsTablet,
  BsTv,
  BsWifi,
  BsWind,
  BsX,
} from 'react-icons/bs';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  normalizeCategorySearchText,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import { formatRatingCount } from '@/lib/rating-display';

export interface CategoryDirectoryItem {
  readonly slug: CanonicalCategorySlug;
  readonly href: string;
  readonly name: string;
  readonly description: string | null;
  readonly productCount: number;
  readonly itemCountLabel: string;
  readonly macroGroup: LeaderboardMacroGroupId;
}

export interface CategoryMacroGroupMeta {
  readonly id: LeaderboardMacroGroupId;
  readonly label: string;
}

export interface CategoriesDirectoryCopy {
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly clearSearchAria: string;
  readonly filterAll: string;
  readonly filterGroupAria: string;
  readonly groupCountOneTemplate: string;
  readonly groupCountFewTemplate: string;
  readonly groupCountTemplate: string;
  readonly emptyTitle: string;
  readonly emptyDesc: string;
  readonly resetFilters: string;
  readonly exploreCategory: string;
  readonly showingSummaryTemplate: string;
}

function renderCategoryIcon(slug: CanonicalCategorySlug) {
  switch (slug) {
    case 'smartphones':
      return <BsPhone aria-hidden="true" />;
    case 'laptops':
      return <BsLaptop aria-hidden="true" />;
    case 'tablets':
      return <BsTablet aria-hidden="true" />;
    case 'smartwatches':
      return <BsSmartwatch aria-hidden="true" />;
    case 'earbuds':
      return <BsEarbuds aria-hidden="true" />;
    case 'monitors':
      return <BsDisplay aria-hidden="true" />;
    case 'cameras':
      return <BsCamera aria-hidden="true" />;
    case 'tvs':
      return <BsTv aria-hidden="true" />;
    case 'air-conditioners':
    case 'refrigerators':
      return <BsSnow aria-hidden="true" />;
    case 'air-purifiers':
    case 'washing-machines':
      return <BsWind aria-hidden="true" />;
    case 'restaurants':
    case 'cafes':
      return <BsCupHot aria-hidden="true" />;
    case 'hotels':
    case 'homestays':
      return <BsHouseDoor aria-hidden="true" />;
    case 'banks':
    case 'bank-branches':
    case 'bank-savings':
      return <BsBank aria-hidden="true" />;
    case 'credit-cards':
      return <BsCreditCard aria-hidden="true" />;
    case 'internet-telecom':
    case 'telecom-providers':
      return <BsWifi aria-hidden="true" />;
    case 'vps-hosting':
    case 'hosting-providers':
      return <BsHddNetwork aria-hidden="true" />;
    case 'hospitals-clinics':
    case 'dental-clinics':
      return <BsHospital aria-hidden="true" />;
    case 'gyms-fitness':
    case 'spas-aesthetics':
    case 'supplements':
    case 'cosmetics':
    case 'mother-baby':
      return <BsHeartPulse aria-hidden="true" />;
    case 'english-centers':
    case 'schools':
      return <BsBook aria-hidden="true" />;
    case 'real-estate-projects':
    case 'real-estate-developers':
    case 'real-estate-contractors':
    case 'property-management':
      return <BsBuilding aria-hidden="true" />;
    case 'chains':
      return <BsShop aria-hidden="true" />;
    default:
      return <BsGrid aria-hidden="true" />;
  }
}

function renderGroupIcon(groupId: LeaderboardMacroGroupId) {
  switch (groupId) {
    case 'tech':
      return <BsLaptop aria-hidden="true" />;
    case 'appliances':
      return <BsTv aria-hidden="true" />;
    case 'foodStays':
      return <BsCupHot aria-hidden="true" />;
    case 'financeTelecom':
      return <BsBank aria-hidden="true" />;
    case 'healthEducation':
      return <BsHospital aria-hidden="true" />;
    case 'realEstateLifestyle':
      return <BsBuilding aria-hidden="true" />;
  }
}

function formatTemplate(
  template: string,
  values: Readonly<Record<string, string>>
): string {
  let result = template;
  for (const [key, val] of Object.entries(values)) {
    result = result.replace(`{${key}}`, val);
  }
  return result;
}

function formatGroupCount(
  count: number,
  locale: string,
  copy: CategoriesDirectoryCopy
): string {
  const formatted = formatRatingCount(count, locale);
  if (count === 1) {
    return formatTemplate(copy.groupCountOneTemplate, { count: formatted });
  }
  if (locale === 'cs' && count >= 2 && count <= 4) {
    return formatTemplate(copy.groupCountFewTemplate, { count: formatted });
  }
  return formatTemplate(copy.groupCountTemplate, { count: formatted });
}

const VALID_MACRO_GROUPS = new Set<string>(LEADERBOARD_MACRO_GROUP_ORDER);

/**
 * Syncs `?group=<macroGroup>` reactively on soft navigations and browser
 * back/forward while keeping `/categories` 100% ISR-cached (wrapped in
 * `<Suspense fallback={null}>`, matching LeaderboardExplorer).
 */
function GroupQuerySync({
  onGroupParamChange,
}: {
  readonly onGroupParamChange: (param: string | null) => void;
}) {
  const searchParams = useSearchParams();
  const groupParam = searchParams.get('group');
  useEffect(() => {
    onGroupParamChange(groupParam);
  }, [groupParam, onGroupParamChange]);
  return null;
}

export default function CategoriesDirectoryClient({
  categories,
  groups,
  locale,
  copy,
}: {
  readonly categories: readonly CategoryDirectoryItem[];
  readonly groups: readonly CategoryMacroGroupMeta[];
  readonly locale: string;
  readonly copy: CategoriesDirectoryCopy;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<
    LeaderboardMacroGroupId | 'all'
  >('all');
  const searchInputRef = useRef<HTMLInputElement>(null);

  const updateGroupUrlParam = (nextGroup: LeaderboardMacroGroupId | 'all') => {
    try {
      const params = new URLSearchParams(
        typeof window !== 'undefined' ? window.location.search : ''
      );
      if (nextGroup === 'all') {
        params.delete('group');
      } else {
        params.set('group', nextGroup);
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    } catch {
      // Ignore navigation errors in restricted environments.
    }
  };

  const groupLabelMap = useMemo(() => {
    const map = new Map<LeaderboardMacroGroupId, string>();
    for (const g of groups) {
      map.set(g.id, g.label);
    }
    return map;
  }, [groups]);

  const groupCounts = useMemo(() => {
    const counts = new Map<LeaderboardMacroGroupId, number>();
    for (const g of LEADERBOARD_MACRO_GROUP_ORDER) counts.set(g, 0);
    for (const cat of categories) {
      counts.set(cat.macroGroup, (counts.get(cat.macroGroup) ?? 0) + 1);
    }
    return counts;
  }, [categories]);

  const handleGroupParamChange = useCallback(
    (param: string | null) => {
      if (
        param &&
        VALID_MACRO_GROUPS.has(param) &&
        (groupCounts.get(param as LeaderboardMacroGroupId) ?? 0) > 0
      ) {
        setActiveGroup(param as LeaderboardMacroGroupId);
      } else {
        setActiveGroup('all');
      }
    },
    [groupCounts]
  );

  const selectGroup = (nextGroup: LeaderboardMacroGroupId | 'all') => {
    setActiveGroup(nextGroup);
    updateGroupUrlParam(nextGroup);
  };

  const normalizedQuery = normalizeCategorySearchText(query);

  const filteredCategories = useMemo(() => {
    return categories.filter((cat) => {
      if (activeGroup !== 'all' && cat.macroGroup !== activeGroup) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = normalizeCategorySearchText(
        `${cat.name} ${cat.slug.replace(/-/g, ' ')} ${groupLabelMap.get(cat.macroGroup) ?? ''} ${cat.description ?? ''}`
      );
      return haystack.includes(normalizedQuery);
    });
  }, [categories, activeGroup, normalizedQuery, groupLabelMap]);

  const groupedSections = useMemo(() => {
    const bucket = new Map<LeaderboardMacroGroupId, CategoryDirectoryItem[]>();
    for (const cat of filteredCategories) {
      const list = bucket.get(cat.macroGroup);
      if (list) list.push(cat);
      else bucket.set(cat.macroGroup, [cat]);
    }
    return groups
      .map((g) => ({
        id: g.id,
        label: g.label,
        items: bucket.get(g.id) ?? [],
      }))
      .filter((section) => section.items.length > 0);
  }, [filteredCategories, groups]);

  const resetFilters = () => {
    setQuery('');
    setActiveGroup('all');
    updateGroupUrlParam('all');
  };

  return (
    <div className="mx-auto w-full max-w-[1320px] px-[12px] pt-[24px] sm:px-[16px]">
      <Suspense fallback={null}>
        <GroupQuerySync onGroupParamChange={handleGroupParamChange} />
      </Suspense>
      {/* Search + Macro Group Filter Bar */}
      <div className="rate-card mb-[24px] p-[16px]">
        <div className="flex flex-col gap-[12px] md:flex-row md:items-center md:justify-between">
          <div className="relative flex-1 md:max-w-[440px]">
            <label htmlFor="categories-search-input" className="sr-only">
              {copy.searchLabel}
            </label>
            <BsSearch
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-[12px] -translate-y-1/2 text-fg-muted"
            />
            <input
              ref={searchInputRef}
              id="categories-search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={copy.searchPlaceholder}
              autoComplete="off"
              className="w-full rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-[var(--rate-bg-surface)] py-[9px] pr-[36px] pl-[36px] text-[14px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] [&::-webkit-search-cancel-button]:hidden"
            />
            {query ? (
              <button
                type="button"
                aria-label={copy.clearSearchAria}
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
                className="absolute top-1/2 right-[8px] inline-flex h-[28px] w-[28px] -translate-y-1/2 items-center justify-center rounded-[6px] border-0 bg-transparent text-fg-muted hover:bg-[var(--rate-bg-elevated)] hover:text-fg-primary"
              >
                <BsX aria-hidden="true" className="text-[18px]" />
              </button>
            ) : null}
          </div>

          <div
            className="text-[13px] font-medium text-fg-muted"
            aria-live="polite"
          >
            {formatTemplate(copy.showingSummaryTemplate, {
              shown: formatRatingCount(filteredCategories.length, locale),
              total: formatRatingCount(categories.length, locale),
            })}
          </div>
        </div>

        <div
          role="group"
          aria-label={copy.filterGroupAria}
          className="mt-[12px] flex flex-wrap gap-[8px]"
        >
          <button
            type="button"
            aria-pressed={activeGroup === 'all'}
            onClick={() => selectGroup('all')}
            className={`inline-flex min-h-[34px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid px-[12px] py-[6px] text-[13px] font-semibold transition-colors ${
              activeGroup === 'all'
                ? 'border-[var(--rate-brand)] bg-[var(--rate-brand)] text-[var(--rate-brand-fg)]'
                : 'border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] text-fg-primary hover:border-[var(--rate-border-strong)]'
            }`}
          >
            <span>{copy.filterAll}</span>
            <span
              className={`rate-tabular font-mono text-[12px] ${
                activeGroup === 'all' ? '' : 'text-fg-secondary'
              }`}
            >
              {categories.length}
            </span>
          </button>

          {groups.map((group) => {
            const count = groupCounts.get(group.id) ?? 0;
            if (count === 0) return null;
            const isSelected = activeGroup === group.id;
            return (
              <button
                key={group.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => selectGroup(group.id)}
                className={`inline-flex min-h-[34px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid px-[12px] py-[6px] text-[13px] font-semibold transition-colors ${
                  isSelected
                    ? 'border-[var(--rate-brand)] bg-[var(--rate-brand)] text-[var(--rate-brand-fg)]'
                    : 'border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] text-fg-primary hover:border-[var(--rate-border-strong)]'
                }`}
              >
                {renderGroupIcon(group.id)}
                <span>{group.label}</span>
                <span
                  className={`rate-tabular font-mono text-[12px] ${
                    isSelected ? '' : 'text-fg-secondary'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Grouped Category Cards */}
      {groupedSections.length === 0 ? (
        <div
          data-testid="categories-empty-state"
          className="rate-card flex flex-col items-center justify-center px-[24px] py-[48px] text-center"
        >
          <h2 className="mt-[0px]! mb-[8px]! text-[18px]! font-bold! text-fg-primary">
            {copy.emptyTitle}
          </h2>
          <p className="mb-[16px]! max-w-[440px] text-[14px] text-fg-secondary!">
            {copy.emptyDesc}
          </p>
          <Button variant="primary" size="sm" onClick={resetFilters}>
            {copy.resetFilters}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-[28px]">
          {groupedSections.map((section) => (
            <section
              key={section.id}
              data-testid={`categories-group-${section.id}`}
              aria-labelledby={`cat-group-heading-${section.id}`}
              className="p-[0px]!"
            >
              <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
                <h2
                  id={`cat-group-heading-${section.id}`}
                  className="m-[0px]! inline-flex items-center gap-[8px] text-[18px]! font-bold! text-fg-primary"
                >
                  <span className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] bg-brand-bg text-crimson">
                    {renderGroupIcon(section.id)}
                  </span>
                  <span>{section.label}</span>
                </h2>
                <span className="rate-tabular rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-surface)] px-[10px] py-[3px] font-mono text-[12px] font-semibold text-fg-secondary">
                  {formatGroupCount(section.items.length, locale, copy)}
                </span>
              </div>

              <div className="rate-category-grid">
                {section.items.map((cat) => (
                  <IntentLink
                    key={cat.slug}
                    href={cat.href}
                    data-slot="link"
                    data-category-slug={cat.slug}
                    className="rate-card rate-card-interactive rate-category-card"
                  >
                    <div className="rate-category-card-top">
                      <div className="rate-category-card-head">
                        <span
                          className="rate-category-card-icon"
                          aria-hidden="true"
                        >
                          {renderCategoryIcon(cat.slug)}
                        </span>
                        <h3 className="rate-category-card-title">{cat.name}</h3>
                      </div>
                      <span
                        className={`rate-category-card-count${
                          cat.productCount > 0 ? '' : ' is-empty'
                        }`}
                      >
                        {cat.itemCountLabel}
                      </span>
                    </div>
                    {cat.description ? (
                      <p className="rate-category-card-desc">
                        {cat.description}
                      </p>
                    ) : null}
                    <span className="rate-category-card-cta">
                      {copy.exploreCategory}
                      <BsArrowRight aria-hidden="true" />
                    </span>
                  </IntentLink>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
