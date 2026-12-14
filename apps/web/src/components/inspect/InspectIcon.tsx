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
  arrowRight: 'arrowRight',
  shieldCheck: 'shieldCheck',
} as const satisfies Record<string, SpriteIconName>;

const HOME_SPRITE_ICONS = {
  checkCircleFill: 'checkCircleFill',
  cpu: 'cpu',
  exclamationTriangleFill: 'exclamationTriangleFill',
  graphDownArrow: 'graphDownArrow',
  link45Deg: 'link45Deg',
  search: 'search',
  shieldExclamation: 'shieldExclamation',
} as const satisfies Record<string, HomeSpriteIconId>;

const INLINE_INSPECT_ICONS = {
  barChart: [
    'M4 11H2v3h2zm5-4H7v7h2zm5-5v12h-2V2zm-2-1a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM6 7a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1zm-5 4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1z',
  ],
  checkCircle: [
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'm10.97 4.97-.02.022-3.473 4.425-2.093-2.094a.75.75 0 0 0-1.06 1.06L6.97 11.03a.75.75 0 0 0 1.079-.02l3.992-4.99a.75.75 0 0 0-1.071-1.05',
  ],
  coin: [
    'M5.5 9.511c.076.954.83 1.697 2.182 1.785V12h.6v-.709c1.4-.098 2.218-.846 2.218-1.932 0-.987-.626-1.496-1.745-1.76l-.473-.112V5.57c.6.068.982.396 1.074.85h1.052c-.076-.919-.864-1.638-2.126-1.716V4h-.6v.719c-1.195.117-2.01.836-2.01 1.853 0 .9.606 1.472 1.613 1.707l.397.098v2.034c-.615-.093-1.022-.43-1.114-.9zm2.177-2.166c-.59-.137-.91-.416-.91-.836 0-.47.345-.822.915-.925v1.76h-.005zm.692 1.193c.717.166 1.048.435 1.048.91 0 .542-.412.914-1.135.982V8.518z',
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'M8 13.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11m0 .5A6 6 0 1 0 8 2a6 6 0 0 0 0 12',
  ],
  robot: [
    'M6 12.5a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 0 1h-3a.5.5 0 0 1-.5-.5M3 8.062C3 6.76 4.235 5.765 5.53 5.886a26.6 26.6 0 0 0 4.94 0C11.765 5.765 13 6.76 13 8.062v1.157a.93.93 0 0 1-.765.935c-.845.147-2.34.346-4.235.346s-3.39-.2-4.235-.346A.93.93 0 0 1 3 9.219zm4.542-.827a.25.25 0 0 0-.217.068l-.92.9a25 25 0 0 1-1.871-.183.25.25 0 0 0-.068.495c.55.076 1.232.149 2.02.193a.25.25 0 0 0 .189-.071l.754-.736.847 1.71a.25.25 0 0 0 .404.062l.932-.97a25 25 0 0 0 1.922-.188.25.25 0 0 0-.068-.495c-.538.074-1.207.145-1.98.189a.25.25 0 0 0-.166.076l-.754.785-.842-1.7a.25.25 0 0 0-.182-.135',
    'M8.5 1.866a1 1 0 1 0-1 0V3h-2A4.5 4.5 0 0 0 1 7.5V8a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1v1a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1v-.5A4.5 4.5 0 0 0 10.5 3h-2zM14 7.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7.5A3.5 3.5 0 0 1 5.5 4h5A3.5 3.5 0 0 1 14 7.5',
  ],
} as const satisfies Record<string, readonly string[]>;

export type InspectSharedSpriteIconName = keyof typeof SHARED_SPRITE_ICONS;
export type InspectHomeSpriteIconName = keyof typeof HOME_SPRITE_ICONS;
export type InspectInlineIconName = keyof typeof INLINE_INSPECT_ICONS;

export type InspectIconName =
  | InspectSharedSpriteIconName
  | InspectHomeSpriteIconName
  | InspectInlineIconName;

export const INSPECT_ICON_NAMES: readonly InspectIconName[] = [
  ...(Object.keys(SHARED_SPRITE_ICONS) as InspectSharedSpriteIconName[]),
  ...(Object.keys(HOME_SPRITE_ICONS) as InspectHomeSpriteIconName[]),
  ...(Object.keys(INLINE_INSPECT_ICONS) as InspectInlineIconName[]),
].sort();

export interface InspectIconProps extends Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
> {
  readonly name: InspectIconName;
  readonly size?: number | string;
}

/**
 * Lightweight icon component for /inspect routes.
 * Reuses cached /img/icons.svg and /img/home-icons.svg sprites wherever
 * available and falls back to 4 tiny inline Bootstrap 16x16 SVG paths,
 * eliminating react-icons/bs from the /inspect client bundle (DOS/Rate#3888).
 */
export function InspectIcon({
  name,
  size,
  width,
  height,
  'aria-hidden': ariaHiddenProp,
  ...props
}: InspectIconProps) {
  const resolvedWidth = width ?? size ?? '1em';
  const resolvedHeight = height ?? size ?? '1em';
  const isLabeled =
    props['aria-label'] !== undefined ||
    props['aria-labelledby'] !== undefined ||
    props.role === 'img';
  const ariaHidden = ariaHiddenProp ?? (isLabeled ? undefined : true);

  if (Object.hasOwn(INLINE_INSPECT_ICONS, name)) {
    const paths = INLINE_INSPECT_ICONS[name as InspectInlineIconName];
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
        name={SHARED_SPRITE_ICONS[name as InspectSharedSpriteIconName]}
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
        name={HOME_SPRITE_ICONS[name as InspectHomeSpriteIconName]}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={ariaHidden}
        {...props}
      />
    );
  }

  return null;
}
