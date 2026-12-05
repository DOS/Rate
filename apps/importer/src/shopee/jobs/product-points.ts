/**
 * Product pros and cons writer (DOS/Rate#1546, design #1531 section 5, D9)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/product-points.ts [--apply] [--master <uuid>] [--hide-ai]
 *
 * Reads every review line (rate.review_points) with its review, flag, listing
 * and category, clusters the lines of each master with
 * aggregateProductPoints (@repo/shared-data/rules), and writes the points it
 * shows to rate.product_points (method 'code'). Dry-run by default: it prints
 * what it would write. `--apply` writes, as the rate_worker role: the job
 * signs in as the worker's Supabase Auth user (RATE_WORKER_EMAIL and
 * RATE_WORKER_PASSWORD, with the project's publishable key), whose access
 * token carries that role. It may read the review tables and write only
 * product_points.
 *
 * Which lines count, as the P2 rating counts reviews: lines the writer wrote
 * (method 'writer') and lines AI extracted from marketplace reviews (method
 * 'ai', at half weight: POINT_AI_WEIGHT_SHARE, DOS/Rate#1531), on crawled
 * listings (origin 'crawl'), of crawled or community reviews; seed,
 * synthetic, fixture and backfill rows never show. `--hide-ai`, or
 * PRODUCT_POINTS_HIDE_AI=true, leaves every 'ai' line out: the next run
 * writes the points without them, and nothing is deleted from review_points.
 * A review is one writer: a Rate user writes one review per master. Two
 * reviews of one person on one master (after the matcher moves a listing) or
 * several marketplace reviews of one buyer count as several writers; the
 * analyzer's weights and D9's weight sum limit what that can show.
 *
 * Run it from one place at a time (the importer's schedule). Two runs at once
 * can leave both runs' rows until the next run, which replaces them.
 *
 * Per master, new rows are inserted before the old 'code' rows are deleted, so
 * a reader never sees a master with no points while the job runs. A master
 * whose lines no longer show anything has its 'code' rows removed.
 * product_points rows of another method (product_points.method 'ai', the
 * rewording step of design 5.2, not the review_points 'ai' lines above) are
 * left alone.
 *
 * Not here yet: review_points.cluster_id (rate_worker has no UPDATE on
 * review_points).
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { aggregateProductPoints, type PointCluster, type PointLine } from '@repo/shared-data/rules';
import {
  fetchByKey,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
  type KeysetFilter,
} from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ProductPointsJob');

/** IDs per `in` filter, so a request URL stays short. */
const IN_CHUNK = 150;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 1024;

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

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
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
  if (!rawError) return null;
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
  const errorMessage = readSupabaseErrorMessage(ownProp(raw, 'error'));
  const data = ownProp(raw, 'data');
  return {
    data: data === undefined ? null : data,
    errorMessage,
  };
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
}

export interface ReviewPointRow {
  id: string;
  review_id: string;
  criterion_key: string | null;
  kind: string;
  body: string;
  /** 'writer', or 'ai' for a line extracted from a marketplace review. */
  method?: string | null;
}

const SWITCH_ON = new Set(['true', '1', 'yes', 'on']);
const SWITCH_OFF = new Set(['false', '0', 'no', 'off']);

function parseBooleanSwitch(raw: string, from: string): boolean {
  if (typeof raw !== 'string' || /\p{Cc}/u.test(raw) || raw.length > 64) {
    throw new Error(`${from} must be true or false, not ${JSON.stringify(raw)}.`);
  }
  const value = raw.trim().toLowerCase();
  if (SWITCH_ON.has(value)) return true;
  if (SWITCH_OFF.has(value)) return false;
  throw new Error(`${from} must be true or false, not ${JSON.stringify(raw)}.`);
}

/**
 * Whether `--hide-ai` (or `--hide-ai=<value>`) or PRODUCT_POINTS_HIDE_AI asks
 * to leave AI lines out. A value it does not know throws, so a typo never
 * shows lines someone meant to hide.
 */
export function hideAiLinesFrom(
  argv: readonly string[],
  env: Record<string, string | undefined>
): boolean {
  const rawEnvVal = isEnvRecord(env) ? ownProp(env, 'PRODUCT_POINTS_HIDE_AI') : undefined;
  let hide = false;
  if (rawEnvVal !== undefined && rawEnvVal !== null) {
    if (typeof rawEnvVal !== 'string') {
      throw new Error('PRODUCT_POINTS_HIDE_AI must be true or false.');
    }
    if (/\p{Cc}/u.test(rawEnvVal) || rawEnvVal.length > 64) {
      throw new Error(
        `PRODUCT_POINTS_HIDE_AI must be true or false, not ${JSON.stringify(rawEnvVal)}.`
      );
    }
    const rawEnv = rawEnvVal.trim();
    hide = rawEnv === '' ? false : parseBooleanSwitch(rawEnv, 'PRODUCT_POINTS_HIDE_AI');
  }
  for (const arg of denseArrayElements(argv)) {
    if (typeof arg !== 'string' || arg.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(arg)) {
      if (typeof arg === 'string' && arg.startsWith('--hide-ai=')) {
        throw new Error(`--hide-ai must be true or false, not ${JSON.stringify(arg.slice(10))}.`);
      }
      continue;
    }
    if (arg === '--hide-ai') hide = true;
    else if (arg.startsWith('--hide-ai=')) {
      hide = parseBooleanSwitch(arg.slice('--hide-ai='.length), '--hide-ai');
    }
  }
  return hide;
}

export interface ProductPointsCliArgs {
  readonly apply: boolean;
  readonly masterId: string | null;
  readonly hideAiLines: boolean;
}

/**
 * Strictly parses CLI arguments (`process.argv.slice(2)`) for `product-points.ts`.
 * Supports both `--master <uuid>` and `--master=<uuid>`, and fails closed on
 * missing/empty/malformed `--master` values, repeated flags, or unknown flags.
 */
export function parseProductPointsArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env
): ProductPointsCliArgs {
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

  let apply = false;
  let masterId: string | null = null;
  let hideAiSeen = false;
  let hideAiLines = hideAiLinesFrom([], env);

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    if (arg === '--master') {
      if (masterId !== null) throw new Error('--master is repeated.');
      const next = args[i + 1];
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error('--master requires a valid UUID.');
      }
      masterId = parseStrictMasterUuid(next, '--master');
      i += 1;
      continue;
    }
    if (arg.startsWith('--master=')) {
      if (masterId !== null) throw new Error('--master is repeated.');
      const raw = arg.slice('--master='.length);
      if (!raw) throw new Error('--master requires a valid UUID.');
      masterId = parseStrictMasterUuid(raw, '--master');
      continue;
    }
    if (arg === '--hide-ai' || arg.startsWith('--hide-ai=')) {
      if (hideAiSeen) throw new Error('--hide-ai is repeated.');
      hideAiSeen = true;
      hideAiLines =
        arg === '--hide-ai'
          ? true
          : parseBooleanSwitch(arg.slice('--hide-ai='.length), '--hide-ai');
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }

  return { apply, masterId, hideAiLines };
}

export interface PointReviewRow {
  id: string;
  product_id: string;
  origin: string | null;
  reviewer_type: string | null;
  helpfulness_weight: number | string | null;
  created_at: string | null;
  platform_created_at: string | null;
  criteria_version?: number | null;
  review_flags:
    | { include_in_rating: boolean | null; verdict: string | null }
    | { include_in_rating: boolean | null; verdict: string | null }[]
    | null;
}

export interface PointListingRow {
  id: string;
  cluster_id: string | null;
  origin: string | null;
}

export interface PointMasterRow {
  id: string;
  category_id: string | null;
}

export interface CategoryRow {
  id: string;
  slug: string;
}

/** One rate.product_points row to insert. */
export interface ProductPointInsert {
  master_id: string;
  criterion_key: string | null;
  kind: 'pro' | 'con';
  label: string;
  support: number;
  reviewer_count: number;
  has_expert: boolean;
  first_seen: string;
  last_seen: string;
  method: 'code';
  updated_at: string;
}

function flagOf(review: Record<string, unknown>): Record<string, unknown> | null {
  const rawFlags = ownProp(review, 'review_flags');
  if (Array.isArray(rawFlags)) {
    for (const item of denseArrayElements(rawFlags, MAX_EMBED_ARRAY_ITEMS)) {
      if (isPlainRecord(item)) {
        return item;
      }
    }
    return null;
  }
  return isPlainRecord(rawFlags) ? rawFlags : null;
}

function parseFiniteNonNegativeWeight(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/** Reviews whose lines may count: crawled or community, never seed or test data. */
const COUNTED_REVIEW_ORIGINS = new Set(['crawl', 'community']);

/**
 * The weight a review's lines carry. A user review counts as the P2 rating
 * counts it: it has a flag that does not exclude it (a NULL include counts),
 * with its stored weight; weight 0 is the gate of design 5.1. An expert review
 * Rate published counts with weight 1 at least, unless the analyzer excluded
 * it after looking at it (D9: one expert shows a point).
 */
export function reviewPointWeight(review: PointReviewRow): number {
  if (!isPlainRecord(review)) return 0;
  const flag = flagOf(review);
  const weight = parseFiniteNonNegativeWeight(ownProp(review, 'helpfulness_weight'));
  const reviewerType = ownProp(review, 'reviewer_type');
  if (reviewerType === 'expert') {
    const includeInRating = flag !== null ? ownProp(flag, 'include_in_rating') : undefined;
    const rawVerdict = flag !== null ? ownProp(flag, 'verdict') : undefined;
    const verdict = typeof rawVerdict === 'string' ? rawVerdict : 'unanalyzed';
    const excluded = flag !== null && includeInRating === false && verdict !== 'unanalyzed';
    return excluded ? 0 : Math.max(1, weight);
  }
  const includeInRating = flag !== null ? ownProp(flag, 'include_in_rating') : undefined;
  return flag !== null && includeInRating !== false ? weight : 0;
}

/**
 * The points to write per master. A Rate user writes one review per master,
 * so a review is a writer (as in the P2 rating). Masters with lines but
 * nothing to show map to an empty list, so their old rows are cleared.
 */
export function buildProductPoints(
  input: {
    points: readonly ReviewPointRow[];
    reviews: readonly PointReviewRow[];
    listings: readonly PointListingRow[];
    masters: readonly PointMasterRow[];
    categories: readonly CategoryRow[];
  },
  now: Date,
  options: { hideAiLines?: boolean } = {}
): Map<string, ProductPointInsert[]> {
  if (!isPlainRecord(input)) {
    return new Map();
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('buildProductPoints requires a valid Date.');
  }
  const hideAiLines = isPlainRecord(options) && ownProp(options, 'hideAiLines') === true;

  const reviewById = new Map<string, PointReviewRow>();
  for (const row of denseArrayElements(ownProp(input, 'reviews'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    if (!id) continue;
    reviewById.set(id, row as unknown as PointReviewRow);
  }

  const masterByListing = new Map<string, string>();
  for (const row of denseArrayElements(ownProp(input, 'listings'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    const clusterId = readOwnNonEmptyId(row, 'cluster_id');
    const origin = ownProp(row, 'origin');
    if (!id || !clusterId || origin !== 'crawl') continue;
    masterByListing.set(id, clusterId);
  }

  const slugByCategory = new Map<string, string>();
  for (const row of denseArrayElements(
    ownProp(input, 'categories'),
    MAX_CATALOG_ARRAY_ITEMS,
    true
  )) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    const slug = readOwnString(row, 'slug');
    if (!id || slug === null) continue;
    slugByCategory.set(id, slug);
  }

  const categoryByMaster = new Map<string, string | null>();
  for (const row of denseArrayElements(ownProp(input, 'masters'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    if (!id) continue;
    const categoryId = readOwnNonEmptyId(row, 'category_id');
    categoryByMaster.set(id, categoryId ? (slugByCategory.get(categoryId) ?? null) : null);
  }

  const linesByMaster = new Map<string, PointLine[]>();
  for (const point of denseArrayElements(ownProp(input, 'points'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(point)) continue;
    const pointId = readOwnNonEmptyId(point, 'id');
    const reviewId = readOwnNonEmptyId(point, 'review_id');
    const kind = ownProp(point, 'kind');
    const body = ownProp(point, 'body');
    if (!pointId || !reviewId || (kind !== 'pro' && kind !== 'con') || typeof body !== 'string') {
      continue;
    }
    const rawCriterionKey = ownProp(point, 'criterion_key');
    let criterionKey: string | null = null;
    if (rawCriterionKey !== undefined && rawCriterionKey !== null) {
      if (
        typeof rawCriterionKey !== 'string' ||
        /\p{Cc}/u.test(rawCriterionKey) ||
        isUnsafeObjectKey(rawCriterionKey)
      ) {
        continue;
      }
      criterionKey = rawCriterionKey;
    }

    const review = reviewById.get(reviewId);
    if (!review) continue;
    const reviewOrigin = ownProp(review, 'origin');
    if (typeof reviewOrigin !== 'string' || !COUNTED_REVIEW_ORIGINS.has(reviewOrigin)) continue;
    const productId = readOwnNonEmptyId(review, 'product_id');
    if (!productId) continue;
    const masterId = masterByListing.get(productId);
    if (!masterId || !categoryByMaster.has(masterId)) continue;

    // Only the writer's lines and AI's; any other method is not a review line.
    const rawMethod = ownProp(point, 'method');
    const method = rawMethod === undefined || rawMethod === null ? 'writer' : rawMethod;
    if (method !== 'writer' && method !== 'ai') continue;
    if (hideAiLines && method === 'ai') continue;

    const rawPlatformCreated = readOwnString(review, 'platform_created_at');
    const rawCreated = readOwnString(review, 'created_at');
    const rawCriteriaVersion = ownProp(review, 'criteria_version');
    const criteriaVersion =
      typeof rawCriteriaVersion === 'number' && Number.isSafeInteger(rawCriteriaVersion)
        ? rawCriteriaVersion
        : null;

    const lines = linesByMaster.get(masterId) ?? [];
    lines.push({
      id: pointId,
      reviewId,
      writerId: reviewId,
      kind,
      criterionKey,
      body,
      weight: reviewPointWeight(review),
      isExpert: ownProp(review, 'reviewer_type') === 'expert',
      writtenAt: rawPlatformCreated ?? rawCreated ?? '',
      method,
      criteriaVersion,
    });
    linesByMaster.set(masterId, lines);
  }

  const out = new Map<string, ProductPointInsert[]>();
  const stamp = now.toISOString();
  for (const [masterId, lines] of linesByMaster) {
    const result = aggregateProductPoints(categoryByMaster.get(masterId), lines, now, {
      hideAiLines,
    });
    // What a page shows: the top points of each criterion and the summary.
    const shown = new Map<string, PointCluster>();
    const criterionValues = isPlainRecord(result.byCriterion)
      ? Object.entries(result.byCriterion)
          .filter(([key]) => !isUnsafeObjectKey(key))
          .map(([, val]) => val)
      : [];
    for (const sides of [...criterionValues, result.summary]) {
      if (!isPlainRecord(sides)) continue;
      for (const cluster of [
        ...denseArrayElements<PointCluster>(ownProp(sides, 'pros')),
        ...denseArrayElements<PointCluster>(ownProp(sides, 'cons')),
      ]) {
        shown.set(cluster.key, cluster);
      }
    }
    out.set(
      masterId,
      [...shown.values()].map(c => ({
        master_id: masterId,
        criterion_key: c.criterionKey,
        kind: c.kind,
        label: c.label,
        support: c.support,
        reviewer_count: c.reviewerCount,
        has_expert: c.hasExpert,
        first_seen: c.firstSeen.toISOString(),
        last_seen: c.lastSeen.toISOString(),
        method: 'code' as const,
        updated_at: stamp,
      }))
    );
  }
  return out;
}

function chunks<T>(items: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function selectIn<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: readonly string[],
  key = 'id',
  extraFilter: KeysetFilter = query => query
): Promise<T[]> {
  const rows: T[] = [];
  for (const part of chunks([...new Set(ids)])) {
    rows.push(
      ...(await fetchByKey<T>(supabase, table, columns, key, query =>
        extraFilter(query.in(column, part))
      ))
    );
  }
  return rows;
}

export async function runProductPointsJob(
  supabase: RateSupabaseClient,
  options: { apply?: boolean; masterId?: string | null; now?: Date; hideAiLines?: boolean } = {}
): Promise<{
  apply: boolean;
  masters: number;
  points: number;
  inserted: number;
  deleted: number;
}> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const apply = ownProp(safeOptions, 'apply') === true;
  const rawNow = ownProp(safeOptions, 'now');
  const now = rawNow === undefined ? new Date() : rawNow;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('runProductPointsJob requires a valid Date for options.now.');
  }
  const rawMasterId = ownProp(safeOptions, 'masterId');
  const only =
    rawMasterId === undefined || rawMasterId === null
      ? null
      : parseStrictMasterUuid(rawMasterId, '--master');
  const hideAiLines = ownProp(safeOptions, 'hideAiLines') === true;
  const allowedMethods = hideAiLines ? ['writer'] : ['writer', 'ai'];
  const reviewColumns =
    'id, product_id, origin, reviewer_type, helpfulness_weight, created_at, platform_created_at, criteria_version, review_flags(include_in_rating, verdict)';
  const pointColumns = 'id, review_id, criterion_key, kind, body, method';

  let points: ReviewPointRow[];
  let reviews: PointReviewRow[];
  let listings: PointListingRow[];
  let existing: { id: string; master_id: string }[];
  let activeListings: PointListingRow[];

  if (only !== null) {
    listings = sanitizePlainRows<PointListingRow>(
      await fetchByKey<PointListingRow>(
        supabase,
        'products',
        'id, cluster_id, origin',
        'id',
        query => query.eq('cluster_id', only)
      )
    );
    const crawledListingIds = listings
      .filter(l => ownProp(l, 'origin') === 'crawl' && readOwnNonEmptyId(l, 'cluster_id') !== null)
      .map(l => readOwnNonEmptyId(l, 'id'))
      .filter((id): id is string => id !== null);
    reviews = sanitizePlainRows<PointReviewRow>(
      await selectIn<PointReviewRow>(
        supabase,
        'reviews',
        reviewColumns,
        'product_id',
        crawledListingIds
      )
    );
    const countedReviewIds = reviews
      .filter(r => {
        const origin = ownProp(r, 'origin');
        return typeof origin === 'string' && COUNTED_REVIEW_ORIGINS.has(origin);
      })
      .map(r => readOwnNonEmptyId(r, 'id'))
      .filter((id): id is string => id !== null);
    points = sanitizePlainRows<ReviewPointRow>(
      await selectIn<ReviewPointRow>(
        supabase,
        'review_points',
        pointColumns,
        'review_id',
        countedReviewIds,
        'id',
        query => query.in('method', allowedMethods)
      )
    );
    existing = sanitizePlainRows<{ id: string; master_id: string }>(
      await fetchByKey<{ id: string; master_id: string }>(
        supabase,
        'product_points',
        'id, master_id',
        'id',
        query => query.eq('method', 'code').eq('master_id', only)
      )
    );
    const pointReviewIds = new Set(
      points.map(p => readOwnNonEmptyId(p, 'review_id')).filter((id): id is string => id !== null)
    );
    const activeProductIds = new Set(
      reviews
        .filter(r => {
          const id = readOwnNonEmptyId(r, 'id');
          return id !== null && pointReviewIds.has(id);
        })
        .map(r => readOwnNonEmptyId(r, 'product_id'))
        .filter((id): id is string => id !== null)
    );
    activeListings = listings.filter(l => {
      const id = readOwnNonEmptyId(l, 'id');
      return id !== null && activeProductIds.has(id);
    });
  } else {
    points = sanitizePlainRows<ReviewPointRow>(
      await fetchByKey<ReviewPointRow>(supabase, 'review_points', pointColumns, 'id', query =>
        query.in('method', allowedMethods)
      )
    );
    reviews = sanitizePlainRows<PointReviewRow>(
      await selectIn<PointReviewRow>(
        supabase,
        'reviews',
        reviewColumns,
        'id',
        points.map(p => readOwnNonEmptyId(p, 'review_id')).filter((id): id is string => id !== null)
      )
    );
    listings = sanitizePlainRows<PointListingRow>(
      await selectIn<PointListingRow>(
        supabase,
        'products',
        'id, cluster_id, origin',
        'id',
        reviews
          .map(r => readOwnNonEmptyId(r, 'product_id'))
          .filter((id): id is string => id !== null)
      )
    );
    // Masters that have 'code' rows now: they are rewritten or cleared too.
    existing = sanitizePlainRows<{ id: string; master_id: string }>(
      await fetchByKey<{ id: string; master_id: string }>(
        supabase,
        'product_points',
        'id, master_id',
        'id',
        query => query.eq('method', 'code')
      )
    );
    activeListings = listings;
  }

  const masterIds = [
    ...new Set([
      ...activeListings
        .map(l => readOwnNonEmptyId(l, 'cluster_id'))
        .filter((id): id is string => id !== null),
      ...existing
        .map(row => readOwnNonEmptyId(row, 'master_id'))
        .filter((id): id is string => id !== null),
    ]),
  ]
    .filter(id => only === null || id === only)
    .sort();
  const masters = sanitizePlainRows<PointMasterRow>(
    await selectIn<PointMasterRow>(supabase, 'master_products', 'id, category_id', 'id', masterIds)
  );
  const categories =
    masterIds.length === 0
      ? []
      : sanitizePlainRows<CategoryRow>(
          await fetchByKey<CategoryRow>(supabase, 'categories', 'id, slug', 'id')
        );

  const built = buildProductPoints({ points, reviews, listings, masters, categories }, now, {
    hideAiLines,
  });
  for (const id of masterIds) if (!built.has(id)) built.set(id, []);
  const oldIdsByMaster = new Map<string, string[]>();
  for (const row of existing) {
    const masterId = readOwnNonEmptyId(row, 'master_id');
    const rowId = readOwnNonEmptyId(row, 'id');
    if (!masterId || !rowId) continue;
    const ids = oldIdsByMaster.get(masterId) ?? [];
    ids.push(rowId);
    oldIdsByMaster.set(masterId, ids);
  }

  let inserted = 0;
  let deleted = 0;
  let total = 0;
  for (const id of masterIds) {
    const rows = built.get(id) ?? [];
    const oldIds = oldIdsByMaster.get(id) ?? [];
    total += rows.length;
    logger.info(
      'product_points.master',
      `${apply ? 'Writing' : 'Would write'} ${rows.length} points for ${id} (replacing ${oldIds.length}).`,
      { master_id: id, points: rows.length, replaced: oldIds.length }
    );
    if (!apply) continue;
    if (rows.length > 0) {
      const tableQuery = callClientMethod(supabase, 'from', 'product_points');
      const insertOp = callClientMethod(tableQuery, 'insert', rows);
      const insertRes = await awaitQueryResult(insertOp);
      const { errorMessage } = readSupabaseResponse(insertRes);
      if (errorMessage !== null) {
        throw new Error(`product_points insert for ${id}: ${errorMessage}`);
      }
      inserted += rows.length;
    }
    for (const part of chunks(oldIds)) {
      const tableQuery = callClientMethod(supabase, 'from', 'product_points');
      const deleteBuilder = callClientMethod(tableQuery, 'delete');
      const deleteOp = callClientMethod(deleteBuilder, 'in', 'id', part);
      const deleteRes = await awaitQueryResult(deleteOp);
      const { errorMessage } = readSupabaseResponse(deleteRes);
      if (errorMessage !== null) {
        throw new Error(`product_points delete for ${id}: ${errorMessage}`);
      }
      deleted += part.length;
    }
  }
  logger.info(
    'product_points.done',
    `${apply ? 'Wrote' : 'Dry run:'} ${total} points for ${masterIds.length} masters from ${points.length} review lines.`,
    { apply, masters: masterIds.length, points: total, inserted, deleted }
  );
  return { apply, masters: masterIds.length, points: total, inserted, deleted };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  (async () => {
    const { apply, masterId, hideAiLines } = parseProductPointsArgs(
      process.argv.slice(2),
      process.env
    );
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    // The publishable key plus the worker user's sign-in: its access token
    // carries the rate_worker role, which can read the review tables and write
    // only product_points, so a mistake here cannot touch anything else.
    const key = (
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      ''
    ).trim();
    const email = (process.env.RATE_WORKER_EMAIL || '').trim();
    const password = process.env.RATE_WORKER_PASSWORD || '';
    if (!rawUrl.trim() || !key || !email || !password) {
      throw new Error(
        'Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL or RATE_WORKER_PASSWORD in environment.'
      );
    }
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const client = createClient(url, key, { auth: { persistSession: false } });
    const { data: auth, error: authError } = await client.auth.signInWithPassword({
      email,
      password,
    });
    if (authError || !auth.session) {
      throw new Error(
        `Sign-in as the rate_worker user failed: ${authError?.message ?? 'no session'}`
      );
    }
    try {
      const role = (auth.user?.role ?? '').trim();
      if (role !== 'rate_worker') {
        throw new Error(`The signed-in user has role '${role}', not rate_worker; refusing to run.`);
      }
      const supabase = scopeSupabaseToRate(client);
      // The host is not secret; it shows which project the job reads.
      logger.info(
        'product_points.target',
        `Target: ${host} (${apply ? 'apply' : 'dry run'}${hideAiLines ? ', AI lines hidden' : ''})`,
        { host, hideAiLines }
      );
      await runProductPointsJob(supabase, { apply, masterId, hideAiLines });
    } finally {
      await client.auth.signOut().catch(() => undefined);
    }
  })().catch((err: unknown) => {
    logger.error(
      'product_points.fatal',
      `Product points job failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
