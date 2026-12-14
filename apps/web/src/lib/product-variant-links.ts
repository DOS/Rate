/**
 * The product page's variant links with the Item flag off: the other
 * published masters of the same model, by `brand:model:` key prefix
 * (DOS/Rate#1436).
 */
import { itemVariantLabel } from './item-page';
import { productMarketStats } from './product-market-stats';
import { getMasterProductCategorySlug } from './rate-domain-shell';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_SCAN = 5_000;
const MAX_TEXT_LEN = 512;
const MAX_MODEL_KEY_LEN = 256;
const MASTER_SIBLING_KEY_RE =
  /^([a-z0-9][a-z0-9-]{0,59}):([a-z0-9][a-z0-9.-]{0,119}):[a-z0-9.-]{1,60}$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItems<T>(raw: unknown, maxItems = MAX_ARRAY_SCAN): T[] {
  const out: T[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)] as T);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function ownString(obj: unknown, key: string, maxLen = MAX_TEXT_LEN): string {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : '';
}

function ownOptionalString(
  obj: unknown,
  key: string,
  maxLen = MAX_TEXT_LEN
): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : null;
}

function ownFiniteNonNegativeNumber(obj: unknown, key: string): number | null {
  const value = ownProp(obj, key);
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return normalizeZero(value);
}

function isSafeMap(value: unknown): value is ReadonlyMap<string, string> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return value instanceof Map && typeof value.get === 'function';
  } catch {
    return false;
  }
}

/**
 * The model part of a `brand:model:variant` key, "apple:iphone-16e:" for
 * "apple:iphone-16e:128gb": every variant of that model shares it. Empty for
 * a key of another shape, which has no variants to find. A key with "_" or
 * "%" gets none either: the prefix then needs no LIKE escaping
 * (DOS/Rate#1436).
 */
export function masterSiblingKeyPrefix(modelKey: unknown): string {
  if (
    typeof modelKey !== 'string' ||
    modelKey.length === 0 ||
    modelKey.length > MAX_MODEL_KEY_LEN ||
    HAS_LONE_SURROGATE_RE.test(modelKey)
  ) {
    return '';
  }
  const match = MASTER_SIBLING_KEY_RE.exec(modelKey);
  return match ? `${match[1]}:${match[2]}:` : '';
}

export interface ProductVariantLink {
  slug: string;
  /** Null for a variant whose size is not stated: the page labels it. */
  label: string | null;
  /** Lowest stored in-stock price, 0 when there is none. */
  minPrice: number;
  current: boolean;
}

interface SiblingRow {
  slug: string;
  name: string;
  variant_name?: string | null;
  model_key: string;
  storage_gb?: number | null;
  min_price?: unknown;
  max_price?: unknown;
  merchant_count?: unknown;
}

interface NormalizedSiblingRow {
  slug: string;
  name: string;
  variantName: string | null;
  modelKey: string;
  storageGb: number | null;
  minPrice: number;
}

function isUnknownModelKey(modelKey: string): boolean {
  return modelKey.endsWith(':unknown');
}

function safeMinPrice(row: Record<string, unknown>): number {
  const snapshot = Object.create(null) as {
    min_price?: unknown;
    max_price?: unknown;
    merchant_count?: unknown;
  };
  setOwnProperty(snapshot, 'min_price', ownProp(row, 'min_price'));
  setOwnProperty(snapshot, 'max_price', ownProp(row, 'max_price'));
  setOwnProperty(snapshot, 'merchant_count', ownProp(row, 'merchant_count'));
  try {
    const stats = productMarketStats(snapshot);
    const minPrice = stats.minPrice;
    return typeof minPrice === 'number' &&
      Number.isFinite(minPrice) &&
      minPrice > 0
      ? normalizeZero(minPrice)
      : 0;
  } catch {
    return 0;
  }
}

function normalizeSiblingRow(raw: unknown): NormalizedSiblingRow | null {
  if (!isPlainRecord(raw)) return null;
  const slug = ownString(raw, 'slug');
  if (!slug) return null;
  const name = ownString(raw, 'name');
  const modelKey = ownString(raw, 'model_key');
  const variantName = ownOptionalString(raw, 'variant_name');
  const storageGb = ownFiniteNonNegativeNumber(raw, 'storage_gb');
  return {
    slug,
    name,
    variantName,
    modelKey,
    storageGb,
    minPrice: safeMinPrice(raw),
  };
}

/**
 * The siblings whose category, resolved the way the product route resolves it
 * (category id, then the stored category hints), is the page's own: a link
 * under this category's path never 308s to another (DOS/Rate#1366, #1436).
 */
export function siblingsInCategory<
  T extends Parameters<typeof getMasterProductCategorySlug>[0],
>(
  siblings: readonly T[],
  categorySlug: string,
  categorySlugById: ReadonlyMap<string, string>
): T[] {
  if (typeof categorySlug !== 'string') return [];
  const targetSlug = truncateUtf16Safe(
    sanitizeLoneSurrogates(categorySlug),
    MAX_TEXT_LEN
  );
  if (!targetSlug) return [];

  const safeMap: ReadonlyMap<string, string> = isSafeMap(categorySlugById)
    ? categorySlugById
    : new Map<string, string>();
  const items = readOwnArrayItems<T>(siblings);
  const matched: T[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const row = items[i];
    if (!isPlainRecord(row)) continue;
    try {
      if (getMasterProductCategorySlug(row, safeMap) === targetSlug) {
        appendItem(matched, row);
      }
    } catch {
      // Skip rows with throwing getters or malformed nested records.
    }
  }
  return matched;
}

/**
 * One link per variant of the page's own master, smallest storage first, the
 * current one marked; null when there is no other variant to offer, and the
 * area collapses. The current master is passed in itself, so a bounded read
 * that left it out still counts it. The siblings are of its category
 * (siblingsInCategory), so every link stays under its path. A variant whose size is not
 * stated (`:unknown`) is no choice to offer and is left out, unless it is the
 * page's own. Two variants with the same label (colours with no name of their
 * own) fall back to their full names.
 */
export function buildProductVariantLinks(
  current: SiblingRow,
  siblings: readonly SiblingRow[]
): ProductVariantLink[] | null {
  const normalizedCurrent = normalizeSiblingRow(current);
  if (!normalizedCurrent) return null;

  const seenSlugs = new Set<string>();
  const rows: NormalizedSiblingRow[] = [];

  seenSlugs.add(normalizedCurrent.slug);
  appendItem(rows, normalizedCurrent);

  const safeSiblings = readOwnArrayItems<unknown>(siblings);
  for (let i = 0; i < safeSiblings.length; i += 1) {
    const candidate = normalizeSiblingRow(safeSiblings[i]);
    if (!candidate) continue;
    if (seenSlugs.has(candidate.slug)) continue;
    if (
      candidate.slug !== normalizedCurrent.slug &&
      isUnknownModelKey(candidate.modelKey)
    ) {
      continue;
    }
    seenSlugs.add(candidate.slug);
    appendItem(rows, candidate);
  }

  if (rows.length < 2) return null;

  rows.sort(
    (a, b) =>
      (a.storageGb ?? Number.MAX_SAFE_INTEGER) -
        (b.storageGb ?? Number.MAX_SAFE_INTEGER) || a.slug.localeCompare(b.slug)
  );

  const labels: (string | null)[] = [];
  const labelCounts = new Map<string, number>();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    let label: string | null = null;
    if (!(
      isUnknownModelKey(row.modelKey) &&
      !row.variantName?.trim() &&
      !row.storageGb
    )) {
      try {
        const computed = itemVariantLabel({
          variant_key: row.modelKey.slice(row.modelKey.lastIndexOf(':') + 1),
          variant_name: row.variantName,
          storage_gb: row.storageGb,
        });
        label =
          typeof computed === 'string'
            ? sanitizeLoneSurrogates(computed)
            : null;
      } catch {
        label = null;
      }
    }
    appendItem(labels, label);
    if (label !== null) {
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
  }

  const links: ProductVariantLink[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const label = labels[i] ?? null;
    const isUnique = label === null || (labelCounts.get(label) ?? 0) <= 1;
    appendItem(links, {
      slug: row.slug,
      label: isUnique ? label : row.name,
      minPrice: row.minPrice,
      current: row.slug === normalizedCurrent.slug,
    });
  }
  return links;
}
