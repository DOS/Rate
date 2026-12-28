import type { CSSProperties, SVGProps } from 'react';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  HomeSpriteIcon,
  type HomeSpriteIconId,
} from '@/components/home/HomeIcon';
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

const SHARED_SPRITE_ICONS_DEF = {
  arrowLeftRight: 'arrowLeftRight',
  arrowRight: 'arrowRight',
  bell: 'bell',
  chevronDown: 'chevronDown',
  shieldCheck: 'shieldCheck',
} as const satisfies Record<string, SpriteIconName>;

const HOME_SPRITE_ICONS_DEF = {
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

const INLINE_CATALOG_UI_ICONS_DEF = {
  checkCircle: Object.freeze([
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'm10.97 4.97-.02.022-3.473 4.425-2.093-2.094a.75.75 0 0 0-1.06 1.06L6.97 11.03a.75.75 0 0 0 1.079-.02l3.992-4.99a.75.75 0 0 0-1.071-1.05',
  ] as const),
  download: Object.freeze([
    'M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5',
    'M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708z',
  ] as const),
  funnel: Object.freeze([
    'M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5zm1 .5v1.308l4.372 4.858A.5.5 0 0 1 7 8.5v5.306l2-.666V8.5a.5.5 0 0 1 .128-.334L13.5 3.308V2z',
  ] as const),
  infoCircle: Object.freeze([
    'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
    'm8.93 6.588-2.29.287-.082.38.45.083c.294.07.352.176.288.469l-.738 3.468c-.194.897.105 1.319.808 1.319.545 0 1.178-.252 1.465-.598l.088-.416c-.2.176-.492.246-.686.246-.275 0-.375-.193-.304-.533zM9 4.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  ] as const),
  lightningCharge: Object.freeze([
    'M11.251.068a.5.5 0 0 1 .227.58L9.677 6.5H13a.5.5 0 0 1 .364.843l-8 8.5a.5.5 0 0 1-.842-.49L6.323 9.5H3a.5.5 0 0 1-.364-.843l8-8.5a.5.5 0 0 1 .615-.09zM4.157 8.5H7a.5.5 0 0 1 .478.647L6.11 13.59l5.732-6.09H9a.5.5 0 0 1-.478-.647L9.89 2.41z',
  ] as const),
  plus: Object.freeze([
    'M8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4',
  ] as const),
  x: Object.freeze([
    'M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708',
  ] as const),
} as const satisfies Record<string, readonly string[]>;

export type CatalogUiSharedSpriteIconName =
  keyof typeof SHARED_SPRITE_ICONS_DEF;
export type CatalogUiHomeSpriteIconName = keyof typeof HOME_SPRITE_ICONS_DEF;
export type CatalogUiInlineIconName = keyof typeof INLINE_CATALOG_UI_ICONS_DEF;

export type CatalogUiIconName =
  | CatalogUiSharedSpriteIconName
  | CatalogUiHomeSpriteIconName
  | CatalogUiInlineIconName;

const SHARED_SPRITE_ICONS: Readonly<
  Record<CatalogUiSharedSpriteIconName, SpriteIconName>
> = Object.freeze(
  Object.assign(
    Object.create(null) as Record<
      CatalogUiSharedSpriteIconName,
      SpriteIconName
    >,
    SHARED_SPRITE_ICONS_DEF
  )
);

const HOME_SPRITE_ICONS: Readonly<
  Record<CatalogUiHomeSpriteIconName, HomeSpriteIconId>
> = Object.freeze(
  Object.assign(
    Object.create(null) as Record<
      CatalogUiHomeSpriteIconName,
      HomeSpriteIconId
    >,
    HOME_SPRITE_ICONS_DEF
  )
);

const INLINE_CATALOG_UI_ICONS: Readonly<
  Record<CatalogUiInlineIconName, readonly string[]>
> = Object.freeze(
  Object.assign(
    Object.create(null) as Record<CatalogUiInlineIconName, readonly string[]>,
    INLINE_CATALOG_UI_ICONS_DEF
  )
);

export const CATALOG_UI_ICON_NAMES: readonly CatalogUiIconName[] =
  Object.freeze(
    [
      ...(Object.keys(SHARED_SPRITE_ICONS) as CatalogUiSharedSpriteIconName[]),
      ...(Object.keys(HOME_SPRITE_ICONS) as CatalogUiHomeSpriteIconName[]),
      ...(Object.keys(INLINE_CATALOG_UI_ICONS) as CatalogUiInlineIconName[]),
    ].sort()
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
    'size',
    'width',
    'height',
    'viewbox',
    'children',
    'dangerouslysetinnerhtml',
    'class',
    'classname',
    'aria-label',
    'aria-labelledby',
    'aria-hidden',
    'role',
    'focusable',
    'stroke',
    'fill',
    'strokewidth',
    'key',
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
const MAX_SVG_DIMENSION = 4_096;
const MAX_REF_PROTO_DEPTH = 32;

export function isCatalogUiIconName(name: unknown): name is CatalogUiIconName {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 64 &&
    !HAS_CONTROL_CHAR_RE.test(name) &&
    !HAS_LONE_SURROGATE_RE.test(name) &&
    (Object.hasOwn(INLINE_CATALOG_UI_ICONS, name) ||
      Object.hasOwn(SHARED_SPRITE_ICONS, name) ||
      Object.hasOwn(HOME_SPRITE_ICONS, name))
  );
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
    if (!Number.isFinite(raw)) return undefined;
    const normalized = normalizeZero(raw);
    return normalized > 0 ? Math.min(normalized, MAX_SVG_DIMENSION) : undefined;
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
  return Number.isFinite(numeric) && numeric > 0 && numeric <= MAX_SVG_DIMENSION
    ? trimmed
    : undefined;
}

export function resolveSvgDimension(
  primary: unknown,
  fallback?: unknown
): number | string {
  return (
    sanitizeSvgDimension(primary) ?? sanitizeSvgDimension(fallback) ?? '1em'
  );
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

function parseSvgFocusable(
  value: unknown
): boolean | 'true' | 'false' | 'auto' | undefined {
  if (
    value === true ||
    value === false ||
    value === 'true' ||
    value === 'false' ||
    value === 'auto'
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
export function CatalogUiIcon(rawProps: CatalogUiIconProps) {
  if (
    rawProps === null ||
    rawProps === undefined ||
    typeof rawProps !== 'object' ||
    safeIsArray(rawProps)
  ) {
    return null;
  }

  const rawName = readPropSafe(rawProps, 'name');
  if (!isCatalogUiIconName(rawName)) {
    return null;
  }

  const rawSize = readPropSafe(rawProps, 'size');
  const resolvedWidth = resolveSvgDimension(
    readPropSafe(rawProps, 'width'),
    rawSize
  );
  const resolvedHeight = resolveSvgDimension(
    readPropSafe(rawProps, 'height'),
    rawSize
  );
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
  const isDecorative =
    resolvedAriaHidden === true || resolvedAriaHidden === 'true';
  const resolvedFocusable = isDecorative
    ? 'false'
    : parseSvgFocusable(readPropSafe(rawProps, 'focusable'));

  const safeProps = collectSafeSvgProps(
    rawProps as unknown as Record<string, unknown>
  );

  if (Object.hasOwn(INLINE_CATALOG_UI_ICONS, rawName)) {
    const paths = INLINE_CATALOG_UI_ICONS[rawName as CatalogUiInlineIconName];
    return (
      <svg
        {...safeProps}
        stroke="currentColor"
        fill="currentColor"
        strokeWidth="0"
        viewBox="0 0 16 16"
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      >
        {paths.map((d, idx) => (
          <path key={idx} d={d} />
        ))}
      </svg>
    );
  }

  if (Object.hasOwn(SHARED_SPRITE_ICONS, rawName)) {
    return (
      <SpriteIcon
        {...safeProps}
        name={SHARED_SPRITE_ICONS[rawName as CatalogUiSharedSpriteIconName]}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      />
    );
  }

  if (Object.hasOwn(HOME_SPRITE_ICONS, rawName)) {
    return (
      <HomeSpriteIcon
        {...safeProps}
        name={HOME_SPRITE_ICONS[rawName as CatalogUiHomeSpriteIconName]}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      />
    );
  }

  return null;
}
