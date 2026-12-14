import type { SVGProps } from 'react';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  HomeSpriteIcon,
  type HomeSpriteIconId,
} from '@/components/home/HomeIcon';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';

interface InlinePathDef {
  readonly d: string;
  readonly fillRule?: 'evenodd' | 'nonzero';
}

const INLINE_LEADERBOARD_ICONS: Readonly<
  Record<string, readonly InlinePathDef[]>
> = {
  awardFill: [
    {
      d: 'm8 0 1.669.864 1.858.282.842 1.68 1.337 1.32L13.4 6l.306 1.854-1.337 1.32-.842 1.68-1.858.282L8 12l-1.669-.864-1.858-.282-.842-1.68-1.337-1.32L2.6 6l-.306-1.854 1.337-1.32.842-1.68L6.331.864z',
    },
    { d: 'M4 11.794V16l4-1 4 1v-4.206l-2.018.306L8 13.126 6.018 12.1z' },
  ],
  batteryCharging: [
    {
      d: 'M9.585 2.568a.5.5 0 0 1 .226.58L8.677 6.832h1.99a.5.5 0 0 1 .364.843l-5.334 5.667a.5.5 0 0 1-.842-.49L5.99 9.167H4a.5.5 0 0 1-.364-.843l5.333-5.667a.5.5 0 0 1 .616-.09z',
    },
    {
      d: 'M2 4h4.332l-.94 1H2a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.38l-.308 1H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2',
    },
    {
      d: 'M2 6h2.45L2.908 7.639A1.5 1.5 0 0 0 3.313 10H2zm8.595-2-.308 1H12a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H9.276l-.942 1H12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z',
    },
    {
      d: 'M12 10h-1.783l1.542-1.639q.146-.156.241-.34zm0-3.354V6h-.646a1.5 1.5 0 0 1 .646.646M16 8a1.5 1.5 0 0 1-1.5 1.5v-3A1.5 1.5 0 0 1 16 8',
    },
  ],
  cameraFill: [
    { d: 'M10.5 8.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0' },
    {
      d: 'M2 4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-1.172a2 2 0 0 1-1.414-.586l-.828-.828A2 2 0 0 0 9.172 2H6.828a2 2 0 0 0-1.414.586l-.828.828A2 2 0 0 1 3.172 4zm.5 2a.5.5 0 1 1 0-1 .5.5 0 0 1 0 1m9 2.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
    },
  ],
  earbuds: [
    {
      fillRule: 'evenodd',
      d: 'M6.825 4.138c.596 2.141-.36 3.593-2.389 4.117a4.4 4.4 0 0 1-2.018.054c-.048-.01.9 2.778 1.522 4.61l.41 1.205a.52.52 0 0 1-.346.659l-.593.19a.55.55 0 0 1-.69-.34L.184 6.99c-.696-2.137.662-4.309 2.564-4.8 2.029-.523 3.402 0 4.076 1.948zm-.868 2.221c.43-.112.561-.993.292-1.969-.269-.975-.836-1.675-1.266-1.563s-.561.994-.292 1.969.836 1.675 1.266 1.563m3.218-2.221c-.596 2.141.36 3.593 2.389 4.117a4.4 4.4 0 0 0 2.018.054c.048-.01-.9 2.778-1.522 4.61l-.41 1.205a.52.52 0 0 0 .346.659l.593.19c.289.092.6-.06.69-.34l2.536-7.643c.696-2.137-.662-4.309-2.564-4.8-2.029-.523-3.402 0-4.076 1.948m.868 2.221c-.43-.112-.561-.993-.292-1.969.269-.975.836-1.675 1.266-1.563s.561.994.292 1.969-.836 1.675-1.266 1.563',
    },
  ],
  fire: [
    {
      d: 'M8 16c3.314 0 6-2 6-5.5 0-1.5-.5-4-2.5-6 .25 1.5-1.25 2-1.25 2C11 4 9 .5 6 0c.357 2 .5 4-2 6-1.25 1-2 2.729-2 4.5C2 14 4.686 16 8 16m0-1c-1.657 0-3-1-3-2.75 0-.75.25-2 1.25-3C6.125 10 7 10.5 7 10.5c-.375-1.25.5-3.25 2-3.5-.179 1-.25 2 1 3 .625.5 1 1.364 1 2.25C11 14 9.657 15 8 15',
    },
  ],
  folder2Open: [
    {
      d: 'M1 3.5A1.5 1.5 0 0 1 2.5 2h2.764c.958 0 1.76.56 2.311 1.184C7.985 3.648 8.48 4 9 4h4.5A1.5 1.5 0 0 1 15 5.5v.64c.57.265.94.876.856 1.546l-.64 5.124A2.5 2.5 0 0 1 12.733 15H3.266a2.5 2.5 0 0 1-2.481-2.19l-.64-5.124A1.5 1.5 0 0 1 1 6.14zM2 6h12v-.5a.5.5 0 0 0-.5-.5H9c-.964 0-1.71-.629-2.174-1.154C6.374 3.334 5.82 3 5.264 3H2.5a.5.5 0 0 0-.5.5zm-.367 1a.5.5 0 0 0-.496.562l.64 5.124A1.5 1.5 0 0 0 3.266 14h9.468a1.5 1.5 0 0 0 1.489-1.314l.64-5.124A.5.5 0 0 0 14.367 7z',
    },
  ],
  funnel: [
    {
      d: 'M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5zm1 .5v1.308l4.372 4.858A.5.5 0 0 1 7 8.5v5.306l2-.666V8.5a.5.5 0 0 1 .128-.334L13.5 3.308V2z',
    },
  ],
  gem: [
    {
      d: 'M3.1.7a.5.5 0 0 1 .4-.2h9a.5.5 0 0 1 .4.2l2.976 3.974c.149.185.156.45.01.644L8.4 15.3a.5.5 0 0 1-.8 0L.1 5.3a.5.5 0 0 1 0-.6zm11.386 3.785-1.806-2.41-.776 2.413zm-3.633.004.961-2.989H4.186l.963 2.995zM5.47 5.495 8 13.366l2.532-7.876zm-1.371-.999-.78-2.422-1.818 2.425zM1.499 5.5l5.113 6.817-2.192-6.82zm7.889 6.817 5.123-6.83-2.928.002z',
    },
  ],
  lightningCharge: [
    {
      d: 'M11.251.068a.5.5 0 0 1 .227.58L9.677 6.5H13a.5.5 0 0 1 .364.843l-8 8.5a.5.5 0 0 1-.842-.49L6.323 9.5H3a.5.5 0 0 1-.364-.843l8-8.5a.5.5 0 0 1 .615-.09zM4.157 8.5H7a.5.5 0 0 1 .478.647L6.11 13.59l5.732-6.09H9a.5.5 0 0 1-.478-.647L9.89 2.41z',
    },
  ],
  tablet: [
    {
      d: 'M12 1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zM4 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2z',
    },
    { d: 'M8 14a1 1 0 1 0 0-2 1 1 0 0 0 0 2' },
  ],
  trophyFill: [
    {
      d: 'M2.5.5A.5.5 0 0 1 3 0h10a.5.5 0 0 1 .5.5q0 .807-.034 1.536a3 3 0 1 1-1.133 5.89c-.79 1.865-1.878 2.777-2.833 3.011v2.173l1.425.356c.194.048.377.135.537.255L13.3 15.1a.5.5 0 0 1-.3.9H3a.5.5 0 0 1-.3-.9l1.838-1.379c.16-.12.343-.207.537-.255L6.5 13.11v-2.173c-.955-.234-2.043-1.146-2.833-3.012a3 3 0 1 1-1.132-5.89A33 33 0 0 1 2.5.5m.099 2.54a2 2 0 0 0 .72 3.935c-.333-1.05-.588-2.346-.72-3.935m10.083 3.935a2 2 0 0 0 .72-3.935c-.133 1.59-.388 2.885-.72 3.935',
    },
  ],
  x: [
    {
      d: 'M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708',
    },
  ],
};

type InlineLeaderboardIconId =
  | 'awardFill'
  | 'batteryCharging'
  | 'cameraFill'
  | 'earbuds'
  | 'fire'
  | 'folder2Open'
  | 'funnel'
  | 'gem'
  | 'lightningCharge'
  | 'tablet'
  | 'trophyFill'
  | 'x';

export type LeaderboardIconName =
  HomeSpriteIconId | SpriteIconName | InlineLeaderboardIconId;

const SHARED_SPRITE_ICON_SET = new Set<SpriteIconName>([
  'arrowLeftRight',
  'chevronDown',
  'grid',
  'shieldCheck',
]);

export const LEADERBOARD_CATEGORY_ICON_MAP: Readonly<
  Record<CanonicalCategorySlug, LeaderboardIconName>
> = {
  smartphones: 'phone',
  tablets: 'tablet',
  laptops: 'laptop',
  smartwatches: 'smartwatch',
  earbuds: 'earbuds',
  tvs: 'tv',
  'air-conditioners': 'snow',
  refrigerators: 'boxSeam',
  'washing-machines': 'droplet',
  'air-purifiers': 'wind',
  'bank-savings': 'bank',
  'internet-telecom': 'wifi',
  supplements: 'capsule',
  cosmetics: 'stars',
  'mother-baby': 'heartPulse',
  restaurants: 'forkKnife',
  cafes: 'cupHot',
  hotels: 'building',
  homestays: 'houseHeart',
  'dental-clinics': 'hospital',
  'gyms-fitness': 'personArmsUp',
  'spas-aesthetics': 'stars',
  'english-centers': 'mortarboard',
  'credit-cards': 'creditCard2Front',
  monitors: 'display',
  cameras: 'camera',
  'vps-hosting': 'server',
  'real-estate-projects': 'buildings',
  'real-estate-developers': 'building',
  'real-estate-contractors': 'hammer',
  'property-management': 'clipboardCheck',
  chains: 'shop',
  banks: 'bank',
  'bank-branches': 'bank',
  'hosting-providers': 'server',
  'telecom-providers': 'wifi',
  'hospitals-clinics': 'hospital',
  schools: 'mortarboard',
};

export function getLeaderboardCategoryIconName(
  slug: CanonicalCategorySlug
): LeaderboardIconName {
  return LEADERBOARD_CATEGORY_ICON_MAP[slug] ?? 'trophy';
}

export interface LeaderboardIconProps extends Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
> {
  readonly name: LeaderboardIconName;
  readonly size?: number;
}

/**
 * Lightweight icon component for /leaderboard routes.
 * Reuses cached /img/icons.svg and /img/home-icons.svg sprites wherever
 * available and falls back to 12 tiny inline Bootstrap 16x16 SVG paths,
 * eliminating react-icons/bs from the /leaderboard client bundle (DOS/Rate#3868).
 */
export function LeaderboardIcon({
  name,
  size,
  width,
  height,
  ...props
}: LeaderboardIconProps) {
  const resolvedWidth = width ?? size ?? '1em';
  const resolvedHeight = height ?? size ?? '1em';

  if (name in INLINE_LEADERBOARD_ICONS) {
    const paths = INLINE_LEADERBOARD_ICONS[name]!;
    return (
      <svg
        stroke="currentColor"
        fill="currentColor"
        strokeWidth="0"
        viewBox="0 0 16 16"
        width={resolvedWidth}
        height={resolvedHeight}
        {...props}
      >
        {paths.map((p, idx) => (
          <path key={idx} d={p.d} fillRule={p.fillRule} />
        ))}
      </svg>
    );
  }

  if (SHARED_SPRITE_ICON_SET.has(name as SpriteIconName)) {
    return (
      <SpriteIcon
        name={name as SpriteIconName}
        width={resolvedWidth}
        height={resolvedHeight}
        {...props}
      />
    );
  }

  return (
    <HomeSpriteIcon
      name={name as HomeSpriteIconId}
      width={resolvedWidth}
      height={resolvedHeight}
      {...props}
    />
  );
}
