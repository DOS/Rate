import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import type { ExpertScoreOrigin } from '@/lib/expert-citations';

export type LeaderboardMacroGroupId =
  | 'tech'
  | 'appliances'
  | 'foodStays'
  | 'financeTelecom'
  | 'healthEducation'
  | 'realEstateLifestyle';

export const LEADERBOARD_MACRO_GROUP_ORDER: readonly LeaderboardMacroGroupId[] =
  [
    'tech',
    'appliances',
    'foodStays',
    'financeTelecom',
    'healthEducation',
    'realEstateLifestyle',
  ] as const;

const CATEGORY_TO_MACRO_GROUP: Readonly<
  Partial<Record<CanonicalCategorySlug, LeaderboardMacroGroupId>>
> = {
  // Tech & Electronics
  smartphones: 'tech',
  laptops: 'tech',
  tablets: 'tech',
  smartwatches: 'tech',
  earbuds: 'tech',
  monitors: 'tech',
  cameras: 'tech',
  // Home Appliances
  tvs: 'appliances',
  'air-conditioners': 'appliances',
  refrigerators: 'appliances',
  'washing-machines': 'appliances',
  'air-purifiers': 'appliances',
  // Food & Stays
  restaurants: 'foodStays',
  cafes: 'foodStays',
  hotels: 'foodStays',
  homestays: 'foodStays',
  // Finance & Telecom
  banks: 'financeTelecom',
  'bank-branches': 'financeTelecom',
  'credit-cards': 'financeTelecom',
  'bank-savings': 'financeTelecom',
  'internet-telecom': 'financeTelecom',
  'telecom-providers': 'financeTelecom',
  'vps-hosting': 'financeTelecom',
  'hosting-providers': 'financeTelecom',
  // Health & Education
  'hospitals-clinics': 'healthEducation',
  'dental-clinics': 'healthEducation',
  'gyms-fitness': 'healthEducation',
  'spas-aesthetics': 'healthEducation',
  'english-centers': 'healthEducation',
  schools: 'healthEducation',
  // Real Estate & Lifestyle
  'real-estate-projects': 'realEstateLifestyle',
  'real-estate-developers': 'realEstateLifestyle',
  'real-estate-contractors': 'realEstateLifestyle',
  'property-management': 'realEstateLifestyle',
  cosmetics: 'realEstateLifestyle',
  supplements: 'realEstateLifestyle',
  'mother-baby': 'realEstateLifestyle',
  chains: 'realEstateLifestyle',
};

export function getCategoryMacroGroup(
  slug: CanonicalCategorySlug
): LeaderboardMacroGroupId {
  return CATEGORY_TO_MACRO_GROUP[slug] ?? 'realEstateLifestyle';
}

export interface LeaderboardHubPreviewItem {
  readonly id?: string;
  readonly slug: string;
  readonly itemSlug?: string | null;
  readonly variantKey?: string | null;
  readonly variantCount?: number | null;
  readonly defaultVariantId?: string | null;
  readonly name: string;
  readonly brand?: string;
  readonly productHref?: string;
  readonly thumbnail?: string;
  readonly isLogoThumbnail?: boolean;
  readonly userScore5?: number;
  readonly expertScore10?: number | null;
  readonly expertReviewCount?: number | null;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly authenticCount?: number;
  readonly priceText?: string | null;
}

export interface LeaderboardHubCategoryPreview {
  readonly slug: CanonicalCategorySlug;
  readonly totalCount: number;
  readonly viewCount?: number;
  readonly activityScore?: number;
  readonly items: readonly LeaderboardHubPreviewItem[];
}

/**
 * Default canonical href for a hub preview item (`/${categorySlug}/${slug}`),
 * used to omit redundant `productHref` strings from serialized RSC payloads
 * (DOS/Rate#4596).
 */
export function defaultHubPreviewItemHref(
  categorySlug: CanonicalCategorySlug,
  slug: string
): string {
  const safeSlug = typeof slug === 'string' ? slug.trim() : '';
  return safeSlug
    ? `/${categorySlug}/${encodeURIComponent(safeSlug)}`
    : `/${categorySlug}`;
}

/** Resolves a hub preview item's href from explicit `productHref` or default route. */
export function resolveHubPreviewItemHref(
  categorySlug: CanonicalCategorySlug,
  item: Pick<LeaderboardHubPreviewItem, 'slug' | 'productHref'>
): string {
  return item.productHref || defaultHubPreviewItemHref(categorySlug, item.slug);
}

export function formatCompactViewCount(
  views: number,
  locale?: string | null
): string {
  if (!Number.isFinite(views) || views <= 0) return '0';
  const rounded = Math.round(views);
  if (rounded >= 1_000_000) {
    const val = (rounded / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${locale === 'en' ? val : val.replace('.', ',')}M`;
  }
  if (rounded >= 1_000) {
    const val = (rounded / 1_000).toFixed(1).replace(/\.0$/, '');
    return `${locale === 'en' ? val : val.replace('.', ',')}K`;
  }
  return String(rounded);
}

/** Default number of featured category boards shown on /leaderboard hub (#6937). */
export const LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT = 8;

/** Bilingual label for the /leaderboard hub expand/collapse toggle button (#6937). */
export function formatLeaderboardHubExpandLabel(
  totalCount: number,
  expanded: boolean,
  locale?: string | null
): string {
  const isEn =
    typeof locale === 'string' && locale.toLowerCase().startsWith('en');
  if (expanded) {
    return isEn
      ? `Show top ${LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT} leaderboards`
      : `Thu gọn còn ${LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT} bảng nổi bật`;
  }
  return isEn
    ? `Show all ${totalCount} leaderboards`
    : `Xem tất cả ${totalCount} bảng xếp hạng`;
}

/** Accent-insensitive normalization for fast Vietnamese/English search. */
export function normalizeCategorySearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}

/**
 * Strips client-redundant fields from a hub preview category before RSC or API
 * serialization (DOS/Rate#7082):
 * - Drops `id` when no `defaultVariantId` compare pin exists (unique `slug`
 *   serves as the React key).
 * - Drops `expertScoreOrigin` unless `'automated_benchmark'` (the only value
 *   read by Hub UI components).
 * - Drops `brand` when empty or already contained in `name` (search matches
 *   against `${name} ${brand ?? ''}`).
 */
export function trimHubPreviewForClient(
  preview: LeaderboardHubCategoryPreview
): LeaderboardHubCategoryPreview {
  const trimmedItems: LeaderboardHubPreviewItem[] = preview.items.map(
    (item) => {
      const normalizedName = normalizeCategorySearchText(item.name);
      const rawBrand = typeof item.brand === 'string' ? item.brand.trim() : '';
      const keepBrand =
        Boolean(rawBrand) &&
        !normalizedName.includes(normalizeCategorySearchText(rawBrand));
      const keepId = Boolean(item.defaultVariantId && item.id);
      const keepOrigin = item.expertScoreOrigin === 'automated_benchmark';
      const out: {
        -readonly [
          K in keyof LeaderboardHubPreviewItem
        ]: LeaderboardHubPreviewItem[K];
      } = {
        ...(keepId ? { id: item.id } : {}),
        slug: item.slug,
        ...(item.itemSlug ? { itemSlug: item.itemSlug } : {}),
        ...(item.variantKey ? { variantKey: item.variantKey } : {}),
        ...(item.variantCount !== undefined && item.variantCount !== null
          ? { variantCount: item.variantCount }
          : {}),
        ...(item.defaultVariantId
          ? { defaultVariantId: item.defaultVariantId }
          : {}),
        name: item.name,
        ...(keepBrand ? { brand: rawBrand } : {}),
        ...(item.productHref ? { productHref: item.productHref } : {}),
        ...(item.thumbnail ? { thumbnail: item.thumbnail } : {}),
        ...(item.isLogoThumbnail ? { isLogoThumbnail: true } : {}),
        ...(item.userScore5 !== undefined
          ? { userScore5: item.userScore5 }
          : {}),
        ...(item.expertScore10 !== undefined && item.expertScore10 !== null
          ? { expertScore10: item.expertScore10 }
          : {}),
        ...(item.expertReviewCount !== undefined &&
        item.expertReviewCount !== null &&
        item.expertReviewCount > 0
          ? { expertReviewCount: item.expertReviewCount }
          : {}),
        ...(keepOrigin ? { expertScoreOrigin: 'automated_benchmark' } : {}),
        ...(item.authenticCount !== undefined && item.authenticCount > 0
          ? { authenticCount: item.authenticCount }
          : {}),
        ...(item.priceText ? { priceText: item.priceText } : {}),
      };
      return out;
    }
  );
  return {
    slug: preview.slug,
    totalCount: preview.totalCount,
    ...(preview.viewCount && preview.viewCount > 0
      ? { viewCount: preview.viewCount }
      : {}),
    items: trimmedItems,
  };
}

/** Max concurrent category reads on cold /leaderboard hub render. */
export const LEADERBOARD_HUB_FETCH_CONCURRENCY = 8;

/**
 * Runs an async mapper with bounded concurrency while preserving exact input
 * index ordering and propagating the first rejection cleanly.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(
    1,
    Math.min(items.length, Math.trunc(Number.isFinite(limit) ? limit : 1))
  );
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError: unknown;
  const worker = async () => {
    while (!aborted) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      try {
        results[idx] = await fn(items[idx]!, idx);
      } catch (err) {
        if (!aborted) {
          aborted = true;
          firstError = err;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (aborted) throw firstError;
  return results;
}

/**
 * Extracts only non-zero category view counts so the category picker stays
 * accurate when off-screen boards load on demand (DOS/Rate#7082).
 */
export function compactHubViewCounts(
  previews: readonly LeaderboardHubCategoryPreview[]
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const preview of previews) {
    const views = preview.viewCount ?? 0;
    if (Number.isFinite(views) && views > 0) {
      out[preview.slug] = Math.trunc(views);
    }
  }
  return out;
}
