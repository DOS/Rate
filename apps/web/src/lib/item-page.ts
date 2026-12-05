/**
 * Pure helpers for the product page per Item (DOS/Rate#1154, #1819; design doc
 * `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, section 5.1).
 */
import { freshMarketStats, productMarketStats } from './product-market-stats';
import { catalogRowSlug } from './item-directory';
import {
  isPhysicalProductCategory,
  type ProductNotesItemList,
  type VerifiedReviewJsonLdNode,
} from './seo';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from './rate-domain-core';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  parseCompareToken,
  versusHref,
} from './item-compare';

/** The `?v=` value shape the redirects write (a literal `variant_key`). */
const VARIANT_KEY_REGEX = /^[a-z0-9][a-z0-9-]{0,40}$/;

const DANGEROUS_RECORD_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function copyOwnRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_RECORD_KEYS.has(key)) continue;
    copy[key] = ownProp(obj, key);
  }
  return copy;
}

function copyNonEmptyOwnRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  const copy = copyOwnRecord(value);
  return Object.keys(copy).length > 0 ? copy : null;
}

function readFiniteNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function isIterableCollection(value: unknown): value is Iterable<unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    Symbol.iterator in (value as object) &&
    typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
  );
}

export function cleanVariantKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return VARIANT_KEY_REGEX.test(clean) ? clean : null;
}

/**
 * A variant's display label: its stored name, else its size from storage
 * (1024 GB reads as 1TB), else the key itself. Labels are never keys (4.2).
 */
export function itemVariantLabel(variant: {
  variant_key: string;
  variant_name?: string | null;
  storage_gb?: number | null;
}): string {
  if (!isPlainRecord(variant)) return '';
  const rawName = ownProp(variant, 'variant_name');
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name) return name;
  const gb = readFiniteNumber(ownProp(variant, 'storage_gb'));
  if (Number.isFinite(gb) && gb > 0) {
    return gb >= 1024 && gb % 1024 === 0 ? `${gb / 1024}TB` : `${gb}GB`;
  }
  const rawVariantKey = ownProp(variant, 'variant_key');
  const variantKey = typeof rawVariantKey === 'string' ? rawVariantKey : '';
  const sized = /^(\d+)(gb|tb)$/i.exec(variantKey);
  if (sized) {
    const n = Number(sized[1]);
    return sized[2]!.toLowerCase() === 'gb' && n >= 1024 && n % 1024 === 0
      ? `${n / 1024}TB`
      : `${n}${sized[2]!.toUpperCase()}`;
  }
  return variantKey;
}

/**
 * The Item's "from" stats over its sized variants only: the cheapest priced
 * size, the top of the dearest, and the most sellers any one size has (a
 * floor for distinct sellers). Listings whose size is not stated never count
 * (Q2); the Item row's merchant_count includes them, so it is not used.
 */
export function itemFromStats(
  variants: readonly {
    min_price?: number | null;
    max_price?: number | null;
    merchant_count?: number | null;
  }[]
): { minPrice: number; maxPrice: number; sellerCount: number } {
  if (!Array.isArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const priced = variants.filter((v): v is Record<string, unknown> => {
    if (!isPlainRecord(v)) return false;
    const minPrice = readFiniteNumber(ownProp(v, 'min_price'));
    return Number.isFinite(minPrice) && minPrice > 0;
  });
  if (priced.length === 0) return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  const minPrice = Math.min(
    ...priced.map((v) => readFiniteNumber(ownProp(v, 'min_price')))
  );
  const maxPrice = Math.max(
    ...priced.map((v) => {
      const min = readFiniteNumber(ownProp(v, 'min_price'));
      const max = readFiniteNumber(ownProp(v, 'max_price'));
      return Math.max(Number.isFinite(max) ? max : 0, min);
    })
  );
  const sellerCount = Math.max(
    1,
    ...priced.map((v) => {
      const count = readFiniteNumber(ownProp(v, 'merchant_count'));
      return Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    })
  );
  return { minPrice, maxPrice, sellerCount };
}

/**
 * {@link itemFromStats} over sizes whose stored stats are first stripped of
 * stale offers (DOS/Rate#2531), so the hero, the structured data and the page
 * metadata of an Item agree with the price strip of each size.
 */
export function freshItemFromStats(
  variants: readonly {
    product: Parameters<typeof productMarketStats>[0];
    offers: Parameters<typeof freshMarketStats>[1];
  }[],
  now: number = Date.now()
): { minPrice: number; maxPrice: number; sellerCount: number } {
  if (!Array.isArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  return itemFromStats(
    variants.map((v) => {
      if (!isPlainRecord(v)) {
        return { min_price: 0, max_price: 0, merchant_count: 0 };
      }
      const rawProduct = ownProp(v, 'product');
      const rawOffers = ownProp(v, 'offers');
      const product = isPlainRecord(rawProduct)
        ? (copyOwnRecord(rawProduct) as Parameters<
            typeof productMarketStats
          >[0])
        : null;
      const offers = Array.isArray(rawOffers)
        ? (rawOffers as Parameters<typeof freshMarketStats>[1])
        : [];
      const s = freshMarketStats(productMarketStats(product), offers, now);
      return {
        min_price: s.minPrice,
        max_price: s.maxPrice,
        merchant_count: s.sellerCount,
      };
    })
  );
}

/**
 * {@link freshItemFromStats} for a caller that has only the Item's sizes, such
 * as the OG card (DOS/Rate#2599): `read` loads one size's product and offers
 * (null when it has none). A size whose read fails, or has no product, keeps the
 * stored stats of its variant row, so one bad read never loses the card.
 */
export async function freshItemGroupStats(
  variants: readonly {
    min_price?: number | null;
    max_price?: number | null;
    merchant_count?: number | null;
  }[],
  read: (variant: never) => Promise<{
    product: Parameters<typeof productMarketStats>[0];
    offers: Parameters<typeof freshMarketStats>[1];
  } | null>,
  now: number = Date.now()
): Promise<{ minPrice: number; maxPrice: number; sellerCount: number }> {
  if (!Array.isArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const stats = await Promise.all(
    variants.map(async (variant) => {
      if (!isPlainRecord(variant)) {
        return { min_price: 0, max_price: 0, merchant_count: 0 };
      }
      try {
        const size = await read(variant as never);
        if (!isPlainRecord(size)) return variant;
        const rawProduct = ownProp(size, 'product');
        const rawOffers = ownProp(size, 'offers');
        const product = isPlainRecord(rawProduct)
          ? (copyOwnRecord(rawProduct) as Parameters<
              typeof productMarketStats
            >[0])
          : null;
        const offers = Array.isArray(rawOffers)
          ? (rawOffers as Parameters<typeof freshMarketStats>[1])
          : [];
        const s = freshMarketStats(productMarketStats(product), offers, now);
        return {
          min_price: s.minPrice,
          max_price: s.maxPrice,
          merchant_count: s.sellerCount,
        };
      } catch {
        return variant;
      }
    })
  );
  return itemFromStats(stats);
}

/** Category peers without the Item's own sizes: a sibling is no competitor. */
export function withoutItemSiblings<T extends { slug: string }>(
  peers: readonly T[],
  siblingSlugs: Iterable<string>
): T[] {
  if (!Array.isArray(peers)) return [];
  const skip = new Set<string>();
  if (isIterableCollection(siblingSlugs)) {
    for (const slug of siblingSlugs) {
      if (typeof slug === 'string') skip.add(slug);
    }
  }
  return peers.filter((peer) => {
    if (!isPlainRecord(peer)) return false;
    const slug = ownProp(peer, 'slug');
    return typeof slug === 'string' && !skip.has(slug);
  });
}

export interface ItemPeerCurrentContext {
  productId?: string | null;
  productSlug: string;
  itemSlug?: string | null;
  siblingSlugs?: Iterable<string>;
  siblingIds?: Iterable<string>;
}

const COMPARE_PIN_TOKEN_REGEX =
  /^[a-z0-9][a-z0-9._-]{0,159}@[a-z0-9][a-z0-9-]{0,40}$/i;
const SAFE_CATALOG_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,120}$/;
const UNSAFE_CATALOG_SLUG_KEYS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'infinity',
  '-infinity',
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

function stripControlAndTrim(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\p{Cc}+/gu, '').trim() : '';
}

function isSafeCatalogSlugToken(slug: string): boolean {
  return (
    Boolean(slug) &&
    SAFE_CATALOG_SLUG_REGEX.test(slug) &&
    !/^0+$/.test(slug) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !(slug in Object.prototype) &&
    !UNSAFE_CATALOG_SLUG_KEYS.has(slug.toLowerCase())
  );
}

function isValidVersusSlugToken(slug: string): boolean {
  return (
    Boolean(slug) &&
    itemSlugFromProductAnswer({ ok: true, data: { item: { slug } } }, '') ===
      slug
  );
}

// Dotted dynamic page slugs in `proxy.ts` / `next.config.mjs` require a leading
// ASCII alphanumeric character (`DOS/Rate#1807`); undotted detail slugs also
// allow leading `_` or `-` matching `resolveCatalogSlug` (#1834).
function isRoutableDetailSlugToken(slug: string): boolean {
  return (
    isSafeCatalogSlugToken(slug) &&
    (!slug.includes('.') || /^[a-zA-Z0-9]/.test(slug))
  );
}

// `/compare` tokens must satisfy both `SLUG_REGEX` / `PIN_REGEX` (leading
// `[a-zA-Z0-9]`) and `isSafeCatalogSlugToken` sentinel bounds (#1834).
function isValidCompareSlugToken(slug: string): boolean {
  return isSafeCatalogSlugToken(slug) && isValidVersusSlugToken(slug);
}

function setOwnSlugEntry(
  map: Record<string, string>,
  key: string,
  value: string
): void {
  if (key === '__proto__') {
    Object.defineProperty(map, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    map[key] = value;
  }
}

function getOwnSlugEntry(
  map: Readonly<Record<string, string>> | null | undefined,
  key: string
): string | undefined {
  if (!isPlainRecord(map) || !key) {
    return undefined;
  }
  const clean = stripControlAndTrim(ownProp(map, key));
  return clean.length > 0 ? clean : undefined;
}

/**
 * The canonical slug a catalogue row links to under `/{category}/{slug}`:
 * its Item slug when valid for detail routes (preserving mixed case, dots and
 * leading underscores, matching `resolveCatalogSlug`), falling back to the
 * validated variant slug when unlinked or malformed, or `''` when neither is a
 * safe catalogue slug (DOS/Rate#1819, #1834).
 */
export function resolveCanonicalPeerSlug(row: {
  slug: string;
  item_slug?: string | null;
}): string {
  if (!isPlainRecord(row)) return '';
  const rawFallback = stripControlAndTrim(ownProp(row, 'slug'));
  const safeFallback = isRoutableDetailSlugToken(rawFallback)
    ? rawFallback
    : '';
  const rawItemSlug = stripControlAndTrim(ownProp(row, 'item_slug'));
  const candidate = stripControlAndTrim(
    catalogRowSlug({
      slug: safeFallback,
      ...(rawItemSlug ? { item_slug: rawItemSlug } : {}),
    })
  );
  if (candidate && isRoutableDetailSlugToken(candidate)) {
    return candidate;
  }
  return safeFallback;
}

const CANONICAL_ITEM_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,256}$/;

function isSafeCanonicalRouteSlug(slug: string): boolean {
  return (
    Boolean(slug) &&
    CANONICAL_ITEM_SLUG_REGEX.test(slug) &&
    !/^0+$/.test(slug) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    (!slug.includes('.') || /^[a-zA-Z0-9]/.test(slug)) &&
    !(slug in Object.prototype) &&
    !UNSAFE_CATALOG_SLUG_KEYS.has(slug.toLowerCase())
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
  const safeFallbackSlug = isSafeCanonicalRouteSlug(rawSlug) ? rawSlug : '';
  const rawItemSlug = stripControlAndTrim(ownProp(input, 'itemSlug'));
  const safeItemSlug = isSafeCanonicalRouteSlug(rawItemSlug) ? rawItemSlug : '';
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

/**
 * Category peers excluding the current product and every variant of its Item,
 * deduplicated so at most one entry per rival Item remains (DOS/Rate#1819).
 */
export function withoutCurrentItemPeers<
  T extends {
    id?: string;
    slug: string;
    item_slug?: string;
    item_variants?: readonly { id: string }[];
  },
>(peers: readonly T[], current: ItemPeerCurrentContext): T[] {
  if (!Array.isArray(peers)) return [];
  const skipSlugs = new Set<string>();
  const addSlug = (raw: unknown) => {
    const clean = stripControlAndTrim(raw).toLowerCase();
    if (clean) skipSlugs.add(clean);
  };
  const skipIds = new Set<string>();
  const addId = (raw: unknown) => {
    const clean = stripControlAndTrim(raw);
    if (clean) skipIds.add(clean);
  };
  if (isPlainRecord(current)) {
    addSlug(ownProp(current, 'productSlug'));
    addSlug(ownProp(current, 'itemSlug'));
    const siblingSlugs = ownProp(current, 'siblingSlugs');
    if (isIterableCollection(siblingSlugs)) {
      for (const s of siblingSlugs) addSlug(s);
    }
    addId(ownProp(current, 'productId'));
    const siblingIds = ownProp(current, 'siblingIds');
    if (isIterableCollection(siblingIds)) {
      for (const id of siblingIds) addId(id);
    }
  }

  const seenRivals = new Set<string>();
  const out: T[] = [];
  for (const peer of peers) {
    const peerRecord: unknown = peer;
    if (!isPlainRecord(peerRecord)) continue;
    const rawPeerSlug = ownProp(peerRecord, 'slug');
    if (typeof rawPeerSlug !== 'string') continue;
    const rawSlug = stripControlAndTrim(rawPeerSlug);
    if (!rawSlug) continue;
    const peerId = stripControlAndTrim(ownProp(peerRecord, 'id'));
    if (peerId && skipIds.has(peerId)) continue;
    if (skipSlugs.has(rawSlug.toLowerCase())) continue;

    const rawItemSlug = stripControlAndTrim(ownProp(peerRecord, 'item_slug'));
    if (rawItemSlug && skipSlugs.has(rawItemSlug.toLowerCase())) continue;
    const rawVariants = ownProp(peerRecord, 'item_variants');
    if (
      Array.isArray(rawVariants) &&
      rawVariants.some((v) => {
        if (!isPlainRecord(v)) return false;
        const vid = stripControlAndTrim(ownProp(v, 'id'));
        return Boolean(vid) && skipIds.has(vid);
      })
    ) {
      continue;
    }

    const dedupeKey = resolveCanonicalPeerSlug(peer).toLowerCase();
    if (!dedupeKey || seenRivals.has(dedupeKey)) continue;
    seenRivals.add(dedupeKey);
    out.push(peer);
  }
  return out;
}

/**
 * Variant-slug to Item-slug map for in-app 1v1 versus links on a product page,
 * or null when neither the current product nor any peer carries an Item slug.
 */
export function buildPeerItemSlugMap(
  current: { slug: string; itemSlug?: string | null },
  peers: readonly { slug: string; item_slug?: string | null }[]
): Record<string, string> | null {
  const map = Object.create(null) as Record<string, string>;
  let count = 0;
  if (isPlainRecord(current)) {
    const currentSlug = stripControlAndTrim(ownProp(current, 'slug'));
    const currentItem = stripControlAndTrim(ownProp(current, 'itemSlug'));
    if (currentSlug && currentItem) {
      setOwnSlugEntry(map, currentSlug, currentItem);
      count++;
    }
  }
  if (Array.isArray(peers)) {
    for (const peer of peers) {
      if (!isPlainRecord(peer)) continue;
      const rawSlug = ownProp(peer, 'slug');
      if (typeof rawSlug !== 'string') continue;
      const slug = stripControlAndTrim(rawSlug);
      const itemSlug = stripControlAndTrim(ownProp(peer, 'item_slug'));
      if (slug && itemSlug && !getOwnSlugEntry(map, slug)) {
        setOwnSlugEntry(map, slug, itemSlug);
        count++;
      }
    }
  }
  return count > 0 ? map : null;
}

export interface ResolvePeerVersusOptions {
  /**
   * True when peer Item link grouping fell back to ungrouped master rows, so a
   * missing entry in `itemSlugBySlug` may hide an unresolvable `-vs-` Item or
   * a same-Item sibling (#1834).
   */
  degraded?: boolean;
}

/**
 * True when peer Item link grouping fell back to ungrouped master rows, or
 * when an Item detail route has no active peer Item grouping, so 1v1 links
 * cannot assume a raw peer row is genuinely unlinked (#1834).
 */
export function isPeerItemGroupingDegraded(input: {
  currentItemSlug?: string | null;
  itemModelActive: boolean;
  degraded: boolean;
}): boolean {
  if (!isPlainRecord(input)) return false;
  return (
    Boolean(ownProp(input, 'degraded')) ||
    (Boolean(stripControlAndTrim(ownProp(input, 'currentItemSlug'))) &&
      !ownProp(input, 'itemModelActive'))
  );
}

/**
 * Canonical, guarded `/compare/<a-vs-b>` link for two catalogue rows, or null
 * when peer Item grouping is degraded, the pair names the same Item, either
 * Item slug holds `-vs-`, or the resulting pair would not round-trip
 * `/compare/[versus]` parsing (#1819, #1834).
 */
export function resolvePeerVersusHref(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  options?: ResolvePeerVersusOptions
): string | null {
  if (isPlainRecord(options) && Boolean(ownProp(options, 'degraded'))) {
    return null;
  }
  const cleanA = stripControlAndTrim(slugA);
  const cleanB = stripControlAndTrim(slugB);
  if (!cleanA || !cleanB || cleanA.toLowerCase() === cleanB.toLowerCase()) {
    return null;
  }
  const safeItemSlugMap = isPlainRecord(itemSlugBySlug)
    ? (itemSlugBySlug as Readonly<Record<string, string>>)
    : null;
  const rawItemA = getOwnSlugEntry(safeItemSlugMap, cleanA);
  const rawItemB = getOwnSlugEntry(safeItemSlugMap, cleanB);
  if (
    rawItemA &&
    rawItemB &&
    rawItemA.toLowerCase() === rawItemB.toLowerCase()
  ) {
    return null;
  }
  // `planVersusRoute` returns `not_found` whenever either side's Item slug
  // contains `-vs-` (#1275), even if `versusHref` fell back to a variant slug.
  if (
    rawItemA?.toLowerCase().includes('-vs-') ||
    rawItemB?.toLowerCase().includes('-vs-')
  ) {
    return null;
  }
  const resolveSide = (slug: string, rawItem: string | undefined): string => {
    if (!rawItem) return slug;
    return isValidVersusSlugToken(rawItem) &&
      !rawItem.toLowerCase().includes('-vs-')
      ? rawItem
      : slug;
  };
  const sideA = resolveSide(cleanA, rawItemA);
  const sideB = resolveSide(cleanB, rawItemB);
  if (
    !isValidVersusSlugToken(sideA) ||
    !isValidVersusSlugToken(sideB) ||
    sideA.toLowerCase().includes('-vs-') ||
    sideB.toLowerCase().includes('-vs-') ||
    sideA.toLowerCase() === sideB.toLowerCase()
  ) {
    return null;
  }
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  if (
    !isParseableVersusPair(first, second) ||
    !isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  ) {
    return null;
  }
  return safeItemSlugMap
    ? versusHref(cleanA, cleanB, safeItemSlugMap)
    : versusHref(cleanA, cleanB);
}

export interface PeerCompareRowInput {
  id?: string;
  slug: string;
  item_slug?: string | null;
  variant_key?: string | null;
  item_variants?: readonly { id: string; variant_key: string }[];
}

/**
 * Multi-item `/compare?slugs=` token for a product or grouped Item row: pins
 * multi-size Items (including shared-slug Items) as `itemSlug@variantKey` so
 * compare resolves the exact standing size, falling back to the safe variant
 * slug when an Item slug (e.g. leading underscore) is outside `/compare` token
 * syntax (#1819, #1834).
 */
export function resolvePeerCompareToken(row: PeerCompareRowInput): string {
  if (!isPlainRecord(row)) return '';
  const rawSlug = stripControlAndTrim(ownProp(row, 'slug'));
  const safeCompareSlug = isValidCompareSlugToken(rawSlug) ? rawSlug : '';
  const rawItemSlug = stripControlAndTrim(ownProp(row, 'item_slug'));
  const compareItemSlug =
    rawItemSlug && isValidCompareSlugToken(rawItemSlug) ? rawItemSlug : '';
  const itemVariants = ownProp(row, 'item_variants');
  const rowVariantKey = cleanVariantKey(ownProp(row, 'variant_key'));
  if (
    compareItemSlug &&
    ((Array.isArray(itemVariants) && itemVariants.length > 1) ||
      Boolean(rowVariantKey))
  ) {
    const cleanId = stripControlAndTrim(ownProp(row, 'id'));
    const matchedVariant =
      cleanId && Array.isArray(itemVariants)
        ? itemVariants.find(
            (v) =>
              isPlainRecord(v) &&
              stripControlAndTrim(ownProp(v, 'id')) === cleanId
          )
        : undefined;
    const matchedKey =
      rowVariantKey ??
      cleanVariantKey(
        isPlainRecord(matchedVariant)
          ? ownProp(matchedVariant, 'variant_key')
          : null
      );
    const pinned = matchedKey ? `${compareItemSlug}@${matchedKey}` : '';
    return pinned && COMPARE_PIN_TOKEN_REGEX.test(pinned)
      ? pinned
      : safeCompareSlug;
  }
  return compareItemSlug || safeCompareSlug;
}

export interface PeerCompareLink {
  href: string;
  count: number;
  tokens: readonly string[];
}

/**
 * Multi-item `/compare` link with `cat=<categorySlug>`, `variant.<token>`
 * fallback hints, and the exact filtered token count so button labels never
 * diverge from emitted `slugs=` entries (DOS/Rate#1782, #1819, #1834).
 */
export function buildPeerCompareLink(
  categorySlug: string,
  rows: readonly PeerCompareRowInput[],
  limit = 4
): PeerCompareLink {
  const safeCategory = stripControlAndTrim(categorySlug) || 'smartphones';
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.min(4, Math.floor(limit))
      : 4;
  const entries: Array<{ token: string; variantSlug: string }> = [];
  const seenTokens = new Set<string>();
  const seenVariants = new Set<string>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const rowRecord: unknown = row;
      if (!isPlainRecord(rowRecord)) continue;
      const rawRowSlug = ownProp(rowRecord, 'slug');
      if (typeof rawRowSlug !== 'string') continue;
      const rawVariantSlug = stripControlAndTrim(rawRowSlug);
      if (!isSafeCatalogSlugToken(rawVariantSlug)) continue;
      const token = resolvePeerCompareToken(row);
      if (!token) continue;
      const tokenKey = token.toLowerCase();
      const variantKey = rawVariantSlug.toLowerCase();
      if (seenTokens.has(tokenKey) || seenVariants.has(variantKey)) continue;
      seenTokens.add(tokenKey);
      seenVariants.add(variantKey);
      entries.push({ token, variantSlug: rawVariantSlug });
      if (entries.length >= safeLimit) break;
    }
  }
  const tokens = entries.map(({ token }) => token);
  const slugs = tokens
    .map((token) => encodeURIComponent(token).replace(/%40/gi, '@'))
    .join(',');
  const fallbacks = new URLSearchParams();
  const needsFallback = entries.some(({ token, variantSlug }) => {
    const { slug, variantKey } = parseCompareToken(token);
    const master = variantSlug.toLowerCase();
    if (!variantKey) return master !== slug;
    return (
      variantKey === 'standard' ||
      slug.endsWith(`-${variantKey}`) ||
      `${slug}-${variantKey}` !== master
    );
  });
  if (needsFallback) {
    for (const { token, variantSlug } of entries) {
      if (token !== variantSlug) {
        fallbacks.set(`variant.${token.toLowerCase()}`, variantSlug);
      }
    }
  }
  const baseHref = `/compare?cat=${encodeURIComponent(safeCategory)}&slugs=${slugs}`;
  const href = fallbacks.size > 0 ? `${baseHref}&${fallbacks}` : baseHref;
  return {
    href,
    count: tokens.length,
    tokens,
  };
}

/**
 * Multi-item `/compare` link with `cat=<categorySlug>` and `variant.<token>`
 * fallback hints when `legacyTarget` would not directly infer `variantSlug`
 * (e.g. `1024gb` -> `-1tb`, `standard`, shared-slug multi-size Items, or
 * single-size retail aliases; DOS/Rate#1782, #1819, #1834).
 */
export function buildPeerCompareHref(
  categorySlug: string,
  rows: readonly PeerCompareRowInput[],
  limit = 4
): string {
  return buildPeerCompareLink(categorySlug, rows, limit).href;
}

export type ItemJsonLdImage = string | Record<string, unknown>;

export interface ItemJsonLdVariant {
  variantKey: string;
  label: string;
  minPrice: number;
  maxPrice: number;
  sellerCount: number;
  images?: readonly ItemJsonLdImage[];
}

function normalizeItemJsonLdImage(
  entry: ItemJsonLdImage
): ItemJsonLdImage | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!isPlainRecord(entry)) {
    return null;
  }
  const hasContentUrl = Object.prototype.hasOwnProperty.call(
    entry,
    'contentUrl'
  );
  const hasUrl = Object.prototype.hasOwnProperty.call(entry, 'url');
  const rawContentUrl = ownProp(entry, 'contentUrl');
  const rawUrl = ownProp(entry, 'url');
  const contentUrl =
    typeof rawContentUrl === 'string' ? rawContentUrl.trim() : '';
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!contentUrl && !url) {
    return null;
  }
  const copy = copyOwnRecord(entry);
  if (hasContentUrl) {
    if (contentUrl) copy.contentUrl = contentUrl;
    else delete copy.contentUrl;
  }
  if (hasUrl) {
    if (url) copy.url = url;
    else delete copy.url;
  }
  const copiedCreator = copyNonEmptyOwnRecord(ownProp(entry, 'creator'));
  if (copiedCreator) {
    copy.creator = copiedCreator;
  } else if (Object.prototype.hasOwnProperty.call(copy, 'creator')) {
    delete copy.creator;
  }
  return copy;
}

function cloneItemJsonLdImage(entry: ItemJsonLdImage): ItemJsonLdImage {
  if (typeof entry === 'string') return entry;
  if (!isPlainRecord(entry)) return {};
  const copy = copyOwnRecord(entry);
  const copiedCreator = copyNonEmptyOwnRecord(ownProp(entry, 'creator'));
  if (copiedCreator) {
    copy.creator = copiedCreator;
  } else if (Object.prototype.hasOwnProperty.call(copy, 'creator')) {
    delete copy.creator;
  }
  return copy;
}

function normalizeItemJsonLdImages(
  entries: readonly ItemJsonLdImage[] | undefined
): ItemJsonLdImage[] {
  if (!Array.isArray(entries)) return [];
  const out: ItemJsonLdImage[] = [];
  for (const entry of entries) {
    const normalized = normalizeItemJsonLdImage(entry);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

/**
 * The schema.org `ProductGroup` node of an Item page: one Product per priced
 * size, each with its own sku and AggregateOffer, and one Item-level rating
 * (Q4). A size with no price is left out: a variant Product needs an offer.
 * The variant URLs carry `?v=`, and the group URL is the canonical (Q1).
 * Credited `ImageObject` entries from `deviceImageJsonLd` keep their CC BY-SA
 * licence and creator fields on both `ProductGroup` and `hasVariant` (#1819).
 */
export function buildItemProductGroupNode(input: {
  itemKey: string;
  name: string;
  brand: string;
  canonicalUrl: string;
  description: string;
  images: readonly ItemJsonLdImage[];
  variants: readonly ItemJsonLdVariant[];
  aggregateRating?: Record<string, unknown> | null;
  categorySlug?: string | null;
  isPhysicalProduct?: boolean;
  positiveNotes?: ProductNotesItemList | Record<string, unknown>;
  negativeNotes?: ProductNotesItemList | Record<string, unknown>;
  review?: readonly (VerifiedReviewJsonLdNode | Record<string, unknown>)[];
}): Record<string, unknown> {
  if (!isPlainRecord(input)) {
    return {
      '@type': 'ProductGroup',
      name: '',
      brand: { '@type': 'Brand', name: '' },
      productGroupID: '',
      url: '',
      description: '',
      variesBy: ['https://schema.org/size'],
    };
  }
  const rawItemKey = ownProp(input, 'itemKey');
  const itemKey = typeof rawItemKey === 'string' ? rawItemKey : '';
  const rawName = ownProp(input, 'name');
  const name = typeof rawName === 'string' ? rawName : '';
  const rawBrand = ownProp(input, 'brand');
  const brand = typeof rawBrand === 'string' ? rawBrand : '';
  const rawCanonicalUrl = ownProp(input, 'canonicalUrl');
  const canonicalUrl =
    typeof rawCanonicalUrl === 'string' ? rawCanonicalUrl : '';
  const rawDescription = ownProp(input, 'description');
  const description = typeof rawDescription === 'string' ? rawDescription : '';
  const rawIsPhysical = ownProp(input, 'isPhysicalProduct');
  const rawCategorySlug = ownProp(input, 'categorySlug');
  const isPhysicalProduct =
    typeof rawIsPhysical === 'boolean'
      ? rawIsPhysical
      : typeof rawCategorySlug === 'string'
        ? isPhysicalProductCategory(rawCategorySlug)
        : false;
  const rawImages = ownProp(input, 'images');
  const images = normalizeItemJsonLdImages(
    Array.isArray(rawImages)
      ? (rawImages as readonly ItemJsonLdImage[])
      : undefined
  );
  const rawVariants = ownProp(input, 'variants');
  const pricedVariants: Array<{
    variantKey: string;
    label: string;
    minPrice: number;
    maxPrice: number;
    sellerCount: number;
    variantImages: ItemJsonLdImage[];
  }> = [];
  if (Array.isArray(rawVariants)) {
    for (const v of rawVariants) {
      if (!isPlainRecord(v)) continue;
      const minPrice = readFiniteNumber(ownProp(v, 'minPrice'));
      if (!Number.isFinite(minPrice) || minPrice <= 0) continue;
      const rawVariantKey = ownProp(v, 'variantKey');
      const variantKey = typeof rawVariantKey === 'string' ? rawVariantKey : '';
      if (!variantKey.trim()) continue;
      const rawLabel = ownProp(v, 'label');
      const label = typeof rawLabel === 'string' ? rawLabel : '';
      const maxPriceRaw = readFiniteNumber(ownProp(v, 'maxPrice'));
      const sellerCountRaw = readFiniteNumber(ownProp(v, 'sellerCount'));
      const rawVariantImages = ownProp(v, 'images');
      const variantImages = normalizeItemJsonLdImages(
        Array.isArray(rawVariantImages)
          ? (rawVariantImages as readonly ItemJsonLdImage[])
          : undefined
      );
      pricedVariants.push({
        variantKey,
        label,
        minPrice,
        maxPrice:
          Number.isFinite(maxPriceRaw) && maxPriceRaw > minPrice
            ? maxPriceRaw
            : minPrice,
        sellerCount: Number.isFinite(sellerCountRaw)
          ? Math.max(1, Math.floor(sellerCountRaw))
          : 1,
        variantImages,
      });
    }
  }
  const fallbackGroupImages =
    pricedVariants.find((entry) => entry.variantImages.length > 0)
      ?.variantImages ?? [];
  const groupImages = images.length > 0 ? images : fallbackGroupImages;
  const hasVariant = pricedVariants.map((entry) => {
    const effectiveImages =
      entry.variantImages.length > 0 ? entry.variantImages : groupImages;
    return {
      '@type': 'Product',
      name: `${name} ${entry.label}`,
      sku: `${itemKey}:${entry.variantKey}`,
      inProductGroupWithID: itemKey,
      size: entry.label,
      url: `${canonicalUrl}?v=${encodeURIComponent(entry.variantKey)}`,
      ...(effectiveImages.length > 0
        ? { image: effectiveImages.map(cloneItemJsonLdImage) }
        : {}),
      offers: {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: entry.minPrice,
        highPrice: entry.maxPrice,
        offerCount: entry.sellerCount,
        availability: 'https://schema.org/InStock',
        ...(isPhysicalProduct
          ? { itemCondition: 'https://schema.org/NewCondition' }
          : {}),
      },
    };
  });
  const aggregateRating = copyNonEmptyOwnRecord(
    ownProp(input, 'aggregateRating')
  );
  const positiveNotes = copyNonEmptyOwnRecord(ownProp(input, 'positiveNotes'));
  const negativeNotes = copyNonEmptyOwnRecord(ownProp(input, 'negativeNotes'));
  const rawReview = ownProp(input, 'review');
  const review = Array.isArray(rawReview)
    ? rawReview
        .map((entry) => copyNonEmptyOwnRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  return {
    '@type': 'ProductGroup',
    name,
    brand: { '@type': 'Brand', name: brand },
    productGroupID: itemKey,
    url: canonicalUrl,
    description,
    ...(groupImages.length > 0
      ? { image: groupImages.map(cloneItemJsonLdImage) }
      : {}),
    variesBy: ['https://schema.org/size'],
    ...(hasVariant.length > 0 ? { hasVariant } : {}),
    ...(aggregateRating ? { aggregateRating } : {}),
    ...(positiveNotes ? { positiveNotes } : {}),
    ...(negativeNotes ? { negativeNotes } : {}),
    ...(review.length > 0 ? { review } : {}),
  };
}

export interface MasterItemLinkLike {
  readonly item: { readonly slug: string };
  readonly variants: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly variant_key: string | null;
  }>;
}

/**
 * Canonical Item URL by master id for masters that have a published Item
 * link, so a page that only holds master rows (the /inspect result and its
 * suggestions) can link the Item page directly instead of a master slug the
 * site answers with a permanent redirect (DOS/Rate#2384). A master without a
 * link is absent: the caller keeps its own master href.
 */
export function buildCanonicalMasterHrefs(
  masters: ReadonlyArray<{ id: string; slug: string; categorySlug: string }>,
  links: ReadonlyMap<string, MasterItemLinkLike>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(masters) || typeof links?.get !== 'function') {
    return out;
  }
  for (const master of masters) {
    if (!isPlainRecord(master)) continue;
    const rawId = ownProp(master, 'id');
    const rawSlug = ownProp(master, 'slug');
    const rawCategorySlug = ownProp(master, 'categorySlug');
    if (
      typeof rawId !== 'string' ||
      typeof rawSlug !== 'string' ||
      typeof rawCategorySlug !== 'string'
    ) {
      continue;
    }
    const link = links.get(rawId);
    if (!isPlainRecord(link)) continue;
    const linkItem = ownProp(link, 'item');
    if (!isPlainRecord(linkItem)) continue;
    const linkItemSlug = ownProp(linkItem, 'slug');
    if (typeof linkItemSlug !== 'string') continue;
    const rawVariants = ownProp(link, 'variants');
    const variants = Array.isArray(rawVariants)
      ? rawVariants.filter(isPlainRecord)
      : [];
    const variant =
      variants.find((v) => ownProp(v, 'id') === rawId) ??
      variants.find((v) => ownProp(v, 'slug') === rawSlug);
    const rawVariantKey = variant ? ownProp(variant, 'variant_key') : null;
    const href = resolveCanonicalItemTarget({
      slug: rawSlug,
      categorySlug: rawCategorySlug,
      itemSlug: linkItemSlug,
      variantKey: typeof rawVariantKey === 'string' ? rawVariantKey : null,
      variantCount: variants.length,
    }).href;
    if (!DANGEROUS_RECORD_KEYS.has(rawId)) {
      out[rawId] = href;
    }
  }
  return out;
}

/**
 * Points each row's `masterRouteHref` at the master's Item page (DOS/Rate#2411):
 * the home page's recent reviews link `/{category}/{master slug}`, which the
 * site answers with a permanent redirect once the master has an Item. A row
 * without a master id, a link, or a `/{category}/{slug}` href keeps its href,
 * and a row already on the canonical href keeps the same object.
 */
export function canonicalizeMasterRouteHrefs<
  T extends {
    readonly masterId?: string | null;
    readonly masterSlug: string | null;
    readonly masterRouteHref?: string | null;
  },
>(rows: readonly T[], links: ReadonlyMap<string, MasterItemLinkLike>): T[] {
  if (!Array.isArray(rows)) return [];
  const masters = new Map<
    string,
    { id: string; slug: string; categorySlug: string }
  >();
  for (const row of rows) {
    if (!isPlainRecord(row)) continue;
    const rawMasterId = ownProp(row, 'masterId');
    const rawMasterSlug = ownProp(row, 'masterSlug');
    const rawMasterRouteHref = ownProp(row, 'masterRouteHref');
    const masterId = typeof rawMasterId === 'string' ? rawMasterId : '';
    const masterSlug = typeof rawMasterSlug === 'string' ? rawMasterSlug : '';
    const masterRouteHref =
      typeof rawMasterRouteHref === 'string' ? rawMasterRouteHref : '';
    const category = /^\/([^/?#]+)\//.exec(masterRouteHref)?.[1];
    if (!masterId || !masterSlug || !category) continue;
    masters.set(masterId, {
      id: masterId,
      slug: masterSlug,
      categorySlug: category,
    });
  }
  const hrefs = buildCanonicalMasterHrefs([...masters.values()], links);
  return rows.map((row) => {
    if (!isPlainRecord(row)) return row;
    const rawMasterId = ownProp(row, 'masterId');
    const rawMasterRouteHref = ownProp(row, 'masterRouteHref');
    const masterId = typeof rawMasterId === 'string' ? rawMasterId : '';
    const masterRouteHref =
      typeof rawMasterRouteHref === 'string' ? rawMasterRouteHref : '';
    // Only a row that has its own `/{category}/{slug}` href is rewritten.
    const href =
      masterId &&
      /^\/[^/?#]+\//.test(masterRouteHref) &&
      Object.prototype.hasOwnProperty.call(hrefs, masterId)
        ? hrefs[masterId]
        : undefined;
    if (href && href !== masterRouteHref) {
      const next = copyOwnRecord(row);
      next.masterRouteHref = href;
      return next as T;
    }
    return row;
  });
}
