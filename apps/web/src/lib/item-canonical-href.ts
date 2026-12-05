import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from './rate-domain-core';
import { cleanVariantKey } from './variant-key';

const CANONICAL_ITEM_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,256}$/;

export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

export function stripControlAndTrim(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\p{Cc}+/gu, '').trim() : '';
}

export function isUnsafeCatalogSlugKey(slug: string): boolean {
  const lower = slug.toLowerCase();
  switch (lower) {
    case '0':
    case 'null':
    case 'undefined':
    case 'nan':
    case 'none':
    case 'na':
    case 'infinity':
    case '-infinity':
    case 'false':
    case 'true':
    case '__proto__':
    case 'constructor':
    case 'prototype':
    case 'tostring':
    case 'tolocalestring':
    case 'valueof':
    case 'hasownproperty':
    case 'isprototypeof':
    case 'propertyisenumerable':
    case '__definegetter__':
    case '__definesetter__':
    case '__lookupgetter__':
    case '__lookupsetter__':
      return true;
    default:
      return (
        Object.prototype.hasOwnProperty.call(Object.prototype, slug) ||
        Object.prototype.hasOwnProperty.call(Object.prototype, lower)
      );
  }
}

function isSafeCanonicalItemSlug(slug: string): boolean {
  return (
    Boolean(slug) &&
    CANONICAL_ITEM_SLUG_REGEX.test(slug) &&
    !/^0+$/.test(slug) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    (!slug.includes('.') || /^[a-zA-Z0-9]/.test(slug)) &&
    !(slug in Object.prototype) &&
    !isUnsafeCatalogSlugKey(slug)
  );
}

export interface CanonicalItemHrefInput {
  /** Fallback master or variant slug when no linked Item slug exists. */
  slug: string;
  /** Master or listing category slug. */
  categorySlug?: string | null;
  /** Linked Item slug, when known. */
  itemSlug?: string | null;
  /** Linked Item's own category slug (overrides categorySlug when canonical). */
  itemCategorySlug?: string | null;
  /** Variant key of this master or offer (e.g. '256gb', 'unknown', 'standard'). */
  variantKey?: string | null;
  /** Published variant count for the Item (> 1 means multi-variant Item). */
  variantCount?: number | null;
}

export interface CanonicalItemTarget {
  href: string;
  categorySlug: CanonicalCategorySlug;
  itemSlug: string | null;
  variantKey: string | null;
}

/**
 * Resolve the canonical Item URL for a product or Deal Radar entry:
 * - Multi-variant Item -> `/{category}/{item-slug}?v={variant_key}` (omitting `?v=` for `unknown`).
 * - Single-variant / sizeless Item -> `/{category}/{item-slug}` without `?v=`.
 * - Unlinked master -> `/{category}/{master-slug}`.
 */
export function resolveCanonicalItemTarget(
  input: CanonicalItemHrefInput
): CanonicalItemTarget {
  if (!isPlainRecord(input)) {
    return {
      href: '/smartphones',
      categorySlug: 'smartphones',
      itemSlug: null,
      variantKey: null,
    };
  }
  const rawItemCategory = stripControlAndTrim(
    ownProp(input, 'itemCategorySlug')
  ).toLowerCase();
  const rawCategory = stripControlAndTrim(
    ownProp(input, 'categorySlug')
  ).toLowerCase();
  const categorySlug: CanonicalCategorySlug = isCanonicalCategorySlug(
    rawItemCategory
  )
    ? rawItemCategory
    : isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : 'smartphones';

  const rawSlug = stripControlAndTrim(ownProp(input, 'slug'));
  const safeFallbackSlug = isSafeCanonicalItemSlug(rawSlug) ? rawSlug : '';
  const rawItemSlug = stripControlAndTrim(ownProp(input, 'itemSlug'));
  const safeItemSlug = isSafeCanonicalItemSlug(rawItemSlug) ? rawItemSlug : '';
  const targetSlug = safeItemSlug || safeFallbackSlug;

  const rawVariantKey = cleanVariantKey(ownProp(input, 'variantKey'));
  const rawVariantCount = ownProp(input, 'variantCount');
  const hasExplicitVariantCount =
    typeof rawVariantCount === 'number' && Number.isFinite(rawVariantCount);
  const isMultiVariant = hasExplicitVariantCount
    ? (rawVariantCount as number) > 1
    : Boolean(
        safeItemSlug &&
        safeFallbackSlug &&
        safeItemSlug.toLowerCase() !== safeFallbackSlug.toLowerCase() &&
        rawVariantKey &&
        rawVariantKey !== 'standard' &&
        rawVariantKey !== 'default'
      );

  const variantKey =
    safeItemSlug &&
    isMultiVariant &&
    rawVariantKey &&
    rawVariantKey !== 'unknown'
      ? rawVariantKey
      : null;

  const baseHref = targetSlug
    ? `/${categorySlug}/${encodeURIComponent(targetSlug)}`
    : `/${categorySlug}`;

  return {
    href: variantKey
      ? `${baseHref}?v=${encodeURIComponent(variantKey)}`
      : baseHref,
    categorySlug,
    itemSlug: safeItemSlug || null,
    variantKey,
  };
}

export function resolveCanonicalItemHref(
  input: CanonicalItemHrefInput
): string {
  return resolveCanonicalItemTarget(input).href;
}
