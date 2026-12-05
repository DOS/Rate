/**
 * Seller-wide review risk (DOS/Rate#691, DOS/Rate#698)
 *
 * Scores a seller with `evaluateMerchantRisk` over all of its analyzed reviews. Reviews are mapped exactly as
 * the web does (`getMerchantsList` in apps/web/src/lib/rate-api.ts); the
 * price-anomaly term uses the same cluster peer floor as ingestion.
 *
 * Used by the backfill report (every seller) and by ingestion's log (the
 * ingested product's seller). Neither writes it: Rate Services'
 * MerchantRiskAuditor owns the stored review risk (DOS/Rate#1341).
 */
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import {
  type AiReviewAnalyzer,
  type AnalyzedReviewResult,
  type MerchantRiskEvaluation,
  type MerchantRiskInput,
  type ReviewInputItem,
} from './ai-review-analyzer.js';
import { resolveClusterPeerFloorPrice } from './cluster-peer-floor.js';
import { fetchByKey } from './paging.js';
import type { RateSupabaseClient } from './types.js';

export const MERCHANT_RISK_SELECT = 'id, platform, is_official, follower_count, review_risk_score';
export const PRODUCT_RISK_SELECT = 'id, merchant_id, cluster_id, price_current';
export const REVIEW_RISK_SELECT =
  'id, product_id, rating_star, comment, review_flags(verdict, flag_category, include_in_rating)';
export const MAX_MERCHANT_FOLLOWER_COUNT = 100_000_000;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;

const VALID_STORED_VERDICTS = new Set<AnalyzedReviewResult['verdict']>([
  'authentic',
  'suspicious',
  'fake',
]);
const VALID_STORED_FLAG_CATEGORIES = new Set<AnalyzedReviewResult['flag_category']>([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

export interface MerchantRow {
  id: string;
  platform: string;
  is_official: boolean | null;
  follower_count: number | string | null;
  review_risk_score?: number | string | null;
}

export interface ProductRow {
  id: string;
  merchant_id: string | null;
  cluster_id: string | null;
  price_current: number | string | null;
}

export interface ReviewRow {
  id: string;
  product_id: string;
  rating_star: number | string | null;
  comment: string | null;
  review_flags:
    | { verdict?: string | null; flag_category?: string | null; include_in_rating?: boolean | null }
    | Array<{
        verdict?: string | null;
        flag_category?: string | null;
        include_in_rating?: boolean | null;
      }>
    | null;
}

const DISALLOWED_MERCHANT_RISK_ID_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

const UNSAFE_OBJECT_KEYS = new Set([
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

function denseArrayElements(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): unknown[] {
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

function safeMapGet(map: unknown, key: string): unknown {
  const getFn = resolveObjectMethod<(k: string) => unknown>(map, 'get');
  if (!getFn) return undefined;
  try {
    return getFn(key);
  } catch {
    return undefined;
  }
}

function callChainMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase query builder method "${methodName}" is not available`);
  }
  return fn(...args);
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

function normalizeFetchPageResult(rawRes: unknown): {
  data: unknown[] | null;
  error: { message: string } | null;
} {
  const { data, errorMessage } = readSupabaseResponse(rawRes);
  if (errorMessage !== null) {
    return { data: null, error: { message: errorMessage } };
  }
  const plainRows = denseArrayElements(data).filter(isPlainRecord);
  if (plainRows.length > 0) {
    const lastIdx = plainRows.length - 1;
    const tail = plainRows[lastIdx];
    if (ownProp(tail, 'id') === undefined) {
      plainRows[lastIdx] = Object.create(null) as Record<string, unknown>;
    }
  }
  return { data: plainRows, error: null };
}

function wrapQueryBuilder(target: unknown): Record<string, unknown> {
  const wrapper: Record<string, unknown> = Object.create(null);
  for (const chainMethod of ['select', 'in', 'gt', 'order'] as const) {
    wrapper[chainMethod] = (...args: unknown[]) =>
      wrapQueryBuilder(callChainMethod(target, chainMethod, ...args));
  }
  wrapper.limit = async (n: number) => {
    const rawRes = await callChainMethod(target, 'limit', n);
    return normalizeFetchPageResult(rawRes);
  };
  return wrapper;
}

function createGuardedFetchClient(supabase: RateSupabaseClient): RateSupabaseClient {
  const client = Object.create(null) as Record<string, unknown>;
  client.from = (table: string) => wrapQueryBuilder(callChainMethod(supabase, 'from', table));
  return client as unknown as RateSupabaseClient;
}

function parseFiniteRiskNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.NaN;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * One stored review as the web reads it, or null while it is unanalyzed.
 * Mirrors the mapping in apps/web/src/lib/rate-api.ts (`getMerchantsList`)
 * and the verdict-before-category rule of `computeDynamicReviewRisk`.
 */
export function mapStoredReview(
  row: ReviewRow
): { result: AnalyzedReviewResult; raw: ReviewInputItem } | null {
  if (!isPlainRecord(row)) return null;
  const reviewId = normalizeSafeId(ownProp(row, 'id'));
  if (!reviewId) return null;
  const rawFlags = ownProp(row, 'review_flags');
  let vf: Record<string, unknown> | null = null;
  if (Array.isArray(rawFlags)) {
    for (const item of denseArrayElements(rawFlags, MAX_EMBED_ARRAY_ITEMS)) {
      if (isPlainRecord(item)) {
        vf = item;
        break;
      }
    }
  } else if (isPlainRecord(rawFlags)) {
    vf = rawFlags;
  }
  const rawVerdictProp = vf ? ownProp(vf, 'verdict') : undefined;
  const rawVerdict =
    typeof rawVerdictProp === 'string' ? rawVerdictProp.trim().toLowerCase() : null;
  if (rawVerdict === 'unanalyzed') return null;
  const verdict: AnalyzedReviewResult['verdict'] =
    rawVerdict && VALID_STORED_VERDICTS.has(rawVerdict as AnalyzedReviewResult['verdict'])
      ? (rawVerdict as AnalyzedReviewResult['verdict'])
      : 'authentic';
  const rawCategoryProp = vf ? ownProp(vf, 'flag_category') : undefined;
  const rawCategory =
    typeof rawCategoryProp === 'string' ? rawCategoryProp.trim().toLowerCase() : '';
  let category: AnalyzedReviewResult['flag_category'] = VALID_STORED_FLAG_CATEGORIES.has(
    rawCategory as AnalyzedReviewResult['flag_category']
  )
    ? (rawCategory as AnalyzedReviewResult['flag_category'])
    : verdict === 'fake'
      ? 'seeding_fake'
      : verdict === 'suspicious'
        ? 'low_value_coin_spam'
        : 'authentic';
  // The web counts a 'fake' verdict as seeding unless the category says
  // sabotage or bombing (DOS/Rate#645).
  if (verdict === 'fake' && category !== 'competitor_sabotage' && category !== 'review_bombing') {
    category = 'seeding_fake';
  }
  const rawIncludeProp = vf ? ownProp(vf, 'include_in_rating') : undefined;
  const includeInRating =
    typeof rawIncludeProp === 'boolean'
      ? rawIncludeProp
      : category === 'authentic' && verdict !== 'fake';
  const parsedStar = parseFiniteRiskNumber(ownProp(row, 'rating_star'));
  const ratingStar =
    Number.isFinite(parsedStar) && parsedStar >= 1 && parsedStar <= 5 ? Math.round(parsedStar) : 5;
  const rawComment = ownProp(row, 'comment');
  return {
    result: {
      review_id: reviewId,
      verdict,
      flag_category: category,
      fake_probability: 0,
      include_in_rating: includeInRating,
      helpfulness_weight: includeInRating ? 1 : 0,
      reason: '',
      signals: {} as AnalyzedReviewResult['signals'],
    },
    raw: {
      id: reviewId,
      rating_star: ratingStar,
      comment:
        typeof rawComment === 'string'
          ? rawComment.slice(0, 4000).replace(/(?:(?![\t\r\n])\p{Cc})+/gu, ' ')
          : '',
    },
  };
}

/** A usable VND price, or 0. */
export const toValidPrice = (raw: unknown): number => {
  const parsed = parseFiniteRiskNumber(raw);
  if (!Number.isFinite(parsed)) return 0;
  const n = Math.round(parsed);
  return Number.isFinite(n) && n > 0 && n <= MAX_VALID_VND_PRICE ? n : 0;
};

/**
 * The seller's most anomalous listing against its cluster peer floor (the
 * same floor ingestion uses), or none. Official sellers never get the term.
 */
export function strongestPriceAnomaly(
  merchant: MerchantRow,
  listings: readonly ProductRow[],
  productsByCluster: ReadonlyMap<string, readonly ProductRow[]>,
  officialByMerchant: ReadonlyMap<string, boolean>,
  masterMinByCluster: ReadonlyMap<string, number>
): { listingPrice: number; canonicalMinPrice: number } | null {
  if (!isPlainRecord(merchant) || ownProp(merchant, 'is_official') === true) {
    return null;
  }
  const safeListings = denseArrayElements(listings, MAX_CATALOG_ARRAY_ITEMS, true);
  if (safeListings.length === 0) return null;
  let best: { listingPrice: number; canonicalMinPrice: number; ratio: number } | null = null;
  for (const listing of safeListings) {
    if (!isPlainRecord(listing)) continue;
    const price = toValidPrice(ownProp(listing, 'price_current'));
    const clusterId = normalizeSafeId(ownProp(listing, 'cluster_id'));
    if (!price || !clusterId) continue;
    const rawClusterPeers = safeMapGet(productsByCluster, clusterId);
    const peers: Array<{
      id: string;
      cluster_id?: string | null;
      price_current: number | string | null;
      merchants: { is_official: boolean };
    }> = [];
    for (const p of denseArrayElements(rawClusterPeers, MAX_CATALOG_ARRAY_ITEMS, true)) {
      if (!isPlainRecord(p)) continue;
      const peerId = ownProp(p, 'id');
      const peerClusterId = ownProp(p, 'cluster_id');
      const peerPrice = ownProp(p, 'price_current');
      const peerMerchantId = normalizeSafeId(ownProp(p, 'merchant_id'));
      const peerOfficial = peerMerchantId
        ? safeMapGet(officialByMerchant, peerMerchantId) === true
        : false;
      peers.push({
        id: typeof peerId === 'string' ? peerId : '',
        ...(peerClusterId !== undefined
          ? { cluster_id: typeof peerClusterId === 'string' ? peerClusterId : null }
          : {}),
        price_current:
          typeof peerPrice === 'number' || typeof peerPrice === 'string' ? peerPrice : null,
        merchants: { is_official: peerOfficial },
      });
    }
    const rawListingId = ownProp(listing, 'id');
    const listingId = typeof rawListingId === 'string' ? rawListingId : '';
    const rawFallbackMasterMin = safeMapGet(masterMinByCluster, clusterId);
    const fallbackMasterMin =
      typeof rawFallbackMasterMin === 'number' ? rawFallbackMasterMin : undefined;
    const floor = resolveClusterPeerFloorPrice(peers, listingId, fallbackMasterMin, clusterId);
    if (!floor || floor <= 2_000_000 || floor > MAX_VALID_VND_PRICE) continue;
    const ratio = price / floor;
    if (ratio < 0.58 && (!best || ratio < best.ratio)) {
      best = { listingPrice: price, canonicalMinPrice: floor, ratio };
    }
  }
  return best
    ? { listingPrice: best.listingPrice, canonicalMinPrice: best.canonicalMinPrice }
    : null;
}

export interface MerchantScore {
  merchantId: string;
  previousScore: number | null;
  risk: MerchantRiskEvaluation;
}

interface NormalizedMerchant extends MerchantRow {
  previousScoreInput: number | string | null;
}

/** Scores every seller that has at least one analyzed review. */
export function scoreMerchants(
  analyzer: AiReviewAnalyzer,
  merchants: readonly MerchantRow[],
  products: readonly ProductRow[],
  reviews: readonly ReviewRow[],
  masterMinByCluster: ReadonlyMap<string, number>
): MerchantScore[] {
  const safeMerchants: NormalizedMerchant[] = [];
  for (const m of denseArrayElements(merchants, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(m)) continue;
    const safeId = normalizeSafeId(ownProp(m, 'id'));
    if (!safeId) continue;
    const rawPlatform = ownProp(m, 'platform');
    const rawOfficial = ownProp(m, 'is_official');
    const rawFollowers = ownProp(m, 'follower_count');
    const rawPrevScore = ownProp(m, 'review_risk_score');
    safeMerchants.push({
      id: safeId,
      platform: typeof rawPlatform === 'string' ? rawPlatform : '',
      is_official: rawOfficial === true ? true : rawOfficial === false ? false : null,
      follower_count:
        typeof rawFollowers === 'number' || typeof rawFollowers === 'string' ? rawFollowers : null,
      previousScoreInput:
        typeof rawPrevScore === 'number' || typeof rawPrevScore === 'string' ? rawPrevScore : null,
    });
  }
  const safeProducts: ProductRow[] = [];
  for (const p of denseArrayElements(products, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(p)) continue;
    const safeId = normalizeSafeId(ownProp(p, 'id'));
    if (!safeId) continue;
    const rawPrice = ownProp(p, 'price_current');
    safeProducts.push({
      id: safeId,
      merchant_id: normalizeSafeId(ownProp(p, 'merchant_id')),
      cluster_id: normalizeSafeId(ownProp(p, 'cluster_id')),
      price_current: typeof rawPrice === 'number' || typeof rawPrice === 'string' ? rawPrice : null,
    });
  }
  const safeReviews = denseArrayElements(reviews, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    (rv): rv is ReviewRow => isPlainRecord(rv)
  );
  const merchantById = new Map(safeMerchants.map(m => [m.id, m]));
  const officialByMerchant = new Map(safeMerchants.map(m => [m.id, m.is_official === true]));
  const productById = new Map(safeProducts.map(p => [p.id, p]));
  const productsByCluster = new Map<string, ProductRow[]>();
  const listingsByMerchant = new Map<string, ProductRow[]>();
  for (const p of safeProducts) {
    if (p.cluster_id) {
      const list = productsByCluster.get(p.cluster_id) ?? [];
      list.push(p);
      productsByCluster.set(p.cluster_id, list);
    }
    if (p.merchant_id) {
      const list = listingsByMerchant.get(p.merchant_id) ?? [];
      list.push(p);
      listingsByMerchant.set(p.merchant_id, list);
    }
  }
  const reviewsByMerchant = new Map<
    string,
    { results: AnalyzedReviewResult[]; raws: ReviewInputItem[] }
  >();
  for (const row of safeReviews) {
    const safeProductId = normalizeSafeId(ownProp(row, 'product_id'));
    if (!safeProductId) continue;
    const merchantId = productById.get(safeProductId)?.merchant_id;
    if (!merchantId || !merchantById.has(merchantId)) continue;
    const mapped = mapStoredReview(row);
    if (!mapped) continue;
    const bucket = reviewsByMerchant.get(merchantId) ?? { results: [], raws: [] };
    bucket.results.push(mapped.result);
    bucket.raws.push(mapped.raw);
    reviewsByMerchant.set(merchantId, bucket);
  }

  if (reviewsByMerchant.size === 0) {
    return [];
  }

  const evaluateMerchantRisk = resolveObjectMethod<
    (input: MerchantRiskInput) => MerchantRiskEvaluation
  >(analyzer, 'evaluateMerchantRisk');
  if (!evaluateMerchantRisk) {
    throw new Error('analyzer.evaluateMerchantRisk method is not available');
  }

  const scores: MerchantScore[] = [];
  for (const [merchantId, bucket] of reviewsByMerchant) {
    const merchant = merchantById.get(merchantId);
    if (!merchant) continue;
    const anomaly = strongestPriceAnomaly(
      merchant,
      listingsByMerchant.get(merchantId) ?? [],
      productsByCluster,
      officialByMerchant,
      masterMinByCluster
    );
    const rawFollowers = parseFiniteRiskNumber(merchant.follower_count);
    const safeFollowerCount =
      Number.isFinite(rawFollowers) &&
      rawFollowers >= 0 &&
      rawFollowers <= MAX_MERCHANT_FOLLOWER_COUNT
        ? Math.floor(rawFollowers)
        : 0;
    const rawPlatform =
      typeof merchant.platform === 'string'
        ? merchant.platform
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 40)
        : '';
    const safePlatform =
      rawPlatform &&
      !/^0+$/.test(rawPlatform) &&
      !/^[-_.]+$/.test(rawPlatform) &&
      !isUnsafeObjectKey(rawPlatform) &&
      !DISALLOWED_MERCHANT_RISK_ID_REGEX.test(rawPlatform)
        ? rawPlatform
        : '';
    const risk = evaluateMerchantRisk({
      merchantId,
      platform: safePlatform,
      isOfficial: merchant.is_official === true,
      followerCount: safeFollowerCount,
      listingPrice: anomaly?.listingPrice,
      canonicalMinPrice: anomaly?.canonicalMinPrice,
      reviewResults: bucket.results,
      rawReviews: bucket.raws,
    });
    const rawPrev = parseFiniteRiskNumber(merchant.previousScoreInput);
    const previousScore =
      Number.isFinite(rawPrev) && rawPrev >= 0 && rawPrev <= 100 ? rawPrev : null;
    scores.push({
      merchantId,
      previousScore,
      risk,
    });
  }
  return scores.sort((a, b) => a.merchantId.localeCompare(b.merchantId));
}

export function normalizeSafeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/\p{Cc}/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    /[\s\p{Cc}]/u.test(trimmed) ||
    /^0+$/.test(trimmed) ||
    /^[-_.]+$/.test(trimmed) ||
    isUnsafeObjectKey(trimmed) ||
    DISALLOWED_MERCHANT_RISK_ID_REGEX.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

const ID_CHUNK = 100;

/** Pages through `table` rows whose `column` is one of `ids`, in id chunks via keyset `fetchByKey`. */
async function fetchAllByIds<T>(
  supabase: RateSupabaseClient,
  table: string,
  select: string,
  column: string,
  ids: readonly string[]
): Promise<T[]> {
  if (ids.length === 0) return [];
  const guardedClient = createGuardedFetchClient(supabase);
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    rows.push(
      ...(await fetchByKey<T>(guardedClient, table, select, 'id', query => query.in(column, chunk)))
    );
  }
  return rows;
}

export const uniqueIds = (values: ReadonlyArray<string | null | undefined>): string[] => {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const v of denseArrayElements(values)) {
    const safe = normalizeSafeId(v);
    if (safe) seen.add(safe);
  }
  return [...seen].sort();
};

/**
 * Scores one seller from the same inputs the backfill reads for it: its
 * listings, every listing in those clusters (with the peers' official flag),
 * the reviews of its listings and the clusters' master min prices. The result
 * equals the seller's entry in a full-table `scoreMerchants` run.
 */
export async function loadAndScoreMerchant(
  supabase: RateSupabaseClient,
  analyzer: AiReviewAnalyzer,
  merchantId: string
): Promise<MerchantScore | null> {
  const safeMerchantId = normalizeSafeId(merchantId);
  if (!safeMerchantId) return null;

  const merchantQuery = callChainMethod(supabase, 'from', 'merchants');
  const merchantSelected = callChainMethod(merchantQuery, 'select', MERCHANT_RISK_SELECT);
  const merchantFiltered = callChainMethod(merchantSelected, 'eq', 'id', safeMerchantId);
  const merchantRes = await callChainMethod(merchantFiltered, 'maybeSingle');
  const { data: merchant, errorMessage: merchantErr } = readSupabaseResponse(merchantRes);
  if (merchantErr !== null) throw new Error(`merchants: ${merchantErr}`);
  if (!isPlainRecord(merchant)) return null;

  const listings = await fetchAllByIds<ProductRow>(
    supabase,
    'products',
    PRODUCT_RISK_SELECT,
    'merchant_id',
    [safeMerchantId]
  );
  const safeListings = denseArrayElements(listings).filter(isPlainRecord);
  const clusterIds = uniqueIds(
    safeListings.map(p => {
      const cid = ownProp(p, 'cluster_id');
      return typeof cid === 'string' ? cid : null;
    })
  );
  // The peers' official flag comes embedded, so no per-merchant read.
  type PeerRow = ProductRow & {
    merchants?: { is_official?: boolean | null } | Array<{ is_official?: boolean | null }> | null;
  };
  const peers = await fetchAllByIds<PeerRow>(
    supabase,
    'products',
    `${PRODUCT_RISK_SELECT}, merchants(is_official)`,
    'cluster_id',
    clusterIds
  );
  const productById = new Map<string, ProductRow>();
  const peerMerchants = new Map<string, MerchantRow>();
  const rows = [...safeListings, ...denseArrayElements(peers).filter(isPlainRecord)];
  for (const rawRow of rows) {
    const safeProductId = normalizeSafeId(ownProp(rawRow, 'id'));
    if (!safeProductId) continue;
    const rawPeerMerchantId = ownProp(rawRow, 'merchant_id');
    const rawClusterId = ownProp(rawRow, 'cluster_id');
    const rawPrice = ownProp(rawRow, 'price_current');
    productById.set(safeProductId, {
      id: safeProductId,
      merchant_id: typeof rawPeerMerchantId === 'string' ? rawPeerMerchantId : null,
      cluster_id: typeof rawClusterId === 'string' ? rawClusterId : null,
      price_current: typeof rawPrice === 'number' || typeof rawPrice === 'string' ? rawPrice : null,
    });
    const safePeerMerchantId = normalizeSafeId(rawPeerMerchantId);
    if (!safePeerMerchantId || safePeerMerchantId === safeMerchantId) continue;
    const embedded = ownProp(rawRow, 'merchants');
    let embeddedRecord: Record<string, unknown> | null = null;
    if (Array.isArray(embedded)) {
      for (const e of denseArrayElements(embedded, MAX_EMBED_ARRAY_ITEMS)) {
        if (isPlainRecord(e)) {
          embeddedRecord = e;
          break;
        }
      }
    } else if (isPlainRecord(embedded)) {
      embeddedRecord = embedded;
    }
    const official = embeddedRecord ? ownProp(embeddedRecord, 'is_official') : undefined;
    peerMerchants.set(safePeerMerchantId, {
      id: safePeerMerchantId,
      platform: '',
      is_official: official === true,
      follower_count: 0,
    });
  }
  const listingIds = uniqueIds(
    safeListings.map(p => {
      const pid = ownProp(p, 'id');
      return typeof pid === 'string' ? pid : null;
    })
  );
  const reviews = await fetchAllByIds<ReviewRow>(
    supabase,
    'reviews',
    REVIEW_RISK_SELECT,
    'product_id',
    listingIds
  );
  const masters = await fetchAllByIds<{ id: string; min_price: number | string | null }>(
    supabase,
    'master_products',
    'id, min_price',
    'id',
    clusterIds
  );
  const masterMinByCluster = new Map<string, number>();
  for (const m of denseArrayElements(masters)) {
    if (!isPlainRecord(m)) continue;
    const masterId = normalizeSafeId(ownProp(m, 'id'));
    const price = toValidPrice(ownProp(m, 'min_price'));
    if (masterId && price) masterMinByCluster.set(masterId, price);
  }

  const scores = scoreMerchants(
    analyzer,
    [merchant as unknown as MerchantRow, ...peerMerchants.values()],
    [...productById.values()],
    reviews,
    masterMinByCluster
  );
  return scores.find(s => s.merchantId === safeMerchantId) ?? null;
}

/**
 * Scores one seller over all of its reviews, for the ingest log. Returns null
 * when the seller has no analyzed reviews. Writes nothing: Rate Services'
 * MerchantRiskAuditor is the single writer of review_risk_score,
 * review_risk_breakdown and the risk keys in merchants.metadata, and runs at
 * the end of the Shopee job (DOS/Rate#1341, DOS/Rate-Services#724).
 */
export async function scoreSellerReviewRisk(
  supabase: RateSupabaseClient,
  analyzer: AiReviewAnalyzer,
  merchantId: string
): Promise<MerchantScore | null> {
  const safeMerchantId = normalizeSafeId(merchantId);
  if (!safeMerchantId) return null;
  return loadAndScoreMerchant(supabase, analyzer, safeMerchantId);
}
