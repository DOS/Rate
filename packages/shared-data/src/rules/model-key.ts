/**
 * Item / variant key rules (DOS/Rate#1149; design doc
 * `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, section 4).
 *
 * `model_key` = `item_key:variant_key`, the shape the normalizer emits today:
 * - `item_key` = `brand:model`. An Apple screen or case size stays in the
 *   model segment, so `apple:ipad-pro-m5-11` and `apple:ipad-pro-m5-13` are
 *   different Items.
 * - `variant_key` = the literal third segment: `256gb`, `1024gb`, `standard`,
 *   `unknown` (earbuds), and later suffixed forms such as `256gb-cellular`.
 *   Display labels (`1TB`, "Standard") are derived from it, never keys.
 *
 * Segment shapes follow the design doc's inventory check (section 7.3). They
 * allow `_`, which the normalizer's slugify keeps (`x1504_va`). A key outside
 * them (legacy keys without three segments, upper case, empty segments such
 * as `samsung::unknown`) is not parsed: `splitModelKey` returns null for it.
 */

const BRAND_SEGMENT = '[a-z0-9_][a-z0-9_-]*';
const MODEL_SEGMENT = '[a-z0-9_][a-z0-9_.-]*';
const VARIANT_SEGMENT = '[a-z0-9_-]+';

const INTERNAL_ITEM_KEY_PATTERN = new RegExp(
  `^${BRAND_SEGMENT}:${MODEL_SEGMENT}$`
);
const INTERNAL_VARIANT_KEY_PATTERN = new RegExp(`^${VARIANT_SEGMENT}$`);
const INTERNAL_MODEL_KEY_PATTERN = new RegExp(
  `^(${BRAND_SEGMENT}:${MODEL_SEGMENT}):(${VARIANT_SEGMENT})$`
);
const INTERNAL_SIZED_VARIANT_KEY_PATTERN = /^\d+(gb|tb)$/;
const INTERNAL_WEB_SAFE_VARIANT_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const ITEM_KEY_PATTERN = new RegExp(INTERNAL_ITEM_KEY_PATTERN.source);
export const VARIANT_KEY_PATTERN = new RegExp(
  INTERNAL_VARIANT_KEY_PATTERN.source
);
export const MODEL_KEY_PATTERN = new RegExp(INTERNAL_MODEL_KEY_PATTERN.source);

/**
 * A variant that states a storage size. An Item with a non-archived sized
 * variant is multi-size, and there `unknown` means "size not stated".
 */
export const SIZED_VARIANT_KEY_PATTERN = new RegExp(
  INTERNAL_SIZED_VARIANT_KEY_PATTERN.source
);

/**
 * Strict web-safe `?v=` variant key shape (matching `apps/web` `?v=` validation):
 * lowercase ASCII alphanumeric and hyphens, 1 to 41 chars, no underscores.
 */
export const WEB_SAFE_VARIANT_KEY_PATTERN = new RegExp(
  INTERNAL_WEB_SAFE_VARIANT_KEY_PATTERN.source
);

/**
 * Storage not stated (multi-size Item) or not applicable (single-variant
 * Item, e.g. earbuds).
 */
const UNKNOWN = 'unknown';
export const UNKNOWN_VARIANT_KEY = UNKNOWN;

const RESERVED_EXPLICIT_VARIANT_LIST = Object.freeze([
  UNKNOWN,
  'standard',
  'default',
] as const);

const INTERNAL_RESERVED_EXPLICIT_VARIANTS: ReadonlySet<string> = new Set(
  RESERVED_EXPLICIT_VARIANT_LIST
);

const RESERVED_EXPLICIT_VARIANTS: ReadonlySet<string> = Object.freeze(
  new Set(RESERVED_EXPLICIT_VARIANT_LIST)
);

/**
 * Placeholder variant keys disallowed as explicit service variant keys
 * (DOS/Rate#2057).
 */
export const RESERVED_EXPLICIT_VARIANT_KEYS = RESERVED_EXPLICIT_VARIANTS;

/** Same 200-character cap as `master_products.model_key`. */
export const MAX_MODEL_KEY_LENGTH = 200;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_ERROR_VALUE_LENGTH = 256;

const isString = (value: unknown): value is string => typeof value === 'string';

function hasUnsafeSegment(value: string): boolean {
  const segments = value.split(':');
  for (let i = 0; i < segments.length; i += 1) {
    if (UNSAFE_KEYS.has(segments[i]!)) return true;
  }
  return false;
}

function safeFormatInvalidKey(value: unknown): string {
  if (typeof value === 'string') {
    const truncated =
      value.length > MAX_ERROR_VALUE_LENGTH
        ? `${value.slice(0, MAX_ERROR_VALUE_LENGTH)}...`
        : value;
    return JSON.stringify(truncated);
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return `<${typeof value}>`;
}

export interface ModelKeyParts {
  itemKey: string;
  variantKey: string;
}

export function isItemKey(value: unknown): value is string {
  return (
    isString(value) &&
    value.length <= MAX_MODEL_KEY_LENGTH &&
    INTERNAL_ITEM_KEY_PATTERN.test(value) &&
    !hasUnsafeSegment(value)
  );
}

export function isVariantKey(value: unknown): value is string {
  return (
    isString(value) &&
    value.length <= MAX_MODEL_KEY_LENGTH &&
    INTERNAL_VARIANT_KEY_PATTERN.test(value) &&
    !UNSAFE_KEYS.has(value)
  );
}

export function isModelKey(value: unknown): value is string {
  return (
    isString(value) &&
    value.length <= MAX_MODEL_KEY_LENGTH &&
    INTERNAL_MODEL_KEY_PATTERN.test(value) &&
    !hasUnsafeSegment(value)
  );
}

export function isSizedVariantKey(value: unknown): value is string {
  return (
    isString(value) &&
    value.length <= MAX_MODEL_KEY_LENGTH &&
    INTERNAL_SIZED_VARIANT_KEY_PATTERN.test(value)
  );
}

export function isWebSafeVariantKey(value: unknown): value is string {
  return (
    isString(value) &&
    INTERNAL_WEB_SAFE_VARIANT_KEY_PATTERN.test(value) &&
    !UNSAFE_KEYS.has(value)
  );
}

/**
 * Explicit service/item `model_key` shape (`brand:model:variant`):
 * valid `model_key` whose third segment satisfies `WEB_SAFE_VARIANT_KEY_PATTERN`
 * (lowercase ASCII alphanumeric and hyphens, max 41 chars, no underscores) and
 * is not a reserved placeholder (`unknown`, `standard`, `default`).
 */
export function isExplicitServiceModelKey(value: unknown): value is string {
  if (!isModelKey(value)) return false;
  const parts = splitModelKey(value);
  return (
    parts !== null &&
    isWebSafeVariantKey(parts.variantKey) &&
    !INTERNAL_RESERVED_EXPLICIT_VARIANTS.has(parts.variantKey)
  );
}

/**
 * Splits a `model_key` into its Item and variant keys, or returns null when
 * the key is not in the `brand:model:variant` shape.
 * `composeModelKey(itemKey, variantKey)` gives the same key back.
 */
export function splitModelKey(modelKey: string): ModelKeyParts | null {
  if (!isModelKey(modelKey)) return null;
  const match = INTERNAL_MODEL_KEY_PATTERN.exec(modelKey);
  if (!match || match[1] === undefined || match[2] === undefined) return null;
  return { itemKey: match[1], variantKey: match[2] };
}

/**
 * Builds a `model_key` from an Item key and a variant key. Throws a
 * RangeError when either part, or the result, is not a valid key, so a
 * malformed key never reaches a writer.
 */
export function composeModelKey(itemKey: string, variantKey: string): string {
  if (!isItemKey(itemKey)) {
    throw new RangeError(`Invalid item_key: ${safeFormatInvalidKey(itemKey)}`);
  }
  if (!isVariantKey(variantKey)) {
    throw new RangeError(
      `Invalid variant_key: ${safeFormatInvalidKey(variantKey)}`
    );
  }
  const modelKey = `${itemKey}:${variantKey}`;
  if (!isModelKey(modelKey)) {
    throw new RangeError(
      `model_key longer than ${MAX_MODEL_KEY_LENGTH} characters: ${safeFormatInvalidKey(modelKey)}`
    );
  }
  return modelKey;
}
