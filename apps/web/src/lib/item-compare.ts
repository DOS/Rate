// Compare, versus and watchlist per Item (DOS/Rate#1156; design doc
// `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, 5.1). Pure: the
// server layer resolves slugs and applies these only while
// `RATE_ITEM_MODEL` is on.

/** The Item and variant fields these plans read. */
export interface CompareItem {
  id: string;
  slug: string;
  default_variant_id: string | null;
}
export interface CompareVariant {
  id: string;
  slug: string;
  variant_key: string;
}

/** What a compare slug resolves to (the shape of `resolveCatalogSlug`). */
export type CompareResolution =
  | { kind: 'item'; item: CompareItem; variants: readonly CompareVariant[] }
  | {
      kind: 'variant';
      item: CompareItem;
      variant: CompareVariant;
      variants: readonly CompareVariant[];
      retired: boolean;
    }
  | { kind: 'unlinked' }
  | null;

// `slug@256gb` pins a size (design doc 5.1); the key is the literal segment.
const PIN_REGEX = /^([a-z0-9][a-z0-9._-]{0,159})@([a-z0-9][a-z0-9-]{0,40})$/i;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_SCAN = 5_000;
const MAX_TEXT_LEN = 1_024;
const MAX_VERSUS_PATH_LEN = 512;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

function safeOwnProp(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function readOwnSlugMapEntry(record: unknown, key: string): unknown {
  if (!isPlainRecord(record)) return undefined;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(record);
  } catch {
    return undefined;
  }
  if (proto !== null && UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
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

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function readOwnArrayItems(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  const out: unknown[] = [];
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
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function readOwnArrayElement(raw: unknown, index: number): unknown {
  if (!safeIsArray(raw) || !Number.isSafeInteger(index) || index < 0) {
    return undefined;
  }
  const length = safeArrayLength(raw);
  if (index >= length) return undefined;
  const key = String(index);
  try {
    return Object.hasOwn(raw, key) ? raw[index] : undefined;
  } catch {
    return undefined;
  }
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

function sanitizeText(value: unknown, maxLen = MAX_TEXT_LEN): string {
  if (typeof value !== 'string') return '';
  return truncateUtf16Safe(value.replace(LONE_SURROGATE_RE, ''), maxLen);
}

/** A compare token: an Item or variant slug, optionally pinned to a size. */
export function parseCompareToken(
  raw: string,
  /**
   * Keep the slug's letter case, for the exact catalogue lookup (an Item
   * slug with capitals, DOS/Rate#1383). The size key is always lower case.
   */
  keepCase = false
): {
  slug: string;
  variantKey: string | null;
} {
  const trimmed = sanitizeText(raw).trim();
  const clean = keepCase === true ? trimmed : trimmed.toLowerCase();
  const pinned = PIN_REGEX.exec(clean);
  return pinned
    ? { slug: pinned[1]!, variantKey: pinned[2]!.toLowerCase() }
    : { slug: clean, variantKey: null };
}

/** The size an Item shows: the pinned one, else its default, else its first. */
export function pickItemVariant(
  item: CompareItem,
  variants: readonly CompareVariant[],
  variantKey: string | null
): CompareVariant | null {
  if (!isPlainRecord(item)) return null;
  const rawDefaultId = safeOwnProp(item, 'default_variant_id');
  const defaultVariantId =
    typeof rawDefaultId === 'string' &&
    rawDefaultId.length > 0 &&
    !HAS_LONE_SURROGATE_RE.test(rawDefaultId)
      ? rawDefaultId
      : null;
  const safeVariantKey =
    typeof variantKey === 'string' &&
    variantKey.length > 0 &&
    !HAS_LONE_SURROGATE_RE.test(variantKey)
      ? variantKey
      : null;
  const ownVariants = readOwnArrayItems(variants);
  let pinnedMatch: CompareVariant | null = null;
  let defaultMatch: CompareVariant | null = null;
  let firstValid: CompareVariant | null = null;
  for (let i = 0; i < ownVariants.length; i += 1) {
    const candidate = ownVariants[i];
    if (!isPlainRecord(candidate)) continue;
    const candidateId = safeOwnProp(candidate, 'id');
    const candidateSlug = safeOwnProp(candidate, 'slug');
    if (typeof candidateId !== 'string' || typeof candidateSlug !== 'string') {
      continue;
    }
    const typed = candidate as unknown as CompareVariant;
    if (!firstValid) firstValid = typed;
    if (
      !pinnedMatch &&
      safeVariantKey &&
      safeOwnProp(candidate, 'variant_key') === safeVariantKey
    ) {
      pinnedMatch = typed;
    }
    if (!defaultMatch && defaultVariantId && candidateId === defaultVariantId) {
      defaultMatch = typed;
    }
  }
  return pinnedMatch ?? defaultMatch ?? firstValid ?? null;
}

/**
 * The variant a compare token compares, with its Item: an Item slug gives
 * its pinned or default size, an old variant slug itself (a retired size
 * gives the Item's default), a master with no Item itself.
 */
export function compareTarget(
  resolution: CompareResolution,
  token: { slug: string; variantKey: string | null }
): {
  variantSlug: string;
  itemId: string | null;
  itemSlug: string | null;
} | null {
  if (!isPlainRecord(resolution) || !isPlainRecord(token)) return null;
  const kind = safeOwnProp(resolution, 'kind');
  const rawTokenSlug = safeOwnProp(token, 'slug');
  const rawTokenVariantKey = safeOwnProp(token, 'variantKey');
  const safeTokenVariantKey =
    typeof rawTokenVariantKey === 'string' &&
    rawTokenVariantKey.length > 0 &&
    !HAS_LONE_SURROGATE_RE.test(rawTokenVariantKey)
      ? rawTokenVariantKey
      : null;
  if (kind === 'unlinked') {
    if (typeof rawTokenSlug !== 'string') return null;
    return {
      variantSlug: sanitizeText(rawTokenSlug),
      itemId: null,
      itemSlug: null,
    };
  }
  if (kind !== 'item' && kind !== 'variant') return null;
  const item = safeOwnProp(resolution, 'item');
  const variants = safeOwnProp(resolution, 'variants');
  if (!isPlainRecord(item)) return null;
  const itemId = safeOwnProp(item, 'id');
  const itemSlug = safeOwnProp(item, 'slug');
  if (typeof itemId !== 'string' || typeof itemSlug !== 'string') return null;
  const retired = safeOwnProp(resolution, 'retired') === true;
  const rawOwn =
    kind === 'variant' && !retired && !safeTokenVariantKey
      ? safeOwnProp(resolution, 'variant')
      : null;
  const own =
    isPlainRecord(rawOwn) && typeof safeOwnProp(rawOwn, 'slug') === 'string'
      ? (rawOwn as unknown as CompareVariant)
      : null;
  const variant =
    own ??
    pickItemVariant(
      item as unknown as CompareItem,
      variants as readonly CompareVariant[],
      safeTokenVariantKey
    );
  if (!variant) return null;
  const variantSlug = safeOwnProp(variant, 'slug');
  if (typeof variantSlug !== 'string') return null;
  return {
    variantSlug: sanitizeText(variantSlug),
    itemId: sanitizeText(itemId),
    itemSlug: sanitizeText(itemSlug),
  };
}

/**
 * Compare targets in request order, one per Item: a second token naming the
 * same Item is dropped (a same-Item pair is no comparison).
 */
export function dedupeCompareTargets<
  T extends { variantSlug: string; itemId: string | null },
>(targets: readonly (T | null)[]): T[] {
  const seenItems = new Set<string>();
  const seenSlugs = new Set<string>();
  const out: T[] = [];
  const ownTargets = readOwnArrayItems(targets);
  for (let i = 0; i < ownTargets.length; i += 1) {
    const t = ownTargets[i];
    if (!isPlainRecord(t)) continue;
    const variantSlug = safeOwnProp(t, 'variantSlug');
    if (
      typeof variantSlug !== 'string' ||
      HAS_LONE_SURROGATE_RE.test(variantSlug) ||
      seenSlugs.has(variantSlug)
    ) {
      continue;
    }
    const rawItemId = safeOwnProp(t, 'itemId');
    const itemId =
      typeof rawItemId === 'string' &&
      rawItemId.length > 0 &&
      !HAS_LONE_SURROGATE_RE.test(rawItemId)
        ? rawItemId
        : null;
    if (itemId && seenItems.has(itemId)) continue;
    if (itemId) seenItems.add(itemId);
    seenSlugs.add(variantSlug);
    appendItem(out, t as unknown as T);
  }
  return out;
}

/** True when `{a}-vs-{b}` parses back to exactly `a` and `b` (both exact and lower-cased). */
function versusRoundTrips(slugA: string, slugB: string): boolean {
  if (
    typeof slugA !== 'string' ||
    typeof slugB !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(slugA) ||
    HAS_LONE_SURROGATE_RE.test(slugB)
  ) {
    return false;
  }
  const joined = `${slugA}-vs-${slugB}`;
  const exact = joined.split('-vs-');
  const lower = joined.toLowerCase().split('-vs-');
  return (
    exact.length === 2 &&
    exact[0] === slugA &&
    exact[1] === slugB &&
    lower.length === 2 &&
    lower[0] === slugA.toLowerCase() &&
    lower[1] === slugB.toLowerCase()
  );
}

/**
 * A versus pair in its one canonical order: the two slugs sorted (without
 * regard to case). Each pair has a single URL; the other order 308s to it
 * (DOS/Rate#1367). When the sorted URL would not parse back to the same two
 * slugs (a slug ending in "-vs"), the other order is used if it does.
 */
export function canonicalVersusOrder(
  slugA: string,
  slugB: string
): [string, string] {
  const safeA = sanitizeText(slugA);
  const safeB = sanitizeText(slugB);
  const sorted: [string, string] =
    safeA.toLowerCase() <= safeB.toLowerCase()
      ? [safeA, safeB]
      : [safeB, safeA];
  if (versusRoundTrips(sorted[0], sorted[1])) return sorted;
  const reversed: [string, string] = [sorted[1], sorted[0]];
  return versusRoundTrips(reversed[0], reversed[1]) ? reversed : sorted;
}

/** True when the pair, in this order, makes a versus URL that parses back. */
export function isParseableVersusPair(slugA: string, slugB: string): boolean {
  return versusRoundTrips(slugA, slugB);
}

/**
 * The two compared products in the URL's order. The compare read does not
 * keep the order it was asked in, and the page, its title and its canonical
 * must not flip with it (DOS/Rate#1367). A side the read did not return
 * stays undefined, so the page 404s instead of comparing a product with
 * itself.
 */
export function inPairOrder<T extends { slug: string }>(
  compared: readonly T[],
  pair: readonly string[]
): [T | undefined, T | undefined] {
  const ownCompared = readOwnArrayItems(compared);
  const byLowerSlug = new Map<string, T>();
  for (let i = 0; i < ownCompared.length; i += 1) {
    const entry = ownCompared[i];
    if (!isPlainRecord(entry)) continue;
    const entrySlug = safeOwnProp(entry, 'slug');
    if (
      typeof entrySlug !== 'string' ||
      HAS_LONE_SURROGATE_RE.test(entrySlug)
    ) {
      continue;
    }
    const lower = entrySlug.toLowerCase();
    if (!byLowerSlug.has(lower)) {
      byLowerSlug.set(lower, entry as unknown as T);
    }
  }
  const rawFirst = readOwnArrayElement(pair, 0);
  const rawSecond = readOwnArrayElement(pair, 1);
  const first =
    typeof rawFirst === 'string' && !HAS_LONE_SURROGATE_RE.test(rawFirst)
      ? byLowerSlug.get(rawFirst.toLowerCase())
      : undefined;
  const second =
    typeof rawSecond === 'string' && !HAS_LONE_SURROGATE_RE.test(rawSecond)
      ? byLowerSlug.get(rawSecond.toLowerCase())
      : undefined;
  return [first, second];
}

// A catalogue slug as it may appear in a versus URL.
// Capitals allowed: an Item slug may carry them, and the requested URL is
// compared exactly with the canonical, so the canonical never redirects to
// itself (DOS/Rate#1383).
const VERSUS_URL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/**
 * The canonical versus URL when the request named the pair any other way
 * (the other order, other letter case), else null (DOS/Rate#1367).
 * `requested` is the `[versus]` param, which Next has already decoded, so a
 * percent-encoded alias renders with the canonical tag instead of a 308. A pair whose
 * canonical slugs are not plain catalogue slugs is not redirected: the page
 * 404s as before.
 */
export function versusAliasRedirect(
  requested: string,
  canonicalPath: string
): string | null {
  if (
    typeof requested !== 'string' ||
    typeof canonicalPath !== 'string' ||
    requested.length > MAX_VERSUS_PATH_LEN ||
    canonicalPath.length > MAX_VERSUS_PATH_LEN ||
    HAS_LONE_SURROGATE_RE.test(requested) ||
    HAS_LONE_SURROGATE_RE.test(canonicalPath) ||
    !canonicalPath.startsWith('/compare/')
  ) {
    return null;
  }
  const slugs = canonicalPath.slice('/compare/'.length).split('-vs-');
  if (
    slugs.length !== 2 ||
    !slugs.every(
      (slug) =>
        VERSUS_URL_SLUG.test(slug) &&
        !slug.includes('..') &&
        !slug.endsWith('.')
    )
  ) {
    return null;
  }
  return `/compare/${requested}` === canonicalPath ? null : canonicalPath;
}

/**
 * A catalogue lookup without regard to letter case, given an exact one: the
 * slug as typed first (an Item slug with capitals), then lower-cased (a
 * capitalised alias of a lower-case slug). Returns the slug it was found
 * under (DOS/Rate#1383).
 */
export async function lookupSlugAnyCase<T>(
  slug: string,
  lookupExact: (slug: string) => Promise<T | null>
): Promise<{ slug: string; found: T | null }> {
  const safeSlug = sanitizeText(slug);
  if (typeof lookupExact !== 'function') {
    return { slug: safeSlug, found: null };
  }
  const asTyped = await lookupExact(safeSlug);
  const lower = safeSlug.toLowerCase();
  if (asTyped || lower === safeSlug) return { slug: safeSlug, found: asTyped };
  return { slug: lower, found: await lookupExact(lower) };
}

// Matches resolveCatalogSlug's 120-char and sentinel bounds in rate-api.ts
// plus api-handler's prototype-key denylist so every Item slug emitted into a
// versus URL can be resolved back by slug.
const ITEM_ANSWER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_ITEM_SLUG_KEYS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'false',
  'true',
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

function isSafeVersusItemSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(slug) &&
    ITEM_ANSWER_SLUG_REGEX.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_ITEM_SLUG_KEYS.has(slug.toLowerCase())
  );
}

export type VersusPlan =
  /** Neither side has an Item: today's versus page. */
  | { kind: 'legacy' }
  | { kind: 'not_found' }
  /** An old variant pair: 308 to the Item pair. */
  | { kind: 'redirect'; to: string }
  | { kind: 'render'; slugA: string; slugB: string; canonical: string };

/**
 * A versus URL under Items (design doc 5.1): `{itemA}-vs-{itemB}`. An old
 * variant pair 308s to its Item pair; a same-Item pair is no versus.
 */
export function planVersusRoute(
  sideA: { slug: string; resolution: CompareResolution },
  sideB: { slug: string; resolution: CompareResolution }
): VersusPlan {
  if (!isPlainRecord(sideA) || !isPlainRecord(sideB)) {
    return { kind: 'not_found' };
  }
  const rawSlugA = safeOwnProp(sideA, 'slug');
  const rawSlugB = safeOwnProp(sideB, 'slug');
  if (
    typeof rawSlugA !== 'string' ||
    typeof rawSlugB !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(rawSlugA) ||
    HAS_LONE_SURROGATE_RE.test(rawSlugB)
  ) {
    return { kind: 'not_found' };
  }
  const resA = safeOwnProp(sideA, 'resolution') as CompareResolution;
  const resB = safeOwnProp(sideB, 'resolution') as CompareResolution;
  const a = compareTarget(resA, parseCompareToken(rawSlugA));
  const b = compareTarget(resB, parseCompareToken(rawSlugB));
  if (!a || !b) return { kind: 'not_found' };
  if (!a.itemId && !b.itemId) return { kind: 'legacy' };
  if (a.itemId && a.itemId === b.itemId) return { kind: 'not_found' };
  // A slug holding "-vs-" cannot be one side of a versus URL (it would not
  // parse back), so there is no versus page for that Item (#1275).
  if (
    a.itemSlug?.toLowerCase().includes('-vs-') ||
    b.itemSlug?.toLowerCase().includes('-vs-')
  ) {
    return { kind: 'not_found' };
  }
  // When an Item's stored slug fails versus slug validation (malformed, over
  // 120 chars, dot traversal or sentinel), fall back to the variant slug just
  // like versusHref so fallback 1v1 links render instead of 404ing (#1768).
  const urlSlugA =
    a.itemSlug && isSafeVersusItemSlug(a.itemSlug) ? a.itemSlug : a.variantSlug;
  const urlSlugB =
    b.itemSlug && isSafeVersusItemSlug(b.itemSlug) ? b.itemSlug : b.variantSlug;
  if (
    !isSafeVersusItemSlug(urlSlugA) ||
    !isSafeVersusItemSlug(urlSlugB) ||
    urlSlugA.toLowerCase().includes('-vs-') ||
    urlSlugB.toLowerCase().includes('-vs-')
  ) {
    return { kind: 'not_found' };
  }
  // One URL per pair, the slugs sorted; the other order 308s there (#1367).
  const swapped = canonicalVersusOrder(urlSlugA, urlSlugB)[0] !== urlSlugA;
  // Neither order makes a URL that parses back (a slug ending in "-vs"):
  // no versus page for it, as for a slug holding "-vs-" (#1275).
  if (
    !isParseableVersusPair(
      swapped ? urlSlugB : urlSlugA,
      swapped ? urlSlugA : urlSlugB
    )
  ) {
    return { kind: 'not_found' };
  }
  const [first, second] = swapped ? [b, a] : [a, b];
  const [firstSlug, secondSlug] = swapped
    ? [urlSlugB, urlSlugA]
    : [urlSlugA, urlSlugB];
  const canonical = `/compare/${firstSlug}-vs-${secondSlug}`;
  // Each side comes looked up as typed (then lower-cased) under the slug it
  // was found under, so the Item URL this redirects to resolves to itself
  // and renders: no loop for an Item slug with capitals (DOS/Rate#1383).
  if (firstSlug !== rawSlugA || secondSlug !== rawSlugB) {
    return { kind: 'redirect', to: canonical };
  }
  return {
    kind: 'render',
    slugA: first.variantSlug,
    slugB: second.variantSlug,
    canonical,
  };
}

function resolveVersusHrefSide(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  const safeSlug = sanitizeText(slug);
  const itemSlug = readOwnSlugMapEntry(itemSlugBySlug, safeSlug);
  return isSafeVersusItemSlug(itemSlug) &&
    !itemSlug.toLowerCase().includes('-vs-')
    ? itemSlug
    : safeSlug;
}

/**
 * The canonical versus URL for two catalogue slugs: the sides in sorted
 * order (#1367), each named by its Item when `itemSlugBySlug` maps it
 * (RATE_ITEM_MODEL on), so in-app links need no 308 hop (DOS/Rate#1290). A
 * side whose Item slug is unsafe or holds "-vs-" keeps its own slug.
 */
export function versusHref(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  const [first, second] = canonicalVersusOrder(
    resolveVersusHrefSide(slugA, itemSlugBySlug),
    resolveVersusHrefSide(slugB, itemSlugBySlug)
  );
  return `/compare/${first}-vs-${second}`;
}

/**
 * The Item slug a `/api/v1/rate/products/{slug}` answer names (its `item`,
 * RATE_ITEM_MODEL on), else the slug itself (DOS/Rate#1294, DOS/Rate#1768).
 */
export function itemSlugFromProductAnswer(json: unknown, slug: string): string {
  const item =
    safeOwnProp(json, 'ok') === true
      ? safeOwnProp(safeOwnProp(json, 'data'), 'item')
      : undefined;
  const itemSlug = safeOwnProp(item, 'slug');
  return isSafeVersusItemSlug(itemSlug) ? itemSlug : sanitizeText(slug);
}

/**
 * The product a `/api/v1/rate/products/{slug}` answer carries, with its full
 * spec sheet, or null when the answer is not that product's (DOS/Rate#1515).
 */
export function productFromProductAnswer<T extends { slug: string }>(
  json: unknown,
  slug: string
): T | null {
  if (
    typeof slug !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(slug) ||
    !isPlainRecord(json) ||
    safeOwnProp(json, 'ok') !== true
  ) {
    return null;
  }
  const data = safeOwnProp(json, 'data');
  if (!isPlainRecord(data)) {
    return null;
  }
  const product = safeOwnProp(data, 'product');
  if (!isPlainRecord(product)) {
    return null;
  }
  return safeOwnProp(product, 'slug') === slug ? (product as T) : null;
}
