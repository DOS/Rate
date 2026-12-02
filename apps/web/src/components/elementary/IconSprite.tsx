import type { SVGProps } from 'react';

/**
 * Icons drawn once per page. A catalogue card repeats the same few icons (stars,
 * bell, price history, compare, verified), and their inline path data was
 * about a third of a 100 card page's HTML and again in its RSC payload
 * (DOS/Rate#2204). The sprite below goes in the locale layout; every use is a
 * `<use>` of one symbol. All icons are Bootstrap Icons, 16x16.
 */
const ICONS = {
  star: '<path d="M3.612 15.443c-.386.198-.824-.149-.746-.592l.83-4.73L.173 6.765c-.329-.314-.158-.888.283-.95l4.898-.696L7.538.792c.197-.39.73-.39.927 0l2.184 4.327 4.898.696c.441.062.612.636.282.95l-3.522 3.356.83 4.73c.078.443-.36.79-.746.592L8 13.187l-4.389 2.256z"/>',
  patchCheckFill:
    '<path d="M10.067.87a2.89 2.89 0 0 0-4.134 0l-.622.638-.89-.011a2.89 2.89 0 0 0-2.924 2.924l.01.89-.636.622a2.89 2.89 0 0 0 0 4.134l.637.622-.011.89a2.89 2.89 0 0 0 2.924 2.924l.89-.01.622.636a2.89 2.89 0 0 0 4.134 0l.622-.637.89.011a2.89 2.89 0 0 0 2.924-2.924l-.01-.89.636-.622a2.89 2.89 0 0 0 0-4.134l-.637-.622.011-.89a2.89 2.89 0 0 0-2.924-2.924l-.89.01zm.287 5.984-3 3a.5.5 0 0 1-.708 0l-1.5-1.5a.5.5 0 1 1 .708-.708L7 8.793l2.646-2.647a.5.5 0 0 1 .708.708"/>',
  bell: '<path d="M8 16a2 2 0 0 0 2-2H6a2 2 0 0 0 2 2M8 1.918l-.797.161A4 4 0 0 0 4 6c0 .628-.134 2.197-.459 3.742-.16.767-.376 1.566-.663 2.258h10.244c-.287-.692-.502-1.49-.663-2.258C12.134 8.197 12 6.628 12 6a4 4 0 0 0-3.203-3.92zM14.22 12c.223.447.481.801.78 1H1c.299-.199.557-.553.78-1C2.68 10.2 3 6.88 3 6c0-2.42 1.72-4.44 4.005-4.901a1 1 0 1 1 1.99 0A5 5 0 0 1 13 6c0 .88.32 4.2 1.22 6"/>',
  bellFill:
    '<path d="M8 16a2 2 0 0 0 2-2H6a2 2 0 0 0 2 2m.995-14.901a1 1 0 1 0-1.99 0A5 5 0 0 0 3 6c0 1.098-.5 6-2 7h14c-1.5-1-2-5.902-2-7 0-2.42-1.72-4.44-4.005-4.901"/>',
  graphUpArrow:
    '<path fill-rule="evenodd" d="M0 0h1v15h15v1H0zm10 3.5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-1 0V4.9l-3.613 4.417a.5.5 0 0 1-.74.037L7.06 6.767l-3.656 5.027a.5.5 0 0 1-.808-.588l4-5.5a.5.5 0 0 1 .758-.06l2.609 2.61L13.445 4H10.5a.5.5 0 0 1-.5-.5"/>',
  plusLg:
    '<path fill-rule="evenodd" d="M8 2a.5.5 0 0 1 .5.5v5h5a.5.5 0 0 1 0 1h-5v5a.5.5 0 0 1-1 0v-5h-5a.5.5 0 0 1 0-1h5v-5A.5.5 0 0 1 8 2"/>',
  checkLg:
    '<path d="M12.736 3.97a.733.733 0 0 1 1.047 0c.286.289.29.756.01 1.05L7.88 12.01a.733.733 0 0 1-1.065.02L3.217 8.384a.757.757 0 0 1 0-1.06.733.733 0 0 1 1.047 0l3.052 3.093 5.4-6.425z"/>',
} as const;

export type SpriteIconName = keyof typeof ICONS;

const symbolId = (name: SpriteIconName) => `rate-icon-${name}`;

/** The symbols, rendered once in the locale layout. */
export default function IconSprite() {
  return (
    <svg
      width="0"
      height="0"
      aria-hidden="true"
      focusable="false"
      style={{ position: 'absolute' }}
    >
      {(Object.keys(ICONS) as SpriteIconName[]).map((name) => (
        <symbol
          key={name}
          id={symbolId(name)}
          viewBox="0 0 16 16"
          dangerouslySetInnerHTML={{ __html: ICONS[name] }}
        />
      ))}
    </svg>
  );
}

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
      <use href={`#${symbolId(name)}`} />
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
          href={`#${symbolId('star')}`}
          x={i * 16}
          width="16"
          height="16"
        />
      ))}
    </svg>
  );
}
