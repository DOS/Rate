/**
 * Publish predicate for sourced electronics drafts (DOS/Rate#1996).
 *
 * Rule (JOY, 2026-12-09, decision on DOS/Rate#3482, implemented in DOS/Rate#3487 and
 * DOS/Rate#3573): Rate is a review and directory site, so a draft master is publishable on
 * CONTENT: its seed is fully sourced, it has an image and a category, AND it has at least
 * {@link MIN_PUBLISH_LISTINGS} crawled listing as evidence that the product exists. Stock state,
 * offer count, price and chain count never gate publishing; they only change what the page
 * displays. (Supersedes the 2026-11-28 rule of DOS/Rate#1996, which
 * required 2 priced, in-stock chains.)
 *
 * Everything here is pure: no database, no network, no clock. DOS/Rate-Services consumes it
 * through `vendor/rate` (`@repo/crawlers` or `@repo/crawlers/shopee/publish-predicate`) from
 * its price-spread auditor and does the read and the `status` write itself.
 *
 * "Fully sourced" means the master's model_key belongs to a `flagship-seed-sourced-*` seed
 * and every spec group that seed fills carries an https source URL (the group, or one of its
 * fields). A model with no sourced seed is never publishable, whatever its listings.
 */
import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { SOURCED_SEEDS_2025 } from './flagship-seed-sourced-2025.js';
import { SOURCED_SEEDS_2026 } from './flagship-seed-sourced-2026.js';
import { SOURCED_SEEDS_IPHONE_17E } from './flagship-seed-sourced-iphone-17e.js';
import {
  SOURCED_SEEDS_WAVE1_LAPTOPS,
  SOURCED_SEEDS_WAVE1_TABLETS,
} from './flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE1_APPLE } from './flagship-seed-sourced-wave1-apple.js';
import { SOURCED_SEEDS_WAVE1_SAMSUNG_A } from './flagship-seed-sourced-wave1-samsung-a.js';
import { SOURCED_SEEDS_WAVE1_SAMSUNG_FLAGSHIP } from './flagship-seed-sourced-wave1-samsung-flagship.js';
import { SOURCED_SEEDS_WAVE1_XIAOMI } from './flagship-seed-sourced-wave1-xiaomi.js';
import { SOURCED_SEEDS_WAVE1_OPPO } from './flagship-seed-sourced-wave1-oppo.js';
import { SOURCED_SEEDS_WAVE1_4G5G } from './flagship-seed-sourced-wave1-4g5g.js';
import { SOURCED_SEEDS_WATCH_EARBUDS_WAVE1 } from './flagship-seed-sourced-watch-earbuds-wave1.js';
import {
  SOURCED_SEEDS_WAVE2_LAPTOPS,
  SOURCED_SEEDS_WAVE2_TABLETS,
} from './flagship-seed-sourced-wave2-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE2_WATCH_OTHER } from './flagship-seed-sourced-wave2-watch-other.js';
import { SOURCED_SEEDS_WAVE2_PHONES } from './flagship-seed-sourced-wave2-phones.js';
import {
  SOURCED_SEEDS_WAVE3_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE3_MONITORS,
  SOURCED_SEEDS_WAVE3_REFRIGERATORS,
  SOURCED_SEEDS_WAVE3_TVS,
} from './flagship-seed-sourced-wave3-appliances.js';
import {
  SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4_CAMERAS,
  SOURCED_SEEDS_WAVE4_WASHERS,
} from './flagship-seed-sourced-wave4-appliances-cameras.js';
import {
  SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE4B_REFRIGERATORS,
  SOURCED_SEEDS_WAVE4B_WASHERS,
} from './flagship-seed-sourced-wave4b-appliances.js';
import {
  SOURCED_SEEDS_WAVE5_MONITORS,
  SOURCED_SEEDS_WAVE5_TVS,
} from './flagship-seed-sourced-wave5-tvs-monitors.js';
import { SOURCED_SEEDS_WAVE6_APPLE } from './flagship-seed-sourced-wave6-apple.js';
import { SOURCED_SEEDS_WAVE6_SAMSUNG_OPPO } from './flagship-seed-sourced-wave6-samsung-oppo.js';
import { SOURCED_SEEDS_WAVE6_XIAOMI } from './flagship-seed-sourced-wave6-xiaomi.js';
import { SOURCED_SEEDS_WAVE6B_APPLE } from './flagship-seed-sourced-wave6b-apple.js';
import { SOURCED_SEEDS_WAVE6B_SAMSUNG_OPPO_LENOVO } from './flagship-seed-sourced-wave6b-samsung-oppo-lenovo.js';
import { SOURCED_SEEDS_WAVE6B_XIAOMI } from './flagship-seed-sourced-wave6b-xiaomi.js';
import { SOURCED_SEEDS_WAVE6C_SAMSUNG } from './flagship-seed-sourced-wave6c-samsung.js';
import { SOURCED_SEEDS_WAVE6D_XIAOMI } from './flagship-seed-sourced-wave6d-xiaomi.js';
import { SOURCED_SEEDS_3491_APPLE } from './flagship-seed-sourced-3491-apple.js';
import { SOURCED_SEEDS_3491_HONOR } from './flagship-seed-sourced-3491-honor.js';
import { SOURCED_SEEDS_3491_SONY } from './flagship-seed-sourced-3491-sony.js';
import { SOURCED_SEEDS_3514 } from './flagship-seed-sourced-3514.js';
import { SOURCED_SEEDS_3664_LAPTOP_RAM } from './flagship-seed-sourced-3664-laptop-ram.js';
import { SOURCED_SEEDS_WAVE7_PILOT_LAPTOPS } from './flagship-seed-sourced-wave7-pilot-laptops.js';
import { SOURCED_SEEDS_WAVE8_PILOT_PROLED } from './flagship-seed-sourced-wave8-pilot-proled.js';
import { SOURCED_SEEDS_4580 } from './flagship-seed-sourced-4580.js';

/** Crawled listings (any stock state, any price) a draft needs before it may publish. */
export const MIN_PUBLISH_LISTINGS = 1;

/** @deprecated Chain count no longer gates publishing; kept so vendored consumers still compile. */
export const MIN_PUBLISH_CHAINS = MIN_PUBLISH_LISTINGS;

/**
 * Every `flagship-seed-sourced-*` seed list. A new sourced seed file must be added here; the
 * tests fail when a file's exported seed list is missing.
 */
export const SOURCED_SEED_SETS: readonly (readonly FlagshipDeviceSeed[])[] = [
  SOURCED_SEEDS_2025,
  SOURCED_SEEDS_2026,
  SOURCED_SEEDS_IPHONE_17E,
  SOURCED_SEEDS_WAVE1_TABLETS,
  SOURCED_SEEDS_WAVE1_LAPTOPS,
  SOURCED_SEEDS_WAVE1_APPLE,
  SOURCED_SEEDS_WAVE1_SAMSUNG_A,
  SOURCED_SEEDS_WAVE1_SAMSUNG_FLAGSHIP,
  SOURCED_SEEDS_WAVE1_XIAOMI,
  SOURCED_SEEDS_WAVE1_OPPO,
  SOURCED_SEEDS_WAVE1_4G5G,
  SOURCED_SEEDS_WATCH_EARBUDS_WAVE1,
  SOURCED_SEEDS_WAVE2_TABLETS,
  SOURCED_SEEDS_WAVE2_LAPTOPS,
  SOURCED_SEEDS_WAVE2_WATCH_OTHER,
  SOURCED_SEEDS_WAVE2_PHONES,
  SOURCED_SEEDS_WAVE3_TVS,
  SOURCED_SEEDS_WAVE3_REFRIGERATORS,
  SOURCED_SEEDS_WAVE3_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE3_MONITORS,
  SOURCED_SEEDS_WAVE4_WASHERS,
  SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4_CAMERAS,
  SOURCED_SEEDS_WAVE4B_REFRIGERATORS,
  SOURCED_SEEDS_WAVE4B_WASHERS,
  SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE5_TVS,
  SOURCED_SEEDS_WAVE5_MONITORS,
  SOURCED_SEEDS_WAVE6_APPLE,
  SOURCED_SEEDS_WAVE6_SAMSUNG_OPPO,
  SOURCED_SEEDS_WAVE6_XIAOMI,
  SOURCED_SEEDS_WAVE6B_APPLE,
  SOURCED_SEEDS_WAVE6B_SAMSUNG_OPPO_LENOVO,
  SOURCED_SEEDS_WAVE6B_XIAOMI,
  SOURCED_SEEDS_WAVE6C_SAMSUNG,
  SOURCED_SEEDS_WAVE6D_XIAOMI,
  SOURCED_SEEDS_3491_APPLE,
  SOURCED_SEEDS_3491_HONOR,
  SOURCED_SEEDS_3491_SONY,
  SOURCED_SEEDS_3514,
  SOURCED_SEEDS_3664_LAPTOP_RAM,
  SOURCED_SEEDS_WAVE7_PILOT_LAPTOPS,
  SOURCED_SEEDS_WAVE8_PILOT_PROLED,
  SOURCED_SEEDS_4580,
];

/** The minimal seed shape the provenance check reads. */
export type SeedProvenance = Pick<FlagshipDeviceSeed, 'model_key' | 'specifications' | 'sources'>;

/** Spec keys that are metadata, not spec groups, so they need no source. */
const NON_GROUP_SPEC_KEYS: ReadonlySet<string> = new Set(['category_slug']);

const MAX_SAFE_LIST_ITEMS = 20_000;
const MAX_URL_LENGTH = 2048;
const MAX_TOKEN_LENGTH = 512;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function setOwnProperty<T extends object>(target: T, key: PropertyKey, value: unknown): void {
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function denseArrayElements(value: unknown, maxItems = MAX_SAFE_LIST_ITEMS): unknown[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? maxItems
      : MAX_SAFE_LIST_ITEMS;
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  const limit = Math.min(rawLength, safeMax);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, limit)) continue;
    if (out.length >= safeMax) break;
    try {
      if (Object.hasOwn(value, key)) {
        appendItem(out, value[Number(key)]);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

const DEFAULT_SOURCED_SEEDS: readonly SeedProvenance[] = SOURCED_SEED_SETS.flat();

function isHttpsUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_URL_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === ''
    );
  } catch {
    return false;
  }
}

function readSeedModelKey(seed: unknown): string | null {
  if (!isPlainRecord(seed)) return null;
  const rawKey = ownProp(seed, 'model_key');
  if (
    typeof rawKey !== 'string' ||
    rawKey.length > MAX_TOKEN_LENGTH ||
    /\p{Cc}/u.test(rawKey) ||
    hasLoneSurrogate(rawKey)
  ) {
    return null;
  }
  const trimmed = rawKey.trim();
  if (trimmed === '' || isUnsafeObjectKey(trimmed)) return null;
  return trimmed.toLowerCase();
}

/** The spec groups a seed fills (metadata keys and unset groups excluded). */
function filledSpecGroups(seed: unknown): string[] {
  if (readSeedModelKey(seed) === null) return [];
  const rawSpecs = readOwnPropStrict(seed, 'specifications');
  if (rawSpecs === OWN_PROP_THREW || !isPlainRecord(rawSpecs)) return [];
  let keys: string[];
  try {
    keys = Object.keys(rawSpecs);
  } catch {
    return [];
  }
  const groups: string[] = [];
  for (const key of keys) {
    if (
      key.length > 256 ||
      /\p{Cc}/u.test(key) ||
      hasLoneSurrogate(key) ||
      isUnsafeObjectKey(key) ||
      NON_GROUP_SPEC_KEYS.has(key)
    ) {
      continue;
    }
    const value = readOwnPropStrict(rawSpecs, key);
    if (value === OWN_PROP_THREW) return [];
    if (value !== undefined && value !== null) {
      appendItem(groups, key);
    }
  }
  return groups;
}

/** The filled spec groups of a seed that no https source covers (empty = fully sourced). */
export function unsourcedSpecGroups(seed: SeedProvenance): string[] {
  const groups = filledSpecGroups(seed);
  if (groups.length === 0) return [];
  const rawSources = readOwnPropStrict(seed, 'sources');
  if (rawSources === OWN_PROP_THREW) return groups;
  const urlPaths: string[] = [];
  if (isPlainRecord(rawSources)) {
    let paths: string[];
    try {
      paths = Object.keys(rawSources);
    } catch {
      return groups;
    }
    for (const path of paths) {
      if (
        path.length > 256 ||
        /\p{Cc}/u.test(path) ||
        hasLoneSurrogate(path) ||
        isUnsafeObjectKey(path)
      ) {
        continue;
      }
      const url = readOwnPropStrict(rawSources, path);
      if (url === OWN_PROP_THREW) return groups;
      if (isHttpsUrl(url)) {
        appendItem(urlPaths, path);
      }
    }
  }
  return groups.filter(
    group => !urlPaths.some(path => path === group || path.startsWith(`${group}.`))
  );
}

/** True when the seed fills at least one spec group and every filled group has a source URL. */
export function isFullySourcedSeed(seed: SeedProvenance): boolean {
  const groups = filledSpecGroups(seed);
  return groups.length > 0 && unsourcedSpecGroups(seed).length === 0;
}

/**
 * True when `modelKey` comes from a fully sourced `flagship-seed-sourced-*` seed. Pass `seeds`
 * to check another list (tests, or seeds not yet registered); the default is
 * {@link SOURCED_SEED_SETS}. The key compares trimmed and case-insensitive.
 */
export function isSourcedSeedModelKey(
  modelKey: string,
  seeds: readonly SeedProvenance[] = DEFAULT_SOURCED_SEEDS
): boolean {
  if (
    typeof modelKey !== 'string' ||
    modelKey.length > MAX_TOKEN_LENGTH ||
    /\p{Cc}/u.test(modelKey) ||
    hasLoneSurrogate(modelKey)
  ) {
    return false;
  }
  const key = modelKey.trim().toLowerCase();
  if (key === '' || isUnsafeObjectKey(key)) return false;
  const matches: SeedProvenance[] = [];
  for (const candidate of denseArrayElements(seeds)) {
    if (!isPlainRecord(candidate)) continue;
    if (readSeedModelKey(candidate) === key) {
      appendItem(matches, candidate as unknown as SeedProvenance);
    }
  }
  return matches.length > 0 && matches.every(isFullySourcedSeed);
}

/**
 * A listing as `rate.products` stores it; only the fields the predicate reads. The caller's
 * SELECT must include `platform`, `currency` and `origin`. `price_current`, `availability` and
 * `stock` are accepted for compatibility but never gate publishing.
 */
export interface PublishListing {
  /** Retail platform, e.g. "fptshop", "hoanghamobile" or "shopee". */
  readonly platform?: string | null;
  /** Explicit chain key; wins over `platform` when the caller maps merchants to chains. */
  readonly chain?: string | null;
  /** Ignored by the predicate: price never gates publishing. */
  readonly price_current?: number | string | null;
  readonly currency?: string | null;
  /** Ignored by the predicate: stock state never gates publishing. */
  readonly availability?: string | null;
  /** Ignored by the predicate: stock never gates publishing. */
  readonly stock?: number | string | null;
  /** `rate.products.origin`; null/undefined counts as a crawl, any other value is excluded. */
  readonly origin?: string | null;
  /**
   * `rate.products.images`: a crawled listing's photos count as an image the master can take
   * (DOS/Rate#3573). The caller's SELECT must include it, or a master with no image of its own
   * is blocked as `no_image`.
   */
  readonly images?: readonly (string | null)[] | null;
}

export type ActivePublishBlocker =
  'seed_not_sourced' | 'no_crawled_listing' | 'no_category' | 'no_image';

/**
 * `insufficient_chains` and `invalid_price_floor` are deprecated: they are never produced since
 * DOS/Rate#3487 and stay in the union only so vendored callers that name them still compile.
 */
export type PublishBlocker = ActivePublishBlocker | 'insufficient_chains' | 'invalid_price_floor';

export interface PublishDecision {
  readonly publishable: boolean;
  /** Empty when publishable; otherwise every rule that failed. */
  readonly blockers: readonly PublishBlocker[];
  /** Sorted, distinct chain keys of the crawled listings (informational). */
  readonly chains: readonly string[];
  readonly seedSourced: boolean;
  readonly qualifyingListingCount: number;
  /** One short English sentence for logs and audit reports. */
  readonly reason: string;
}

export interface PublishPredicateInput {
  readonly master: {
    readonly model_key: string;
    /** `rate.master_products.category_id`; missing or not a published category blocks (`no_category`). */
    readonly category_id?: string | null;
    /** `rate.master_products.images`; with `thumbnail` and the listings' images, one http(s) URL is needed. */
    readonly images?: readonly (string | null)[] | null;
    /** `rate.master_products.thumbnail`. */
    readonly thumbnail?: string | null;
  };
  /**
   * Ids of the published categories. When given, `master.category_id` must be one of them; when
   * omitted, any non-empty `category_id` passes (the caller then owns that check). Pass it from
   * production callers so a draft pointing at an unpublished or deleted category cannot publish.
   */
  readonly publishedCategoryIds?: readonly string[];
  readonly listings: readonly PublishListing[];
  /** @deprecated Ignored: price never gates publishing. Kept so existing callers compile. */
  readonly categoryPriceFloor?: number;
  /** Override the seed lookup (default {@link SOURCED_SEED_SETS}). */
  readonly seeds?: readonly SeedProvenance[];
}

function chainKey(listing: unknown): string | null {
  if (!isPlainRecord(listing)) return null;
  for (const field of ['chain', 'platform'] as const) {
    const raw = readOwnPropStrict(listing, field);
    if (raw === OWN_PROP_THREW) return null;
    if (
      typeof raw !== 'string' ||
      raw.length > 256 ||
      /\p{Cc}/u.test(raw) ||
      hasLoneSurrogate(raw)
    ) {
      continue;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === '') continue;
    return isUnsafeObjectKey(normalized) ? null : normalized;
  }
  return null;
}

/**
 * A crawl listing in VND (or no currency) that names its retail chain or platform: evidence that
 * the product exists. Its stock state, stock count and price are ignored.
 */
function isCrawledListing(listing: unknown): boolean {
  if (!isPlainRecord(listing) || chainKey(listing) === null) return false;

  const origin = readOwnPropStrict(listing, 'origin');
  if (
    origin === OWN_PROP_THREW ||
    (origin !== undefined && origin !== null && origin !== 'crawl')
  ) {
    return false;
  }

  const currency = readOwnPropStrict(listing, 'currency');
  return !(
    currency === OWN_PROP_THREW ||
    (currency !== undefined && currency !== null && currency !== 'VND')
  );
}

function collectCrawledListings(listings: unknown): {
  chains: string[];
  crawledListingCount: number;
} {
  const chains = new Set<string>();
  let crawledListingCount = 0;
  for (const listing of denseArrayElements(listings)) {
    if (!isCrawledListing(listing)) continue;
    crawledListingCount += 1;
    const chain = chainKey(listing);
    if (chain !== null) chains.add(chain);
  }
  return { chains: [...chains].sort(), crawledListingCount };
}

/** Sorted distinct chain keys of the crawled listings (any stock state, any price). */
export function qualifyingChains(
  listings: readonly PublishListing[],
  _ignoredCategoryPriceFloor?: unknown
): string[] {
  return collectCrawledListings(listings).chains;
}

const MAX_IMAGE_URL_LENGTH = 2048;

/** A non-empty http(s) URL with no credentials, control characters or lone surrogates. */
function isUsableImageUrl(value: unknown): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IMAGE_URL_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname !== '' &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function hasUsableImage(images: unknown): boolean {
  return denseArrayElements(images, 50).some(isUsableImageUrl);
}

/** True when the master or one of its crawled listings carries a usable image. */
function masterHasImage(master: unknown, listings: unknown): boolean {
  if (isPlainRecord(master)) {
    if (hasUsableImage(readOwnPropStrict(master, 'images'))) return true;
    if (isUsableImageUrl(readOwnPropStrict(master, 'thumbnail'))) return true;
  }
  for (const listing of denseArrayElements(listings)) {
    if (!isCrawledListing(listing)) continue;
    if (hasUsableImage(readOwnPropStrict(listing, 'images'))) return true;
  }
  return false;
}

function isUsableCategoryId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= 256 &&
    !/\p{Cc}/u.test(value) &&
    !hasLoneSurrogate(value) &&
    !isUnsafeObjectKey(value.trim())
  );
}

/**
 * True when `category_id` is set and, if the caller names the published categories, one of them.
 * Only an absent `publishedCategoryIds` means "the caller owns that check"; a throwing getter,
 * `null` or a non-array (a failed fetch) blocks, so the check never fails open.
 */
function masterHasCategory(master: unknown, publishedCategoryIds: unknown): boolean {
  const categoryId = isPlainRecord(master) ? readOwnPropStrict(master, 'category_id') : undefined;
  if (!isUsableCategoryId(categoryId)) return false;
  if (publishedCategoryIds === undefined) return true;
  if (!safeIsArray(publishedCategoryIds)) return false;
  const key = categoryId.trim();
  return denseArrayElements(publishedCategoryIds).some(
    id => typeof id === 'string' && id.trim() === key
  );
}

/**
 * Whether a draft master may publish on content: a fully sourced seed, a category, an image (its
 * own or one of its crawled listings') AND at least {@link MIN_PUBLISH_LISTINGS} crawled listing
 * (JOY #3482). Stock state, offer count, price and chain count never block (DOS/Rate#3487).
 */
export function evaluateElectronicsDraftPublish(input: PublishPredicateInput): PublishDecision {
  const safeInput = isPlainRecord(input) ? input : null;

  const rawMaster = safeInput ? ownProp(safeInput, 'master') : undefined;
  const rawModelKey = isPlainRecord(rawMaster) ? ownProp(rawMaster, 'model_key') : undefined;
  const rawSeeds = safeInput ? readOwnPropStrict(safeInput, 'seeds') : undefined;
  const seedSourced =
    rawSeeds !== OWN_PROP_THREW && typeof rawModelKey === 'string'
      ? isSourcedSeedModelKey(rawModelKey, rawSeeds as readonly SeedProvenance[] | undefined)
      : false;

  const rawListings = safeInput ? ownProp(safeInput, 'listings') : undefined;
  const { chains, crawledListingCount } = collectCrawledListings(rawListings);

  const blockers: ActivePublishBlocker[] = [];
  if (!seedSourced) appendItem(blockers, 'seed_not_sourced');
  if (crawledListingCount < MIN_PUBLISH_LISTINGS) appendItem(blockers, 'no_crawled_listing');
  const rawPublishedCategoryIds = safeInput
    ? readOwnPropStrict(safeInput, 'publishedCategoryIds')
    : undefined;
  if (
    rawPublishedCategoryIds === OWN_PROP_THREW ||
    !masterHasCategory(rawMaster, rawPublishedCategoryIds)
  )
    appendItem(blockers, 'no_category');
  if (!masterHasImage(rawMaster, rawListings)) appendItem(blockers, 'no_image');

  const messages: Record<ActivePublishBlocker, string> = {
    seed_not_sourced: 'model_key is not from a fully sourced seed',
    no_crawled_listing: `${crawledListingCount} of ${MIN_PUBLISH_LISTINGS} required crawled listings`,
    no_category: 'category_id is missing or not a published category',
    no_image: 'no usable http(s) image on the master or its crawled listings',
  };
  return {
    publishable: blockers.length === 0,
    blockers,
    chains,
    seedSourced,
    qualifyingListingCount: crawledListingCount,
    reason:
      blockers.length === 0
        ? `sourced seed, category, image and ${crawledListingCount} crawled listing(s)`
        : blockers.map(b => messages[b]).join('; '),
  };
}

/** Boolean shorthand for {@link evaluateElectronicsDraftPublish}. */
export function isDraftPublishable(input: PublishPredicateInput): boolean {
  return evaluateElectronicsDraftPublish(input).publishable;
}
