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

export type CompareCategoryGroupKey =
  'tech' | 'home' | 'finance' | 'health' | 'places' | 'realEstate';

export interface CompareCategoryGroup<Slug extends string = string> {
  key: CompareCategoryGroupKey;
  chips: Array<CompareCategoryChip<Slug>>;
}

const COMPARE_CATEGORY_GROUP_BY_SLUG: Readonly<
  Record<string, CompareCategoryGroupKey>
> = {
  smartphones: 'tech',
  tablets: 'tech',
  laptops: 'tech',
  smartwatches: 'tech',
  earbuds: 'tech',
  monitors: 'tech',
  cameras: 'tech',
  tvs: 'home',
  'air-conditioners': 'home',
  refrigerators: 'home',
  'washing-machines': 'home',
  'air-purifiers': 'home',
  'bank-savings': 'finance',
  'credit-cards': 'finance',
  'internet-telecom': 'finance',
  'vps-hosting': 'finance',
  banks: 'finance',
  'bank-branches': 'finance',
  'hosting-providers': 'finance',
  'telecom-providers': 'finance',
  supplements: 'health',
  cosmetics: 'health',
  'mother-baby': 'health',
  'dental-clinics': 'health',
  'gyms-fitness': 'health',
  'spas-aesthetics': 'health',
  'hospitals-clinics': 'health',
  'english-centers': 'health',
  schools: 'health',
  restaurants: 'places',
  cafes: 'places',
  hotels: 'places',
  homestays: 'places',
  chains: 'places',
  'real-estate-projects': 'realEstate',
  'real-estate-developers': 'realEstate',
  'real-estate-contractors': 'realEstate',
  'property-management': 'realEstate',
};

const COMPARE_GROUP_ORDER: readonly CompareCategoryGroupKey[] = [
  'tech',
  'home',
  'finance',
  'health',
  'places',
  'realEstate',
];

export function resolveCompareCategoryGroupKey(
  slug: string
): CompareCategoryGroupKey {
  if (Object.hasOwn(COMPARE_CATEGORY_GROUP_BY_SLUG, slug)) {
    return COMPARE_CATEGORY_GROUP_BY_SLUG[slug]!;
  }
  return 'tech';
}

export function groupCompareCategoryChips<Slug extends string>(
  chips: ReadonlyArray<CompareCategoryChip<Slug>>,
  searchQuery = ''
): Array<CompareCategoryGroup<Slug>> {
  const q =
    typeof searchQuery === 'string' ? searchQuery.trim().toLowerCase() : '';
  const buckets = new Map<
    CompareCategoryGroupKey,
    Array<CompareCategoryChip<Slug>>
  >();
  for (const key of COMPARE_GROUP_ORDER) {
    buckets.set(key, []);
  }
  for (const chip of chips) {
    if (
      q &&
      !chip.label.toLowerCase().includes(q) &&
      !chip.slug.toLowerCase().includes(q)
    ) {
      continue;
    }
    const groupKey = resolveCompareCategoryGroupKey(chip.slug);
    buckets.get(groupKey)?.push(chip);
  }
  const result: Array<CompareCategoryGroup<Slug>> = [];
  for (const key of COMPARE_GROUP_ORDER) {
    const groupChips = buckets.get(key);
    if (groupChips && groupChips.length > 0) {
      result.push({ key, chips: groupChips });
    }
  }
  return result;
}

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

const MAX_TABS = 200;
const MAX_BASKET_ITEMS = 1_000;
const MAX_SLUG_LEN = 128;
const MAX_LABEL_LEN = 200;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (RESERVED_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function sanitizeChipSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned || cleaned.length > MAX_SLUG_LEN) return '';
  return RESERVED_KEYS.has(cleaned.toLowerCase()) ? '' : cleaned;
}

function sanitizeChipLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > 2_048 ? raw.slice(0, 2_048) : raw;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_LABEL_LEN);
}

function iterateOwnArrayEntries(
  items: readonly unknown[],
  maxVisited: number,
  visitor: (entry: unknown) => void
): void {
  let len = 0;
  try {
    const rawLen = items.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(items);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > maxVisited) break;
    let entry: unknown;
    try {
      entry = items[idx];
    } catch {
      continue;
    }
    visitor(entry);
  }
}

export function buildCompareCategoryChips<Slug extends string, Item>(
  tabs: ReadonlyArray<CompareCategoryTab<Slug>>,
  basket: ReadonlyArray<Item>,
  categoryOf: (item: Item) => string | null | undefined,
  activeCategory: string | null | undefined
): Array<CompareCategoryChip<Slug>> {
  const counts = new Map<string, number>();
  if (safeIsArray(basket) && typeof categoryOf === 'function') {
    iterateOwnArrayEntries(basket, MAX_BASKET_ITEMS, (item) => {
      let rawSlug: unknown;
      try {
        rawSlug = categoryOf(item as Item);
      } catch {
        return;
      }
      const slug = sanitizeChipSlug(rawSlug);
      if (slug) {
        counts.set(slug, (counts.get(slug) ?? 0) + 1);
      }
    });
  }

  const safeActive = sanitizeChipSlug(activeCategory);
  const chips: Array<CompareCategoryChip<Slug>> = [];
  if (!safeIsArray(tabs)) return chips;

  iterateOwnArrayEntries(tabs, MAX_TABS, (tab) => {
    if (!isPlainRecord(tab)) return;
    const slug = sanitizeChipSlug(ownProp(tab, 'slug'));
    if (!slug) return;
    const label = sanitizeChipLabel(ownProp(tab, 'label'));
    chips.push({
      slug: slug as Slug,
      label,
      count: counts.get(slug) ?? 0,
      isActive: safeActive !== '' && slug === safeActive,
    });
  });

  return chips;
}
