/**
 * Read-only audit of the draft masters in the electronics categories (DOS/Rate#2607): for each
 * draft, which publish rule keeps it unpublished. Nothing is written, so it runs against
 * Production with a read-only key (the anon key; the target's RLS decides whether it can see
 * drafts, and the job never writes either way).
 *
 * The reasons combine the publish predicate (DOS/Rate#3487: a fully sourced seed and at least 1
 * crawled listing, any stock state or price) with what the seed-mode publish job needs
 * (an image, DOS/Rate#1756) and two key problems the audit found on Production:
 *
 * - `no_seed`: no seed has the draft's model_key. A crawler made the draft.
 * - `stale_seed_key`: no seed has the key, but one has the key the draft was re-keyed from
 *   (`metadata.m0_rekeyed_from`, DOS.Me M0). The seed file still carries the pre-M0 key.
 * - `unknown_variant_key`: the key ends `:unknown` (the listings state no storage) while seeds
 *   exist for the same brand and model with a storage in the key.
 * - `seed_not_sourced`: the seed is only in `flagship-seed-data.ts`, or some filled spec group
 *   has no https source.
 * - `seed_has_no_images`: the seed lists no image (a JOY decision, DOS/Rate#1756).
 * - `draft_has_no_images`, `no_listings`, `no_crawled_listing`, `no_category`: the draft itself.
 *   Stock, price and chain count never block (DOS/Rate#3487); only a missing crawled listing,
 *   image or category does (JOY #3482, DOS/Rate#3573).
 * - `publish_job_blockers`: nothing above applies but the seed-mode publish job would still
 *   refuse the draft. The verdict reuses the job's own `publishBlockers` (slug, category,
 *   images and thumbnail equal to the seed's, specification schema, required groups, cameras)
 *   so the audit and the job cannot drift; the messages are in `jobBlockers`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-electronics-drafts.ts [--category <slug[,slug2]>]
 * stdout is one JSON document: the per-draft rows and the counts by reason.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  evaluateElectronicsDraftPublish,
  MIN_PUBLISH_LISTINGS,
  SOURCED_SEED_SETS,
  type PublishListing,
} from '../publish-predicate.js';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { publishBlockers } from './publish-masters.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditElectronicsDraftsJob');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const PREDICATE_LISTING_CHUNK = 20_000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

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

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  return typeof process !== 'undefined' && value === process.env;
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value.trim() || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value.trim())) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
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
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function copyOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS).map(item =>
        copyOwnPlainTree(item, depth + 1, seen)
      );
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of ownSafeKeys(value)) {
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW) {
        return undefined;
      }
      out[key] = copyOwnPlainTree(prop, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    Array.isArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || Array.isArray(rawError)) {
    return 'unknown error';
  }
  const msg = ownProp(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = msg
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  const rawData = readOwnPropStrict(raw, 'data');
  const data = rawData === OWN_PROP_THREW || rawData === undefined ? null : rawData;
  return {
    data,
    errorMessage,
  };
}

export const DEFAULT_AUDIT_CATEGORIES: readonly string[] = [
  'smartphones',
  'tablets',
  'smartwatches',
  'laptops',
  'earbuds',
  'air-purifiers',
];

export type DraftReason =
  | 'no_seed'
  | 'stale_seed_key'
  | 'unknown_variant_key'
  | 'seed_not_sourced'
  | 'seed_has_no_images'
  | 'draft_has_no_images'
  | 'no_listings'
  | 'no_crawled_listing'
  | 'no_category'
  | 'publish_job_blockers';

export interface DraftAuditInput {
  readonly model_key: string;
  readonly category_slug: string;
  readonly images: readonly string[] | null;
  readonly slug?: string | null;
  readonly category_id?: string | null;
  readonly thumbnail?: string | null;
  readonly specifications?: unknown;
  readonly metadata?: unknown;
  readonly listings: readonly PublishListing[];
}

export interface DraftAuditRow {
  readonly model_key: string;
  readonly category_slug: string;
  readonly seed: 'sourced' | 'flagship_only' | 'none';
  readonly chains: number;
  readonly listings: number;
  readonly reasons: readonly DraftReason[];
  /** What the seed-mode publish job's own check says; empty when it would accept the draft. */
  readonly jobBlockers: readonly string[];
  readonly publishable: boolean;
}

export interface AuditSeeds {
  readonly sourced: readonly FlagshipDeviceSeed[];
  readonly flagship: readonly FlagshipDeviceSeed[];
}

export const DEFAULT_AUDIT_SEEDS: AuditSeeds = {
  sourced: SOURCED_SEED_SETS.flat(),
  flagship: FLAGSHIP_DEVICES_TO_SEED,
};

const norm = (value: string) => value.trim().toLowerCase();

function brandAndModelOf(key: string): [string, string | undefined] {
  const firstColon = key.indexOf(':');
  if (firstColon === -1) return [key, undefined];
  const secondColon = key.indexOf(':', firstColon + 1);
  return [
    key.slice(0, firstColon),
    secondColon === -1 ? key.slice(firstColon + 1) : key.slice(firstColon + 1, secondColon),
  ];
}

function rekeyedFrom(metadata: unknown): string | null {
  if (!isPlainRecord(metadata)) return null;
  const value = ownProp(metadata, 'm0_rekeyed_from');
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return null;
  const normalized = norm(value);
  return normalized && !isUnsafeObjectKey(normalized) ? normalized : null;
}

function sanitizeAuditSeedList(raw: unknown): FlagshipDeviceSeed[] {
  const out: FlagshipDeviceSeed[] = [];
  for (const candidate of denseArrayElements<unknown>(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(candidate)) continue;
    const modelKey = readOwnNonEmptyId(candidate, 'model_key');
    if (!modelKey) continue;
    if (readOwnPropStrict(candidate, 'categorySlug') === OWN_PROP_THREW) continue;
    if (readOwnPropStrict(candidate, 'images') === OWN_PROP_THREW) continue;
    out.push(candidate as unknown as FlagshipDeviceSeed);
  }
  return out;
}

function readCategoryIdFromMap(categoryIds: unknown, slug: string): string | null {
  if (categoryIds === undefined || categoryIds === null) return null;
  if (categoryIds instanceof Map) {
    const val = Map.prototype.get.call(categoryIds, slug);
    return typeof val === 'string' &&
      val.length > 0 &&
      !/\p{Cc}/u.test(val) &&
      !isUnsafeObjectKey(val.trim())
      ? val
      : null;
  }
  const getFn = resolveObjectMethod<(key: string) => unknown>(categoryIds, 'get');
  if (!getFn) {
    throw new Error('explainDraft requires categoryIds to be a Map');
  }
  const val = getFn(slug);
  return typeof val === 'string' &&
    val.length > 0 &&
    !/\p{Cc}/u.test(val) &&
    !isUnsafeObjectKey(val.trim())
    ? val
    : null;
}

function evaluateDraftDecision(
  modelKey: string,
  listings: readonly PublishListing[],
  categoryPriceFloor: number,
  sourcedMatch: readonly FlagshipDeviceSeed[],
  master: {
    readonly category_id: string | null;
    readonly images: readonly string[] | null;
    readonly thumbnail: string | null;
  }
): {
  readonly seedSourced: boolean;
  readonly chains: readonly string[];
  readonly crawledListingCount: number;
  readonly hasCategory: boolean;
} {
  const seeds = sourcedMatch.length > 0 ? sourcedMatch : [];
  const predicateMaster = { model_key: modelKey, ...master };
  if (listings.length <= PREDICATE_LISTING_CHUNK) {
    const decision = evaluateElectronicsDraftPublish({
      master: predicateMaster,
      listings,
      categoryPriceFloor,
      seeds,
    });
    return {
      seedSourced: decision.seedSourced,
      chains: decision.chains,
      crawledListingCount: decision.qualifyingListingCount,
      hasCategory: !decision.blockers.includes('no_category'),
    };
  }
  const chainSet = new Set<string>();
  let seedSourced = false;
  let hasCategory = false;
  let crawledListingCount = 0;
  for (let i = 0; i < listings.length; i += PREDICATE_LISTING_CHUNK) {
    const chunkDecision = evaluateElectronicsDraftPublish({
      master: predicateMaster,
      listings: listings.slice(i, i + PREDICATE_LISTING_CHUNK),
      categoryPriceFloor,
      seeds,
    });
    if (i === 0) {
      seedSourced = chunkDecision.seedSourced;
      hasCategory = !chunkDecision.blockers.includes('no_category');
    }
    crawledListingCount += chunkDecision.qualifyingListingCount;
    for (const chain of chunkDecision.chains) {
      chainSet.add(chain);
    }
  }
  return {
    seedSourced,
    chains: [...chainSet].sort(),
    crawledListingCount,
    hasCategory,
  };
}

/** Which rules keep one draft unpublished. Pure: no database, no clock. */
export function explainDraft(
  draft: DraftAuditInput,
  seeds: AuditSeeds = DEFAULT_AUDIT_SEEDS,
  categoryIds: ReadonlyMap<string, string> = new Map()
): DraftAuditRow {
  if (!isPlainRecord(draft)) {
    throw new Error('explainDraft requires a plain draft object');
  }
  const rawModelKey = readOwnPropStrict(draft, 'model_key');
  const rawCategorySlug = readOwnPropStrict(draft, 'category_slug');
  const rawImages = readOwnPropStrict(draft, 'images');
  const rawSlug = readOwnPropStrict(draft, 'slug');
  const rawCategoryId = readOwnPropStrict(draft, 'category_id');
  const rawThumbnail = readOwnPropStrict(draft, 'thumbnail');
  const rawSpecs = readOwnPropStrict(draft, 'specifications');
  const rawMetadata = readOwnPropStrict(draft, 'metadata');
  const rawListings = readOwnPropStrict(draft, 'listings');
  if (
    rawModelKey === OWN_PROP_THREW ||
    rawCategorySlug === OWN_PROP_THREW ||
    rawImages === OWN_PROP_THREW ||
    rawSlug === OWN_PROP_THREW ||
    rawCategoryId === OWN_PROP_THREW ||
    rawThumbnail === OWN_PROP_THREW ||
    rawSpecs === OWN_PROP_THREW ||
    rawMetadata === OWN_PROP_THREW ||
    rawListings === OWN_PROP_THREW
  ) {
    throw new Error('explainDraft could not read draft properties');
  }
  if (
    typeof rawModelKey !== 'string' ||
    /\p{Cc}/u.test(rawModelKey) ||
    isUnsafeObjectKey(rawModelKey.trim())
  ) {
    throw new Error('explainDraft requires a valid draft.model_key string');
  }
  const safeModelKey = rawModelKey;
  const safeCategorySlug =
    typeof rawCategorySlug === 'string' &&
    !/\p{Cc}/u.test(rawCategorySlug) &&
    !isUnsafeObjectKey(rawCategorySlug.trim())
      ? rawCategorySlug
      : '';

  if (!isPlainRecord(seeds)) {
    throw new Error('explainDraft requires a plain seeds object');
  }
  const rawSourced = readOwnPropStrict(seeds, 'sourced');
  const rawFlagship = readOwnPropStrict(seeds, 'flagship');
  if (rawSourced === OWN_PROP_THREW || rawFlagship === OWN_PROP_THREW) {
    throw new Error('explainDraft could not read seeds properties');
  }
  const sourcedSeeds = sanitizeAuditSeedList(rawSourced);
  const flagshipSeeds = sanitizeAuditSeedList(rawFlagship);
  const safeListings = denseArrayElements<unknown>(
    rawListings,
    MAX_CATALOG_ARRAY_ITEMS,
    true
  ).filter(isPlainRecord) as unknown as PublishListing[];

  const key = norm(safeModelKey);
  const sourcedMatch = sourcedSeeds.filter(s => norm(s.model_key) === key);
  const flagshipMatch = flagshipSeeds.filter(s => norm(s.model_key) === key);
  const seedMatch =
    sourcedMatch.length > 0
      ? sourcedMatch[0]!
      : flagshipMatch.length > 0
        ? flagshipMatch[0]!
        : null;

  const priceFloorOpts = Object.assign(Object.create(null) as object, {
    categorySlug: safeCategorySlug,
    entityType: null,
    currency: null,
  }) as { categorySlug: string; entityType: null; currency: null };
  const floor = minimumListingPriceVnd([], priceFloorOpts);
  const decision = evaluateDraftDecision(safeModelKey, safeListings, floor, sourcedMatch, {
    category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
    images: Array.isArray(rawImages) ? (rawImages as readonly string[]) : null,
    thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
  });

  const reasons: DraftReason[] = [];
  if (!seedMatch) {
    const from = rekeyedFrom(rawMetadata);
    const [brand, model] = brandAndModelOf(key);
    const matchesSeedKey = (target: string) =>
      sourcedSeeds.some(s => norm(s.model_key) === target) ||
      flagshipSeeds.some(s => norm(s.model_key) === target);
    const matchesBrandModel = (s: FlagshipDeviceSeed) => {
      const [b, m] = brandAndModelOf(norm(s.model_key));
      return m !== undefined && b === brand && m === model;
    };
    if (from && matchesSeedKey(from)) reasons.push('stale_seed_key');
    else if (
      key.endsWith(':unknown') &&
      model !== undefined &&
      (sourcedSeeds.some(matchesBrandModel) || flagshipSeeds.some(matchesBrandModel))
    ) {
      reasons.push('unknown_variant_key');
    } else reasons.push('no_seed');
  } else if (!decision.seedSourced) {
    reasons.push('seed_not_sourced');
  }

  const rawSeedImages = seedMatch ? readOwnPropStrict(seedMatch, 'images') : undefined;
  const seedImages =
    rawSeedImages !== undefined && rawSeedImages !== OWN_PROP_THREW
      ? denseArrayElements<unknown>(rawSeedImages, MAX_DENSE_ARRAY_ITEMS).filter(
          (img): img is string => typeof img === 'string'
        )
      : [];
  if (seedMatch && seedImages.length === 0) reasons.push('seed_has_no_images');

  const draftImages = Array.isArray(rawImages)
    ? denseArrayElements<unknown>(rawImages, MAX_DENSE_ARRAY_ITEMS).filter(
        (img): img is string => typeof img === 'string'
      )
    : null;
  if (!draftImages || draftImages.length === 0) reasons.push('draft_has_no_images');

  if (safeListings.length === 0) reasons.push('no_listings');
  else if (decision.crawledListingCount < MIN_PUBLISH_LISTINGS) reasons.push('no_crawled_listing');
  if (!decision.hasCategory) reasons.push('no_category');

  const seedCategorySlug = seedMatch ? readOwnString(seedMatch, 'categorySlug') : null;
  const resolvedCategoryId =
    seedCategorySlug &&
    !/\p{Cc}/u.test(seedCategorySlug) &&
    !isUnsafeObjectKey(seedCategorySlug.trim())
      ? readCategoryIdFromMap(categoryIds, seedCategorySlug)
      : null;

  const jobBlockers = seedMatch
    ? publishBlockers(
        {
          id: '',
          model_key: safeModelKey,
          slug: typeof rawSlug === 'string' ? rawSlug : null,
          status: 'draft',
          category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
          images: Array.isArray(rawImages) ? (rawImages as readonly string[]) : null,
          thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
          specifications: (rawSpecs ?? null) as never,
        },
        seedMatch,
        resolvedCategoryId
      )
    : [];
  if (reasons.length === 0 && jobBlockers.length > 0) reasons.push('publish_job_blockers');

  return {
    model_key: safeModelKey,
    category_slug: safeCategorySlug,
    seed: sourcedMatch.length > 0 ? 'sourced' : flagshipMatch.length > 0 ? 'flagship_only' : 'none',
    chains: decision.chains.length,
    listings: safeListings.length,
    reasons,
    jobBlockers,
    publishable: reasons.length === 0,
  };
}

export interface DraftAuditSummary {
  readonly drafts: number;
  readonly publishable: number;
  /** Drafts per exact reason combination (reasons joined with `+`), largest first. */
  readonly byReasons: ReadonlyArray<{ readonly reasons: string; readonly count: number }>;
  /** Drafts that carry each single reason. */
  readonly byReason: Readonly<Record<string, number>>;
}

export function summarizeDraftAudit(rows: readonly DraftAuditRow[]): DraftAuditSummary {
  const safeRows = denseArrayElements<unknown>(rows, MAX_CATALOG_ARRAY_ITEMS, true);
  const combos = new Map<string, number>();
  const singleMap = new Map<string, number>();
  let drafts = 0;
  let publishable = 0;

  for (const row of safeRows) {
    if (!isPlainRecord(row)) continue;
    const rawReasons = readOwnPropStrict(row, 'reasons');
    const rawPublishable = readOwnPropStrict(row, 'publishable');
    if (
      rawReasons === OWN_PROP_THREW ||
      rawPublishable === OWN_PROP_THREW ||
      !Array.isArray(rawReasons)
    ) {
      continue;
    }
    const reasons = denseArrayElements<unknown>(rawReasons, MAX_DENSE_ARRAY_ITEMS).filter(
      (r): r is string =>
        typeof r === 'string' && r.length > 0 && !/\p{Cc}/u.test(r) && !isUnsafeObjectKey(r)
    );
    drafts += 1;
    if (rawPublishable === true) {
      publishable += 1;
    }
    const label = reasons.length === 0 ? 'publishable' : reasons.join('+');
    combos.set(label, (combos.get(label) ?? 0) + 1);
    for (const reason of reasons) {
      singleMap.set(reason, (singleMap.get(reason) ?? 0) + 1);
    }
  }

  const byReason: Record<string, number> = {};
  for (const [reason, count] of singleMap.entries()) {
    if (!isUnsafeObjectKey(reason)) {
      Object.defineProperty(byReason, reason, {
        value: count,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return {
    drafts,
    publishable,
    byReasons: [...combos.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([reasons, count]) => ({ reasons, count })),
    byReason,
  };
}

export interface LoadedDrafts {
  readonly drafts: DraftAuditInput[];
  /** Every category's slug to id, as the publish job's `publishBlockers` expects. */
  readonly categoryIds: ReadonlyMap<string, string>;
}

/** Listings per request chunk: `cluster_id IN (...)` stays well under the URL length limit. */
const MASTER_CHUNK = 150;

type QueryFilterStep =
  | { readonly kind: 'eq'; readonly column: string; readonly value: string }
  | { readonly kind: 'in'; readonly column: string; readonly values: readonly string[] };

async function fetchCatalogByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  key: string,
  filters: readonly QueryFilterStep[] = []
): Promise<T[]> {
  const rawTable = typeof table === 'string' ? table.trim() : '';
  if (!rawTable || /[\s\p{Cc}]/u.test(rawTable) || isUnsafeObjectKey(rawTable)) {
    throw new Error('fetchCatalogByKey: table must be a non-empty table name');
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (!safeKey || /[\s\p{Cc}]/u.test(safeKey) || isUnsafeObjectKey(safeKey)) {
    throw new Error(`${rawTable}: key must be a non-empty column name`);
  }
  if (typeof columns !== 'string' || !columns.trim() || /\p{Cc}/u.test(columns)) {
    throw new Error(`${rawTable}: columns must be a non-empty string`);
  }

  const out: T[] = [];
  const seenCursors = new Set<string>();
  let totalRawRows = 0;
  let last: string | null = null;

  for (;;) {
    const tableBuilder = callClientMethod(supabase, 'from', rawTable);
    let queryBuilder = callClientMethod(tableBuilder, 'select', columns);
    for (const step of filters) {
      if (step.kind === 'eq') {
        queryBuilder = callClientMethod(queryBuilder, 'eq', step.column, step.value);
      } else {
        queryBuilder = callClientMethod(queryBuilder, 'in', step.column, step.values);
      }
    }
    const gtQuery =
      last !== null ? callClientMethod(queryBuilder, 'gt', safeKey, last) : queryBuilder;
    const ordered = callClientMethod(gtQuery, 'order', safeKey);
    const limited = callClientMethod(ordered, 'limit', PAGE_ROWS);
    const rawRes = await awaitQueryResult(limited);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      throw new Error(`Failed to read ${rawTable}: ${errorMessage}`);
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (rawRows.length === 0) {
      return out;
    }
    totalRawRows += rawRows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rawRows) {
      if (isPlainRecord(row)) {
        out.push(row as T);
      }
    }
    let nextCursor = '';
    for (let i = rawRows.length - 1; i >= 0; i -= 1) {
      const candidate = rawRows[i];
      if (!isPlainRecord(candidate)) continue;
      const rawCursor = readOwnPropStrict(candidate, safeKey);
      if (rawCursor === OWN_PROP_THREW) continue;
      if (
        typeof rawCursor === 'string' &&
        rawCursor.trim().length > 0 &&
        !/\p{Cc}/u.test(rawCursor) &&
        !isUnsafeObjectKey(rawCursor.trim())
      ) {
        nextCursor = rawCursor;
        break;
      }
      if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
        nextCursor = String(rawCursor);
        break;
      }
    }
    if (!nextCursor) {
      throw new Error(`${rawTable}: missing key "${safeKey}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `${rawTable}: keyset cursor "${safeKey}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

interface SanitizedDraftRow {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string | null;
  readonly category_id: string;
  readonly images: string[] | null;
  readonly thumbnail: string | null;
  readonly specifications: unknown;
  readonly metadata: unknown;
}

/**
 * Reads the drafts of `categories` with their listings. Reads only. Every read is keyset
 * paged (`fetchCatalogByKey`): one PostgREST response stops silently at 1000 rows, and a master
 * chunk can hold more listings than that, which would show as false `no_listings` or
 * `no_crawled_listing`.
 */
export async function loadDrafts(
  supabase: RateSupabaseClient,
  categories: readonly string[]
): Promise<LoadedDrafts> {
  if (!Array.isArray(categories)) {
    throw new Error('loadDrafts requires categories to be an array.');
  }
  const safeCategories = denseArrayElements<unknown>(categories, MAX_DENSE_ARRAY_ITEMS).filter(
    (c): c is string =>
      typeof c === 'string' &&
      c.trim().length > 0 &&
      !/\p{Cc}/u.test(c) &&
      !isUnsafeObjectKey(c.trim())
  );

  const rawCats = await fetchCatalogByKey<Record<string, unknown>>(
    supabase,
    'categories',
    'id, slug',
    'id'
  );
  const categoryIds = new Map<string, string>();
  const wanted = new Set(safeCategories);
  const slugById = new Map<string, string>();
  for (const row of rawCats) {
    const id = readOwnNonEmptyId(row, 'id');
    const slug = readOwnString(row, 'slug');
    if (
      !id ||
      slug === null ||
      !slug.trim() ||
      /\p{Cc}/u.test(slug) ||
      isUnsafeObjectKey(slug.trim())
    ) {
      continue;
    }
    categoryIds.set(slug, id);
    if (wanted.has(slug)) {
      slugById.set(id, slug);
    }
  }

  const rawDrafts = await fetchCatalogByKey<Record<string, unknown>>(
    supabase,
    'master_products',
    'id, model_key, slug, category_id, images, thumbnail, specifications, metadata',
    'id',
    [
      { kind: 'eq', column: 'status', value: 'draft' },
      { kind: 'in', column: 'category_id', values: [...slugById.keys()] },
    ]
  );

  const drafts: SanitizedDraftRow[] = [];
  const listingsByMaster = new Map<string, PublishListing[]>();
  for (const row of rawDrafts) {
    const id = readOwnNonEmptyId(row, 'id');
    const modelKey = readOwnNonEmptyId(row, 'model_key');
    const categoryId = readOwnNonEmptyId(row, 'category_id');
    const rawSlug = readOwnPropStrict(row, 'slug');
    const rawImages = readOwnPropStrict(row, 'images');
    const rawThumbnail = readOwnPropStrict(row, 'thumbnail');
    const rawSpecs = readOwnPropStrict(row, 'specifications');
    const rawMetadata = readOwnPropStrict(row, 'metadata');
    if (
      !id ||
      !modelKey ||
      !categoryId ||
      rawSlug === OWN_PROP_THREW ||
      rawImages === OWN_PROP_THREW ||
      rawThumbnail === OWN_PROP_THREW ||
      rawSpecs === OWN_PROP_THREW ||
      rawMetadata === OWN_PROP_THREW
    ) {
      continue;
    }
    const images = Array.isArray(rawImages)
      ? denseArrayElements<unknown>(rawImages, MAX_DENSE_ARRAY_ITEMS).filter(
          (img): img is string => typeof img === 'string'
        )
      : null;
    drafts.push({
      id,
      model_key: modelKey,
      slug: typeof rawSlug === 'string' ? rawSlug : null,
      category_id: categoryId,
      images,
      thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
      specifications: rawSpecs === undefined ? null : (copyOwnPlainTree(rawSpecs) ?? null),
      metadata: rawMetadata === undefined ? null : (copyOwnPlainTree(rawMetadata) ?? null),
    });
    listingsByMaster.set(id, []);
  }

  const ids = drafts.map(d => d.id);
  let totalListingsCount = 0;
  for (let i = 0; i < ids.length; i += MASTER_CHUNK) {
    const chunk = ids.slice(i, i + MASTER_CHUNK);
    const rawProductRows = await fetchCatalogByKey<Record<string, unknown>>(
      supabase,
      'products',
      'id, cluster_id, platform, price_current, currency, availability, stock, origin',
      'id',
      [{ kind: 'in', column: 'cluster_id', values: chunk }]
    );
    totalListingsCount += rawProductRows.length;
    if (totalListingsCount > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rawProductRows) {
      const id = readOwnNonEmptyId(row, 'id');
      const clusterId = readOwnNonEmptyId(row, 'cluster_id');
      const rawPlatform = readOwnPropStrict(row, 'platform');
      const rawPrice = readOwnPropStrict(row, 'price_current');
      const rawCurrency = readOwnPropStrict(row, 'currency');
      const rawAvailability = readOwnPropStrict(row, 'availability');
      const rawStock = readOwnPropStrict(row, 'stock');
      const rawOrigin = readOwnPropStrict(row, 'origin');
      if (
        !id ||
        !clusterId ||
        rawPlatform === OWN_PROP_THREW ||
        rawPrice === OWN_PROP_THREW ||
        rawCurrency === OWN_PROP_THREW ||
        rawAvailability === OWN_PROP_THREW ||
        rawStock === OWN_PROP_THREW ||
        rawOrigin === OWN_PROP_THREW
      ) {
        continue;
      }
      const bucket = listingsByMaster.get(clusterId);
      if (!bucket) continue;
      bucket.push({
        platform: typeof rawPlatform === 'string' ? rawPlatform : null,
        price_current:
          typeof rawPrice === 'number' || typeof rawPrice === 'string' ? rawPrice : null,
        currency: typeof rawCurrency === 'string' ? rawCurrency : null,
        availability: typeof rawAvailability === 'string' ? rawAvailability : null,
        stock: typeof rawStock === 'number' || typeof rawStock === 'string' ? rawStock : null,
        origin: typeof rawOrigin === 'string' ? rawOrigin : null,
      });
    }
  }

  return {
    categoryIds,
    drafts: drafts.map(d => ({
      model_key: d.model_key,
      category_slug: slugById.get(d.category_id) ?? '',
      images: d.images,
      slug: d.slug,
      category_id: d.category_id,
      thumbnail: d.thumbnail,
      specifications: d.specifications,
      metadata: d.metadata,
      listings: listingsByMaster.get(d.id) ?? [],
    })),
  };
}

export interface AuditArgs {
  readonly categories: readonly string[];
}

export function parseAuditArgs(argv: readonly string[]): AuditArgs {
  if (!Array.isArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let categories: string[] | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg !== '--category') throw new Error(`Unknown argument: ${arg}`);
    if (categories !== undefined) throw new Error('--category is repeated');
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('--category needs a value');
    categories = value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (categories.length === 0) throw new Error('--category needs a value');
    for (const slug of categories) {
      if (isUnsafeObjectKey(slug)) {
        throw new Error(`Invalid category slug: ${slug}`);
      }
    }
  }
  return { categories: categories ?? DEFAULT_AUDIT_CATEGORIES };
}

async function createAuditSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<{ supabase: RateSupabaseClient; host: string }> {
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  // The anon key only: this audit never needs a write-capable key.
  const key = (
    readEnvString(env, 'SUPABASE_ANON_KEY') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY.');
  }
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return {
    supabase: scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } })),
    host,
  };
}

const entryArg =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Object.prototype.hasOwnProperty.call(process.argv, 1)
    ? process.argv[1]
    : undefined;
const isDirectExecution =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = Array.isArray(process.argv) ? process.argv : [];
    const args = parseAuditArgs(rawArgv.slice(2));
    const { supabase, host } = await createAuditSupabaseClientFromEnv(process.env);
    process.stderr.write(`Target: ${host} (read-only)\n`);
    const { drafts, categoryIds } = await loadDrafts(supabase, args.categories);
    const rows = drafts.map(d => explainDraft(d, DEFAULT_AUDIT_SEEDS, categoryIds));
    process.stdout.write(
      `${JSON.stringify({ summary: summarizeDraftAudit(rows), rows }, null, 2)}\n`
    );
  })().catch((err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    logger.error('audit.fatal', `Draft audit failed: ${safeMsg}`);
    process.exit(1);
  });
}
