/**
 * Review value score writer (DOS/Rate#1547, design #1531 section 6, D6 and D7)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/review-values.ts [--apply] [--master <uuid>]
 *
 * Reads every crawled and community review with its flag, its lines
 * (rate.review_points), its listing and category, computes reviewValue
 * (@repo/shared-data/rules) with the review's depth on its whole text
 * (reviewDepth), and stores the values that changed through
 * rate.store_review_values. Dry-run by default: it logs how many values it
 * would store (counts only: the numbers are private, D7). `--apply` writes, as the rate_worker role: the job signs in as the
 * worker's Supabase Auth user (RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD,
 * with the project's publishable key), whose access token carries that role.
 * It may read the review tables and write values only through the writer,
 * which accepts only a breakdown the shared module could produce.
 *
 * The inputs, as rate.reviews holds them today:
 *   - gated: the review does not count, as the product points job counts it
 *     (no flag, excluded, weight 0; an expert review Rate published unless the
 *     analyzer excluded it), or its depth is filler (6.1);
 *   - a photo: the review has an image; votes: upvotes and downvotes, as the
 *     review sort counts them; verified: the marketplace's purchase mark;
 *   - the writer's trust (axis D) is not stored yet, so it counts as unknown.
 *
 * Batches hold at most BATCH_ROWS rows and BATCH_BYTES bytes (the writer takes
 * 1000 rows and 2 MB). The writer locks a batch's reviews in id order; another
 * writer of rate.reviews may not, so a batch a deadlock aborts (40P01) is
 * retried. The other side of such a deadlock is usually a crawl writing
 * reviews: schedule the job away from the crawl windows. Run it from one
 * place at a time (the importer's schedule). Rows are read by keyset pages,
 * and every read is held in memory: a few hundred MB per hundred thousand
 * reviews with their text and lines.
 *
 * `stored` counts the review_values rows the writer changed; a row whose
 * only change is the public tier counts in `changed`, not in `stored`.
 *
 * After a run it checks every rated master as V5 of the verify file does
 * (scripts/ops/rate-review-value-score-verify.sql in DOS-Me): the stored
 * rating, weight sum and criteria scores against what P2's rating with the
 * P6 weight gives. rate_worker cannot call rate.master_rating_extras, so the
 * job computes it from the rows it read; a master that differs is read again
 * on its own before it is reported, since a crawl may have moved it during
 * the run. A master still stale was held by another transaction when its
 * refresh ran (P2 skips a locked master); service_role refreshes it with
 * rate.refresh_master_rating_extras. The CLI exits with code 2 when any is
 * left. The scope is the one of rate.master_rating_extras (#2118): a master
 * with an Item (item_id) is rated on the Item, that is the crawled listings
 * of every variant (products.item_id) plus the Item's own community reviews
 * (product_id NULL, item_id set); a master without one on its cluster_id.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  reviewDepth,
  completenessWeightFactor,
  reviewValue,
  type ReviewValue,
  type ReviewValuePoint,
} from '@repo/shared-data/rules';
import {
  fetchByKey,
  type KeysetFilter,
  PAGE_ROWS,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
} from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { reviewPointWeight, type CategoryRow, type PointMasterRow } from './product-points.js';

export { fetchByKey, PAGE_ROWS };

const logger = createImporterLogger('ReviewValuesJob');

/** IDs per `in` filter, so a request URL stays short. */
const IN_CHUNK = 150;
/** Rows per writer call; the writer takes 1000. */
export const BATCH_ROWS = 500;
/** Bytes per writer call; the writer takes 2 MB. */
export const BATCH_BYTES = 1_500_000;
/** Attempts per batch when a deadlock (40P01) aborts it. */
export const DEADLOCK_ATTEMPTS = 4;
/** Stale master ids a log line lists; the result has all of them. */
const STALE_LOGGED = 50;

type FlagRow = {
  include_in_rating: boolean | null;
  verdict: string | null;
  flag_category: string | null;
};

export interface ValueReviewRow {
  id: string;
  /** NULL for an item-direct community review (it has item_id instead). */
  product_id: string | null;
  item_id?: string | null;
  origin: string | null;
  reviewer_type: string | null;
  helpfulness_weight: number | string | null;
  rating_star: number | null;
  rating_exact: number | string | null;
  comment: string | null;
  verdict: string | null;
  criteria_ratings: unknown;
  criteria_version?: number | null;
  images: string[] | null;
  is_verified_buyer: boolean | null;
  upvotes: number | null;
  downvotes: number | null;
  value_tier: string | null;
  edited_at?: string | null;
  review_flags: FlagRow | FlagRow[] | null;
}

export interface ValuePointRow {
  id?: string;
  review_id: string;
  kind: string;
  criterion_key: string | null;
  body: string;
  method: string;
}

export interface ValueListingRow {
  id: string;
  cluster_id: string | null;
  origin: string | null;
  /** The Item of the listing (products.item_id), NULL before M1+M2 or when unmatched. */
  item_id?: string | null;
}

export interface StoredValueRow {
  review_id: string;
  value_score: number | string;
  value_breakdown: unknown;
}

export interface MasterRatingRow {
  id: string;
  rating_score: number | string | null;
  rating_weight_sum: number | string | null;
  criteria_scores: unknown;
  /** The master's Item (master_products.item_id), NULL when it has none. */
  item_id?: string | null;
}

/** A master as the category lookup and the V5 scope read it. */
interface MasterScopeRow extends PointMasterRow {
  item_id?: string | null;
}

/** One row of rate.store_review_values. */
export interface ReviewValueWrite {
  id: string;
  score: number;
  breakdown: ReviewValue;
  edited_at?: string | null;
}

const REVIEW_COLUMNS =
  'id, product_id, origin, reviewer_type, helpfulness_weight, rating_star, rating_exact, ' +
  'comment, verdict, criteria_ratings, criteria_version, images, is_verified_buyer, upvotes, downvotes, ' +
  'value_tier, edited_at, item_id, review_flags(include_in_rating, verdict, flag_category)';

/** Reviews the job scores: crawled or community, never seed or test data. */
const SCORED_REVIEW_ORIGINS = ['crawl', 'community'];

const flagOf = (review: ValueReviewRow): FlagRow | null =>
  Array.isArray(review.review_flags) ? (review.review_flags[0] ?? null) : review.review_flags;

const count = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** The shared module's input for one review. */
export function reviewValueInput(
  review: ValueReviewRow,
  lines: readonly ValuePointRow[],
  categorySlug: string | null
): Parameters<typeof reviewValue>[0] {
  const flag = flagOf(review);
  const points: ReviewValuePoint[] = lines
    .filter(l => l.kind === 'pro' || l.kind === 'con')
    .map(l => ({
      kind: l.kind as 'pro' | 'con',
      criterionKey: l.criterion_key,
      body: l.body,
      method: l.method === 'ai' ? 'ai' : 'writer',
    }));
  const depth = reviewDepth({
    comment: review.comment,
    verdict: review.verdict,
    points,
    reviewerType: review.reviewer_type,
    flagCategory: flag?.flag_category ?? null,
  });
  const weight = reviewPointWeight({
    id: review.id,
    product_id: review.product_id ?? '',
    origin: review.origin,
    reviewer_type: review.reviewer_type,
    helpfulness_weight: review.helpfulness_weight,
    created_at: null,
    platform_created_at: null,
    review_flags: flag,
  });
  return {
    categorySlug,
    criteriaVersion: review.criteria_version ?? null,
    gated: weight === 0 || depth === 'filler',
    depth,
    criteriaRatings: review.criteria_ratings,
    verdict: review.verdict,
    points,
    hasRealPhoto: Array.isArray(review.images) && review.images.length > 0,
    // A marketplace's mark only: is_verified_buyer defaults to true, and community
    // reviews written before 20261018100000 took that default without a purchase.
    verifiedPurchase: review.origin === 'crawl' && review.is_verified_buyer === true,
    helpfulVotes: count(review.upvotes),
    unhelpfulVotes: count(review.downvotes),
    authorTrust: null,
  };
}

/** The category slug of each listing's master, or null. */
function categoryByListing(input: {
  listings: readonly ValueListingRow[];
  masters: readonly PointMasterRow[];
  categories: readonly CategoryRow[];
}): Map<string, string | null> {
  const slugByCategory = new Map(input.categories.map(c => [c.id, c.slug]));
  const slugByMaster = new Map(
    input.masters.map(m => [
      m.id,
      m.category_id ? (slugByCategory.get(m.category_id) ?? null) : null,
    ])
  );
  return new Map(
    input.listings.map(l => [l.id, l.cluster_id ? (slugByMaster.get(l.cluster_id) ?? null) : null])
  );
}

/** The value of every review, by review id. */
export function buildReviewValues(input: {
  reviews: readonly ValueReviewRow[];
  points: readonly ValuePointRow[];
  listings: readonly ValueListingRow[];
  masters: readonly PointMasterRow[];
  categories: readonly CategoryRow[];
}): Map<string, ReviewValue> {
  const linesByReview = new Map<string, ValuePointRow[]>();
  for (const line of input.points) {
    const lines = linesByReview.get(line.review_id) ?? [];
    lines.push(line);
    linesByReview.set(line.review_id, lines);
  }
  const slugOf = categoryByListing(input);
  const out = new Map<string, ReviewValue>();
  for (const review of input.reviews) {
    if (!SCORED_REVIEW_ORIGINS.includes(review.origin ?? '')) continue;
    out.set(
      review.id,
      reviewValue(
        reviewValueInput(
          review,
          linesByReview.get(review.id) ?? [],
          (review.product_id ? slugOf.get(review.product_id) : null) ?? null
        )
      )
    );
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwnProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** JSON with sorted keys, so a stored jsonb and a computed object compare. */
export function canonical(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): string {
  if (depth > 16) return '"[DepthLimit]"';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => canonical(item, depth + 1, seen)).join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, depth + 1, seen)}`)
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * The rows to store: reviews whose stored number, breakdown or public tier
 * differs from the computed value. They are ordered by master, then review
 * id: each writer call refreshes the masters of its batch, so a master's
 * reviews in one or two batches refresh it once or twice, not once per
 * batch. The writer still locks each batch in review id order.
 */
const normalizeEditedAt = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export function changedValues(
  values: ReadonlyMap<string, ReviewValue>,
  stored: readonly StoredValueRow[],
  tierById: ReadonlyMap<string, string | null>,
  masterById: ReadonlyMap<string, string | null> = new Map(),
  editedAtById: ReadonlyMap<string, string | null> = new Map()
): ReviewValueWrite[] {
  const storedById = new Map(stored.map(row => [row.review_id, row]));
  const out: ReviewValueWrite[] = [];
  for (const [id, value] of values) {
    const row = storedById.get(id);
    const same =
      row !== undefined &&
      Number(row.value_score) === value.score &&
      canonical(row.value_breakdown) === canonical(value) &&
      (tierById.get(id) ?? null) === value.tier;
    if (!same) {
      out.push({
        id,
        score: value.score,
        breakdown: value,
        edited_at: normalizeEditedAt(editedAtById.get(id)),
      });
    }
  }
  const order = (row: ReviewValueWrite) => `${masterById.get(row.id) ?? '~'}|${row.id}`;
  return out.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
}

/** Writer calls of at most BATCH_ROWS rows and BATCH_BYTES bytes each. */
export function batchValues(rows: readonly ReviewValueWrite[]): ReviewValueWrite[][] {
  const out: ReviewValueWrite[][] = [];
  let batch: ReviewValueWrite[] = [];
  let bytes = 2;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    if (batch.length > 0 && (batch.length >= BATCH_ROWS || bytes + size > BATCH_BYTES)) {
      out.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

// The rating is computed in exact integers, as PostgreSQL's numeric does: a
// weight in millionths (helpfulness_weight has 2 decimals, the factor 4), a
// star or criterion value in ten-thousandths. Floating point would flip D9's
// `>= 1.5` threshold on sums like 0.7 + 0.35 + 0.45.
const W_UNIT = 1_000_000n;
const V_UNIT = 10_000n;
const PRIOR_SUM = 126n * W_UNIT * V_UNIT; // k x mu = 3 x 4.2 = 12.6, x 10
const PRIOR_WEIGHT = 3n * W_UNIT;

const toUnits = (value: number, unit: bigint): bigint => BigInt(Math.round(value * Number(unit)));

/** round(num / den, digits) half away from zero, for num, den >= 0. */
const divRound = (num: bigint, den: bigint, digits: number): number => {
  const scale = 10n ** BigInt(digits);
  return Number((2n * num * scale + den) / (2n * den)) / Number(scale);
};

/** (k x mu + sum(w x v)) / (k + sum(w)) at 3 decimals; sumWV carries PRIOR_SUM's /10. */
const bayes = (sumW: bigint, sumWV: bigint): number =>
  divRound(PRIOR_SUM + 10n * sumWV, 10n * V_UNIT * (PRIOR_WEIGHT + sumW), 3);

const weightSum = (sumW: bigint): number => divRound(sumW, W_UNIT, 2);

/** What rate.master_rating_extras gives for a master, from the rows read. */
export interface MasterRatingExpected {
  rating_score: number | null;
  rating_weight_sum: number;
  criteria_scores: Record<string, { score: number; weight_sum: number; writers: number }>;
}

const CRITERION_KEY = /^[a-z_]{2,32}$/;
const DISALLOWED_CRITERION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type Eligible = { w: bigint; star: number; criteria: unknown };

/** The rating, weight sum and criteria of one scope's eligible reviews. */
function ratingOf(eligible: readonly Eligible[]): MasterRatingExpected {
  const rated = eligible.filter(e => Number.isFinite(e.star) && e.star >= 1 && e.star <= 5);
  const sumW = rated.reduce((s, e) => s + e.w, 0n);
  const sumWS = rated.reduce((s, e) => s + e.w * toUnits(e.star, V_UNIT), 0n);
  const perKey = new Map<string, { writers: number; w: bigint; shown: bigint; ws: bigint }>();
  for (const e of eligible) {
    if (!e.criteria || typeof e.criteria !== 'object' || Array.isArray(e.criteria)) continue;
    for (const [key, value] of Object.entries(e.criteria as Record<string, unknown>)) {
      if (
        !CRITERION_KEY.test(key) ||
        DISALLOWED_CRITERION_KEYS.has(key) ||
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 1 ||
        value > 5
      ) {
        continue;
      }
      const acc = perKey.get(key) ?? { writers: 0, w: 0n, shown: 0n, ws: 0n };
      acc.writers += 1;
      acc.w += e.w;
      acc.shown += e.w < W_UNIT ? e.w : W_UNIT;
      acc.ws += e.w * toUnits(value, V_UNIT);
      perKey.set(key, acc);
    }
  }
  const criteria: MasterRatingExpected['criteria_scores'] = {};
  for (const [key, acc] of perKey) {
    if (acc.writers < 3 || 2n * acc.shown < 3n * W_UNIT) continue;
    criteria[key] = {
      score: bayes(acc.w, acc.ws),
      weight_sum: weightSum(acc.w),
      writers: acc.writers,
    };
  }
  return {
    rating_score: sumW > 0n ? bayes(sumW, sumWS) : null,
    rating_weight_sum: weightSum(sumW),
    criteria_scores: criteria,
  };
}

/**
 * P2's rating with P6's weight, per master, in the scope of
 * rate.master_rating_extras: user reviews with a flag that does not exclude
 * them and a weight above 0, each weighing LEAST(3, weight x factor).
 *   - a master with an Item (`masterItems`) counts the reviews of every crawled
 *     listing of that Item (products.item_id, whatever the variant) and the
 *     Item's own community reviews (product_id NULL, item_id set), so sibling
 *     variants share one rating;
 *   - any other master counts the reviews of the crawled listings of its
 *     cluster_id, crawl or community.
 * `masterItems` maps a master id to its item_id; omitted, every master is
 * rated on its cluster. A master with no eligible review is absent from the
 * result (it expects no rating).
 */
export function expectedMasterRatings(input: {
  reviews: readonly ValueReviewRow[];
  listings: readonly ValueListingRow[];
  values: ReadonlyMap<string, { weightCompleteness: unknown }>;
  masterItems?: ReadonlyMap<string, string | null>;
}): Map<string, MasterRatingExpected> {
  const listingById = new Map(
    input.listings.filter(l => l.origin === 'crawl').map(l => [l.id, l] as const)
  );
  const byScope = new Map<string, Eligible[]>();
  for (const review of input.reviews) {
    const scopes: string[] = [];
    if (review.product_id) {
      const listing = listingById.get(review.product_id);
      if (!listing) continue;
      if (typeof listing.cluster_id === 'string' && listing.cluster_id) {
        scopes.push(`master:${listing.cluster_id}`);
      }
      if (typeof listing.item_id === 'string' && listing.item_id) {
        scopes.push(`item:${listing.item_id}`);
      }
    } else if (
      review.origin === 'community' &&
      typeof review.item_id === 'string' &&
      review.item_id
    ) {
      scopes.push(`item:${review.item_id}`);
    }
    if (scopes.length === 0) continue;
    const flag = flagOf(review);
    const weight = Number(review.helpfulness_weight ?? 0);
    if (
      !SCORED_REVIEW_ORIGINS.includes(review.origin ?? '') ||
      review.reviewer_type !== 'user' ||
      flag === null ||
      flag.include_in_rating === false ||
      !Number.isFinite(weight) ||
      weight <= 0
    ) {
      continue;
    }
    const exact = review.rating_exact == null ? null : Number(review.rating_exact);
    const factor = completenessWeightFactor(input.values.get(review.id)?.weightCompleteness);
    const w = toUnits(Math.min(weight, 3), 100n) * toUnits(factor, V_UNIT);
    const eligible: Eligible = {
      // LEAST(3, helpfulness_weight x factor), as reviewRatingWeight, in millionths.
      w: w < 3n * W_UNIT ? w : 3n * W_UNIT,
      star: exact ?? Number(review.rating_star),
      criteria: review.criteria_ratings,
    };
    for (const scope of scopes) {
      const list = byScope.get(scope) ?? [];
      list.push(eligible);
      byScope.set(scope, list);
    }
  }
  const out = new Map<string, MasterRatingExpected>();
  const itemOf = (masterId: string): string | null => input.masterItems?.get(masterId) ?? null;
  // A master with an Item is rated on the Item, one without on its cluster.
  for (const [scope, eligible] of byScope) {
    if (!scope.startsWith('master:')) continue;
    const masterId = scope.slice('master:'.length);
    if (itemOf(masterId) === null) out.set(masterId, ratingOf(eligible));
  }
  const byItem = new Map<string, MasterRatingExpected>();
  for (const masterId of input.masterItems?.keys() ?? []) {
    const itemId = itemOf(masterId);
    const eligible = itemId === null ? undefined : byScope.get(`item:${itemId}`);
    if (itemId === null || !eligible) continue;
    const rating = byItem.get(itemId) ?? ratingOf(eligible);
    byItem.set(itemId, rating);
    out.set(masterId, rating);
  }
  return out;
}

/** Equal at `digits` decimals, as V5 compares the stored numeric exactly. */
const close = (a: unknown, b: number | null, digits: number): boolean => {
  if (a === null || a === undefined || b === null) return (a ?? null) === b;
  const scale = 10 ** digits;
  return Math.round(Number(a) * scale) === Math.round(b * scale);
};

/** Whether a stored master equals what the rating gives (V5 of the verify file). */
export function masterRatingMatches(
  row: MasterRatingRow,
  expected: MasterRatingExpected | undefined
): boolean {
  if (!isPlainRecord(row)) return false;
  const want: MasterRatingExpected = expected ?? {
    rating_score: null,
    rating_weight_sum: 0,
    criteria_scores: {},
  };
  if (!close(getOwnProp(row, 'rating_score'), want.rating_score, 3)) return false;
  if (!close(getOwnProp(row, 'rating_weight_sum') ?? 0, want.rating_weight_sum, 2)) return false;
  const rawCriteria = getOwnProp(row, 'criteria_scores');
  if (!isPlainRecord(rawCriteria)) return false;
  const stored = rawCriteria;
  const keys = Object.keys(want.criteria_scores).sort();
  if (canonical(Object.keys(stored).sort()) !== canonical(keys)) return false;
  return keys.every(key => {
    const storedEntry = getOwnProp(stored, key);
    if (!isPlainRecord(storedEntry)) return false;
    const w = want.criteria_scores[key]!;
    return (
      close(getOwnProp(storedEntry, 'score'), w.score, 3) &&
      close(getOwnProp(storedEntry, 'weight_sum'), w.weight_sum, 2) &&
      Number(getOwnProp(storedEntry, 'writers')) === w.writers
    );
  });
}

function chunks<T>(items: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The rows whose `column` is one of `ids`, every page of each chunk. */
async function selectIn<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: readonly string[],
  key = 'id',
  /** Extra filter on the same query, e.g. `q => q.is('product_id', null)`. */
  refine: KeysetFilter = query => query
): Promise<T[]> {
  const rows: T[] = [];
  for (const part of chunks([...new Set(ids)])) {
    rows.push(
      ...(await fetchByKey<T>(supabase, table, columns, key, query =>
        refine(query.in(column, part) as never)
      ))
    );
  }
  return rows;
}

export interface ReviewValuesCliArgs {
  readonly apply: boolean;
  readonly masterId: string | null;
}

/**
 * Strictly parses CLI arguments (`process.argv.slice(2)`) for `review-values.ts`.
 * Supports `--master <uuid>` and `--master=<uuid>`, failing closed on missing,
 * empty, malformed, repeated, or unknown flags before any auth or DB call.
 */
export function parseReviewValuesArgs(argv: readonly string[]): ReviewValuesCliArgs {
  let apply = false;
  let masterId: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    if (arg === '--master') {
      if (masterId !== null) throw new Error('--master is repeated.');
      const next = argv[i + 1];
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
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }
  return { apply, masterId };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stores one batch, retrying a deadlock; returns the rows the writer changed. */
export async function storeBatch(
  supabase: RateSupabaseClient,
  batch: readonly ReviewValueWrite[],
  wait: (ms: number) => Promise<unknown> = sleep
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const { data, error } = await supabase.rpc('store_review_values', { p_values: batch });
    if (!error) return Number(data ?? 0);
    if (error.code === '40P01' && attempt < DEADLOCK_ATTEMPTS) {
      logger.warn(
        'review_values.deadlock',
        `Batch of ${batch.length} hit a deadlock; retrying (${attempt}/${DEADLOCK_ATTEMPTS - 1}).`,
        { attempt }
      );
      await wait(250 * 2 ** (attempt - 1));
      continue;
    }
    // 22023: the writer refused a row the module produced, so the module and
    // the database disagree (a REVIEW_VALUE_VERSION change needs DOS-Me first).
    throw new Error(`store_review_values (${error.code ?? 'no code'}): ${error.message}`);
  }
}

const LISTING_COLUMNS = 'id, cluster_id, origin, item_id';
const MASTER_RATING_COLUMNS = 'id, rating_score, rating_weight_sum, criteria_scores, item_id';

const uniqueById = <T extends { id: string }>(rows: readonly T[]): T[] => [
  ...new Map(rows.map(row => [row.id, row] as const)).values(),
];

/**
 * The rows a master's rating reads, read again on their own: the master's
 * cluster listings, and for a master with an Item every listing of that Item
 * and the Item's own community reviews (the scope of rate.master_rating_extras).
 */
async function loadMasterRating(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<{
  rows: MasterRatingRow[];
  expected: Map<string, MasterRatingExpected>;
}> {
  const rows = await selectIn<MasterRatingRow>(
    supabase,
    'master_products',
    MASTER_RATING_COLUMNS,
    'id',
    masterIds
  );
  const masterItems = new Map(rows.map(row => [row.id, row.item_id ?? null]));
  const itemIds = [...new Set([...masterItems.values()].filter((id): id is string => !!id))];
  const listings = uniqueById([
    ...(await selectIn<ValueListingRow>(
      supabase,
      'products',
      LISTING_COLUMNS,
      'cluster_id',
      masterIds
    )),
    ...(await selectIn<ValueListingRow>(supabase, 'products', LISTING_COLUMNS, 'item_id', itemIds)),
  ]);
  const reviews = uniqueById([
    ...(await selectIn<ValueReviewRow>(
      supabase,
      'reviews',
      REVIEW_COLUMNS,
      'product_id',
      listings.map(l => l.id)
    )),
    // The Item's own reviews: no listing, only item_id.
    ...(await selectIn<ValueReviewRow>(
      supabase,
      'reviews',
      REVIEW_COLUMNS,
      'item_id',
      itemIds,
      'id',
      query => (query as { is: (c: string, v: null) => unknown }).is('product_id', null)
    )),
  ]);
  const stored = await selectIn<StoredValueRow>(
    supabase,
    'review_values',
    'review_id, value_score, value_breakdown',
    'review_id',
    reviews.map(r => r.id),
    'review_id'
  );
  const values = new Map(
    stored.map(row => [
      row.review_id,
      {
        weightCompleteness: (row.value_breakdown as { weightCompleteness?: unknown } | null)
          ?.weightCompleteness,
      },
    ])
  );
  return { rows, expected: expectedMasterRatings({ reviews, listings, values, masterItems }) };
}

export interface ReviewValuesResult {
  apply: boolean;
  reviews: number;
  changed: number;
  stored: number;
  batches: number;
  masters: number;
  staleMasters: string[];
}

export async function runReviewValuesJob(
  supabase: RateSupabaseClient,
  options: {
    apply?: boolean;
    masterId?: string | null;
    wait?: (ms: number) => Promise<unknown>;
  } = {}
): Promise<ReviewValuesResult> {
  const apply = options.apply === true;
  const only =
    options.masterId === undefined || options.masterId === null
      ? null
      : parseStrictMasterUuid(options.masterId, '--master');

  // One master: its listings first, then their reviews. Otherwise every scored review.
  const scopedListings =
    only === null
      ? null
      : await selectIn<ValueListingRow>(supabase, 'products', LISTING_COLUMNS, 'cluster_id', [
          only,
        ]);
  const reviews =
    scopedListings === null
      ? await fetchByKey<ValueReviewRow>(supabase, 'reviews', REVIEW_COLUMNS, 'id', query =>
          query.in('origin', SCORED_REVIEW_ORIGINS)
        )
      : (
          await selectIn<ValueReviewRow>(
            supabase,
            'reviews',
            REVIEW_COLUMNS,
            'product_id',
            scopedListings.map(l => l.id)
          )
        ).filter(r => SCORED_REVIEW_ORIGINS.includes(r.origin ?? ''));
  const reviewIds = reviews.map(r => r.id);
  const pointColumns = 'id, review_id, kind, criterion_key, body, method';
  const points =
    only === null
      ? await fetchByKey<ValuePointRow>(supabase, 'review_points', pointColumns, 'id')
      : await selectIn<ValuePointRow>(
          supabase,
          'review_points',
          pointColumns,
          'review_id',
          reviewIds
        );
  const valueColumns = 'review_id, value_score, value_breakdown';
  const stored =
    only === null
      ? await fetchByKey<StoredValueRow>(supabase, 'review_values', valueColumns, 'review_id')
      : await selectIn<StoredValueRow>(
          supabase,
          'review_values',
          valueColumns,
          'review_id',
          reviewIds,
          'review_id'
        );
  const listings =
    scopedListings ??
    (await selectIn<ValueListingRow>(
      supabase,
      'products',
      LISTING_COLUMNS,
      'id',
      reviews.map(r => r.product_id).filter((id): id is string => !!id)
    ));
  const masterIds = [
    ...new Set(listings.map(l => l.cluster_id).filter((id): id is string => !!id)),
  ];
  const masters = await selectIn<MasterScopeRow>(
    supabase,
    'master_products',
    'id, category_id, item_id',
    'id',
    masterIds
  );
  const categories = await fetchByKey<CategoryRow>(supabase, 'categories', 'id, slug', 'id');

  const values = buildReviewValues({ reviews, points, listings, masters, categories });
  const masterOfListing = new Map(listings.map(l => [l.id, l.cluster_id]));
  const changed = changedValues(
    values,
    stored,
    new Map(reviews.map(r => [r.id, r.value_tier])),
    new Map(
      reviews.map(r => [r.id, (r.product_id ? masterOfListing.get(r.product_id) : null) ?? null])
    ),
    new Map(reviews.map(r => [r.id, normalizeEditedAt(r.edited_at)]))
  );
  const batches = batchValues(changed);
  logger.info(
    'review_values.plan',
    `${apply ? 'Storing' : 'Would store'} ${changed.length} of ${values.size} review values in ${batches.length} batches.`,
    { apply, reviews: values.size, changed: changed.length, batches: batches.length }
  );

  let written = 0;
  if (apply) {
    for (const [index, batch] of batches.entries()) {
      written += await storeBatch(supabase, batch, options.wait);
      logger.info(
        'review_values.batch',
        `Stored batch ${index + 1}/${batches.length} (${batch.length} rows).`,
        { batch: index + 1, rows: batch.length }
      );
    }
  }

  // V5: in a dry run, the values stored now; after --apply, the values just stored.
  const effective = new Map<string, { weightCompleteness: unknown }>();
  for (const row of stored) {
    effective.set(row.review_id, {
      weightCompleteness: (row.value_breakdown as { weightCompleteness?: unknown } | null)
        ?.weightCompleteness,
    });
  }
  if (apply) for (const row of changed) effective.set(row.id, row.breakdown);
  // A master with an Item is rated on the Item (#2118): the masters of the Items
  // these reviews touch are checked too, siblings without a review of their own.
  const itemIds = [
    ...new Set(
      [
        ...masters.map(m => m.item_id),
        // An Item reached only through listings (cluster_id NULL) has masters too.
        ...listings.map(l => l.item_id),
        ...reviews.filter(r => !r.product_id).map(r => r.item_id),
      ].filter((id): id is string => !!id)
    ),
  ];
  const itemMasters =
    only === null
      ? await selectIn<MasterScopeRow>(
          supabase,
          'master_products',
          'id, item_id',
          'item_id',
          itemIds
        )
      : [];
  const masterItems = new Map(
    [...masters, ...itemMasters].map(m => [m.id, m.item_id ?? null] as const)
  );
  const expected = expectedMasterRatings({ reviews, listings, values: effective, masterItems });
  const ratedMasters = [
    ...new Set([...expected.keys(), ...masterIds, ...itemMasters.map(m => m.id)]),
  ];
  const current = await selectIn<MasterRatingRow>(
    supabase,
    'master_products',
    MASTER_RATING_COLUMNS,
    'id',
    ratedMasters
  );
  // A one-master run reads that master's listings only, so an Item's other
  // listings and reviews are missing: its masters are always read again whole.
  const suspects = current.filter(
    row =>
      !masterRatingMatches(row, expected.get(row.id)) ||
      (only !== null && !!masterItems.get(row.id))
  );
  let staleMasters: string[] = [];
  if (suspects.length > 0) {
    const again = await loadMasterRating(
      supabase,
      suspects.map(row => row.id)
    );
    staleMasters = again.rows
      .filter(row => !masterRatingMatches(row, again.expected.get(row.id)))
      .map(row => row.id)
      .sort();
  }
  if (staleMasters.length > 0) {
    logger.warn(
      'review_values.stale_masters',
      `${staleMasters.length} masters differ from their computed rating (V5); service_role refreshes them with rate.refresh_master_rating_extras.`,
      {
        masters: staleMasters.slice(0, STALE_LOGGED),
        more: Math.max(0, staleMasters.length - STALE_LOGGED),
      }
    );
  }

  logger.info(
    'review_values.done',
    `${apply ? 'Stored' : 'Dry run:'} ${apply ? written : changed.length} review values; ${ratedMasters.length} masters checked, ${staleMasters.length} stale.`,
    {
      apply,
      reviews: values.size,
      changed: changed.length,
      stored: written,
      masters: ratedMasters.length,
      stale: staleMasters.length,
    }
  );
  return {
    apply,
    reviews: values.size,
    changed: changed.length,
    stored: written,
    batches: batches.length,
    masters: ratedMasters.length,
    staleMasters,
  };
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
    const { apply, masterId } = parseReviewValuesArgs(process.argv.slice(2));
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    // The publishable key plus the worker user's sign-in: its access token
    // carries the rate_worker role, which reads the review tables and writes
    // values only through rate.store_review_values.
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
      logger.info('review_values.target', `Target: ${host} (${apply ? 'apply' : 'dry run'})`, {
        host,
      });
      const result = await runReviewValuesJob(supabase, { apply, masterId });
      if (result.staleMasters.length > 0) process.exitCode = 2;
    } finally {
      // One run, one session: do not leave its refresh token behind.
      await client.auth.signOut().catch(() => undefined);
    }
  })().catch((err: unknown) => {
    logger.error(
      'review_values.fatal',
      `Review values job failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
