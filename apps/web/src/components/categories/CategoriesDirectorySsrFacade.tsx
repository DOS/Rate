// Route-scoped CSS for /categories (loaded by both this SSR facade and the
// lazy CategoriesDirectoryClient chunk so initial paint matches interactive
// layout with 0.000 CLS; DOS/Rate#4099).
import '@/app/style/category-grid.css';
import {
  CategoryGroupIcon,
  CategoryIcon,
  CategorySpriteIcon,
} from '@/components/categories/CategoryIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import { MAX_CATEGORIES_QUERY_LENGTH } from '@/lib/categories-url';
import type { LeaderboardMacroGroupId } from '@/lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import { formatRatingCount } from '@/lib/rating-display';
import styles from './CategoriesDirectory.module.css';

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

export interface CategoriesDirectorySsrFacadeProps {
  readonly categories: readonly CategoryDirectoryItem[];
  readonly groups: readonly CategoryMacroGroupMeta[];
  readonly locale: string;
  readonly copy: CategoriesDirectoryCopy;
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
  return formatTemplate(copy.groupCountTemplate, { count: formatted });
}

/**
 * Pure Server Component SSR facade for `CategoriesDirectoryClient`
 * (DOS/Rate#4099).
 *
 * Mirrors the exact default DOM hierarchy, CSS classes, ARIA attributes,
 * sprite icons, and localized copy of `CategoriesDirectoryClient` so
 * canonical `/categories` loads ship 0 B of eager directory explorer JS
 * with 0.000 CLS across `vi`/`en`.
 */
export default function CategoriesDirectorySsrFacade({
  categories,
  groups,
  locale,
  copy,
}: CategoriesDirectorySsrFacadeProps) {
  const groupCounts = new Map<LeaderboardMacroGroupId, number>();
  const bucket = new Map<LeaderboardMacroGroupId, CategoryDirectoryItem[]>();
  for (const cat of categories) {
    groupCounts.set(cat.macroGroup, (groupCounts.get(cat.macroGroup) ?? 0) + 1);
    const list = bucket.get(cat.macroGroup);
    if (list) list.push(cat);
    else bucket.set(cat.macroGroup, [cat]);
  }

  const groupedSections = groups
    .map((g) => ({
      id: g.id,
      label: g.label,
      items: bucket.get(g.id) ?? [],
    }))
    .filter((section) => section.items.length > 0);

  return (
    <div
      className="mx-auto w-full max-w-[1320px] px-[12px] pt-[24px] sm:px-[16px]"
      data-categories-directory-facade="true"
    >
      {/* Search + Macro Group Filter Bar */}
      <div className="rate-card mb-[24px] p-[16px]">
        <div className="flex flex-col gap-[12px] md:flex-row md:items-center md:justify-between">
          <div className="relative flex-1 md:max-w-[440px]">
            <label htmlFor="categories-search-input" className="sr-only">
              {copy.searchLabel}
            </label>
            <CategorySpriteIcon
              name="search"
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-[12px] -translate-y-1/2 text-fg-muted"
            />
            <input
              id="categories-search-input"
              type="search"
              defaultValue=""
              maxLength={MAX_CATEGORIES_QUERY_LENGTH}
              placeholder={copy.searchPlaceholder}
              autoComplete="off"
              className="min-h-[44px] w-full rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-[var(--rate-bg-surface)] py-[9px] pr-[48px] pl-[36px] text-[14px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] sm:min-h-0 sm:pr-[36px] [&::-webkit-search-cancel-button]:hidden"
            />
          </div>

          <div
            className="text-[13px] font-medium text-fg-muted"
            aria-live="polite"
          >
            {formatTemplate(copy.showingSummaryTemplate, {
              shown: formatRatingCount(categories.length, locale),
              total: formatRatingCount(categories.length, locale),
            })}
          </div>
        </div>

        <div
          role="group"
          aria-label={copy.filterGroupAria}
          className="mt-[12px] flex flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
        >
          <button
            type="button"
            data-group-filter="all"
            aria-pressed={true}
            className="inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-brand)] bg-[var(--rate-brand)] px-[12px] py-[6px] text-[13px] font-semibold text-[var(--rate-brand-fg)] transition-colors focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]"
          >
            <span>{copy.filterAll}</span>
            <span className="rate-tabular font-mono text-[12px]">
              {categories.length}
            </span>
          </button>

          {groups.map((group) => {
            const count = groupCounts.get(group.id) ?? 0;
            if (count === 0) return null;
            return (
              <button
                key={group.id}
                type="button"
                data-group-filter={group.id}
                aria-pressed={false}
                className="inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary transition-colors hover:border-[var(--rate-border-strong)] focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]"
              >
                <CategoryGroupIcon groupId={group.id} />
                <span>{group.label}</span>
                <span className="rate-tabular font-mono text-[12px] text-fg-secondary">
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
          <Button
            variant="primary"
            size="sm"
            className="min-h-[44px] sm:min-h-9"
            data-categories-reset="true"
          >
            {copy.resetFilters}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-[28px]">
          {groupedSections.map((section, sectionIndex) => (
            <section
              key={section.id}
              data-testid={`categories-group-${section.id}`}
              aria-labelledby={`cat-group-heading-${section.id}`}
              className={
                sectionIndex >= 1
                  ? `p-[0px]! ${styles.groupSectionDeferred}`
                  : 'p-[0px]!'
              }
            >
              <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
                <h2
                  id={`cat-group-heading-${section.id}`}
                  className="m-[0px]! inline-flex items-center gap-[8px] text-[18px]! font-bold! text-fg-primary"
                >
                  <span className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] bg-brand-bg text-crimson">
                    <CategoryGroupIcon groupId={section.id} />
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
                          <CategoryIcon slug={cat.slug} />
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
                      <CategorySpriteIcon
                        name="arrowRight"
                        aria-hidden="true"
                      />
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
