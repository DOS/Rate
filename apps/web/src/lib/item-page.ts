/**
 * Pure helpers for the product page per Item (DOS/Rate#1154, #1819; design doc
 * `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, section 5.1).
 */
import { freshMarketStats, productMarketStats } from './product-market-stats';
import { catalogRowSlug } from './item-directory';
import {
  isBankSavingsRow,
  pickSavingsReferenceRow,
  savingsTermMonths,
} from './savings-term';
import {
  cleanJsonLdText,
  isPhysicalProductCategory,
  resolveProductOriginJsonLd,
  sanitizeCountryOfOriginNode,
  validateGtinMod10,
  type AggregateRatingJsonLdNode,
  type CountryOfOriginJsonLdNode,
  type ProductGtinPropertyKey,
  type ProductNotesItemList,
  type ProductOriginJsonLdInput,
  type VerifiedReviewJsonLdNode,
} from './seo';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  parseCompareToken,
  versusHref,
} from './item-compare';
import {
  isUnsafeCatalogSlugKey,
  resolveCanonicalItemTarget,
  stripControlAndTrim,
} from './item-canonical-href';
import { cleanVariantKey } from './variant-key';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  safeIsArray,
  setOwnProperty,
} from './client-guards';

export { cleanVariantKey } from './variant-key';
export {
  resolveCanonicalItemHref,
  resolveCanonicalItemTarget,
  type CanonicalItemHrefInput,
  type CanonicalItemTarget,
} from './item-canonical-href';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ITEM_PRICE_VALID_MIN_MS = Date.UTC(2020, 0, 1);
const ITEM_PRICE_VALID_MAX_LEAD_MS = 366 * 24 * 60 * 60 * 1000;

function sanitizeItemPriceValidUntil(
  raw: unknown,
  nowMs: number = Date.now()
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!ISO_DATE_ONLY_RE.test(trimmed)) return undefined;
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return undefined;
  if (ms < ITEM_PRICE_VALID_MIN_MS) return undefined;
  if (ms > safeNowMs + ITEM_PRICE_VALID_MAX_LEAD_MS) return undefined;
  // Reject non-existent calendar dates like 2026-02-31 that JS Date rolls over.
  if (new Date(ms).toISOString().slice(0, 10) !== trimmed) return undefined;
  const todayUtc = new Date(safeNowMs).toISOString().slice(0, 10);
  if (trimmed < todayUtc) return undefined;
  return trimmed;
}

function isDangerousRecordKey(key: string): boolean {
  return UNSAFE_KEYS.has(key);
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function readOwnArrayItems(raw: unknown): unknown[] {
  const out: unknown[] = [];
  forEachOwnArrayItem(raw, (item) => {
    appendItem(out, item);
  });
  return out;
}

function forEachOwnOrIterable(
  raw: unknown,
  visitor: (item: unknown) => void
): void {
  if (safeIsArray(raw)) {
    forEachOwnArrayItem(raw, (item) => {
      visitor(item);
    });
    return;
  }
  if (raw === null || typeof raw !== 'object') return;
  let iteratorFn: unknown;
  try {
    iteratorFn = (raw as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  } catch {
    return;
  }
  if (typeof iteratorFn !== 'function') return;
  try {
    const iterator = (iteratorFn as () => Iterator<unknown>).call(raw);
    if (!iterator || typeof iterator.next !== 'function') return;
    while (true) {
      const step = iterator.next();
      if (!step || step.done) break;
      visitor(step.value);
    }
  } catch {
    // Stop cleanly if a custom iterable or iterator throws mid-iteration.
  }
}

function copyOwnRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return copy;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isDangerousRecordKey(key)) continue;
    setOwnProperty(copy, key, safeGetOwn(obj, key));
  }
  return copy;
}

function copyNonEmptyOwnRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainOrDelegatedRecord(value)) return null;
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

function resolveNowTimestamp(now: unknown): number {
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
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
  if (!isPlainOrDelegatedRecord(variant)) return '';
  const rawName = safeGetOwn(variant, 'variant_name');
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name) return name;
  const gb = readFiniteNumber(safeGetOwn(variant, 'storage_gb'));
  if (Number.isFinite(gb) && gb > 0) {
    return gb >= 1024 && gb % 1024 === 0 ? `${gb / 1024}TB` : `${gb}GB`;
  }
  const rawVariantKey = safeGetOwn(variant, 'variant_key');
  const variantKey = typeof rawVariantKey === 'string' ? rawVariantKey : '';
  const sized = /^(\d+)(gb|tb)$/i.exec(variantKey);
  if (sized) {
    const n = Number(sized[1]);
    if (Number.isFinite(n) && n > 0) {
      return sized[2]!.toLowerCase() === 'gb' && n >= 1024 && n % 1024 === 0
        ? `${n / 1024}TB`
        : `${n}${sized[2]!.toUpperCase()}`;
    }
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
  if (!safeIsArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  let hasPriced = false;
  let minPrice = Number.POSITIVE_INFINITY;
  let maxPrice = 0;
  let sellerCount = 1;
  forEachOwnArrayItem(variants, (v) => {
    if (!isPlainOrDelegatedRecord(v)) return;
    const min = readFiniteNumber(safeGetOwn(v, 'min_price'));
    if (!Number.isFinite(min) || min <= 0) return;
    const rawMax = readFiniteNumber(safeGetOwn(v, 'max_price'));
    const effectiveMax = Number.isFinite(rawMax) && rawMax > min ? rawMax : min;
    const rawCount = readFiniteNumber(safeGetOwn(v, 'merchant_count'));
    const count =
      Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    if (!hasPriced || min < minPrice) minPrice = min;
    if (!hasPriced || effectiveMax > maxPrice) maxPrice = effectiveMax;
    if (count > sellerCount) sellerCount = count;
    hasPriced = true;
  });
  if (!hasPriced) return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  return { minPrice, maxPrice, sellerCount };
}

interface SizeStats {
  min_price?: number | null;
  max_price?: number | null;
  merchant_count?: number | null;
  /** The deposit term of a savings size; absent on any other size. */
  savings_term?: number | null;
}

function sizeStatsToItemStats(
  sizes: readonly SizeStats[]
): ReturnType<typeof itemFromStats> {
  const all = itemFromStats(sizes);
  if (!sizes.some((s) => s.savings_term !== undefined)) return all;
  const shown = pickSavingsReferenceRow(
    sizes,
    (s) => s.min_price,
    (s) => s.savings_term ?? null
  );
  if (!shown) return all;
  return { ...itemFromStats([shown]), sellerCount: all.sellerCount };
}

/**
 * {@link itemFromStats} over sizes whose stored stats are first stripped of
 * stale offers (DOS/Rate#2531), so the hero, the structured data and the page
 * metadata of an Item agree with the price strip of each size. A savings Item
 * gives the rate of its reference term, as its card does (DOS/Rate#7223).
 */
export function freshItemFromStats(
  variants: readonly {
    product: Parameters<typeof productMarketStats>[0];
    offers: Parameters<typeof freshMarketStats>[1];
  }[],
  now: number = Date.now()
): { minPrice: number; maxPrice: number; sellerCount: number } {
  if (!safeIsArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const safeNow = resolveNowTimestamp(now);
  const mapped: SizeStats[] = [];
  forEachOwnArrayItem(variants, (v) => {
    if (!isPlainOrDelegatedRecord(v)) return;
    const rawProduct = safeGetOwn(v, 'product');
    const rawOffers = safeGetOwn(v, 'offers');
    const product = isPlainOrDelegatedRecord(rawProduct)
      ? (copyOwnRecord(rawProduct) as Parameters<typeof productMarketStats>[0])
      : null;
    const offers = safeIsArray(rawOffers)
      ? (readOwnArrayItems(rawOffers) as Parameters<typeof freshMarketStats>[1])
      : [];
    const s = freshMarketStats(productMarketStats(product), offers, safeNow);
    appendItem(mapped, {
      min_price: s.minPrice,
      max_price: s.maxPrice,
      merchant_count: s.sellerCount,
      ...(isBankSavingsRow(product)
        ? { savings_term: savingsTermMonths(product) }
        : {}),
    });
  });
  return sizeStatsToItemStats(mapped);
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
  if (!safeIsArray(variants)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const safeNow = resolveNowTimestamp(now);
  const canRead = typeof read === 'function';
  const tasks: Array<Promise<SizeStats>> = [];
  forEachOwnArrayItem(variants, (variant) => {
    if (!isPlainOrDelegatedRecord(variant)) return;
    appendItem(
      tasks,
      (async () => {
        if (!canRead) return variant;
        try {
          const size = await read(variant as never);
          if (!isPlainOrDelegatedRecord(size)) return variant;
          const rawProduct = safeGetOwn(size, 'product');
          const rawOffers = safeGetOwn(size, 'offers');
          const product = isPlainOrDelegatedRecord(rawProduct)
            ? (copyOwnRecord(rawProduct) as Parameters<
                typeof productMarketStats
              >[0])
            : null;
          const offers = safeIsArray(rawOffers)
            ? (readOwnArrayItems(rawOffers) as Parameters<
                typeof freshMarketStats
              >[1])
            : [];
          const s = freshMarketStats(
            productMarketStats(product),
            offers,
            safeNow
          );
          return {
            min_price: s.minPrice,
            max_price: s.maxPrice,
            merchant_count: s.sellerCount,
            ...(isBankSavingsRow(product)
              ? { savings_term: savingsTermMonths(product) }
              : {}),
          };
        } catch {
          return variant;
        }
      })()
    );
  });
  const stats = await Promise.all(tasks);
  return sizeStatsToItemStats(stats);
}

/** Category peers without the Item's own sizes: a sibling is no competitor. */
export function withoutItemSiblings<T extends { slug: string }>(
  peers: readonly T[],
  siblingSlugs: Iterable<string>
): T[] {
  if (!safeIsArray(peers)) return [];
  const skip = new Set<string>();
  forEachOwnOrIterable(siblingSlugs, (slug) => {
    if (typeof slug === 'string') skip.add(slug);
  });
  const out: T[] = [];
  forEachOwnArrayItem(peers, (peer) => {
    if (!isPlainOrDelegatedRecord(peer)) return;
    const slug = safeGetOwn(peer, 'slug');
    if (typeof slug === 'string' && !skip.has(slug)) {
      appendItem(out, peer as unknown as T);
    }
  });
  return out;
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

function isSafeCatalogSlugToken(slug: string): boolean {
  return (
    Boolean(slug) &&
    SAFE_CATALOG_SLUG_REGEX.test(slug) &&
    !/^0+$/.test(slug) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !(slug in Object.prototype) &&
    !isUnsafeCatalogSlugKey(slug)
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
  setOwnProperty(map, key, value);
}

function getOwnSlugEntry(
  map: Readonly<Record<string, string>> | null | undefined,
  key: string
): string | undefined {
  if (!isPlainOrDelegatedRecord(map) || !key) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = Object.hasOwn(map, key) ? map[key] : undefined;
  } catch {
    return undefined;
  }
  const clean = stripControlAndTrim(raw);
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
  if (!isPlainOrDelegatedRecord(row)) return '';
  const rawFallback = stripControlAndTrim(safeGetOwn(row, 'slug'));
  const safeFallback = isRoutableDetailSlugToken(rawFallback)
    ? rawFallback
    : '';
  const rawItemSlug = stripControlAndTrim(safeGetOwn(row, 'item_slug'));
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
  if (!safeIsArray(peers)) return [];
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
  if (isPlainOrDelegatedRecord(current)) {
    addSlug(safeGetOwn(current, 'productSlug'));
    addSlug(safeGetOwn(current, 'itemSlug'));
    forEachOwnOrIterable(safeGetOwn(current, 'siblingSlugs'), addSlug);
    addId(safeGetOwn(current, 'productId'));
    forEachOwnOrIterable(safeGetOwn(current, 'siblingIds'), addId);
  }

  const seenRivals = new Set<string>();
  const out: T[] = [];
  forEachOwnArrayItem(peers, (peerRecord) => {
    if (!isPlainOrDelegatedRecord(peerRecord)) return;
    const rawPeerSlug = safeGetOwn(peerRecord, 'slug');
    if (typeof rawPeerSlug !== 'string') return;
    const rawSlug = stripControlAndTrim(rawPeerSlug);
    if (!rawSlug) return;
    const peerId = stripControlAndTrim(safeGetOwn(peerRecord, 'id'));
    if (peerId && skipIds.has(peerId)) return;
    if (skipSlugs.has(rawSlug.toLowerCase())) return;

    const rawItemSlug = stripControlAndTrim(
      safeGetOwn(peerRecord, 'item_slug')
    );
    if (rawItemSlug && skipSlugs.has(rawItemSlug.toLowerCase())) return;
    const rawVariants = safeGetOwn(peerRecord, 'item_variants');
    if (safeIsArray(rawVariants)) {
      let matchesSibling = false;
      forEachOwnArrayItem(rawVariants, (v) => {
        if (!isPlainOrDelegatedRecord(v)) return;
        const vid = stripControlAndTrim(safeGetOwn(v, 'id'));
        if (vid && skipIds.has(vid)) {
          matchesSibling = true;
          return false;
        }
      });
      if (matchesSibling) return;
    }

    const dedupeKey = resolveCanonicalPeerSlug(
      peerRecord as { slug: string; item_slug?: string | null }
    ).toLowerCase();
    if (!dedupeKey || seenRivals.has(dedupeKey)) return;
    seenRivals.add(dedupeKey);
    appendItem(out, peerRecord as unknown as T);
  });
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
  if (isPlainOrDelegatedRecord(current)) {
    const currentSlug = stripControlAndTrim(safeGetOwn(current, 'slug'));
    const currentItem = stripControlAndTrim(safeGetOwn(current, 'itemSlug'));
    if (currentSlug && currentItem) {
      setOwnSlugEntry(map, currentSlug, currentItem);
      count++;
    }
  }
  forEachOwnArrayItem(peers, (peer) => {
    if (!isPlainOrDelegatedRecord(peer)) return;
    const rawSlug = safeGetOwn(peer, 'slug');
    if (typeof rawSlug !== 'string') return;
    const slug = stripControlAndTrim(rawSlug);
    const itemSlug = stripControlAndTrim(safeGetOwn(peer, 'item_slug'));
    if (slug && itemSlug && !getOwnSlugEntry(map, slug)) {
      setOwnSlugEntry(map, slug, itemSlug);
      count++;
    }
  });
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
  if (!isPlainOrDelegatedRecord(input)) return false;
  return (
    Boolean(safeGetOwn(input, 'degraded')) ||
    (Boolean(stripControlAndTrim(safeGetOwn(input, 'currentItemSlug'))) &&
      !safeGetOwn(input, 'itemModelActive'))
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
  if (
    isPlainOrDelegatedRecord(options) &&
    Boolean(safeGetOwn(options, 'degraded'))
  ) {
    return null;
  }
  const cleanA = stripControlAndTrim(slugA);
  const cleanB = stripControlAndTrim(slugB);
  if (!cleanA || !cleanB || cleanA.toLowerCase() === cleanB.toLowerCase()) {
    return null;
  }
  const safeItemSlugMap = isPlainOrDelegatedRecord(itemSlugBySlug)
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
  if (!rawItemA && !rawItemB) {
    return versusHref(cleanA, cleanB);
  }
  const cleanMap = Object.create(null) as Record<string, string>;
  if (rawItemA) setOwnSlugEntry(cleanMap, cleanA, rawItemA);
  if (rawItemB) setOwnSlugEntry(cleanMap, cleanB, rawItemB);
  return versusHref(cleanA, cleanB, cleanMap);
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
  if (!isPlainOrDelegatedRecord(row)) return '';
  const rawSlug = stripControlAndTrim(safeGetOwn(row, 'slug'));
  const safeCompareSlug = isValidCompareSlugToken(rawSlug) ? rawSlug : '';
  const rawItemSlug = stripControlAndTrim(safeGetOwn(row, 'item_slug'));
  const compareItemSlug =
    rawItemSlug && isValidCompareSlugToken(rawItemSlug) ? rawItemSlug : '';
  const itemVariants = safeGetOwn(row, 'item_variants');
  const rowVariantKey = cleanVariantKey(safeGetOwn(row, 'variant_key'));
  let ownVariantCount = 0;
  let matchedVariant: Record<string, unknown> | undefined;
  const cleanId = stripControlAndTrim(safeGetOwn(row, 'id'));
  if (safeIsArray(itemVariants)) {
    forEachOwnArrayItem(itemVariants, (v) => {
      ownVariantCount += 1;
      if (
        !matchedVariant &&
        cleanId &&
        isPlainOrDelegatedRecord(v) &&
        stripControlAndTrim(safeGetOwn(v, 'id')) === cleanId
      ) {
        matchedVariant = v;
      }
    });
  }
  if (compareItemSlug && (ownVariantCount > 1 || Boolean(rowVariantKey))) {
    const matchedKey =
      rowVariantKey ??
      cleanVariantKey(
        matchedVariant ? safeGetOwn(matchedVariant, 'variant_key') : null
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
  forEachOwnArrayItem(rows, (rowRecord) => {
    if (!isPlainOrDelegatedRecord(rowRecord)) return;
    const rawRowSlug = safeGetOwn(rowRecord, 'slug');
    if (typeof rawRowSlug !== 'string') return;
    const rawVariantSlug = stripControlAndTrim(rawRowSlug);
    if (!isSafeCatalogSlugToken(rawVariantSlug)) return;
    const token = resolvePeerCompareToken(
      rowRecord as unknown as PeerCompareRowInput
    );
    if (!token) return;
    const tokenKey = token.toLowerCase();
    const variantKey = rawVariantSlug.toLowerCase();
    if (seenTokens.has(tokenKey) || seenVariants.has(variantKey)) return;
    seenTokens.add(tokenKey);
    seenVariants.add(variantKey);
    appendItem(entries, { token, variantSlug: rawVariantSlug });
    if (entries.length >= safeLimit) return false;
  });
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
  priceValidUntil?: string | null;
  images?: readonly ItemJsonLdImage[];
  masterProductId?: string | null;
  mpn?: string | null;
  gtin8?: string | null;
  gtin12?: string | null;
  gtin13?: string | null;
  gtin14?: string | null;
}

function normalizeItemJsonLdImage(entry: unknown): ItemJsonLdImage | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!isPlainOrDelegatedRecord(entry)) {
    return null;
  }
  let hasContentUrl = false;
  let hasUrl = false;
  try {
    hasContentUrl = Object.hasOwn(entry, 'contentUrl');
    hasUrl = Object.hasOwn(entry, 'url');
  } catch {
    return null;
  }
  const rawContentUrl = safeGetOwn(entry, 'contentUrl');
  const rawUrl = safeGetOwn(entry, 'url');
  const contentUrl =
    typeof rawContentUrl === 'string' ? rawContentUrl.trim() : '';
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!contentUrl && !url) {
    return null;
  }
  const copy = copyOwnRecord(entry);
  if (hasContentUrl) {
    if (contentUrl) setOwnProperty(copy, 'contentUrl', contentUrl);
    else delete copy.contentUrl;
  }
  if (hasUrl) {
    if (url) setOwnProperty(copy, 'url', url);
    else delete copy.url;
  }
  const copiedCreator = copyNonEmptyOwnRecord(safeGetOwn(entry, 'creator'));
  if (copiedCreator) {
    setOwnProperty(copy, 'creator', copiedCreator);
  } else if (Object.hasOwn(copy, 'creator')) {
    delete copy.creator;
  }
  return copy;
}

function cloneItemJsonLdImage(entry: ItemJsonLdImage): ItemJsonLdImage {
  if (typeof entry === 'string') return entry;
  if (!isPlainOrDelegatedRecord(entry)) return {};
  const copy = copyOwnRecord(entry);
  const copiedCreator = copyNonEmptyOwnRecord(safeGetOwn(entry, 'creator'));
  if (copiedCreator) {
    setOwnProperty(copy, 'creator', copiedCreator);
  } else if (Object.hasOwn(copy, 'creator')) {
    delete copy.creator;
  }
  return copy;
}

function normalizeItemJsonLdImages(entries: unknown): ItemJsonLdImage[] {
  const out: ItemJsonLdImage[] = [];
  forEachOwnArrayItem(entries, (entry) => {
    const normalized = normalizeItemJsonLdImage(entry);
    if (normalized !== null) appendItem(out, normalized);
  });
  return out;
}

/**
 * The schema.org `ProductGroup` node of an Item page: one Product per priced
 * size, each with its own sku and AggregateOffer, and one Item-level rating
 * (Q4). A size with no price is left out: a variant Product needs an offer.
 * When no variant has a price (`hasVariant` would be empty), falls back to a
 * plain `Product` node without `variesBy`, `productGroupID`, or `hasVariant`
 * so Google Search Console never flags a variantless `ProductGroup` (#4843).
 * Empty/whitespace-only brands omit `brand` completely instead of emitting
 * `{ "@type": "Brand", "name": "" }`.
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
  aggregateRating?: AggregateRatingJsonLdNode | Record<string, unknown> | null;
  categorySlug?: string | null;
  category?: string | null;
  isPhysicalProduct?: boolean;
  priceValidUntil?: string | null;
  positiveNotes?: ProductNotesItemList | Record<string, unknown>;
  negativeNotes?: ProductNotesItemList | Record<string, unknown>;
  review?: readonly (VerifiedReviewJsonLdNode | Record<string, unknown>)[];
  originProfile?: ProductOriginJsonLdInput | null;
  countryOfOrigin?: CountryOfOriginJsonLdNode | null;
}): Record<string, unknown> {
  if (!isPlainOrDelegatedRecord(input)) {
    return {
      '@type': 'Product',
      name: '',
      url: '',
      description: '',
    };
  }
  const rawItemKey = safeGetOwn(input, 'itemKey');
  const itemKey = typeof rawItemKey === 'string' ? rawItemKey : '';
  const rawName = safeGetOwn(input, 'name');
  const name = typeof rawName === 'string' ? rawName : '';
  const brand = cleanJsonLdText(safeGetOwn(input, 'brand'), 120);
  const rawCanonicalUrl = safeGetOwn(input, 'canonicalUrl');
  const canonicalUrl =
    typeof rawCanonicalUrl === 'string' ? rawCanonicalUrl : '';
  const rawDescription = safeGetOwn(input, 'description');
  const description = typeof rawDescription === 'string' ? rawDescription : '';
  const rawIsPhysical = safeGetOwn(input, 'isPhysicalProduct');
  const rawCategorySlug = safeGetOwn(input, 'categorySlug');
  const category = cleanJsonLdText(safeGetOwn(input, 'category'), 120);
  const isPhysicalProduct =
    typeof rawIsPhysical === 'boolean'
      ? rawIsPhysical
      : typeof rawCategorySlug === 'string'
        ? isPhysicalProductCategory(rawCategorySlug)
        : false;
  const rawOriginProfile = safeGetOwn(input, 'originProfile');
  const safeOriginProfile = isPlainOrDelegatedRecord(rawOriginProfile)
    ? (rawOriginProfile as ProductOriginJsonLdInput)
    : null;
  const groupOriginFields = safeOriginProfile
    ? resolveProductOriginJsonLd(safeOriginProfile)
    : {};
  const countryOfOrigin =
    sanitizeCountryOfOriginNode(safeGetOwn(input, 'countryOfOrigin')) ??
    groupOriginFields.countryOfOrigin;
  const groupPriceValidUntil = sanitizeItemPriceValidUntil(
    safeGetOwn(input, 'priceValidUntil')
  );
  const images = normalizeItemJsonLdImages(safeGetOwn(input, 'images'));
  const rawVariants = safeGetOwn(input, 'variants');
  const pricedVariants: Array<{
    variantKey: string;
    label: string;
    minPrice: number;
    maxPrice: number;
    sellerCount: number;
    priceValidUntil?: string;
    variantImages: ItemJsonLdImage[];
    mpn?: string;
    gtin?: { readonly key: ProductGtinPropertyKey; readonly value: string };
  }> = [];
  const GTIN_KEYS: readonly ProductGtinPropertyKey[] = [
    'gtin13',
    'gtin14',
    'gtin12',
    'gtin8',
  ];
  forEachOwnArrayItem(rawVariants, (v) => {
    if (!isPlainOrDelegatedRecord(v)) return;
    const minPrice = readFiniteNumber(safeGetOwn(v, 'minPrice'));
    if (!Number.isFinite(minPrice) || minPrice <= 0) return;
    const rawVariantKey = safeGetOwn(v, 'variantKey');
    const variantKey = typeof rawVariantKey === 'string' ? rawVariantKey : '';
    if (!variantKey.trim()) return;
    const rawLabel = safeGetOwn(v, 'label');
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    const maxPriceRaw = readFiniteNumber(safeGetOwn(v, 'maxPrice'));
    const sellerCountRaw = readFiniteNumber(safeGetOwn(v, 'sellerCount'));
    const variantImages = normalizeItemJsonLdImages(safeGetOwn(v, 'images'));
    const rawMasterProductId = safeGetOwn(v, 'masterProductId');
    const masterProductId =
      typeof rawMasterProductId === 'string' && rawMasterProductId.trim()
        ? rawMasterProductId.trim()
        : null;
    const variantOriginFields =
      safeOriginProfile && masterProductId
        ? resolveProductOriginJsonLd(safeOriginProfile, { masterProductId })
        : {};
    let resolvedGtin:
      | { readonly key: ProductGtinPropertyKey; readonly value: string }
      | undefined;
    for (let g = 0; g < GTIN_KEYS.length; g += 1) {
      const k = GTIN_KEYS[g]!;
      const explicit = validateGtinMod10(safeGetOwn(v, k));
      if (explicit && explicit.key === k) {
        resolvedGtin = explicit;
        break;
      }
    }
    if (!resolvedGtin) {
      for (let g = 0; g < GTIN_KEYS.length; g += 1) {
        const k = GTIN_KEYS[g]!;
        const fromOrigin = variantOriginFields[k];
        if (fromOrigin) {
          resolvedGtin = { key: k, value: fromOrigin };
          break;
        }
      }
    }
    const rawVariantMpn = safeGetOwn(v, 'mpn');
    const explicitMpn =
      typeof rawVariantMpn === 'string' && rawVariantMpn.trim()
        ? rawVariantMpn.trim()
        : undefined;
    const resolvedMpn = explicitMpn ?? variantOriginFields.mpn;
    const variantPriceValidUntil =
      sanitizeItemPriceValidUntil(safeGetOwn(v, 'priceValidUntil')) ??
      groupPriceValidUntil;
    appendItem(pricedVariants, {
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
      ...(variantPriceValidUntil
        ? { priceValidUntil: variantPriceValidUntil }
        : {}),
      variantImages,
      ...(resolvedMpn ? { mpn: resolvedMpn } : {}),
      ...(resolvedGtin ? { gtin: resolvedGtin } : {}),
    });
  });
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
      ...(entry.mpn ? { mpn: entry.mpn } : {}),
      ...(entry.gtin ? { [entry.gtin.key]: entry.gtin.value } : {}),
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
        ...(entry.priceValidUntil
          ? { priceValidUntil: entry.priceValidUntil }
          : {}),
        ...(isPhysicalProduct
          ? { itemCondition: 'https://schema.org/NewCondition' }
          : {}),
      },
    };
  });
  const aggregateRating = copyNonEmptyOwnRecord(
    safeGetOwn(input, 'aggregateRating')
  );
  const positiveNotes = copyNonEmptyOwnRecord(
    safeGetOwn(input, 'positiveNotes')
  );
  const negativeNotes = copyNonEmptyOwnRecord(
    safeGetOwn(input, 'negativeNotes')
  );
  const review: Record<string, unknown>[] = [];
  forEachOwnArrayItem(safeGetOwn(input, 'review'), (entry) => {
    const copied = copyNonEmptyOwnRecord(entry);
    if (copied !== null) appendItem(review, copied);
  });
  if (hasVariant.length === 0) {
    return {
      '@type': 'Product',
      name,
      ...(brand ? { brand: { '@type': 'Brand', name: brand } } : {}),
      ...(category ? { category } : {}),
      ...(countryOfOrigin ? { countryOfOrigin } : {}),
      url: canonicalUrl,
      description,
      ...(groupImages.length > 0
        ? { image: groupImages.map(cloneItemJsonLdImage) }
        : {}),
      ...(aggregateRating ? { aggregateRating } : {}),
      ...(positiveNotes ? { positiveNotes } : {}),
      ...(negativeNotes ? { negativeNotes } : {}),
      ...(review.length > 0 ? { review } : {}),
    };
  }
  return {
    '@type': 'ProductGroup',
    name,
    ...(brand ? { brand: { '@type': 'Brand', name: brand } } : {}),
    ...(category ? { category } : {}),
    ...(countryOfOrigin ? { countryOfOrigin } : {}),
    productGroupID: itemKey,
    url: canonicalUrl,
    description,
    ...(groupImages.length > 0
      ? { image: groupImages.map(cloneItemJsonLdImage) }
      : {}),
    variesBy: ['https://schema.org/size'],
    hasVariant,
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
  if (!safeIsArray(masters) || !links || typeof links !== 'object') {
    return out;
  }
  let getLink: ((key: string) => unknown) | null = null;
  try {
    if (typeof links.get === 'function') {
      getLink = (key: string) => links.get(key);
    }
  } catch {
    return out;
  }
  if (!getLink) return out;
  forEachOwnArrayItem(masters, (master) => {
    if (!isPlainOrDelegatedRecord(master)) return;
    const rawId = safeGetOwn(master, 'id');
    const rawSlug = safeGetOwn(master, 'slug');
    const rawCategorySlug = safeGetOwn(master, 'categorySlug');
    if (
      typeof rawId !== 'string' ||
      typeof rawSlug !== 'string' ||
      typeof rawCategorySlug !== 'string'
    ) {
      return;
    }
    let link: unknown;
    try {
      link = getLink(rawId);
    } catch {
      return;
    }
    if (!isPlainOrDelegatedRecord(link)) return;
    const linkItem = safeGetOwn(link, 'item');
    if (!isPlainOrDelegatedRecord(linkItem)) return;
    const linkItemSlug = safeGetOwn(linkItem, 'slug');
    if (typeof linkItemSlug !== 'string') return;
    const rawVariants = safeGetOwn(link, 'variants');
    const variants: Record<string, unknown>[] = [];
    forEachOwnArrayItem(rawVariants, (v) => {
      if (isPlainOrDelegatedRecord(v)) appendItem(variants, v);
    });
    const variant =
      variants.find((v) => safeGetOwn(v, 'id') === rawId) ??
      variants.find((v) => safeGetOwn(v, 'slug') === rawSlug);
    const rawVariantKey = variant ? safeGetOwn(variant, 'variant_key') : null;
    const href = resolveCanonicalItemTarget({
      slug: rawSlug,
      categorySlug: rawCategorySlug,
      itemSlug: linkItemSlug,
      variantKey: typeof rawVariantKey === 'string' ? rawVariantKey : null,
      variantCount: variants.length,
    }).href;
    if (!isDangerousRecordKey(rawId)) {
      setOwnProperty(out, rawId, href);
    }
  });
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
  if (!safeIsArray(rows)) return [];
  const masters = new Map<
    string,
    { id: string; slug: string; categorySlug: string }
  >();
  forEachOwnArrayItem(rows, (row) => {
    if (!isPlainOrDelegatedRecord(row)) return;
    const rawMasterId = safeGetOwn(row, 'masterId');
    const rawMasterSlug = safeGetOwn(row, 'masterSlug');
    const rawMasterRouteHref = safeGetOwn(row, 'masterRouteHref');
    const masterId = typeof rawMasterId === 'string' ? rawMasterId : '';
    const masterSlug = typeof rawMasterSlug === 'string' ? rawMasterSlug : '';
    const masterRouteHref =
      typeof rawMasterRouteHref === 'string' ? rawMasterRouteHref : '';
    const category = /^\/([^/?#]+)\//.exec(masterRouteHref)?.[1];
    if (!masterId || !masterSlug || !category) return;
    masters.set(masterId, {
      id: masterId,
      slug: masterSlug,
      categorySlug: category,
    });
  });
  const hrefs = buildCanonicalMasterHrefs([...masters.values()], links);
  const out: T[] = [];
  forEachOwnArrayItem(rows, (row) => {
    if (!isPlainOrDelegatedRecord(row)) {
      appendItem(out, row as T);
      return;
    }
    const rawMasterId = safeGetOwn(row, 'masterId');
    const rawMasterRouteHref = safeGetOwn(row, 'masterRouteHref');
    const masterId = typeof rawMasterId === 'string' ? rawMasterId : '';
    const masterRouteHref =
      typeof rawMasterRouteHref === 'string' ? rawMasterRouteHref : '';
    // Only a row that has its own `/{category}/{slug}` href is rewritten.
    const href =
      masterId &&
      /^\/[^/?#]+\//.test(masterRouteHref) &&
      Object.hasOwn(hrefs, masterId)
        ? hrefs[masterId]
        : undefined;
    if (href && href !== masterRouteHref) {
      const next = copyOwnRecord(row);
      setOwnProperty(next, 'masterRouteHref', href);
      appendItem(out, next as T);
      return;
    }
    appendItem(out, row as unknown as T);
  });
  return out;
}
