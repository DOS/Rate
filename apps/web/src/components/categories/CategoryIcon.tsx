import type { SVGProps } from 'react';
import type { LeaderboardMacroGroupId } from '@/lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';

/** Bump query param when a symbol in category-icons.svg changes (cached 24h). */
export const CATEGORY_ICON_SPRITE_URL = '/img/category-icons.svg?v=1';

export const CATEGORY_SPRITE_ICON_IDS = [
  'arrowRight',
  'bank',
  'book',
  'building',
  'camera',
  'creditCard',
  'cupHot',
  'display',
  'earbuds',
  'grid',
  'hddNetwork',
  'heartPulse',
  'hospital',
  'houseDoor',
  'laptop',
  'phone',
  'search',
  'shop',
  'smartwatch',
  'snow',
  'tablet',
  'tv',
  'wifi',
  'wind',
  'x',
] as const;

export type CategorySpriteIconId = (typeof CATEGORY_SPRITE_ICON_IDS)[number];

const CATEGORY_SPRITE_ICON_SET: ReadonlySet<string> = new Set(
  CATEGORY_SPRITE_ICON_IDS
);

export const CATEGORY_SLUG_ICON_MAP: Readonly<
  Record<CanonicalCategorySlug, CategorySpriteIconId>
> = {
  smartphones: 'phone',
  laptops: 'laptop',
  tablets: 'tablet',
  smartwatches: 'smartwatch',
  earbuds: 'earbuds',
  monitors: 'display',
  cameras: 'camera',
  tvs: 'tv',
  'air-conditioners': 'snow',
  refrigerators: 'snow',
  'air-purifiers': 'wind',
  'washing-machines': 'wind',
  restaurants: 'cupHot',
  cafes: 'cupHot',
  hotels: 'houseDoor',
  homestays: 'houseDoor',
  banks: 'bank',
  'bank-branches': 'bank',
  'bank-savings': 'bank',
  'credit-cards': 'creditCard',
  'internet-telecom': 'wifi',
  'telecom-providers': 'wifi',
  'vps-hosting': 'hddNetwork',
  'hosting-providers': 'hddNetwork',
  'hospitals-clinics': 'hospital',
  'dental-clinics': 'hospital',
  'gyms-fitness': 'heartPulse',
  'spas-aesthetics': 'heartPulse',
  supplements: 'heartPulse',
  cosmetics: 'heartPulse',
  'mother-baby': 'heartPulse',
  'english-centers': 'book',
  schools: 'book',
  'real-estate-projects': 'building',
  'real-estate-developers': 'building',
  'real-estate-contractors': 'building',
  'property-management': 'building',
  chains: 'shop',
};

export const MACRO_GROUP_ICON_MAP: Readonly<
  Record<LeaderboardMacroGroupId, CategorySpriteIconId>
> = {
  tech: 'laptop',
  appliances: 'tv',
  foodStays: 'cupHot',
  financeTelecom: 'bank',
  healthEducation: 'hospital',
  realEstateLifestyle: 'building',
};

export function getCategorySpriteIconId(slug: string): CategorySpriteIconId {
  if (typeof slug === 'string' && Object.hasOwn(CATEGORY_SLUG_ICON_MAP, slug)) {
    return CATEGORY_SLUG_ICON_MAP[slug as CanonicalCategorySlug];
  }
  return 'grid';
}

export function getMacroGroupSpriteIconId(
  groupId: string
): CategorySpriteIconId {
  if (
    typeof groupId === 'string' &&
    Object.hasOwn(MACRO_GROUP_ICON_MAP, groupId)
  ) {
    return MACRO_GROUP_ICON_MAP[groupId as LeaderboardMacroGroupId];
  }
  return 'grid';
}

const categoryIconHref = (id: CategorySpriteIconId) =>
  `${CATEGORY_ICON_SPRITE_URL}#category-icon-${id}`;

/**
 * Renders a Bootstrap 16x16 icon via `<use>` referencing the cached static
 * `/img/category-icons.svg` sprite so neither RSC HTML nor the `/categories`
 * client JS bundle ships inline SVG path trees or `react-icons/bs` (DOS/Rate#3856).
 */
export function CategorySpriteIcon({
  name,
  ...props
}: { readonly name: CategorySpriteIconId } & Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
>) {
  const safeName: CategorySpriteIconId = CATEGORY_SPRITE_ICON_SET.has(name)
    ? name
    : 'grid';
  const isLabeled =
    props['aria-label'] !== undefined ||
    props['aria-labelledby'] !== undefined ||
    props.role === 'img';
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 16 16"
      height="1em"
      width="1em"
      aria-hidden={isLabeled ? undefined : true}
      {...props}
    >
      <use href={categoryIconHref(safeName)} />
    </svg>
  );
}

/**
 * Decorative icon for a canonical category slug on `/categories`.
 */
export function CategoryIcon({
  slug,
  className,
}: {
  readonly slug: string;
  readonly className?: string;
}) {
  return (
    <CategorySpriteIcon
      name={getCategorySpriteIconId(slug)}
      aria-hidden="true"
      className={className}
    />
  );
}

/**
 * Decorative icon for a macro category group on `/categories`.
 */
export function CategoryGroupIcon({
  groupId,
  className,
}: {
  readonly groupId: LeaderboardMacroGroupId;
  readonly className?: string;
}) {
  return (
    <CategorySpriteIcon
      name={getMacroGroupSpriteIconId(groupId)}
      aria-hidden="true"
      className={className}
    />
  );
}
