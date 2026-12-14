import type { SVGProps } from 'react';

/** Bump query param when a symbol in home-icons.svg changes (cached 24h). */
export const HOME_ICON_SPRITE_URL = '/img/home-icons.svg?v=1';

export const HOME_SPRITE_ICON_IDS = [
  'arrowLeftRight',
  'arrowRight',
  'bank',
  'batteryHalf',
  'boxSeam',
  'building',
  'buildings',
  'camera',
  'capsule',
  'checkCircleFill',
  'clipboardCheck',
  'cpu',
  'creditCard2Front',
  'cupHot',
  'deviceSsd',
  'display',
  'droplet',
  'exclamationTriangle',
  'exclamationTriangleFill',
  'forkKnife',
  'graphDownArrow',
  'graphUpArrow',
  'hammer',
  'headphones',
  'heartPulse',
  'hospital',
  'houseHeart',
  'laptop',
  'lightningChargeFill',
  'link45Deg',
  'mortarboard',
  'personArmsUp',
  'phone',
  'search',
  'server',
  'shieldCheck',
  'shieldExclamation',
  'shop',
  'smartwatch',
  'snow',
  'starFill',
  'stars',
  'tabletLandscape',
  'trophy',
  'tv',
  'wifi',
  'wind',
  'xLg',
] as const;

export type HomeSpriteIconId = (typeof HOME_SPRITE_ICON_IDS)[number];

export type HomeIconName =
  | 'arrowLeftRight'
  | 'arrowRight'
  | 'batteryHalf'
  | 'checkCircleFill'
  | 'cpu'
  | 'display'
  | 'exclamationTriangle'
  | 'graphDownArrow'
  | 'graphUpArrow'
  | 'phone'
  | 'shieldCheck'
  | 'shieldExclamation'
  | 'shop'
  | 'starFill'
  | 'trophy'
  | 'tv';

const CATEGORY_ICON_MAP: Readonly<Record<string, HomeSpriteIconId>> = {
  smartphones: 'phone',
  laptops: 'laptop',
  tablets: 'tabletLandscape',
  smartwatches: 'smartwatch',
  earbuds: 'headphones',
  tvs: 'tv',
  'air-conditioners': 'snow',
  refrigerators: 'boxSeam',
  'washing-machines': 'droplet',
  'air-purifiers': 'wind',
  'bank-savings': 'bank',
  banks: 'bank',
  'bank-branches': 'bank',
  'internet-telecom': 'wifi',
  'telecom-providers': 'wifi',
  supplements: 'capsule',
  cosmetics: 'stars',
  'spas-aesthetics': 'stars',
  'mother-baby': 'heartPulse',
  restaurants: 'forkKnife',
  cafes: 'cupHot',
  hotels: 'building',
  'real-estate-developers': 'building',
  homestays: 'houseHeart',
  'dental-clinics': 'hospital',
  'hospitals-clinics': 'hospital',
  'gyms-fitness': 'personArmsUp',
  'english-centers': 'mortarboard',
  schools: 'mortarboard',
  'credit-cards': 'creditCard2Front',
  monitors: 'display',
  cameras: 'camera',
  'vps-hosting': 'server',
  'hosting-providers': 'server',
  'real-estate-projects': 'buildings',
  'real-estate-contractors': 'hammer',
  'property-management': 'clipboardCheck',
  chains: 'shop',
};

const homeIconHref = (id: HomeSpriteIconId) =>
  `${HOME_ICON_SPRITE_URL}#home-icon-${id}`;

/**
 * Renders a Bootstrap 16x16 icon via `<use>` referencing the cached static
 * `/img/home-icons.svg` sprite so neither RSC HTML nor the Home client JS
 * bundle ships inline SVG path trees or `react-icons/bs` (DOS/Rate#3826).
 */
export function HomeSpriteIcon({
  name,
  ...props
}: { readonly name: HomeSpriteIconId } & Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
>) {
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
      <use href={homeIconHref(name)} />
    </svg>
  );
}

/**
 * Shared/server-safe homepage decorative icon backed by `/img/home-icons.svg`.
 */
export function HomeIcon({
  name,
  className,
}: {
  readonly name: HomeIconName;
  readonly className?: string;
}) {
  return (
    <HomeSpriteIcon name={name} aria-hidden="true" className={className} />
  );
}

/**
 * Shared category icon renderer for the homepage directory and hero search
 * fallback thumbnails backed by `/img/home-icons.svg`.
 */
export function HomeCategoryIcon({
  slug,
  className,
}: {
  readonly slug: string;
  readonly className?: string;
}) {
  const iconId: HomeSpriteIconId = Object.hasOwn(CATEGORY_ICON_MAP, slug)
    ? CATEGORY_ICON_MAP[slug]!
    : 'cpu';
  return (
    <HomeSpriteIcon name={iconId} aria-hidden="true" className={className} />
  );
}

/**
 * Renders 1-5 filled star icons for homepage review cards using `/img/home-icons.svg`.
 */
export function HomeReviewStars({
  count,
  label,
}: {
  readonly count: number;
  readonly label: string;
}) {
  const safeCount = Number.isFinite(count)
    ? Math.max(1, Math.min(5, Math.round(count)))
    : 1;
  return (
    <div className="rate-review-stars" role="img" aria-label={label}>
      {Array.from({ length: safeCount }).map((_, idx) => (
        <HomeSpriteIcon key={idx} name="starFill" aria-hidden="true" />
      ))}
    </div>
  );
}
