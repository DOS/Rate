import type { CSSProperties, SVGProps } from 'react';

import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setSafeOwnProperty,
  sliceUtf16Safe,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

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
export const SPRITE_ICON_NAMES = Object.freeze([
  'star',
  'starFill',
  'patchCheckFill',
  'bell',
  'bellFill',
  'graphUpArrow',
  'plusLg',
  'checkLg',
  'arrowLeftRight',
  'arrowRight',
  'arrowUp',
  'chevronDown',
  'chevronUp',
  'circleHalf',
  'codeSlash',
  'grid',
  'handThumbsDown',
  'handThumbsUp',
  'moonStarsFill',
  'shieldCheck',
  'sunFill',
] as const);

export type SpriteIconName = (typeof SPRITE_ICON_NAMES)[number];

const SPRITE_ICON_NAME_SET: ReadonlySet<string> = Object.freeze(
  new Set<string>(SPRITE_ICON_NAMES)
);

const OBJECT_PROTO_KEYS_LOWER: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    'tostring',
    'valueof',
    'hasownproperty',
    'isprototypeof',
    'propertyisenumerable',
    'tolocalestring',
    '__definegetter__',
    '__definesetter__',
    '__lookupgetter__',
    '__lookupsetter__',
  ])
);

const STRIPPED_SVG_PROP_KEYS_LOWER: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    'name',
    'viewbox',
    'children',
    'dangerouslysetinnerhtml',
    'class',
    'classname',
    'aria-label',
    'aria-labelledby',
    'aria-hidden',
    'width',
    'height',
    'role',
  ])
);

const SAFE_SVG_LENGTH_RE =
  /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|ex|ch|lh|rlh|pt|pc|in|cm|mm|vw|vh|vmin|vmax|svw|svh|dvw|dvh|cqw|cqh|cqi|cqb)?$/i;

const SAFE_SVG_PROP_KEY_RE =
  /^(?:(?:data|aria)-[A-Za-z0-9_-]{1,60}|[A-Za-z][A-Za-z0-9]{0,63})$/;

const SAFE_SVG_STYLE_KEY_RE =
  /^(?:--[A-Za-z0-9_-]{1,62}|[A-Za-z][A-Za-z0-9]{0,63})$/;

const UNSAFE_SVG_STYLE_VALUE_RE =
  /[;{}\\"'<>`]|\/\*|\*\/|(?:url|image-set|expression)\s*\(|@import|(?:javascript|vbscript|data)\s*:|behavior\s*:|-moz-binding/i;

const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const MULTI_SPACE_RE = /\s+/g;
const MAX_REF_PROTO_DEPTH = 32;
const STAR_ROW_INDICES = Object.freeze([0, 1, 2, 3, 4] as const);

/** Bump when a symbol in the file changes: the file is cached for a day. */
const SPRITE_URL = '/img/icons.svg?v=5';

const iconHref = (name: SpriteIconName) => `${SPRITE_URL}#rate-icon-${name}`;

export function isSpriteIconName(name: unknown): name is SpriteIconName {
  return typeof name === 'string' && SPRITE_ICON_NAME_SET.has(name);
}

function sanitizeSvgString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 4, 4_096));
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  const sliced = sliceUtf16Safe(cleaned, maxLen).trim();
  return sliced || undefined;
}

function sanitizeSvgDimension(raw: unknown): number | string | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? normalizeZero(raw) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 32 ||
    !SAFE_SVG_LENGTH_RE.test(trimmed)
  ) {
    return undefined;
  }
  const numeric = Number.parseFloat(trimmed);
  return Number.isFinite(numeric) && numeric > 0 ? trimmed : undefined;
}

function parseExplicitAriaHidden(
  value: unknown
): boolean | 'true' | 'false' | undefined {
  if (
    value === true ||
    value === false ||
    value === 'true' ||
    value === 'false'
  ) {
    return value;
  }
  return undefined;
}

function readPropSafe(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function isUnsafePropKeyLower(lower: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(lower) || OBJECT_PROTO_KEYS_LOWER.has(lower);
}

function sanitizeSvgStyle(raw: unknown): CSSProperties | undefined {
  if (!isPlainRecord(raw)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return undefined;
  }
  const out: Record<string, string | number> = {};
  let count = 0;
  for (const key of keys) {
    if (
      isUnsafePropKeyLower(key.toLowerCase()) ||
      !SAFE_SVG_STYLE_KEY_RE.test(key)
    ) {
      continue;
    }
    let value: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      value = raw[key];
    } catch {
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      setSafeOwnProperty(out, key, normalizeZero(value));
      count += 1;
    } else if (typeof value === 'string') {
      const cleaned = sanitizeSvgString(value, 256);
      if (cleaned !== undefined && !UNSAFE_SVG_STYLE_VALUE_RE.test(cleaned)) {
        setSafeOwnProperty(out, key, cleaned);
        count += 1;
      }
    }
  }
  return count > 0 ? (out as CSSProperties) : undefined;
}

function isSafeRef(ref: unknown): boolean {
  if (typeof ref === 'function') {
    try {
      Object.getPrototypeOf(ref);
      return true;
    } catch {
      return false;
    }
  }
  if (ref === null || ref === undefined || typeof ref !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(ref)) return false;
    const ownDescriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (ownDescriptor) {
      return (
        typeof ownDescriptor.set === 'function' ||
        (ownDescriptor.writable === true && !Object.isFrozen(ref))
      );
    }
    const extensible = Object.isExtensible(ref);
    let proto: unknown = Object.getPrototypeOf(ref);
    for (
      let depth = 0;
      depth < MAX_REF_PROTO_DEPTH && proto !== null && proto !== undefined;
      depth += 1
    ) {
      const protoDescriptor = Object.getOwnPropertyDescriptor(proto, 'current');
      if (protoDescriptor) {
        return (
          typeof protoDescriptor.set === 'function' ||
          (protoDescriptor.writable === true && extensible)
        );
      }
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  } catch {
    return false;
  }
}

function collectSafeSvgProps(
  rawProps: Record<string, unknown>
): Partial<SVGProps<SVGSVGElement>> {
  let keys: string[];
  try {
    keys = Object.keys(rawProps);
  } catch {
    return {};
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (
      isUnsafePropKeyLower(lower) ||
      STRIPPED_SVG_PROP_KEYS_LOWER.has(lower) ||
      !SAFE_SVG_PROP_KEY_RE.test(key)
    ) {
      continue;
    }
    if (lower === 'style' && key !== 'style') {
      continue;
    }
    if (lower === 'ref' && key !== 'ref') {
      continue;
    }
    let value: unknown;
    try {
      if (!Object.hasOwn(rawProps, key)) continue;
      value = rawProps[key];
    } catch {
      continue;
    }
    if (value === undefined || value === null) {
      continue;
    }
    if (key === 'style') {
      const safeStyle = sanitizeSvgStyle(value);
      if (safeStyle) {
        setSafeOwnProperty(next, 'style', safeStyle);
      }
      continue;
    }
    if (key === 'ref') {
      if (isSafeRef(value)) {
        setSafeOwnProperty(next, 'ref', value);
      }
      continue;
    }
    if (typeof value === 'string') {
      if (
        HAS_CONTROL_CHAR_RE.test(value) ||
        HAS_LONE_SURROGATE_RE.test(value)
      ) {
        const cleaned = sanitizeSvgString(value, 1_024);
        if (cleaned !== undefined) {
          setSafeOwnProperty(next, key, cleaned);
        }
      } else {
        setSafeOwnProperty(next, key, value);
      }
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        setSafeOwnProperty(next, key, normalizeZero(value));
      }
      continue;
    }
    if (typeof value === 'boolean') {
      setSafeOwnProperty(next, key, value);
      continue;
    }
    if (typeof value === 'function') {
      try {
        Object.getPrototypeOf(value);
        setSafeOwnProperty(next, key, value);
      } catch {
        // Skip revoked function Proxies.
      }
    }
  }
  return next as Partial<SVGProps<SVGSVGElement>>;
}

export type SpriteIconProps = { readonly name: SpriteIconName } & Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
>;

/** One icon, sized and colored like the react-icons component it replaces. */
export function SpriteIcon(rawProps: SpriteIconProps) {
  if (
    rawProps === null ||
    rawProps === undefined ||
    typeof rawProps !== 'object' ||
    safeIsArray(rawProps)
  ) {
    return null;
  }

  const rawName = readPropSafe(rawProps, 'name');
  if (!isSpriteIconName(rawName)) {
    return null;
  }

  const resolvedWidth =
    sanitizeSvgDimension(readPropSafe(rawProps, 'width')) ?? '1em';
  const resolvedHeight =
    sanitizeSvgDimension(readPropSafe(rawProps, 'height')) ?? '1em';
  const resolvedClassName = sanitizeSvgString(
    readPropSafe(rawProps, 'className'),
    1_024
  );
  const resolvedAriaLabel = sanitizeSvgString(
    readPropSafe(rawProps, 'aria-label'),
    256
  );
  const resolvedAriaLabelledBy = sanitizeSvgString(
    readPropSafe(rawProps, 'aria-labelledby'),
    256
  );
  const resolvedRole = sanitizeSvgString(readPropSafe(rawProps, 'role'), 64);

  const isLabeled =
    resolvedAriaLabel !== undefined ||
    resolvedAriaLabelledBy !== undefined ||
    resolvedRole === 'img';
  const explicitAriaHidden = parseExplicitAriaHidden(
    readPropSafe(rawProps, 'aria-hidden')
  );
  const resolvedAriaHidden =
    explicitAriaHidden !== undefined
      ? explicitAriaHidden
      : isLabeled
        ? undefined
        : true;

  const safeProps = collectSafeSvgProps(rawProps as Record<string, unknown>);

  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 16 16"
      height={resolvedHeight}
      width={resolvedWidth}
      aria-hidden={resolvedAriaHidden}
      aria-label={resolvedAriaLabel}
      aria-labelledby={resolvedAriaLabelledBy}
      role={resolvedRole}
      className={resolvedClassName}
      {...safeProps}
    >
      <use href={iconHref(rawName)} />
    </svg>
  );
}

/**
 * Five boxed star tiles in one svg: `<use>` of the star symbol at
 * x = 1, 19, 37, 55, 73 with 2px gaps between 16x16 tiles. A rating draws two
 * rows (the empty track and the filled layer).
 */
export function StarRow() {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 90 16"
      height="1em"
      width="5.625em"
      aria-hidden="true"
    >
      {STAR_ROW_INDICES.map((i) => (
        <use
          key={i}
          href={iconHref('star')}
          x={i * 18 + 1}
          width="16"
          height="16"
        />
      ))}
    </svg>
  );
}

/** Single 16x16 boxed star tile for compact single-star ratings. */
export function SingleStarTile() {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 16 16"
      height="1em"
      width="1em"
      aria-hidden="true"
    >
      <use href={iconHref('star')} width="16" height="16" />
    </svg>
  );
}
