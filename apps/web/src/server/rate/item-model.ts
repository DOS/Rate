import 'server-only';
import type {
  CatalogSlugResolution,
  RateItem,
  RateItemVariant,
} from '../../lib/rate-api';

/**
 * Web rollout mode for the Item / variant / listing model (DOS/Rate#1153, #1984;
 * design doc `Docs/Proposals/2026-10-27-item-variant-listing-model.md`,
 * sections 5.1 and 7). Same env and active values as the importer's
 * `item-model-flag.ts`:
 * - `item` (default, and any unknown or unset value): catalogue slugs resolve
 *   to Items, old variant URLs 308 to the Item URL with `?v=`.
 * - `nullable_variant`: same web behavior as `item`; importer writes listings
 *   with no stated size on multi-size Items with `cluster_id = NULL`.
 */
export const ITEM_MODEL_ENV = 'RATE_ITEM_MODEL';

export type WebItemModelMode = 'item' | 'nullable_variant';

const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_OBJECT_KEYS = 256;
const MAX_ID_LENGTH = 256;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase());
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  try {
    if (Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function readOwnZero(arr: readonly unknown[]): unknown {
  try {
    const keys = Object.keys(arr);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === '0') {
        return arr[0];
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_ARRAY_ELEMENTS
): unknown[] {
  if (!safeIsArray(value)) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_REGEX.test(key)) continue;
    const index = Number(key);
    if (index >= 0 && index < 0xffffffff) {
      indices.push(index);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      out.push(value[indices[i]!]);
    } catch {
      continue;
    }
  }
  return out;
}

function defineSafeProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (isUnsafeObjectKey(key)) return;
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.enumerable = true;
  descriptor.writable = true;
  descriptor.configurable = true;
  Object.defineProperty(target, key, descriptor);
}

function copyPlainRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return out;
  }
  const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    defineSafeProp(out, key, ownProp(record, key));
  }
  return out;
}

function readSafeNonEmptyString(
  value: unknown,
  maxLen = MAX_ID_LENGTH
): string | null {
  if (typeof value !== 'string' || hasLoneSurrogate(value)) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    isUnsafeObjectKey(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function readFiniteNumberOrZero(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return 0;
  }
  return value === 0 ? 0 : value;
}

function readOwnEnv(key: string, envSource?: unknown): string | undefined {
  let env: unknown = envSource;
  if (env === undefined) {
    if (typeof process === 'undefined' || process === null) {
      return undefined;
    }
    env = process.env;
  } else if (
    (typeof process === 'undefined' ||
      process === null ||
      env !== process.env) &&
    !isPlainRecord(env)
  ) {
    return undefined;
  }
  if (typeof env !== 'object' || env === null || safeIsArray(env)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      return undefined;
    }
    const value = (env as Record<string, unknown>)[key];
    return typeof value === 'string' && !hasLoneSurrogate(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveWebItemModelMode(
  raw?: unknown,
  env?: unknown
): WebItemModelMode {
  const candidate = raw === undefined ? readOwnEnv(ITEM_MODEL_ENV, env) : raw;
  if (typeof candidate !== 'string' || hasLoneSurrogate(candidate)) {
    return 'item';
  }
  const value = candidate.trim().toLowerCase().replace(/-/g, '_');
  return value === 'nullable_variant' ? 'nullable_variant' : 'item';
}

// A variant key in `?v=`: the literal third key segment, e.g. 256gb, 1024gb,
// standard, unknown, 256gb-cellular (design doc 4.2).
const VARIANT_PARAM_REGEX = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function sanitizeVariantParam(raw: unknown): string | null {
  const value = safeIsArray(raw) ? readOwnZero(raw) : raw;
  if (typeof value !== 'string' || hasLoneSurrogate(value)) return null;
  const clean = value.trim().toLowerCase();
  if (isUnsafeObjectKey(clean)) return null;
  return VARIANT_PARAM_REGEX.test(clean) ? clean : null;
}

export type ItemRoutePlan =
  | { kind: 'not_found' }
  /** No Item for this master yet: today's variant page. */
  | { kind: 'legacy' }
  | { kind: 'redirect'; to: string }
  | {
      kind: 'render';
      /** The variant whose page renders until the Item page ships (#1154). */
      variantSlug: string;
      itemSlug: string;
      variantKey: string;
      item: RateItem;
      /** Published variants in display order; empty for a shared-slug Item. */
      variants: readonly RateItemVariant[];
    };

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeRouteVariant(raw: unknown): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const slug = readSafeNonEmptyString(ownProp(raw, 'slug'));
  const variantKey = readSafeNonEmptyString(ownProp(raw, 'variant_key'));
  if (!slug || !variantKey) return null;
  const rawId = ownProp(raw, 'id');
  if (typeof rawId === 'string' && isUnsafeObjectKey(rawId.trim())) {
    return null;
  }
  return copyPlainRecord(raw) as unknown as RateItemVariant;
}

/**
 * What a product URL does under the Item model (Q1):
 * - an old variant slug 308s to `/{category}/{item-slug}?v={variant_key}`,
 *   unless the Item shares that slug (a single-variant Item);
 * - an Item slug renders the variant `?v=` names, else the Item's default
 *   variant, else its first.
 */
export function planItemRoute(input: {
  resolution: CatalogSlugResolution | null;
  requestedSlug: string;
  requestedVariant: string | null;
  categoryBasePath: string;
  variants: readonly RateItemVariant[];
  /**
   * The Item's own category path (`/tablets`), from its `category_id`:
   * `undefined` or null when it has none (no check), `false` when its
   * category is no catalogue category (the URL is not found).
   */
  itemCategoryPath?: string | null | false;
}): ItemRoutePlan {
  if (!isPlainRecord(input)) return { kind: 'not_found' };
  const rawResolution = ownProp(input, 'resolution');
  const rawRequestedSlug = ownProp(input, 'requestedSlug');
  const rawRequestedVariant = ownProp(input, 'requestedVariant');
  const rawCategoryBasePath = ownProp(input, 'categoryBasePath');
  const rawItemCategoryPath = ownProp(input, 'itemCategoryPath');
  const rawVariants = ownProp(input, 'variants');

  if (
    typeof rawRequestedSlug !== 'string' ||
    !readSafeNonEmptyString(rawRequestedSlug)
  ) {
    return { kind: 'not_found' };
  }
  const requestedSlug = rawRequestedSlug;
  if (
    typeof rawCategoryBasePath !== 'string' ||
    hasLoneSurrogate(rawCategoryBasePath)
  ) {
    return { kind: 'not_found' };
  }
  const categoryBasePath = rawCategoryBasePath;
  if (rawItemCategoryPath === false) return { kind: 'not_found' };
  if (
    rawItemCategoryPath !== undefined &&
    rawItemCategoryPath !== null &&
    (typeof rawItemCategoryPath !== 'string' ||
      hasLoneSurrogate(rawItemCategoryPath))
  ) {
    return { kind: 'not_found' };
  }
  const requestedVariant =
    typeof rawRequestedVariant === 'string' &&
    readSafeNonEmptyString(rawRequestedVariant) !== null
      ? rawRequestedVariant
      : null;

  if (!isPlainRecord(rawResolution)) return { kind: 'not_found' };
  const resolutionKind = ownProp(rawResolution, 'kind');
  if (resolutionKind === 'unlinked') return { kind: 'legacy' };
  if (resolutionKind !== 'item' && resolutionKind !== 'variant') {
    return { kind: 'not_found' };
  }

  const rawItem = ownProp(rawResolution, 'item');
  if (!isPlainRecord(rawItem)) return { kind: 'not_found' };
  const itemSlug = readSafeNonEmptyString(ownProp(rawItem, 'slug'));
  if (!itemSlug) return { kind: 'not_found' };
  const defaultVariantId = readSafeNonEmptyString(
    ownProp(rawItem, 'default_variant_id')
  );
  const item = copyPlainRecord(rawItem) as unknown as RateItem;

  const retired =
    resolutionKind === 'variant' && ownProp(rawResolution, 'retired') === true;
  const resolutionVariant =
    resolutionKind === 'variant'
      ? normalizeRouteVariant(ownProp(rawResolution, 'variant'))
      : null;
  if (resolutionKind === 'variant' && !resolutionVariant) {
    return { kind: 'not_found' };
  }

  // An Item lives under its own category: `/tablets/<phone-item>` and an old
  // variant URL under another category 308 there (design doc 5.1,
  // DOS/Rate#1281). Without a category the requested one is kept.
  const itemCategoryStr =
    typeof rawItemCategoryPath === 'string' ? rawItemCategoryPath : '';
  const ownBase = trimTrailingSlashes(itemCategoryStr || categoryBasePath);
  // An Item asked for by a slug it had before a re-key (`metadata.previous_slugs`,
  // DOS/Rate#2279): its current URL, without `?v=` (the old slug named the whole
  // Item). A current Item slug always equals the requested one.
  if (resolutionKind === 'item' && itemSlug !== requestedSlug) {
    return {
      kind: 'redirect',
      to: `${ownBase}/${encodeURIComponent(itemSlug)}`,
    };
  }
  if (
    resolutionKind === 'variant' &&
    resolutionVariant &&
    itemSlug !== requestedSlug
  ) {
    const itemUrl = `${ownBase}/${encodeURIComponent(itemSlug)}`;
    // A retired size (an archived `unknown`) is no size to preselect.
    const variantKey = readSafeNonEmptyString(
      ownProp(
        resolutionVariant as unknown as Record<string, unknown>,
        'variant_key'
      )
    );
    if (!retired && !variantKey) return { kind: 'not_found' };
    return {
      kind: 'redirect',
      to: retired ? itemUrl : `${itemUrl}?v=${encodeURIComponent(variantKey!)}`,
    };
  }
  if (ownBase !== trimTrailingSlashes(categoryBasePath)) {
    // The server never reads `?v=`, so a wrong-category Item URL keeps the
    // size it names only when it was an old variant slug.
    const keepSize = resolutionKind === 'variant' && !retired;
    const variantKey =
      keepSize && resolutionVariant
        ? readSafeNonEmptyString(
            ownProp(
              resolutionVariant as unknown as Record<string, unknown>,
              'variant_key'
            )
          )
        : null;
    if (keepSize && !variantKey) return { kind: 'not_found' };
    return {
      kind: 'redirect',
      to: `${ownBase}/${encodeURIComponent(itemSlug)}${
        keepSize && variantKey ? `?v=${encodeURIComponent(variantKey)}` : ''
      }`,
    };
  }

  if (!safeIsArray(rawVariants)) {
    return { kind: 'not_found' };
  }
  const variants: RateItemVariant[] = [];
  for (const entry of denseArrayElements(rawVariants)) {
    const normalized = normalizeRouteVariant(entry);
    if (normalized) {
      variants.push(normalized);
    }
  }

  const chosen =
    (resolutionKind === 'variant' && !retired ? resolutionVariant : null) ??
    (requestedVariant
      ? variants.find(
          (v) =>
            ownProp(v as unknown as Record<string, unknown>, 'variant_key') ===
            requestedVariant
        )
      : undefined) ??
    // The Item's default size while it has a price, else the first priced
    // size, so the first view never says "sold out" beside a "from" price.
    variants.find((v) => {
      const rec = v as unknown as Record<string, unknown>;
      const vid = readSafeNonEmptyString(ownProp(rec, 'id'));
      const minPrice = readFiniteNumberOrZero(ownProp(rec, 'min_price'));
      return (
        defaultVariantId !== null && vid === defaultVariantId && minPrice > 0
      );
    }) ??
    variants.find((v) => {
      const rec = v as unknown as Record<string, unknown>;
      return readFiniteNumberOrZero(ownProp(rec, 'min_price')) > 0;
    }) ??
    variants.find((v) => {
      const rec = v as unknown as Record<string, unknown>;
      const vid = readSafeNonEmptyString(ownProp(rec, 'id'));
      return defaultVariantId !== null && vid === defaultVariantId;
    }) ??
    (readOwnZero(variants) as RateItemVariant | undefined);
  if (!chosen) return { kind: 'not_found' };

  const chosenRecord = chosen as unknown as Record<string, unknown>;
  const chosenSlug = readSafeNonEmptyString(ownProp(chosenRecord, 'slug'));
  const chosenKey = readSafeNonEmptyString(
    ownProp(chosenRecord, 'variant_key')
  );
  if (!chosenSlug || !chosenKey) return { kind: 'not_found' };

  return {
    kind: 'render',
    variantSlug: chosenSlug,
    itemSlug,
    variantKey: chosenKey,
    item,
    variants,
  };
}

export const ITEM_VARIANT_SLUG_SUFFIX = '-([0-9]+(gb|tb)|standard|unknown)';
const trailingVariant = new RegExp(ITEM_VARIANT_SLUG_SUFFIX + '$', 'i');

/**
 * The Item slug an old variant slug most likely belongs to, by the rule M1
 * uses to create Items (`rate.item_slug_from_master`): the trailing size or
 * `-standard` / `-unknown` segment dropped. Used to bust the Item page's cache
 * when a variant changes; a collision-suffixed Item slug is busted by its own
 * revalidation.
 */
export function itemSlugFromVariantSlug(slug: string): string {
  if (typeof slug !== 'string' || hasLoneSurrogate(slug)) return '';
  const clean = slug.trim();
  if (!clean || clean.length > MAX_ID_LENGTH || isUnsafeObjectKey(clean)) {
    return '';
  }
  const stripped = clean.replace(trailingVariant, '');
  const result = stripped || clean;
  return isUnsafeObjectKey(result) ? '' : result;
}
