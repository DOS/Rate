import type { SVGProps } from 'react';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  HomeSpriteIcon,
  type HomeSpriteIconId,
} from '@/components/home/HomeIcon';

const SHARED_SPRITE_ICONS = {
  arrowLeftRight: 'arrowLeftRight',
  arrowRight: 'arrowRight',
  bell: 'bell',
  chevronDown: 'chevronDown',
  shieldCheck: 'shieldCheck',
} as const satisfies Record<string, SpriteIconName>;

const HOME_SPRITE_ICONS = {
  batteryHalf: 'batteryHalf',
  cpu: 'cpu',
  display: 'display',
  exclamationTriangle: 'exclamationTriangle',
  graphDownArrow: 'graphDownArrow',
  link45Deg: 'link45Deg',
  phone: 'phone',
  search: 'search',
  shop: 'shop',
  starFill: 'starFill',
  trophy: 'trophy',
  tv: 'tv',
  xLg: 'xLg',
} as const satisfies Record<string, HomeSpriteIconId>;

const INLINE_CATALOG_UI_ICONS = {
  checkCircle: [
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'm10.97 4.97-.02.022-3.473 4.425-2.093-2.094a.75.75 0 0 0-1.06 1.06L6.97 11.03a.75.75 0 0 0 1.079-.02l3.992-4.99a.75.75 0 0 0-1.071-1.05',
  ],
  download: [
    'M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5',
    'M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708z',
  ],
  funnel: [
    'M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5zm1 .5v1.308l4.372 4.858A.5.5 0 0 1 7 8.5v5.306l2-.666V8.5a.5.5 0 0 1 .128-.334L13.5 3.308V2z',
  ],
  infoCircle: [
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'm8.93 6.588-2.29.287-.082.38.45.083c.294.07.352.176.288.469l-.738 3.468c-.194.897.105 1.319.808 1.319.545 0 1.178-.252 1.465-.598l.088-.416c-.2.176-.492.246-.686.246-.275 0-.375-.193-.304-.533zM9 4.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  ],
  lightningCharge: [
    'M11.251.068a.5.5 0 0 1 .227.58L9.677 6.5H13a.5.5 0 0 1 .364.843l-8 8.5a.5.5 0 0 1-.842-.49L6.323 9.5H3a.5.5 0 0 1-.364-.843l8-8.5a.5.5 0 0 1 .615-.09zM4.157 8.5H7a.5.5 0 0 1 .478.647L6.11 13.59l5.732-6.09H9a.5.5 0 0 1-.478-.647L9.89 2.41z',
  ],
  plus: [
    'M8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4',
  ],
  x: [
    'M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708',
  ],
} as const satisfies Record<string, readonly string[]>;

export type CatalogUiSharedSpriteIconName = keyof typeof SHARED_SPRITE_ICONS;
export type CatalogUiHomeSpriteIconName = keyof typeof HOME_SPRITE_ICONS;
export type CatalogUiInlineIconName = keyof typeof INLINE_CATALOG_UI_ICONS;

export type CatalogUiIconName =
  | CatalogUiSharedSpriteIconName
  | CatalogUiHomeSpriteIconName
  | CatalogUiInlineIconName;

export const CATALOG_UI_ICON_NAMES: readonly CatalogUiIconName[] = [
  ...(Object.keys(SHARED_SPRITE_ICONS) as CatalogUiSharedSpriteIconName[]),
  ...(Object.keys(HOME_SPRITE_ICONS) as CatalogUiHomeSpriteIconName[]),
  ...(Object.keys(INLINE_CATALOG_UI_ICONS) as CatalogUiInlineIconName[]),
].sort();

export interface CatalogUiIconProps extends Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
> {
  readonly name: CatalogUiIconName;
  readonly size?: number | string;
}

/**
 * Lightweight icon component for catalog listing, shared elementary controls,
 * and watchlist UI. Reuses cached /img/icons.svg and /img/home-icons.svg
 * sprites wherever available and falls back to 7 tiny inline Bootstrap 16x16
 * SVG paths, eliminating react-icons/bs from these routes (DOS/Rate#3896).
 */
export function CatalogUiIcon({
  name,
  size,
  width,
  height,
  'aria-hidden': ariaHiddenProp,
  ...props
}: CatalogUiIconProps) {
  if (typeof name !== 'string') {
    return null;
  }

  const resolvedWidth = width ?? size ?? '1em';
  const resolvedHeight = height ?? size ?? '1em';
  const isLabeled =
    (typeof props['aria-label'] === 'string' &&
      props['aria-label'].trim() !== '') ||
    (typeof props['aria-labelledby'] === 'string' &&
      props['aria-labelledby'].trim() !== '') ||
    props.role === 'img';
  const ariaHidden = ariaHiddenProp ?? (isLabeled ? undefined : true);

  if (Object.hasOwn(INLINE_CATALOG_UI_ICONS, name)) {
    const paths = INLINE_CATALOG_UI_ICONS[name as CatalogUiInlineIconName];
    return (
      <svg
        stroke="currentColor"
        fill="currentColor"
        strokeWidth="0"
        viewBox="0 0 16 16"
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={ariaHidden}
        {...props}
      >
        {paths.map((d, idx) => (
          <path key={idx} d={d} />
        ))}
      </svg>
    );
  }

  if (Object.hasOwn(SHARED_SPRITE_ICONS, name)) {
    return (
      <SpriteIcon
        name={SHARED_SPRITE_ICONS[name as CatalogUiSharedSpriteIconName]}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={ariaHidden}
        {...props}
      />
    );
  }

  if (Object.hasOwn(HOME_SPRITE_ICONS, name)) {
    return (
      <HomeSpriteIcon
        name={HOME_SPRITE_ICONS[name as CatalogUiHomeSpriteIconName]}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={ariaHidden}
        {...props}
      />
    );
  }

  return null;
}
