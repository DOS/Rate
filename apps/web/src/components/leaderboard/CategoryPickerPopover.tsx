'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  formatCompactViewCount,
  getCategoryMacroGroup,
  normalizeCategorySearchText,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import { LeaderboardIcon, type LeaderboardIconName } from './LeaderboardIcon';
import styles from './CategoryPickerPopover.module.css';

export interface CategoryPickerOption {
  readonly slug: CanonicalCategorySlug;
  readonly iconName: LeaderboardIconName;
  readonly label: string;
  readonly count: number;
  readonly viewCount?: number;
}

export interface CategoryPickerPopoverCopy {
  readonly ariaLabel: string;
  readonly popoverRegionAria: string;
  readonly triggerLabel: string;
  readonly allHubLabel: string;
  readonly categoriesCountLabel: string;
  readonly searchPlaceholder: string;
  readonly closeAria: string;
  readonly mostViewedTitle: string;
  readonly allHubBtn: string;
  readonly emptySearch: string;
  readonly rankHint: string;
  readonly formatViewsShort: (viewsFormatted: string) => string;
  readonly groupLabels: Readonly<Record<LeaderboardMacroGroupId, string>>;
}

export interface CategoryPickerPopoverProps {
  readonly options: readonly CategoryPickerOption[];
  readonly hotCategories: readonly CategoryPickerOption[];
  readonly activeCategory: CanonicalCategorySlug | null;
  readonly showHubToggle: boolean;
  readonly locale?: string;
  readonly copy: CategoryPickerPopoverCopy;
  readonly onSelectCategory: (slug: CanonicalCategorySlug) => void;
  readonly onSelectHub: () => void;
  readonly onPrefetchCategory?: (slug: CanonicalCategorySlug) => void;
  readonly defaultOpen?: boolean;
}

export default function CategoryPickerPopover({
  options,
  hotCategories,
  activeCategory,
  showHubToggle,
  locale,
  copy,
  onSelectCategory,
  onSelectHub,
  onPrefetchCategory,
  defaultOpen = false,
}: CategoryPickerPopoverProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        !wrapRef.current.contains(event.target as Node | null)
      ) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus();
    } else {
      setQuery((prev) => (prev ? '' : prev));
    }
  }, [isOpen]);

  const activeOption = useMemo(
    () =>
      activeCategory
        ? (options.find((opt) => opt.slug === activeCategory) ?? null)
        : null,
    [options, activeCategory]
  );

  // Keep top 3 Most-Viewed categories visibly rendered inline (plus the active
  // category if it is outside the top 3) so switching top categories is 1-click
  // and aria-pressed="true"/"false" buttons are always visible even when the
  // 100+ category popover is closed.
  const inlineQuickOptions = useMemo(() => {
    const quick = hotCategories.slice(0, 3);
    if (
      activeOption &&
      !quick.some((item) => item.slug === activeOption.slug)
    ) {
      return [...quick, activeOption];
    }
    return quick;
  }, [hotCategories, activeOption]);

  const normalizedQuery =
    isOpen && query ? normalizeCategorySearchText(query) : '';

  const groupedOptions = useMemo(() => {
    if (!isOpen) return [];
    const groups = new Map<LeaderboardMacroGroupId, CategoryPickerOption[]>();
    for (const id of LEADERBOARD_MACRO_GROUP_ORDER) {
      groups.set(id, []);
    }
    for (const opt of options) {
      if (normalizedQuery) {
        const hay = normalizeCategorySearchText(`${opt.label} ${opt.slug}`);
        if (!hay.includes(normalizedQuery)) continue;
      }
      const groupId = getCategoryMacroGroup(opt.slug);
      groups.get(groupId)?.push(opt);
    }
    return LEADERBOARD_MACRO_GROUP_ORDER.map((id) => ({
      id,
      title: copy.groupLabels[id],
      items: groups.get(id) ?? [],
    })).filter((g) => g.items.length > 0);
  }, [isOpen, options, normalizedQuery, copy.groupLabels]);

  const handleChooseCategory = (slug: CanonicalCategorySlug) => {
    setIsOpen(false);
    setQuery('');
    onSelectCategory(slug);
  };

  const handleChooseHub = () => {
    setIsOpen(false);
    setQuery('');
    onSelectHub();
  };

  return (
    <div
      ref={wrapRef}
      className={styles.wrap}
      role="group"
      aria-label={copy.ariaLabel}
      data-testid="category-picker-group"
    >
      {showHubToggle && (
        <Button
          type="button"
          variant={activeCategory === null ? 'primary' : 'outline'}
          size="sm"
          aria-pressed={activeCategory === null}
          onClick={handleChooseHub}
          className="min-h-[44px] sm:min-h-9"
          data-testid="category-picker-inline-hub"
        >
          <LeaderboardIcon name="grid" aria-hidden="true" />
          <span>{copy.allHubLabel}</span>
        </Button>
      )}

      {inlineQuickOptions.map((item) => {
        const isSelected = item.slug === activeCategory;
        return (
          <Button
            key={item.slug}
            type="button"
            variant={isSelected ? 'primary' : 'outline'}
            size="sm"
            aria-pressed={isSelected}
            onClick={() => handleChooseCategory(item.slug)}
            onPointerEnter={() => onPrefetchCategory?.(item.slug)}
            onFocus={() => onPrefetchCategory?.(item.slug)}
            className="min-h-[44px] sm:min-h-9"
            data-testid={`category-quick-${item.slug}`}
          >
            <LeaderboardIcon name={item.iconName} aria-hidden="true" />
            <span>{item.label}</span>
          </Button>
        );
      })}

      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={isOpen}
        aria-controls={popoverId}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`${styles.trigger} min-h-[44px] sm:min-h-9`}
        data-testid="category-picker-trigger"
      >
        <span className={styles.triggerLabel}>{copy.triggerLabel}</span>
        <span className={`${styles.triggerCount} rate-tabular`}>
          {copy.categoriesCountLabel}
        </span>
        <LeaderboardIcon
          name="chevronDown"
          aria-hidden="true"
          className={styles.chevron}
        />
      </Button>

      <span className={styles.rankHint} data-testid="category-picker-rank-hint">
        <LeaderboardIcon name="fire" aria-hidden="true" />
        <span>{copy.rankHint}</span>
      </span>

      <div
        id={popoverId}
        className={
          isOpen ? `${styles.popover} ${styles.popoverOpen}` : styles.popover
        }
        role="region"
        aria-label={copy.popoverRegionAria}
        hidden={!isOpen}
        data-testid="category-picker-popover"
      >
        {isOpen ? (
          <>
            <div className={styles.popHead}>
              <div className={styles.searchWrap}>
                <LeaderboardIcon
                  name="search"
                  aria-hidden="true"
                  className={styles.searchIcon}
                />
                <Input
                  ref={searchInputRef}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={copy.searchPlaceholder}
                  aria-label={copy.searchPlaceholder}
                  className={`min-h-[44px] placeholder:text-fg-muted! sm:min-h-9 ${styles.searchInput}`}
                  data-testid="category-picker-search"
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={copy.closeAria}
                onClick={() => {
                  setIsOpen(false);
                  triggerRef.current?.focus();
                }}
                className="min-h-[44px] min-w-[44px] sm:min-h-9 sm:min-w-9"
                data-testid="category-picker-close"
              >
                <LeaderboardIcon name="x" aria-hidden="true" />
              </Button>
            </div>

            {!normalizedQuery &&
              (showHubToggle || hotCategories.length > 0) && (
                <div
                  className={styles.topStrip}
                  data-testid="category-picker-hot"
                >
                  <div className={styles.topStripHead}>
                    <span className={styles.topStripTitle}>
                      <LeaderboardIcon name="fire" aria-hidden="true" />
                      <span>{copy.mostViewedTitle}</span>
                    </span>
                    {showHubToggle && (
                      <Button
                        type="button"
                        variant={
                          activeCategory === null ? 'primary' : 'outline'
                        }
                        size="sm"
                        className="min-h-[44px] sm:min-h-9"
                        aria-current={
                          activeCategory === null ? 'true' : undefined
                        }
                        onClick={handleChooseHub}
                        data-testid="category-picker-hub-btn"
                      >
                        <LeaderboardIcon name="grid" aria-hidden="true" />
                        <span>{copy.allHubBtn}</span>
                      </Button>
                    )}
                  </div>

                  {hotCategories.length > 0 && (
                    <div className={styles.hotList}>
                      {hotCategories.slice(0, 4).map((hot, idx) => {
                        const isSelected = hot.slug === activeCategory;
                        return (
                          <Button
                            key={hot.slug}
                            type="button"
                            variant={isSelected ? 'primary' : 'outline'}
                            size="sm"
                            onClick={() => handleChooseCategory(hot.slug)}
                            onPointerEnter={() =>
                              onPrefetchCategory?.(hot.slug)
                            }
                            onFocus={() => onPrefetchCategory?.(hot.slug)}
                            className={styles.hotBtn}
                            data-testid={`category-picker-hot-${hot.slug}`}
                          >
                            <span className="rate-tabular">#{idx + 1}</span>
                            <LeaderboardIcon
                              name={hot.iconName}
                              aria-hidden="true"
                            />
                            <span>{hot.label}</span>
                            {hot.viewCount && hot.viewCount > 0 ? (
                              <span
                                className={`${styles.hotViews} rate-tabular`}
                              >
                                {copy.formatViewsShort(
                                  formatCompactViewCount(hot.viewCount, locale)
                                )}
                              </span>
                            ) : null}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

            {groupedOptions.length > 0 ? (
              <div
                className={styles.groupGrid}
                data-testid="category-picker-grid"
              >
                {groupedOptions.map((group) => (
                  <div key={group.id}>
                    <div className={styles.groupTitle}>{group.title}</div>
                    <div className={styles.groupList}>
                      {group.items.map((item) => {
                        const isSelected = item.slug === activeCategory;
                        return (
                          <Button
                            key={item.slug}
                            type="button"
                            variant={isSelected ? 'primary' : 'ghost'}
                            size="sm"
                            aria-current={isSelected ? 'true' : undefined}
                            onClick={() => handleChooseCategory(item.slug)}
                            onPointerEnter={() =>
                              onPrefetchCategory?.(item.slug)
                            }
                            onFocus={() => onPrefetchCategory?.(item.slug)}
                            className={styles.optionBtn}
                            data-testid={`category-picker-opt-${item.slug}`}
                          >
                            <span className={styles.optionLabel}>
                              <LeaderboardIcon
                                name={item.iconName}
                                aria-hidden="true"
                              />
                              <span className={styles.optionText}>
                                {item.label}
                              </span>
                            </span>
                            <span
                              className={`${styles.optionCount} rate-tabular`}
                            >
                              {item.count}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className={styles.empty} data-testid="category-picker-empty">
                {copy.emptySearch}
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
