/**
 * Publish predicate for sourced electronics drafts (DOS/Rate#1996).
 *
 * JOY approved on 2026-11-28 (DOS/Rate-Services#1386, plan on #1389): a draft master is
 * publishable when its seed is fully sourced AND it has at least {@link MIN_PUBLISH_CHAINS}
 * priced, in-stock listings from distinct chains, each priced above the category floor.
 *
 * Everything here is pure: no database, no network, no clock. DOS/Rate-Services consumes it
 * through `vendor/rate` (`@repo/crawlers` or `@repo/crawlers/shopee/publish-predicate`) from
 * its price-spread auditor and does the read and the `status` write itself.
 *
 * "Fully sourced" means the master's model_key belongs to a `flagship-seed-sourced-*` seed
 * and every spec group that seed fills carries an https source URL (the group, or one of its
 * fields). A model with no sourced seed is never publishable, whatever its listings.
 */
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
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

/** Distinct chains a draft needs before it may publish. */
export const MIN_PUBLISH_CHAINS = 2;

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
];

/** The minimal seed shape the provenance check reads. */
export type SeedProvenance = Pick<FlagshipDeviceSeed, 'model_key' | 'specifications' | 'sources'>;

/** Spec keys that are metadata, not spec groups, so they need no source. */
const NON_GROUP_SPEC_KEYS: ReadonlySet<string> = new Set(['category_slug']);

const MAX_SAFE_LIST_ITEMS = 20_000;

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
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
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
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function denseArrayElements(value: unknown, maxItems = MAX_SAFE_LIST_ITEMS): unknown[] {
  if (!Array.isArray(value)) {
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
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i++) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i]);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

const DEFAULT_SOURCED_SEEDS: readonly SeedProvenance[] = SOURCED_SEED_SETS.flat();

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function readSeedModelKey(seed: unknown): string | null {
  if (!isPlainRecord(seed)) return null;
  const rawKey = ownProp(seed, 'model_key');
  if (typeof rawKey !== 'string') return null;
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
    if (isUnsafeObjectKey(key) || NON_GROUP_SPEC_KEYS.has(key)) continue;
    const value = readOwnPropStrict(rawSpecs, key);
    if (value === OWN_PROP_THREW) return [];
    if (value !== undefined && value !== null) {
      groups.push(key);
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
      if (isUnsafeObjectKey(path)) continue;
      const url = readOwnPropStrict(rawSources, path);
      if (url === OWN_PROP_THREW) return groups;
      if (isHttpsUrl(url)) {
        urlPaths.push(path);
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
  if (typeof modelKey !== 'string') return false;
  const key = modelKey.trim().toLowerCase();
  if (key === '' || isUnsafeObjectKey(key)) return false;
  const matches: SeedProvenance[] = [];
  for (const candidate of denseArrayElements(seeds)) {
    if (!isPlainRecord(candidate)) continue;
    if (readSeedModelKey(candidate) === key) {
      matches.push(candidate as unknown as SeedProvenance);
    }
  }
  return matches.length > 0 && matches.every(isFullySourcedSeed);
}

/**
 * A listing as `rate.products` stores it; only the fields the predicate reads. The caller's
 * SELECT must include `platform`, `price_current`, `currency`, `availability`, `origin` and
 * `stock`: a missing `availability` counts as not in stock, so nothing would publish.
 */
export interface PublishListing {
  /** Retail platform, e.g. "fptshop", "hoanghamobile" or "shopee". */
  readonly platform?: string | null;
  /** Explicit chain key; wins over `platform` when the caller maps merchants to chains. */
  readonly chain?: string | null;
  readonly price_current: number | string | null;
  readonly currency?: string | null;
  readonly availability?: string | null;
  /** Units in stock; null/undefined when the page does not show it. */
  readonly stock?: number | string | null;
  /** `rate.products.origin`; null/undefined counts as a crawl, any other value is excluded. */
  readonly origin?: string | null;
}

export type PublishBlocker = 'seed_not_sourced' | 'invalid_price_floor' | 'insufficient_chains';

export interface PublishDecision {
  readonly publishable: boolean;
  /** Empty when publishable; otherwise every rule that failed. */
  readonly blockers: readonly PublishBlocker[];
  /** Sorted, distinct chain keys with a qualifying listing. */
  readonly chains: readonly string[];
  readonly seedSourced: boolean;
  readonly qualifyingListingCount: number;
  /** One short English sentence for logs and audit reports. */
  readonly reason: string;
}

export interface PublishPredicateInput {
  readonly master: { readonly model_key: string };
  readonly listings: readonly PublishListing[];
  /** Category price floor in VND: a listing counts only when priced strictly above it. */
  readonly categoryPriceFloor: number;
  /** Override the seed lookup (default {@link SOURCED_SEED_SETS}). */
  readonly seeds?: readonly SeedProvenance[];
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isValidPriceFloor(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function chainKey(listing: unknown): string | null {
  if (!isPlainRecord(listing)) return null;
  for (const field of ['chain', 'platform'] as const) {
    const raw = readOwnPropStrict(listing, field);
    if (raw === OWN_PROP_THREW) return null;
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toLowerCase();
    if (normalized === '') continue;
    return isUnsafeObjectKey(normalized) ? null : normalized;
  }
  return null;
}

/** Priced above the floor (and below the VND sanity cap), in stock, a crawl, VND. */
function qualifies(listing: unknown, floor: number): boolean {
  if (!isPlainRecord(listing) || !isValidPriceFloor(floor)) return false;

  const origin = readOwnPropStrict(listing, 'origin');
  if (
    origin === OWN_PROP_THREW ||
    (origin !== undefined && origin !== null && origin !== 'crawl')
  ) {
    return false;
  }

  const currency = readOwnPropStrict(listing, 'currency');
  if (
    currency === OWN_PROP_THREW ||
    (currency !== undefined && currency !== null && currency !== 'VND')
  ) {
    return false;
  }

  const availability = ownProp(listing, 'availability');
  if (availability !== 'in_stock') return false;

  const stock = readOwnPropStrict(listing, 'stock');
  if (stock === OWN_PROP_THREW) return false;
  if (stock !== undefined && stock !== null) {
    const stockCount = toFiniteNumber(stock);
    if (stockCount === null || stockCount <= 0) return false;
  }

  const price = toFiniteNumber(ownProp(listing, 'price_current'));
  return price !== null && price > 0 && price > floor && price <= MAX_VALID_VND_PRICE;
}

function collectQualifyingListings(
  listings: unknown,
  categoryPriceFloor: unknown
): { chains: string[]; qualifyingListingCount: number } {
  if (!isValidPriceFloor(categoryPriceFloor)) {
    return { chains: [], qualifyingListingCount: 0 };
  }
  const chains = new Set<string>();
  let qualifyingListingCount = 0;
  for (const listing of denseArrayElements(listings)) {
    if (!qualifies(listing, categoryPriceFloor)) continue;
    const chain = chainKey(listing);
    if (chain === null) continue;
    chains.add(chain);
    qualifyingListingCount += 1;
  }
  return {
    chains: [...chains].sort(),
    qualifyingListingCount,
  };
}

/** Sorted distinct chain keys that have at least one qualifying listing. */
export function qualifyingChains(
  listings: readonly PublishListing[],
  categoryPriceFloor: number
): string[] {
  return collectQualifyingListings(listings, categoryPriceFloor).chains;
}

/**
 * Whether a draft electronics master may publish: a fully sourced seed AND at least
 * {@link MIN_PUBLISH_CHAINS} distinct chains with a priced, in-stock listing above the
 * category floor. Two listings of one chain count once.
 */
export function evaluateElectronicsDraftPublish(input: PublishPredicateInput): PublishDecision {
  const safeInput = isPlainRecord(input) ? input : null;
  const floor = safeInput ? ownProp(safeInput, 'categoryPriceFloor') : undefined;
  const floorValid = isValidPriceFloor(floor);

  const rawMaster = safeInput ? ownProp(safeInput, 'master') : undefined;
  const rawModelKey = isPlainRecord(rawMaster) ? ownProp(rawMaster, 'model_key') : undefined;
  const rawSeeds = safeInput ? readOwnPropStrict(safeInput, 'seeds') : undefined;
  const seedSourced =
    rawSeeds !== OWN_PROP_THREW && typeof rawModelKey === 'string'
      ? isSourcedSeedModelKey(rawModelKey, rawSeeds as readonly SeedProvenance[] | undefined)
      : false;

  const rawListings = safeInput ? ownProp(safeInput, 'listings') : undefined;
  const { chains, qualifyingListingCount } = collectQualifyingListings(
    rawListings,
    floorValid ? floor : Number.NaN
  );

  const blockers: PublishBlocker[] = [];
  if (!seedSourced) blockers.push('seed_not_sourced');
  if (!floorValid) blockers.push('invalid_price_floor');
  else if (chains.length < MIN_PUBLISH_CHAINS) blockers.push('insufficient_chains');

  const messages: Record<PublishBlocker, string> = {
    seed_not_sourced: 'model_key is not from a fully sourced seed',
    invalid_price_floor: 'category price floor is not a finite number >= 0',
    insufficient_chains: `${chains.length} of ${MIN_PUBLISH_CHAINS} required chains have a priced, in-stock listing above the floor`,
  };
  return {
    publishable: blockers.length === 0,
    blockers,
    chains,
    seedSourced,
    qualifyingListingCount,
    reason:
      blockers.length === 0
        ? `sourced seed and ${chains.length} chains with priced, in-stock listings`
        : blockers.map(b => messages[b]).join('; '),
  };
}

/** Boolean shorthand for {@link evaluateElectronicsDraftPublish}. */
export function isDraftPublishable(input: PublishPredicateInput): boolean {
  return evaluateElectronicsDraftPublish(input).publishable;
}
