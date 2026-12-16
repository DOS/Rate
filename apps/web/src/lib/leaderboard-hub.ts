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
  readonly id: string;
  readonly slug: string;
  readonly itemSlug?: string | null;
  readonly variantKey?: string | null;
  readonly variantCount?: number | null;
  readonly defaultVariantId?: string | null;
  readonly name: string;
  readonly brand?: string;
  readonly productHref: string;
  readonly thumbnail?: string;
  readonly userScore5: number;
  readonly expertScore10?: number | null;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly authenticCount: number;
  readonly priceText?: string | null;
}

export interface LeaderboardHubCategoryPreview {
  readonly slug: CanonicalCategorySlug;
  readonly totalCount: number;
  readonly viewCount: number;
  readonly activityScore: number;
  readonly items: readonly LeaderboardHubPreviewItem[];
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

/** Accent-insensitive normalization for fast Vietnamese/Czech/English search. */
export function normalizeCategorySearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}
