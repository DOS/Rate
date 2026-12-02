import type { SVGProps } from 'react';

/**
 * Icons drawn from one cached file. A catalogue card repeats the same few icons
 * (stars, bell, price history, compare, verified), and their inline path data
 * was about a third of a 100 card page's HTML and again in its RSC payload
 * (DOS/Rate#2204). Each use is a `<use>` of a symbol in /img/icons.svg, a same-
 * origin file the browser keeps for a day; inlining the symbols in the layout
 * cost every page, including those with a single rating, more than it saved.
 * All icons are Bootstrap Icons, 16x16. Add a symbol to the file and its name
 * here; a test keeps the two in step.
 */
export const SPRITE_ICON_NAMES = [
  'star',
  'patchCheckFill',
  'bell',
  'bellFill',
  'graphUpArrow',
  'plusLg',
  'checkLg',
] as const;

export type SpriteIconName = (typeof SPRITE_ICON_NAMES)[number];

/** Bump when a symbol in the file changes: the file is cached for a day. */
const SPRITE_URL = '/img/icons.svg?v=1';

const iconHref = (name: SpriteIconName) => `${SPRITE_URL}#rate-icon-${name}`;

/** One icon, sized and colored like the react-icons component it replaces. */
export function SpriteIcon({
  name,
  ...props
}: { readonly name: SpriteIconName } & Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
>) {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 16 16"
      height="1em"
      width="1em"
      {...props}
    >
      <use href={iconHref(name)} />
    </svg>
  );
}

/**
 * Five stars in one svg: `<use>` of the star symbol at x = 0, 16 ... 64. A
 * rating draws two rows (the empty track and the filled layer).
 */
export function StarRow() {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 80 16"
      height="1em"
      width="5em"
      aria-hidden="true"
    >
      {[0, 1, 2, 3, 4].map((i) => (
        <use
          key={i}
          href={iconHref('star')}
          x={i * 16}
          width="16"
          height="16"
        />
      ))}
    </svg>
  );
}
