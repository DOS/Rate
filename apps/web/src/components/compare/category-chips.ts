// DOS/Rate#2203: the /compare category switcher lists every comparable
// category, and each chip counts what is in the basket for that category (0
// when the basket is empty), not the size of the candidate catalog.

export interface CompareCategoryTab<Slug extends string = string> {
  slug: Slug;
  label: string;
}

export interface CompareCategoryChip<
  Slug extends string = string,
> extends CompareCategoryTab<Slug> {
  /** Items in the compare basket that belong to this category. */
  count: number;
  isActive: boolean;
}

export function buildCompareCategoryChips<Slug extends string, Item>(
  tabs: ReadonlyArray<CompareCategoryTab<Slug>>,
  basket: ReadonlyArray<Item>,
  categoryOf: (item: Item) => string | null | undefined,
  activeCategory: string | null | undefined
): Array<CompareCategoryChip<Slug>> {
  const counts = new Map<string, number>();
  for (const item of basket) {
    const slug = categoryOf(item);
    if (slug) counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  return tabs.map((tab) => ({
    ...tab,
    count: counts.get(tab.slug) ?? 0,
    isActive: tab.slug === activeCategory,
  }));
}
