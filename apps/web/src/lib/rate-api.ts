import { createClient } from '@supabase/supabase-js';
import type { Database, KeySpecs, MasterProduct } from '@repo/shared-data';
import {
  sanitizePlaceAdminCode,
  sanitizePlaceBranchGroupKey,
  sanitizePlaceCoordinates,
  sanitizePlacePriceTier,
  sanitizePlacePriceUnit,
  sanitizePlaceText,
  sanitizePlaceWebsiteUrl,
  type PlaceBranchSibling,
  type PlaceDetail,
} from './place-details';
import { createLogger } from '@/lib/logger';
import {
  parseProductSocialSummaryRow,
  type ProductSocialSummary,
} from './social-signals';
import {
  formatPlainPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { timeStep } from '@/lib/server-timing';
import { trimOuterChars } from './string-trim';
import {
  buildAlphanumericSearchVariants,
  matchesAlphanumericSearchQuery,
} from '@/lib/alphanumeric-search';
import { rankModelCandidates } from '@/lib/model-match';
import {
  extractWriterReviewPoints,
  isFilteredOutReview,
  isPendingReview,
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
} from '@/lib/review-display';
import {
  compareReviewOrderDesc,
  encodeReviewCursor,
  isAfterReviewCursor,
  parseReviewCursor,
  type ReviewKeysetCursor,
} from '@/lib/review-cursor';
import { parseReviewValueTier } from '@/lib/review-value-display';
import {
  isBoilerplateReviewSummary,
  isGenericFallbackPro,
  listingReviewSummary,
} from '@/lib/analyzer-copy';
import {
  countBrandsByItem,
  countCatalogEntriesByCategory,
  displayPlaceBrand,
  sumCatalogEntryReviewsByCategory,
} from '@/lib/item-directory';
import { masterSiblingKeyPrefix } from '@/lib/product-variant-links';
import {
  buildLocalizedDisplayNames,
  type LocalizedDisplayNames,
} from '@/lib/product-display-title';
import { displayedScore5 } from '@/lib/rating-display';
import { extractMerchantLogoUrl } from './merchant-logo';
import {
  EXPERT_CITATION_ORIGIN_SELECT,
  EXPERT_CITATION_PUBLIC_SELECT,
  countDistinctPublishedExpertCitations,
  filterExpertCriteriaScoresForOrigin,
  isExpertCitationsMissingSchemaError,
  mergeExpertScoreOrigins,
  normalizeExpertCitationRows,
  readExpertReviewCount,
  readExpertScoreOrigin,
  resolveExpertScoreOrigin,
  type ExpertCitationItem,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  brandHasForeignBranchLabel,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  type ReviewFlagCategory,
  type ReviewItem,
  type ReviewStarCounts,
  type ReviewStarTier,
  toSafeNonNegativeVoteCount,
  evaluateReviewTrustAssessment,
  computeJReviewsWeight,
  MAX_VALID_VND_PRICE,
  type MerchantRiskBreakdown,
  type MerchantSummary,
  type RawMerchantSafeRow,
  getCategoryRouteHref,
  KNOWN_LOCAL_DEVICE_IMAGES,
  type CanonicalCategorySlug,
  isCanonicalCategorySlug,
  getMasterProductCategorySlug,
  getMasterProductHref,
  type MerchantListFilterParams,
  extractPersistedBreakdown,
  storedRiskSplit,
  hasReviewRiskEvidence,
  merchantRiskFromSignals,
  extractMerchantPricingRisk,
  type MerchantPricingRisk,
  filterAndSortMerchants,
  resolveListingPriceCurrency,
  sanitizePostgrestFilterToken,
  sanitizeReviewImages,
  type ParsedEcommerceUrl,
  parseEcommerceUrlOrQuery,
  sanitizeAnPhatItemId,
  extractProductKeywordFromUrl,
  firstImageUrl,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  isPlaceCategorySlug,
} from './rate-domain-core';
import {
  buildPlacePhotoPublicUrl,
  type PlacePhotoItem,
  type PlacePhotosSummary,
} from './place-photo-urls';
import {
  extractMerchantBaitSignal,
  mergeCommunityBaitSummary,
  parseCommunityBaitSummaryRow,
  type CommunityBaitReportSummary,
  type MerchantBaitPriceSignal,
} from './merchant-bait-signals';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
  type OfferAvailability,
  toOfferAvailability,
} from './product-market-stats';
import {
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  setSafeOwnProperty,
} from './client-guards';
export type { OfferAvailability } from './product-market-stats';
export {
  computeWilsonLowerBound,
  evaluateReviewTrustAssessment,
  computeCombinedDualScore,
  detectStarDistributionAnomaly,
  computeJReviewsWeight,
  BAYESIAN_PRIOR_K,
  BAYESIAN_PRIOR_MEAN,
  computeBayesianRatingSummary,
  MAX_VALID_VND_PRICE,
  getCategoryRouteHref,
  KNOWN_LOCAL_DEVICE_IMAGES,
  resolveProductImageUrl,
  isCanonicalCategorySlug,
  getMasterProductCategorySlug,
  getMasterProductHref,
  extractPersistedBreakdown,
  storedRiskSplit,
  filterAndSortMerchants,
  resolveListingPriceCurrency,
  sanitizePostgrestFilterToken,
  parseEcommerceUrlOrQuery,
  sanitizeAnPhatItemId,
  sanitizeReviewImages,
  REVIEW_IMAGES_MAX,
  REVIEW_REPORT_REASONS,
  stripEcommerceNoiseTokens,
  extractProductKeywordFromUrl,
} from './rate-domain-core';
export {
  encodeReviewCursor,
  parseReviewCursor,
  type ReviewKeysetCursor,
} from './review-cursor';
export type {
  ReviewFlagCategory,
  ReviewReportReason,
  ReviewStarCounts,
  ReviewStarTier,
  ReviewAuthenticityAxis,
  ReviewIndependenceAxis,
  ReviewDepthAxis,
  ReviewWeightBreakdown,
  ReviewWeightExplanationKind,
  ReviewTrustAssessment,
  ReviewItem,
  CombinedDualScoreBlendMode,
  CombinedDualScoreResult,
  StarDistributionAnomalySummary,
  BayesianConfidenceTier,
  BayesianRatingSummary,
  MerchantRiskBreakdown,
  MerchantPricingRisk,
  MerchantSummary,
  CanonicalCategorySlug,
  MerchantListFilterParams,
  ParsedEcommerceUrl,
} from './rate-domain-core';

const log = createLogger('rate-api');
export type { MasterProduct };

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_INDEX = 0xffffffff - 1;

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeGetOwnRecord(
  obj: Record<string, unknown>,
  key: string
): Record<string, unknown> | null {
  const value = safeGetOwn(obj, key);
  return isPlainOrDelegatedRecord(value) ? value : null;
}

function cloneSafePlainRecord(raw: unknown): Record<string, unknown> | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      setSafeOwnProperty(out, key, raw[key]);
    } catch {
      // Isolate throwing getters on untrusted records.
    }
  }
  return out;
}

function hasSafeOwnKeys(raw: unknown): boolean {
  if (!isPlainOrDelegatedRecord(raw)) return false;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return false;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!UNSAFE_KEYS.has(keys[i]!)) return true;
  }
  return false;
}

function denseArrayValues<T>(raw: unknown, maxItems?: number): T[] {
  if (!safeIsArray(raw)) return [];
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(raw);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > MAX_ARRAY_INDEX) {
      continue;
    }
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.floor(maxItems)
      : indices.length;
  const out: T[] = [];
  for (let i = 0; i < indices.length && out.length < cap; i += 1) {
    const key = String(indices[i]);
    try {
      if (!Object.hasOwn(raw, key)) continue;
      out.push((raw as unknown as Record<string, unknown>)[key] as T);
    } catch {
      // Isolate throwing element getters or revoked proxies.
    }
  }
  return out;
}

function safeFirstArrayElement(raw: unknown): unknown {
  if (!safeIsArray(raw)) return undefined;
  try {
    return Object.hasOwn(raw, '0')
      ? (raw as unknown as Record<string, unknown>)['0']
      : undefined;
  } catch {
    return undefined;
  }
}

function appendAllItems<T>(target: T[], items: readonly T[]): void {
  for (let i = 0; i < items.length; i += 1) {
    target.push(items[i] as T);
  }
}

function minFiniteNumber(values: readonly number[]): number | null {
  let min: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const normalized = normalizeZero(value);
    if (min === null || normalized < min) {
      min = normalized;
    }
  }
  return min;
}

function maxFiniteNumber(values: readonly number[]): number | null {
  let max: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const normalized = normalizeZero(value);
    if (max === null || normalized > max) {
      max = normalized;
    }
  }
  return max;
}

function sanitizeBoundedText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 512;
  const scanCap = Math.max(safeMax * 4, 4096);
  const sliced = raw
    .slice(0, scanCap)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .slice(0, safeMax);
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      return sliced.slice(0, -1);
    }
  }
  return sliced;
}

function safeFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.length > 64) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
  }
  return null;
}

function safeIsMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeMapGet<K, V>(
  map: ReadonlyMap<K, V> | null | undefined,
  key: K
): V | undefined {
  if (!safeIsMap(map)) return undefined;
  try {
    return map.get(key);
  } catch {
    return undefined;
  }
}

const createRateSchemaClient = (url: string, anonKey: string) =>
  createClient<Database>(url, anonKey, {
    auth: { persistSession: false },
  }).schema('rate');
export type RateSchemaClient = ReturnType<typeof createRateSchemaClient>;
let _client: RateSchemaClient | null = null;

export function getRateClient(): RateSchemaClient {
  if (_client) {
    return _client;
  }
  // Fail hard on missing env (plan v7 §5.4): a silent fallback to the PROD
  // project makes preview verification read prod and look healthy.
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const supabaseAnonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      'rate-api: NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are not configured; refusing to fall back to a hardcoded project'
    );
  }
  _client = createRateSchemaClient(supabaseUrl, supabaseAnonKey);
  return _client;
}

function isRateClientConfigured(): boolean {
  if (_client) return true;
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  const supabaseAnonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim();
  return Boolean(supabaseUrl && supabaseAnonKey);
}

/** Tests only: drop the cached client so the next call reads the env again. */
export function resetRateClientForTests(): void {
  _client = null;
  categorySlugMapMemo = null;
  categorySlugMapInFlight = null;
}

/** Tests only: inject a custom RateSchemaClient to test envelope edge cases. */
export function setRateClientForTests(client: RateSchemaClient | null): void {
  _client = client;
}

/**
 * PostgREST caps every response at the project's max-rows (1000 by default) and
 * silently drops the rest, so unbounded table reads must be paged. Pages advance by
 * the number of rows actually returned, which also works if max-rows is lowered.
 * A failed page throws RateDataUnavailableError: a partial list would otherwise
 * be cached as if it were complete (DOS/Rate#333).
 *
 * A read that asks for the exact count (`select(..., { count: 'exact' })`)
 * stops once it holds that many rows, without the extra request for an empty
 * page; a cold product render made that extra round trip in every paged read
 * (DOS/Rate#1344). Without a count it pages until an empty page, as before.
 */
// Non-empty pages one paged read may take: a server (or test mock) that
// ignores .range() would otherwise loop until memory runs out (DOS/Rate#485).
// 500 x 1000 rows is far above any table this app reads in full.
const FETCH_ALL_MAX_PAGES = 500;
const POSTGREST_MAX_ROWS_PER_PAGE = 1000;

type PagedReadOutcome<T> =
  | { readonly kind: 'end' }
  | {
      readonly kind: 'rows';
      readonly page: T[];
      readonly count: number | null;
    };

function failPagedRead(
  safeLabel: string,
  from: number,
  shouldLogFailure: boolean,
  cause: { message?: string; code?: string } | null
): never {
  const err = new RateDataUnavailableError(safeLabel, cause);
  if (shouldLogFailure) {
    log.error('paged read failed', {
      table: safeLabel,
      row: from,
      message: err.message,
    });
  }
  throw err;
}

function parsePagedReadResult<T>(
  rawResult: unknown,
  safeLabel: string,
  from: number,
  shouldLogFailure: boolean
): PagedReadOutcome<T> {
  const parsed = parseRateQueryEnvelope(rawResult);
  if (!parsed.ok) {
    return failPagedRead(safeLabel, from, shouldLogFailure, {
      message: parsed.reason,
    });
  }

  if (parsed.error) {
    const cause = safeItemModelErrorCause(parsed.error);
    const causeRecord = cause as Record<string, unknown>;
    const rawCauseMessage = safeGetOwn(causeRecord, 'message');
    const rawCauseCode = safeGetOwn(causeRecord, 'code');
    let fallbackMsg = '';
    if (typeof parsed.error === 'string') {
      fallbackMsg = sanitizeBoundedText(parsed.error, 500);
    } else {
      try {
        if (parsed.error instanceof Error) {
          fallbackMsg = sanitizeBoundedText(parsed.error.message, 500);
        }
      } catch {
        // Isolate revoked proxy or throwing Error subclass.
      }
    }
    const effective = resolveEffectiveErrorStatus(
      parsed.error,
      parsed.rawStatus
    );
    const defaultMsg =
      effective.ok && effective.status !== null && effective.status >= 500
        ? `HTTP ${effective.status}`
        : 'unknown error';
    const normalizedMessage =
      sanitizeBoundedText(
        typeof rawCauseMessage === 'string' ? rawCauseMessage : fallbackMsg,
        500
      ) || defaultMsg;
    const normalizedCode =
      typeof rawCauseCode === 'string'
        ? sanitizeBoundedText(rawCauseCode, 64)
        : undefined;
    const normalizedError = Object.create(null) as {
      message: string;
      code?: string;
    };
    setSafeOwnProperty(normalizedError, 'message', normalizedMessage);
    if (normalizedCode) {
      setSafeOwnProperty(normalizedError, 'code', normalizedCode);
    }
    if (
      !effective.ok ||
      (effective.status !== null && effective.status >= 500)
    ) {
      return failPagedRead(safeLabel, from, shouldLogFailure, normalizedError);
    }
    // With a count, PostgREST answers 416 rather than an empty page once the
    // offset is past the end (rows left the filter mid-read): the read ends
    // there, as an empty page would end it.
    if (
      !isRateDataUnavailableErrorLocal(parsed.error) &&
      normalizedCode === 'PGRST103' &&
      from > 0
    ) {
      return { kind: 'end' };
    }
    return failPagedRead(safeLabel, from, shouldLogFailure, normalizedError);
  }

  if (isErrorlessHttpFailureStatus(parsed.status)) {
    return failPagedRead(safeLabel, from, shouldLogFailure, {
      message: `HTTP ${parsed.status}`,
    });
  }

  if (
    parsed.data !== null &&
    parsed.data !== undefined &&
    !safeIsArray(parsed.data)
  ) {
    return failPagedRead(safeLabel, from, shouldLogFailure, {
      message: 'Unexpected non-array paged query payload',
    });
  }

  const count =
    typeof parsed.count === 'number' && Number.isFinite(parsed.count)
      ? normalizeZero(parsed.count)
      : null;

  return {
    kind: 'rows',
    page: parsed.data ? denseArrayValues<T>(parsed.data) : [],
    count,
  };
}

export async function fetchUpToLimitRows<T>(
  label: string,
  maxRows: number,
  buildPage: (
    from: number,
    to: number
  ) => PromiseLike<{
    data: T[] | null;
    error: { message: string; code?: string } | null;
    count?: number | null;
  }>,
  pageSize = POSTGREST_MAX_ROWS_PER_PAGE,
  logFailure = true
): Promise<T[]> {
  if (typeof buildPage !== 'function') return [];
  const safeLabel = sanitizeBoundedText(label, 120) || 'unknown';
  const parsedMaxRows = safeFiniteNumber(maxRows);
  const safeMaxRows =
    parsedMaxRows !== null && parsedMaxRows >= 1
      ? Math.floor(parsedMaxRows)
      : 0;
  if (safeMaxRows === 0) return [];
  const parsedPageSize = safeFiniteNumber(pageSize);
  const safePageSize =
    parsedPageSize !== null && parsedPageSize >= 1
      ? Math.min(POSTGREST_MAX_ROWS_PER_PAGE, Math.floor(parsedPageSize))
      : POSTGREST_MAX_ROWS_PER_PAGE;
  const shouldLogFailure = Boolean(logFailure);
  const maxPages = Math.min(
    FETCH_ALL_MAX_PAGES,
    Math.ceil(safeMaxRows / safePageSize) + 1
  );
  const rows: T[] = [];
  for (let from = 0, pages = 0; rows.length < safeMaxRows;) {
    const remaining = safeMaxRows - rows.length;
    const requested = Math.min(safePageSize, remaining);
    const rawResult: unknown = await buildPage(from, from + requested - 1);
    const outcome = parsePagedReadResult<T>(
      rawResult,
      safeLabel,
      from,
      shouldLogFailure
    );
    if (outcome.kind === 'end') return rows;
    const { page, count } = outcome;
    if (page.length === 0) return rows;
    if (++pages > maxPages) {
      const message = `exceeded ${maxPages} pages at row ${from}`;
      log.error('paged read did not end', { table: safeLabel, row: from });
      throw new RateDataUnavailableError(safeLabel, { message });
    }
    if (page.length > remaining) {
      appendAllItems(rows, page.slice(0, remaining));
      return rows;
    }
    appendAllItems(rows, page);
    from += page.length;
    if (page.length < requested) return rows;
    if (count !== null && rows.length >= count) return rows;
  }
  return rows;
}

export async function fetchAllRows<T>(
  label: string,
  buildPage: (
    from: number,
    to: number
  ) => PromiseLike<{
    data: T[] | null;
    error: { message: string; code?: string } | null;
    count?: number | null;
  }>,
  pageSize = 1000,
  /** False for a speculative read whose caller logs a failure if it uses it. */
  logFailure = true,
  /** When true and the server returns no count, a short page ends the read. */
  stopOnShortPage = false
): Promise<T[]> {
  if (typeof buildPage !== 'function') return [];
  const safeLabel = sanitizeBoundedText(label, 120) || 'unknown';
  const parsedPageSize = safeFiniteNumber(pageSize);
  const safePageSize =
    parsedPageSize !== null && parsedPageSize >= 1
      ? Math.min(10_000, Math.floor(parsedPageSize))
      : 1000;
  const shouldLogFailure = Boolean(logFailure);
  const shouldStopOnShortPage = Boolean(stopOnShortPage);
  const rows: T[] = [];
  for (let from = 0, pages = 0; ;) {
    const rawResult: unknown = await buildPage(from, from + safePageSize - 1);
    const outcome = parsePagedReadResult<T>(
      rawResult,
      safeLabel,
      from,
      shouldLogFailure
    );
    if (outcome.kind === 'end') return rows;
    const { page, count } = outcome;
    if (page.length === 0) return rows;
    // Up to FETCH_ALL_MAX_PAGES non-empty pages; one more means no end.
    if (++pages > FETCH_ALL_MAX_PAGES) {
      const message = `exceeded ${FETCH_ALL_MAX_PAGES} pages at row ${from}`;
      log.error('paged read did not end', { table: safeLabel, row: from });
      throw new RateDataUnavailableError(safeLabel, { message });
    }
    appendAllItems(rows, page);
    from += page.length;
    // The server said how many rows match: no request for an empty page.
    if (count !== null && rows.length >= count) return rows;
    if (shouldStopOnShortPage && count === null && page.length < safePageSize) {
      return rows;
    }
  }
}

export interface MerchantOffer {
  id: string;
  platform: string;
  title: string;
  price_current: number;
  price_original: number | null;
  currency?: 'VND' | 'PCT';
  stock: number;
  rating_star: number;
  rating_count: number;
  url: string;
  /**
   * rate.products.availability: a sold-out or discontinued listing keeps its
   * last price but is not counted in the master's stats (DOS/Rate#1141).
   * `null` when it was not read.
   */
  availability?: OfferAvailability | null;
  /**
   * ISO time the crawler last observed the listing
   * (`rate.products.last_crawled_at`), `null` when never crawled or not read.
   * An in-stock offer older than its platform's threshold is stale
   * (DOS/Rate#2531, `isOfferStale`).
   */
  observed_at?: string | null;
  /** Optional explicit price-observation timestamp from `price_history` or upstream feed projections. */
  price_observed_at?: string | null;
  /** Optional raw `rate.products.last_crawled_at` timestamp when preserved alongside or without `observed_at`. */
  last_crawled_at?: string | null;
  /** Optional raw `rate.products.updated_at` row timestamp from direct row projections or test fixtures. */
  updated_at?: string | null;
  merchant: {
    id: string;
    name: string;
    platform: string;
    is_official: boolean;
    rating_star: number | null;
    follower_count: number;
    location: string | null;
    /** Null for a seller with no verified DOSafe score and no stored review score (DOS/Rate#1484, #4817). */
    risk_score: number | null;
    /** `null` when no verified DOSafe threat_intel provenance exists (#1099, #4817). */
    dosafe_risk_score: number | null;
    /** Rate's own pricing-anomaly risk score (0-100), separate from DOSafe scam risk (#4817). */
    pricing_risk_score?: number | null;
    pricing_risk?: MerchantPricingRisk | null;
    /** `null` only for an offer with no seller; else stored or baseline (#685). */
    review_risk_score: number | null;
    review_risk_breakdown: Record<string, unknown> | null;
    /** True when the merchant carries an active SEO bait / implausibly-low price warning. */
    bait_price_warning?: boolean;
  };
}

export interface ReviewAnalysisSummary {
  total_analyzed: number;
  authentic_pct: number;
  suspicious_pct: number;
  fake_pct: number;
  pros: string[];
  cons: string[];
  ai_summary: string | null;
}

export interface RateCategoryItem {
  id: string;
  parent_id: string | null;
  name: string;
  slug: string;
  icon: string | null;
  display_order: number;
}

export interface MasterProductFilterParams {
  categorySlug?: string;
  brand?: string;
  brands?: string[];
  /** Restrict results to master_products whose item_id is in this set (Related-Item facet filters, #2082). */
  itemIds?: string[];
  search?: string;
  minPrice?: number;
  maxPrice?: number;
  minRating?: number;
  ramGb?: number[];
  storageGb?: number[];
  minBatteryMah?: number;
  minRefreshRateHz?: number;
  minFastChargingW?: number;
  has5g?: boolean;
  hasNfc?: boolean;
  maxScreenSizeInch?: number;
  sort?:
    | 'default'
    | 'price_asc'
    | 'price_desc'
    | 'rating_desc'
    | 'merchants_desc'
    | 'newest';
  limit?: number;
  /** Rows to skip, for paged catalogue pages. */
  offset?: number;
}

export interface CategoryDirectoryFacets {
  currentCategory: RateCategoryItem | null;
  categories: RateCategoryItem[];
  brands: { name: string; count: number }[];
  totalUnfiltered: number;
}

/**
 * Fetch categories and available brand facets for a given category slug
 */
export async function getCategoryDirectoryFacets(
  categorySlug: string = 'smartphones'
): Promise<CategoryDirectoryFacets> {
  const cleanCategorySlug =
    sanitizeBoundedText(categorySlug, 64).toLowerCase() || 'smartphones';
  const supabase = getRateClient();

  const catRes: unknown = await supabase
    .from('categories')
    .select('id, parent_id, name, slug, icon, display_order')
    .order('display_order', { ascending: true });

  const catRows = assertRateQueryOk(catRes, 'categories', 'list', (err) => {
    log.error('category directory lookup failed', {
      categorySlug: cleanCategorySlug,
      message: err.message,
    });
  });

  const categories = denseArrayValues<RateCategoryItem>(catRows);
  const currentCategory =
    categories.find(
      (c) =>
        isPlainOrDelegatedRecord(c) &&
        safeGetOwn(c, 'slug') === cleanCategorySlug
    ) || null;

  if (!currentCategory) {
    return {
      currentCategory: null,
      categories,
      brands: [],
      totalUnfiltered: 0,
    };
  }

  const aggregateBrandFacets = (
    rawItems: unknown
  ): { name: string; count: number }[] => {
    const byLower = new Map<string, { name: string; count: number }>();
    for (const raw of denseArrayValues<unknown>(rawItems)) {
      if (!isPlainOrDelegatedRecord(raw)) continue;
      const trimmed = sanitizeBoundedText(safeGetOwn(raw, 'brand'), 120);
      if (!trimmed) continue;
      // A place brand carrying a foreign branch label is left out (DOS/Rate#2200).
      if (
        isPlaceCategorySlug(cleanCategorySlug) &&
        brandHasForeignBranchLabel(trimmed)
      ) {
        continue;
      }
      const rawCount = safeGetOwn(raw, 'count');
      const parsedCount =
        rawCount === undefined ? 1 : (safeFiniteNumber(rawCount) ?? 0);
      const delta = parsedCount > 0 ? Math.floor(parsedCount) : 0;
      if (delta <= 0) continue;
      const lower = trimmed.toLowerCase();
      const existing = byLower.get(lower);
      if (existing) {
        existing.count += delta;
        if (
          existing.name === existing.name.toLowerCase() &&
          trimmed !== lower
        ) {
          existing.name = trimmed;
        }
      } else {
        byLower.set(lower, { name: trimmed, count: delta });
      }
    }
    return Array.from(byLower.values()).sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name)
    );
  };

  // Audit C1: Prefer server-side GROUP BY brand RPC `get_category_brand_facets`
  {
    const facetRes: unknown = await supabase.rpc('get_category_brand_facets', {
      p_category_id: currentCategory.id,
    });
    const facetParsed = parseRateQueryEnvelope(facetRes);
    if (
      facetParsed.ok &&
      !facetParsed.error &&
      !isErrorlessHttpFailureStatus(facetParsed.status) &&
      safeIsArray(facetParsed.data)
    ) {
      const brands = aggregateBrandFacets(
        facetParsed.data as { brand: string; count: number }[]
      );
      const totalUnfiltered = brands.reduce((acc, b) => acc + b.count, 0);
      return {
        currentCategory,
        categories,
        brands,
        totalUnfiltered,
      };
    }
  }

  const prodRes: unknown = await supabase
    .from('master_products')
    .select('brand, category_id')
    .eq('status', 'published')
    .eq('category_id', currentCategory.id)
    .limit(500);

  const prodRows = assertRateQueryOk(
    prodRes,
    'category brand facets',
    'list',
    (err) => {
      log.error('category brand facets fallback failed', {
        categorySlug,
        message: err.message,
      });
    }
  );

  const rows = denseArrayValues<{ brand: string; category_id: string | null }>(
    prodRows
  );
  const brands = aggregateBrandFacets(rows);

  return {
    currentCategory,
    categories,
    brands,
    totalUnfiltered: rows.length,
  };
}

/**
 * Fetch list of master products with 10-Field-Groups multi-criteria filtering & sorting
 */
/** When the RPC fallback was last logged (DOS/Rate#1353). */
let searchRpcFallbackLoggedAt = Number.NEGATIVE_INFINITY;

export async function getMasterProducts(
  params?: MasterProductFilterParams
): Promise<MasterProduct[]> {
  const safeParams = isPlainOrDelegatedRecord(params) ? params : undefined;
  const supabase = getRateClient();
  let resolvedCategoryId: string | null = null;
  const cleanCategorySlug = sanitizeBoundedText(
    safeParams ? safeGetOwn(safeParams, 'categorySlug') : undefined,
    64
  ).toLowerCase();

  if (cleanCategorySlug && cleanCategorySlug !== 'all') {
    const catRes: unknown = await timeStep('category', () =>
      supabase
        .from('categories')
        .select('id')
        .eq('slug', cleanCategorySlug)
        .maybeSingle()
    );

    const catRow = assertRateQueryOk(
      catRes,
      'category lookup',
      'maybeSingle',
      (err) => {
        log.error('category slug lookup failed', {
          categorySlug: cleanCategorySlug,
          message: err.message,
        });
      }
    );

    const catId = catRow ? safeGetOwn(catRow, 'id') : undefined;
    if (typeof catId !== 'string' || !catId) {
      return [];
    }
    resolvedCategoryId = catId;
  }

  const sanitizeBrandToken = (raw: unknown): string =>
    sanitizeBoundedText(raw, 80);
  const rawBrands = safeParams ? safeGetOwn(safeParams, 'brands') : undefined;
  const cleanedMultiBrands = safeIsArray(rawBrands)
    ? denseArrayValues<unknown>(rawBrands)
        .map(sanitizeBrandToken)
        .filter(Boolean)
        .slice(0, 50)
    : [];
  const cleanedSingleBrand = sanitizeBrandToken(
    safeParams ? safeGetOwn(safeParams, 'brand') : undefined
  );
  const brandList =
    cleanedMultiBrands.length > 0
      ? cleanedMultiBrands
      : cleanedSingleBrand
        ? [cleanedSingleBrand]
        : null;
  const cleanSearch = sanitizeBoundedText(
    safeParams ? safeGetOwn(safeParams, 'search') : undefined,
    120
  );
  const rawLimit = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'limit'))
    : null;
  const boundedLimit =
    rawLimit !== null && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), 500)
      : 200;
  const rawOffset = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'offset'))
    : null;
  const boundedOffset =
    rawOffset !== null && rawOffset > 0
      ? Math.min(Math.floor(rawOffset), 100_000)
      : 0;
  const rawMinPrice = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minPrice'))
    : null;
  const minPrice =
    rawMinPrice !== null && rawMinPrice > 0 ? rawMinPrice : undefined;
  const rawMaxPrice = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'maxPrice'))
    : null;
  const maxPrice =
    rawMaxPrice !== null && rawMaxPrice > 0 ? rawMaxPrice : undefined;
  const rawMinRating = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minRating'))
    : null;
  const minRating =
    rawMinRating !== null && rawMinRating > 0 ? rawMinRating : undefined;
  const rawRamGb = safeParams ? safeGetOwn(safeParams, 'ramGb') : undefined;
  const ramGb = safeIsArray(rawRamGb)
    ? denseArrayValues<unknown>(rawRamGb, 32)
        .map(safeFiniteNumber)
        .filter((v): v is number => v !== null && v > 0)
    : [];
  const rawStorageGb = safeParams
    ? safeGetOwn(safeParams, 'storageGb')
    : undefined;
  const storageGb = safeIsArray(rawStorageGb)
    ? denseArrayValues<unknown>(rawStorageGb, 32)
        .map(safeFiniteNumber)
        .filter((v): v is number => v !== null && v > 0)
    : [];
  const rawMinBatteryMah = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minBatteryMah'))
    : null;
  const minBatteryMah =
    rawMinBatteryMah !== null && rawMinBatteryMah > 0
      ? rawMinBatteryMah
      : undefined;
  const rawMinRefreshRateHz = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minRefreshRateHz'))
    : null;
  const minRefreshRateHz =
    rawMinRefreshRateHz !== null && rawMinRefreshRateHz > 0
      ? rawMinRefreshRateHz
      : undefined;
  const rawMinFastChargingW = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minFastChargingW'))
    : null;
  const minFastChargingW =
    rawMinFastChargingW !== null && rawMinFastChargingW > 0
      ? rawMinFastChargingW
      : undefined;
  const has5g =
    (safeParams ? safeGetOwn(safeParams, 'has5g') : undefined) === true
      ? true
      : undefined;
  const hasNfc =
    (safeParams ? safeGetOwn(safeParams, 'hasNfc') : undefined) === true
      ? true
      : undefined;
  const rawMaxScreenSizeInch = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'maxScreenSizeInch'))
    : null;
  const maxScreenSizeInch =
    rawMaxScreenSizeInch !== null && rawMaxScreenSizeInch > 0
      ? rawMaxScreenSizeInch
      : undefined;
  const rawSort = safeParams ? safeGetOwn(safeParams, 'sort') : undefined;
  const sort: NonNullable<MasterProductFilterParams['sort']> =
    rawSort === 'price_asc' ||
    rawSort === 'price_desc' ||
    rawSort === 'rating_desc' ||
    rawSort === 'merchants_desc' ||
    rawSort === 'newest'
      ? rawSort
      : 'default';

  const categoryHint: CanonicalCategorySlug | null = isCanonicalCategorySlug(
    cleanCategorySlug
  )
    ? cleanCategorySlug
    : null;

  const rawItemIds = safeParams ? safeGetOwn(safeParams, 'itemIds') : undefined;
  const hasItemIdsFilter = safeIsArray(rawItemIds);
  const cleanedItemIds = hasItemIdsFilter
    ? Array.from(
        new Set(
          denseArrayValues<unknown>(rawItemIds)
            .map((id) => sanitizeRateEntityId(id).toLowerCase())
            .filter(Boolean)
        )
      )
    : [];
  if (hasItemIdsFilter && cleanedItemIds.length === 0) {
    return [];
  }

  // Audit C1: Prefer server-side SQL RPC `search_master_products` when deployed.
  // Every filter defaults to NULL in SQL, so an omitted (undefined) filter is
  // the same as passing null. Skip RPC when `itemIds` is set (related-item
  // facet filter) so pagination runs on the filtered item set cleanly (#2082).
  if (!hasItemIdsFilter) {
    // The slug map is read alongside the RPC, not after it: one round trip
    // less on a cold instance (DOS/Rate#1353). It never rejects.
    const categorySlugMapRead = timeStep('slug-map', getCategorySlugMap);
    const runSearchRpc = (
      searchTerm: string | undefined,
      limitArg = boundedLimit,
      offsetArg = boundedOffset
    ) =>
      supabase.rpc('search_master_products', {
        p_category_id: resolvedCategoryId ?? undefined,
        p_brands: brandList && brandList.length > 0 ? brandList : undefined,
        p_search: searchTerm,
        p_min_price: minPrice,
        p_max_price: maxPrice,
        p_min_rating: minRating,
        p_ram_gb: ramGb.length > 0 ? ramGb : undefined,
        p_storage_gb: storageGb.length > 0 ? storageGb : undefined,
        p_min_battery_mah: minBatteryMah,
        p_min_refresh_rate_hz: minRefreshRateHz,
        p_min_fast_charging_w: minFastChargingW,
        p_has_5g: has5g,
        p_has_nfc: hasNfc,
        p_max_screen_size_inch: maxScreenSizeInch,
        p_sort: sort,
        p_limit: limitArg,
        p_offset: offsetArg,
      });
    const searchVariants =
      cleanSearch.length > 0
        ? buildAlphanumericSearchVariants(cleanSearch)
        : [];
    let rpcFailureError: { message?: string; code?: string } | null = null;
    const extractValidRpcRows = (
      rawRes: unknown
    ):
      | { readonly ok: true; readonly rows: readonly unknown[] }
      | {
          readonly ok: false;
          readonly failure: { message?: string; code?: string };
        } => {
      const parsed = parseRateQueryEnvelope(rawRes);
      if (!parsed.ok) {
        return { ok: false, failure: { message: parsed.reason } };
      }
      if (parsed.error) {
        const msgProp = tryReadOwnErrorProp(parsed.error, 'message');
        const codeProp = tryReadOwnErrorProp(parsed.error, 'code');
        const message =
          typeof parsed.error === 'string'
            ? parsed.error
            : msgProp.ok && typeof msgProp.value === 'string'
              ? msgProp.value
              : 'RPC error';
        const code =
          codeProp.ok && typeof codeProp.value === 'string'
            ? codeProp.value
            : undefined;
        return { ok: false, failure: { message, code } };
      }
      if (isErrorlessHttpFailureStatus(parsed.status)) {
        return { ok: false, failure: { message: `HTTP ${parsed.status}` } };
      }
      if (!safeIsArray(parsed.data)) {
        return { ok: false, failure: { message: 'no rows array' } };
      }
      return { ok: true, rows: parsed.data };
    };

    if (searchVariants.length <= 1) {
      const rpcRes: unknown = await timeStep('search-rpc', () =>
        runSearchRpc(cleanSearch || undefined)
      );
      const rpcCheck = extractValidRpcRows(rpcRes);
      if (rpcCheck.ok) {
        const categorySlugById = await categorySlugMapRead;
        const normalized = denseArrayValues<MasterProduct>(rpcCheck.rows).map(
          (r) => normalizeMasterProductRow(r, categoryHint, categorySlugById)
        );
        return attachMasterProductsExpertScoreOrigins(normalized);
      }
      rpcFailureError = rpcCheck.failure;
    } else {
      // Bound multi-variant search to ONE shared candidate window (300 total
      // rows materialized across all variants combined - smaller than a single
      // 500-row RPC ceiling). Pass 1 allocates a fair-share budget per variant
      // so every spelling gets queried; if sparse/empty alternate spellings
      // leave unused budget in the 300-row window, Pass 2 performs at most one
      // bounded top-up RPC per saturated variant so literal matches inside the
      // 300-row window are never dropped.
      const SHARED_RPC_VARIANT_WINDOW = 300;
      if (boundedOffset >= SHARED_RPC_VARIANT_WINDOW) {
        return [];
      }

      const variantOutcomes: Array<{
        variantIndex: number;
        rows: MasterProduct[];
        nextOffset: number;
        saturated: boolean;
      }> = [];
      let variantRpcFailed: { message?: string; code?: string } | null = null;
      let remainingWindowBudget = SHARED_RPC_VARIANT_WINDOW;

      await timeStep('search-rpc', async () => {
        for (
          let variantIndex = 0;
          variantIndex < searchVariants.length && remainingWindowBudget > 0;
          variantIndex += 1
        ) {
          const variantsLeft = searchVariants.length - variantIndex;
          const perVariantLimit = Math.max(
            1,
            Math.ceil(remainingWindowBudget / variantsLeft)
          );
          const pageRes: unknown = await runSearchRpc(
            searchVariants[variantIndex],
            perVariantLimit,
            0
          );
          const pageCheck = extractValidRpcRows(pageRes);
          if (!pageCheck.ok) {
            variantRpcFailed = pageCheck.failure;
            return;
          }
          const chunk = denseArrayValues<MasterProduct>(pageCheck.rows).slice(
            0,
            perVariantLimit
          );
          remainingWindowBudget = Math.max(
            0,
            remainingWindowBudget - chunk.length
          );
          variantOutcomes.push({
            variantIndex,
            rows: chunk,
            nextOffset: chunk.length,
            saturated: chunk.length >= perVariantLimit,
          });
        }

        for (
          let outcomeIdx = 0;
          outcomeIdx < variantOutcomes.length && remainingWindowBudget > 0;
          outcomeIdx += 1
        ) {
          const outcome = variantOutcomes[outcomeIdx]!;
          if (!outcome.saturated) continue;
          const topUpLimit = remainingWindowBudget;
          const topUpRes: unknown = await runSearchRpc(
            searchVariants[outcome.variantIndex],
            topUpLimit,
            outcome.nextOffset
          );
          const topUpCheck = extractValidRpcRows(topUpRes);
          if (!topUpCheck.ok) {
            variantRpcFailed = topUpCheck.failure;
            return;
          }
          const topUpChunk = denseArrayValues<MasterProduct>(
            topUpCheck.rows
          ).slice(0, topUpLimit);
          remainingWindowBudget = Math.max(
            0,
            remainingWindowBudget - topUpChunk.length
          );
          for (let i = 0; i < topUpChunk.length; i += 1) {
            outcome.rows.push(topUpChunk[i]!);
          }
          outcome.nextOffset += topUpChunk.length;
          outcome.saturated = false;
        }
      });

      if (!variantRpcFailed) {
        const categorySlugById = await categorySlugMapRead;
        const seenRowKeys = new Set<string>();
        const mergedRows: MasterProduct[] = [];
        for (let v = 0; v < variantOutcomes.length; v += 1) {
          const outcome = variantOutcomes[v]!;
          for (let rIdx = 0; rIdx < outcome.rows.length; rIdx += 1) {
            if (mergedRows.length >= SHARED_RPC_VARIANT_WINDOW) break;
            const row = outcome.rows[rIdx]!;
            if (
              outcome.variantIndex >= 1 &&
              !matchesAlphanumericSearchQuery(cleanSearch, [
                row.brand,
                row.name,
                row.model,
                row.model_key,
                row.variant_name || '',
                row.key_specs?.chip || '',
                row.specifications?.hardware?.chipset || '',
              ])
            ) {
              continue;
            }
            const rawId =
              typeof row.id === 'string' && row.id.trim().length > 0
                ? `id:${row.id.trim().toLowerCase()}`
                : typeof row.slug === 'string' && row.slug.trim().length > 0
                  ? `slug:${row.slug.trim().toLowerCase()}`
                  : '';
            if (rawId) {
              if (seenRowKeys.has(rawId)) continue;
              seenRowKeys.add(rawId);
            }
            mergedRows.push(row);
          }
        }

        const normalized = mergedRows.map((r) =>
          normalizeMasterProductRow(r, categoryHint, categorySlugById)
        );

        normalized.sort((a, b) => {
          if (sort === 'price_asc' || sort === 'price_desc') {
            const aPrice = safeFiniteNumber(safeGetOwn(a, 'min_price'));
            const bPrice = safeFiniteNumber(safeGetOwn(b, 'min_price'));
            if (aPrice === null && bPrice !== null) return 1;
            if (aPrice !== null && bPrice === null) return -1;
            if (aPrice !== null && bPrice !== null && aPrice !== bPrice) {
              return sort === 'price_asc' ? aPrice - bPrice : bPrice - aPrice;
            }
          } else if (sort === 'merchants_desc') {
            const aMerchants = safeFiniteNumber(
              safeGetOwn(a, 'merchant_count')
            );
            const bMerchants = safeFiniteNumber(
              safeGetOwn(b, 'merchant_count')
            );
            if (aMerchants === null && bMerchants !== null) return 1;
            if (aMerchants !== null && bMerchants === null) return -1;
            if (
              aMerchants !== null &&
              bMerchants !== null &&
              aMerchants !== bMerchants
            ) {
              return bMerchants - aMerchants;
            }
          } else if (sort === 'rating_desc') {
            const aRating = resolveCompareEffectiveUserRating(a);
            const bRating = resolveCompareEffectiveUserRating(b);
            if (bRating !== aRating) return bRating - aRating;
          }
          const aCreated =
            typeof a.created_at === 'string'
              ? Date.parse(a.created_at)
              : Number.NaN;
          const bCreated =
            typeof b.created_at === 'string'
              ? Date.parse(b.created_at)
              : Number.NaN;
          const aValidCreated = Number.isFinite(aCreated);
          const bValidCreated = Number.isFinite(bCreated);
          if (aValidCreated && bValidCreated) {
            if (bCreated !== aCreated) {
              return bCreated - aCreated;
            }
            const aId = String(a.id || '');
            const bId = String(b.id || '');
            return aId < bId ? -1 : aId > bId ? 1 : 0;
          }
          if (!aValidCreated && bValidCreated) return 1;
          if (aValidCreated && !bValidCreated) return -1;
          return 0;
        });

        const ordered =
          sort === 'default' && normalized.length > 1
            ? rankModelCandidates(cleanSearch, normalized)
            : normalized;
        return attachMasterProductsExpertScoreOrigins(
          ordered.slice(boundedOffset, boundedOffset + boundedLimit)
        );
      }
      rpcFailureError = variantRpcFailed;
    }
    // The fallback reads every matching row in this process: say why, so a
    // slow catalogue is not blamed on the RPC when it never ran (#1353). Once
    // a minute per instance, so a missing RPC does not log every request.
    if (Date.now() - searchRpcFallbackLoggedAt >= 60_000) {
      searchRpcFallbackLoggedAt = Date.now();
      log.warn('search_master_products failed; using the fallback query', {
        message: rpcFailureError?.message ?? 'no rows array',
        code: rpcFailureError?.code,
      });
    }
  }

  // Search, multi-brand case-insensitive matching, rating, and the JSONB spec
  // filters run in JS below. Applied after .range() they would empty or
  // under-fill a page, so with any of them the fallback reads every row the SQL
  // filters allow, then pages in JS (DOS/Rate#482, #510).
  const hasMultiBrands = cleanedMultiBrands.length > 0;
  const needsJsFilter = Boolean(
    hasItemIdsFilter ||
    hasMultiBrands ||
    cleanSearch.length > 0 ||
    minRating !== undefined ||
    minBatteryMah !== undefined ||
    minRefreshRateHz !== undefined ||
    minFastChargingW !== undefined ||
    hasNfc === true ||
    maxScreenSizeInch !== undefined ||
    sort === 'rating_desc'
  );

  const safeSingleBrandIlike = sanitizePostgrestFilterToken(cleanedSingleBrand);
  const buildFallbackQuery = () => {
    let query = supabase
      .from('master_products')
      .select('*')
      .eq('status', 'published');

    if (resolvedCategoryId) {
      query = query.eq('category_id', resolvedCategoryId);
    }

    if (!hasMultiBrands && safeSingleBrandIlike) {
      query = query.ilike('brand', `%${safeSingleBrandIlike}%`);
    }

    if (minPrice !== undefined) {
      query = query.gte('min_price', minPrice);
    }

    if (maxPrice !== undefined) {
      query = query.lte('min_price', maxPrice);
    }

    if (ramGb.length > 0) {
      query = query.in('ram_gb', ramGb);
    }

    if (storageGb.length > 0) {
      query = query.in('storage_gb', storageGb);
    }

    if (has5g === true) {
      query = query.eq('has_5g', true);
    }

    // Server-side sort where directly supported by top-level columns
    switch (sort) {
      case 'price_asc':
        query = query.order('min_price', { ascending: true });
        break;
      case 'price_desc':
        query = query.order('min_price', { ascending: false });
        break;
      case 'merchants_desc':
        query = query.order('merchant_count', { ascending: false });
        break;
      case 'rating_desc':
        // By the one rating (D3); unrated (NULL) models last.
        query = query
          .order('rating_score', { ascending: false, nullsFirst: false })
          .order('user_rating_weighted', {
            ascending: false,
            nullsFirst: false,
          });
        break;
      case 'newest':
      case 'default':
      default:
        query = query.order('created_at', { ascending: false });
        break;
    }
    // Tiebreak so offset pages never overlap or skip rows.
    return query.order('id', { ascending: true });
  };

  let items: MasterProduct[];
  if (needsJsFilter) {
    items = (await fetchAllRows('master_products', (from, to) =>
      buildFallbackQuery().range(from, to)
    )) as unknown as MasterProduct[];
  } else {
    const rawRes: unknown = await buildFallbackQuery().range(
      boundedOffset,
      boundedOffset + boundedLimit - 1
    );
    const data = assertRateQueryOk(rawRes, 'master_products', 'list', (err) => {
      log.error('master products fallback query failed', {
        categorySlug: cleanCategorySlug || 'all',
        message: err.message,
      });
    });
    items = denseArrayValues<MasterProduct>(data);
  }

  // Related-item filter (DOS/Rate#2082)
  if (hasItemIdsFilter) {
    const allowedItemIds = new Set(cleanedItemIds);
    items = items.filter((item) => {
      const rawItemId = (item as MasterProduct & { item_id?: string | null })
        .item_id;
      return (
        typeof rawItemId === 'string' &&
        allowedItemIds.has(rawItemId.trim().toLowerCase())
      );
    });
  }

  // Multi-brand case-insensitive filter
  if (hasMultiBrands) {
    const allowedBrands = new Set(
      cleanedMultiBrands.map((b) => b.toLowerCase())
    );
    items = items.filter((item) =>
      allowedBrands.has(
        (item.brand || '')
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      )
    );
  }

  // Keyword search across combined brand + name + model + chipset + key_specs (supports multi-token and alphanumeric-boundary queries like "Samsung Galaxy Buds 3 Pro" <-> "Buds3")
  if (cleanSearch.length > 0) {
    items = items.filter((item) =>
      matchesAlphanumericSearchQuery(cleanSearch, [
        item.brand,
        item.name,
        item.model,
        item.model_key,
        item.variant_name || '',
        item.key_specs?.chip || '',
        item.specifications?.hardware?.chipset || '',
      ])
    );
  }

  // The rating every page shows (D3), as search_master_products reads it
  // (DOS/Rate#1545): the stored score, else the weighted user rating, else
  // the marketplace average. The expert score is shown apart, never as it.
  const getEffectiveRating = (item: MasterProduct): number =>
    resolveCompareEffectiveUserRating(item);

  // Minimum rating, compared at one decimal with the rounding the pages show
  // and search_master_products uses: a stored 4.46 shows 4.5 and passes 4.5,
  // a stored 4.350 shows 4.4 and passes 4.4.
  if (minRating !== undefined) {
    items = items.filter(
      (item) => displayedScore5(getEffectiveRating(item)) >= minRating
    );
  }

  // Battery: capacity_mah >= minBatteryMah (top-level -> specifications.battery.capacity_mah -> key_specs.battery "<N> mAh")
  if (minBatteryMah !== undefined) {
    const minMah = minBatteryMah;
    items = items.filter((item) => {
      const topMah = Number(item.battery_mah || 0);
      if (topMah >= minMah) return true;
      const specMah = Number(item.specifications?.battery?.capacity_mah || 0);
      if (specMah >= minMah) return true;
      const batteryText = item.key_specs?.battery || '';
      const mahMatch = batteryText.match(/(\d{3,5})\s*mah\b/i);
      return mahMatch ? Number(mahMatch[1]) >= minMah : false;
    });
  }

  // 10 Field Groups JSONB filters:
  // Display: refresh_rate_hz >= minRefreshRateHz
  if (minRefreshRateHz !== undefined) {
    const minHz = minRefreshRateHz;
    items = items.filter((item) => {
      const hz = Number(item.specifications?.display?.refresh_rate_hz || 0);
      if (hz >= minHz) return true;
      const screenText = item.key_specs?.screen || '';
      const hzMatch = screenText.match(/(\d{2,4})\s*hz/i);
      return hzMatch ? Number(hzMatch[1]) >= minHz : false;
    });
  }

  // Battery: fast_charging_w >= minFastChargingW
  if (minFastChargingW !== undefined) {
    const minW = minFastChargingW;
    items = items.filter((item) => {
      const w = Number(item.specifications?.battery?.fast_charging_w || 0);
      if (w >= minW) return true;
      const batteryText = item.key_specs?.battery || '';
      const wMatch = batteryText.match(/(\d{1,3})\s*w\b/i);
      return wMatch ? Number(wMatch[1]) >= minW : false;
    });
  }

  // Connectivity: nfc === true
  if (hasNfc === true) {
    items = items.filter(
      (item) => item.specifications?.connectivity?.nfc === true
    );
  }

  // Display: compact screen <= maxScreenSizeInch (top-level -> specifications.display.size_inch -> key_specs.screen)
  if (maxScreenSizeInch !== undefined) {
    const maxInch = maxScreenSizeInch;
    items = items.filter((item) => {
      const topSize = Number(item.screen_size_inch || 0);
      const specSize = Number(item.specifications?.display?.size_inch || 0);
      let size = topSize > 0 ? topSize : specSize > 0 ? specSize : 0;
      if (size <= 0) {
        const screenText = item.key_specs?.screen || '';
        const inchMatch = screenText.match(
          /\b(\d{1,2}(?:[.,]\d)?)\s*(?:inch|in\b|")/i
        );
        if (inchMatch?.[1]) {
          size = Number(inchMatch[1].replace(',', '.'));
        }
      }
      return Number.isFinite(size) && size > 0 && size <= maxInch;
    });
  }

  // Sort by effective rating if requested
  if (sort === 'rating_desc') {
    items.sort((a, b) => {
      const ratingDiff = getEffectiveRating(b) - getEffectiveRating(a);
      if (ratingDiff !== 0) return ratingDiff;
      const reviewsDiff =
        Number(b.total_reviews || 0) - Number(a.total_reviews || 0);
      if (reviewsDiff !== 0) return reviewsDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  // The SQL path already returned one page; the JS-filtered path pages here.
  items = needsJsFilter
    ? items.slice(boundedOffset, boundedOffset + boundedLimit)
    : items.slice(0, boundedLimit);

  const categorySlugById = await getCategorySlugMap();
  const normalized = items.map((r) =>
    normalizeMasterProductRow(r, categoryHint, categorySlugById)
  );
  return attachMasterProductsExpertScoreOrigins(normalized);
}

/**
 * The database could not answer, as opposed to answering "no such row".
 * Detail lookups throw it so pages render the error boundary (5xx) instead of
 * notFound(), and unstable_cache never stores the failure.
 */
export class RateDataUnavailableError extends Error {
  constructor(what: string, cause: { message?: string } | null) {
    const safeWhat = sanitizeBoundedText(what, 120) || 'data';
    let causeMessage = 'unknown error';
    const rawCause: unknown = cause;
    if (isPlainOrDelegatedRecord(rawCause)) {
      const msg = sanitizeBoundedText(safeGetOwn(rawCause, 'message'), 500);
      if (msg) causeMessage = msg;
    } else {
      try {
        if (rawCause instanceof Error) {
          const msg = sanitizeBoundedText(rawCause.message, 500);
          if (msg) causeMessage = msg;
        }
      } catch {
        // Isolate revoked proxy or throwing cause getter.
      }
    }
    // "rate-api: failed to" is masked by sanitizePublicApiError (audit T9), so
    // the PostgREST detail reaches the logs but never an API response.
    super(`rate-api: failed to look up ${safeWhat}: ${causeMessage}`);
    this.name = 'RateDataUnavailableError';
  }
}

// Same shape the public API accepts (CANONICAL_PRODUCT_SLUG_REGEX). Anything
// else cannot be a product, and sending it would let PostgREST reject the
// query (NUL bytes, quotes in in.()), which would now surface as a 5xx.
const PRODUCT_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,120}$/;

const SENTINEL_RATE_API_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
]);

function sanitizeRateEntityId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeBoundedText(raw, 120);
  const lower = cleaned.toLowerCase();
  if (
    !cleaned ||
    SENTINEL_RATE_API_TOKENS.has(lower) ||
    UNSAFE_KEYS.has(lower) ||
    !/[\p{L}\p{N}]/u.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function isStrictOfferOfficialFlag(raw: unknown): boolean {
  return (
    raw === true ||
    raw === 1 ||
    (typeof raw === 'string' &&
      sanitizeBoundedText(raw, 16).toLowerCase() === 'true')
  );
}

/**
 * Fetch a single master product by its slug. Null means no published product
 * has that slug; a database failure throws RateDataUnavailableError.
 */
export async function getMasterProductBySlug(
  slug: string
): Promise<MasterProduct | null> {
  const cleanSlug = sanitizeBoundedText(slug, 128);
  if (
    !PRODUCT_SLUG_REGEX.test(cleanSlug) ||
    cleanSlug.includes('..') ||
    SENTINEL_RATE_API_TOKENS.has(cleanSlug.toLowerCase()) ||
    UNSAFE_KEYS.has(cleanSlug.toLowerCase())
  ) {
    return null;
  }
  const supabase = getRateClient();
  const rawRes: unknown = await supabase
    .from('master_products')
    .select('*')
    .eq('slug', cleanSlug)
    .eq('status', 'published')
    .maybeSingle();

  const data = assertRateQueryOk(
    rawRes,
    'master product',
    'maybeSingle',
    (err) => {
      log.error('master product lookup failed', {
        slug: cleanSlug,
        message: err.message,
      });
    }
  );
  if (!data) {
    return null;
  }
  const normalized = normalizeMasterProductRow(
    data as unknown as MasterProduct,
    null,
    await getCategorySlugMap()
  );
  const [enriched] = await attachMasterProductsExpertScoreOrigins([normalized]);
  return enriched ?? normalized;
}

/** A published master of the same model, for the product page's variant links. */
export interface MasterProductSibling {
  id: string;
  slug: string;
  name: string;
  model: string | null;
  category_id: string | null;
  /** Only the category hint the route resolves a category from. */
  metadata: { category_slug?: string | null } | null;
  specifications: { category_slug?: string | null } | null;
  variant_name: string | null;
  model_key: string;
  storage_gb: number | null;
  min_price: number | null;
  max_price: number | null;
  merchant_count: number | null;
}

/** At most this many variants of one model are read (DOS/Rate#1436). */
export const MAX_MASTER_PRODUCT_SIBLINGS = 24;

export { masterSiblingKeyPrefix };

/**
 * The published masters whose key starts with `keyPrefix` (from
 * masterSiblingKeyPrefix): the variants of one model, smallest storage first.
 * Bounded to MAX_MASTER_PRODUCT_SIBLINGS rows; a database failure throws
 * RateDataUnavailableError (DOS/Rate#1436).
 */
export async function getMasterProductSiblings(
  keyPrefix: string
): Promise<MasterProductSibling[]> {
  const cleanPrefix = sanitizeBoundedText(keyPrefix, 128);
  if (!cleanPrefix || masterSiblingKeyPrefix(`${cleanPrefix}x`) !== cleanPrefix)
    return [];
  const supabase = getRateClient();
  const rawRes: unknown = await supabase
    .from('master_products')
    .select(
      'id, slug, name, model, category_id, meta_category_slug:metadata->>category_slug, spec_category_slug:specifications->>category_slug, variant_name, model_key, storage_gb, min_price, max_price, merchant_count'
    )
    // The prefix holds only [a-z0-9.:-], so it has no LIKE wildcard to escape.
    .like('model_key', cleanPrefix + '%')
    .eq('status', 'published')
    .order('storage_gb', { ascending: true, nullsFirst: false })
    .order('slug', { ascending: true })
    .limit(MAX_MASTER_PRODUCT_SIBLINGS);
  const data = assertRateQueryOk(
    rawRes,
    'master product siblings',
    'list',
    (err) => {
      log.error('master product siblings lookup failed', {
        keyPrefix: cleanPrefix,
        message: err.message,
      });
    }
  );
  type Row = Omit<MasterProductSibling, 'metadata' | 'specifications'> & {
    meta_category_slug?: string | null;
    spec_category_slug?: string | null;
  };
  return denseArrayValues<unknown>(data)
    .filter((raw): raw is Row => {
      if (!isPlainOrDelegatedRecord(raw)) return false;
      const slug = safeGetOwn(raw, 'slug');
      const modelKey = safeGetOwn(raw, 'model_key');
      return (
        typeof slug === 'string' &&
        PRODUCT_SLUG_REGEX.test(slug) &&
        typeof modelKey === 'string' &&
        modelKey.startsWith(cleanPrefix)
      );
    })
    .map(({ meta_category_slug, spec_category_slug, ...row }) => ({
      ...row,
      metadata: meta_category_slug
        ? { category_slug: meta_category_slug }
        : null,
      specifications: spec_category_slug
        ? { category_slug: spec_category_slug }
        : null,
    }));
}

interface RawTrustViewRow {
  id: string;
  cluster_id?: string | null;
  merchant_id: string;
  platform: string;
  title: string;
  price_current: number | string;
  price_original: number | string | null;
  currency?: string | null;
  stock: number;
  rating_star: number | string;
  rating_count: number;
  url: string;
  updated_at?: string | null;
  merchant_name?: string | null;
  merchant_is_official?: boolean | null;
  merchant_location?: string | null;
  threat_risk_score?: number | string | null;
  threat_source?: string | null;
  dosafe_risk_score?: number | string | null;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: Record<string, unknown> | null;
}

/**
 * Normalize an offer's strikethrough `price_original` against `priceCurrent` and
 * the 1B VND sanity ceiling. Inverted (`< priceCurrent`), non-positive, or
 * astronomical (`> 1,000,000,000`) original prices are treated as `null`.
 */
export function normalizeOfferOriginalPrice(
  priceCurrent: number,
  rawOriginal: unknown,
  currency?: string | null
): number | null {
  const parsedOriginal = safeFiniteNumber(rawOriginal);
  if (parsedOriginal === null) {
    return null;
  }
  const safeCurrency =
    typeof currency === 'string' ? sanitizeBoundedText(currency, 16) : null;
  const orig = normalizeZero(
    sanitizeCurrencyPriceValue(parsedOriginal, safeCurrency)
  );
  const parsedCurrent = safeFiniteNumber(priceCurrent);
  const safeCurrent =
    parsedCurrent !== null
      ? normalizeZero(sanitizeCurrencyPriceValue(parsedCurrent, safeCurrency))
      : 0;
  if (
    !Number.isFinite(orig) ||
    orig <= 0 ||
    orig > MAX_VALID_VND_PRICE ||
    (safeCurrent > 0 && orig < safeCurrent)
  ) {
    return null;
  }
  return orig;
}

export interface RawMerchantRow {
  id?: string;
  name?: string;
  platform?: string;
  is_official?: boolean;
  rating_star?: number | string | null;
  follower_count?: number | null;
  location?: string | null;
  risk_score?: number | string | null;
  dosafe_risk_score?: number | string | null;
  threat_source?: string | null;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

export interface RawOfferRow {
  id: string;
  cluster_id?: string | null;
  platform: string;
  title: string;
  price_current: number | string;
  price_original: number | string | null;
  currency?: string | null;
  stock: number;
  rating_star: number | string;
  rating_count: number;
  url: string;
  last_crawled_at?: string | null;
  updated_at?: string | null;
  merchants?: RawMerchantRow | RawMerchantRow[] | null;
}

function toOptionalOfferIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = sanitizeOfferString(raw, 128);
  return trimmed.length > 0 && Number.isFinite(Date.parse(trimmed))
    ? trimmed
    : null;
}

function toSafeRiskScore100(raw: unknown, fallback = 0): number {
  const num = safeFiniteNumber(raw);
  if (num === null) return normalizeZero(fallback);
  return normalizeZero(Math.max(0, Math.min(100, num)));
}

/** A clamped 0-100 score, or `null` when the value is missing or not a number. */
function toOptionalRiskScore100(raw: unknown): number | null {
  const num = safeFiniteNumber(raw);
  return num !== null ? normalizeZero(Math.max(0, Math.min(100, num))) : null;
}

function toSafeOfferPrice(raw: unknown, currency?: string | null): number {
  const num = safeFiniteNumber(raw);
  if (num === null || num <= 0 || num > MAX_VALID_VND_PRICE) return 0;
  const safeCurrency =
    typeof currency === 'string' ? sanitizeBoundedText(currency, 16) : null;
  const sanitized = sanitizeCurrencyPriceValue(num, safeCurrency);
  return Number.isFinite(sanitized) && sanitized > 0
    ? normalizeZero(sanitized)
    : 0;
}

function toSafeStarRating5(raw: unknown): number {
  const num = safeFiniteNumber(raw);
  if (num === null || num <= 0) return 0;
  return normalizeZero(Math.min(5, num));
}

function sanitizeOfferString(raw: unknown, maxLen = 512): string {
  return sanitizeBoundedText(raw, maxLen);
}

function sanitizeOfferUrl(raw: unknown): string {
  const cleaned = sanitizeOfferString(raw, 2048);
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (
      parsed.username ||
      parsed.password ||
      !parsed.hostname ||
      parsed.hostname.startsWith('[') ||
      parsed.hostname.endsWith('.') ||
      parsed.hostname.includes('..') ||
      Boolean(parsed.port)
    ) {
      return '';
    }
    return cleaned;
  } catch {
    return '';
  }
}

/** True when the view row's seller has no stored review risk (Rate Services' auditor writes it). */
function isUnscoredTrustViewRow(row: unknown): boolean {
  const safeRow = isPlainOrDelegatedRecord(row) ? row : null;
  if (!safeRow) return true;
  return !hasPersistedReviewRisk(
    toSafeRiskScore100(safeGetOwn(safeRow, 'review_risk_score'), 0),
    safeGetOwn(safeRow, 'review_risk_breakdown')
  );
}

/**
 * Strict DOSafe provenance gate (DOS/Rate#4817): a DOSafe scam score is only
 * valid when backed by a non-empty `threat_source` from `dosafe.threat_intel`.
 * Never treat `merchants.metadata.dosafe_risk_score` or stale `merchants.risk_score`
 * as DOSafe scam intelligence.
 */
export function hasDosafeProvenance(rawThreatSource: unknown): boolean {
  return (
    typeof rawThreatSource === 'string' && rawThreatSource.trim().length > 0
  );
}

/**
 * The view's DOSafe score, or null when no real `dosafe.threat_intel` provenance
 * (`threat_source`) exists on the row (DOS/Rate#1099, #4817).
 */
function trustViewDosafeRisk(row: unknown): number | null {
  const safeRow = isPlainOrDelegatedRecord(row) ? row : null;
  if (!safeRow) return null;
  if (!hasDosafeProvenance(safeGetOwn(safeRow, 'threat_source'))) {
    return null;
  }
  return toOptionalRiskScore100(safeGetOwn(safeRow, 'dosafe_risk_score'));
}

/**
 * Resolves verified DOSafe `threat_intel` scores per merchant via
 * `rate.v_products_with_merchant_trust` (strictly filtering to rows with a
 * non-empty `threat_source`).
 *
 * Throws `RateDataUnavailableError` when the provenance query fails so a
 * transient DB error can never downgrade a flagged scam merchant to "no data"
 * and be cached for 1800-3600s (DOS/Rate#329, #4817).
 */
/**
 * Reads verified DOSafe scam risk scores from `v_products_with_merchant_trust`
 * strictly where `threat_source` is non-empty (DOS/Rate#4817).
 * Note: `v_products_with_merchant_trust` inner-joins `rate.products` with
 * `origin = 'crawl'`, so a merchant without crawled listings cannot match here
 * until a merchant-level provenance view/RPC is added via `DOS/DOS.Me`.
 */
async function fetchDosafeProvenanceByMerchantIds(
  merchantIds: readonly string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const uniqueIds = Array.from(
    new Set(
      merchantIds
        .map((id) => sanitizeRateEntityId(id))
        .filter((id): id is string => Boolean(id))
    )
  );
  if (uniqueIds.length === 0) return out;
  const supabase = getRateClient();
  if (uniqueIds.length === 1) {
    const rawRes: unknown = await supabase
      .from('v_products_with_merchant_trust')
      .select('id, merchant_id, threat_source, dosafe_risk_score')
      .eq('merchant_id', uniqueIds[0]!)
      .not('threat_source', 'is', null)
      .neq('threat_source', '')
      .order('dosafe_risk_score', { ascending: false })
      .order('id')
      .limit(20);
    const data = assertRateQueryOk(
      rawRes,
      'merchant dosafe provenance',
      'list',
      (err) => {
        log.error('merchant dosafe provenance lookup failed', {
          merchantId: uniqueIds[0],
          message: err.message,
        });
      }
    );
    for (const raw of denseArrayValues<unknown>(data)) {
      if (!isPlainOrDelegatedRecord(raw)) continue;
      const mId = sanitizeRateEntityId(safeGetOwn(raw, 'merchant_id'));
      if (!mId || !hasDosafeProvenance(safeGetOwn(raw, 'threat_source'))) {
        continue;
      }
      const score = toOptionalRiskScore100(
        safeGetOwn(raw, 'dosafe_risk_score')
      );
      if (score !== null) {
        const prev = out.get(mId);
        if (prev === undefined || score > prev) {
          out.set(mId, score);
        }
      }
    }
    return out;
  }
  for (let i = 0; i < uniqueIds.length; i += IN_FILTER_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + IN_FILTER_CHUNK_SIZE);
    const rows = await fetchAllRows(
      'v_products_with_merchant_trust_dosafe_provenance',
      (from, to) =>
        supabase
          .from('v_products_with_merchant_trust')
          .select('id, merchant_id, threat_source, dosafe_risk_score')
          .in('merchant_id', chunk)
          .not('threat_source', 'is', null)
          .neq('threat_source', '')
          .order('merchant_id')
          .order('dosafe_risk_score', { ascending: false })
          .order('id')
          .range(from, to),
      1000,
      true
    );
    for (const raw of rows) {
      if (!isPlainOrDelegatedRecord(raw)) continue;
      const mId = sanitizeRateEntityId(safeGetOwn(raw, 'merchant_id'));
      if (!mId) continue;
      if (!hasDosafeProvenance(safeGetOwn(raw, 'threat_source'))) continue;
      const score = toOptionalRiskScore100(
        safeGetOwn(raw, 'dosafe_risk_score')
      );
      if (score === null) continue;
      const prev = out.get(mId);
      if (prev === undefined || score > prev) {
        out.set(mId, score);
      }
    }
  }
  return out;
}

/** What the view lacks for its sellers, read from rate.merchants. */
interface TrustViewSellerExtras {
  /** Follower counts for trust-view sellers (baseline #685 & evidence #4818). */
  followerCounts: Map<string, number>;
  /**
   * Merchant metadata for sellers whose view `review_risk_breakdown` does not
   * already carry Rate's pricing risk (DOS/Rate#4817). Used strictly for
   * pricing risk and bait warnings - NEVER as DOSafe scam provenance.
   */
  metadataByMerchantId: Map<string, Record<string, unknown>>;
}

/**
 * Follower counts (for all sellers, #685 & #4818) and merchant metadata (for
 * Rate's separate pricing risk when absent from the view's breakdown, #4817).
 * Never promotes `merchants.metadata.dosafe_risk_score` to DOSafe scam risk.
 * Missing data leaves an entry out.
 */
async function sellerExtrasForTrustViewRows(
  rows: readonly RawTrustViewRow[]
): Promise<TrustViewSellerExtras> {
  const neededIds = new Set<string>();
  for (const row of rows) {
    if (!row.merchant_id) continue;
    neededIds.add(row.merchant_id);
  }
  const extras: TrustViewSellerExtras = {
    followerCounts: new Map(),
    metadataByMerchantId: new Map(),
  };
  const ids = Array.from(neededIds);
  if (ids.length === 0) return extras;
  const supabase = getRateClient();
  for (let i = 0; i < ids.length; i += IN_FILTER_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_FILTER_CHUNK_SIZE);
    let rawRes: unknown;
    try {
      rawRes = await supabase
        .from('merchants')
        .select('id, follower_count, metadata')
        .in('id', chunk);
    } catch (err) {
      log.error('merchant pricing metadata lookup threw', {
        count: chunk.length,
        message: err instanceof Error ? err.message : String(err),
      });
      throw new RateDataUnavailableError(
        'merchant pricing metadata',
        err instanceof Error ? err : { message: String(err) }
      );
    }
    const data = assertRateQueryOk(
      rawRes,
      'merchant pricing metadata',
      'list',
      (err) => {
        log.error('merchant pricing metadata lookup failed', {
          count: chunk.length,
          message: err.message,
        });
      }
    );
    for (const rawMerchant of denseArrayValues<unknown>(data)) {
      if (!isPlainOrDelegatedRecord(rawMerchant)) continue;
      const merchantId = safeGetOwn(rawMerchant, 'id');
      if (typeof merchantId !== 'string' || !merchantId) continue;
      extras.followerCounts.set(
        merchantId,
        toSafeNonNegativeVoteCount(
          safeGetOwn(rawMerchant, 'follower_count') as
            number | string | null | undefined,
          100_000_000
        )
      );
      const safeMeta = cloneSafePlainRecord(
        safeGetOwn(rawMerchant, 'metadata')
      );
      if (safeMeta) {
        extras.metadataByMerchantId.set(merchantId, safeMeta);
      }
    }
  }
  return extras;
}

/** The breakdown of a seller with no analysed review (DOS/Rate#1258). */
const NO_ANALYSED_REVIEWS_BREAKDOWN: Readonly<Record<string, number>> = {
  total_reviews: 0,
  authentic_count: 0,
  coin_spam_count: 0,
  seeding_fake_count: 0,
  sabotage_or_bombing_count: 0,
  suspicious_ratio_pct: 0,
};

export function mapTrustViewRowToMerchantOffer(
  row: RawTrustViewRow,
  followerCount?: number,
  merchantMetadata?: unknown
): MerchantOffer {
  const safeRow: Record<string, unknown> = isPlainOrDelegatedRecord(row)
    ? row
    : {};
  const rawReviewRiskScore = safeGetOwn(safeRow, 'review_risk_score');
  const rawReviewBreakdown = safeGetOwn(safeRow, 'review_risk_breakdown');
  const safeClonedBreakdown = cloneSafePlainRecord(rawReviewBreakdown);
  const safeMerchantMetadata = cloneSafePlainRecord(merchantMetadata);
  const rawPlatform = safeGetOwn(safeRow, 'platform');
  const rawCurrency = safeGetOwn(safeRow, 'currency');
  const rawPriceCurrent = safeGetOwn(safeRow, 'price_current');
  const rawPriceOriginal = safeGetOwn(safeRow, 'price_original');
  const rawMerchantId = safeGetOwn(safeRow, 'merchant_id');
  const rawMerchantName = safeGetOwn(safeRow, 'merchant_name');
  const rawMerchantOfficial = safeGetOwn(safeRow, 'merchant_is_official');
  const rawMerchantLocation = safeGetOwn(safeRow, 'merchant_location');
  const rawId = safeGetOwn(safeRow, 'id');
  const rawTitle = safeGetOwn(safeRow, 'title');
  const rawStock = safeGetOwn(safeRow, 'stock');
  const rawRatingStar = safeGetOwn(safeRow, 'rating_star');
  const rawRatingCount = safeGetOwn(safeRow, 'rating_count');
  const rawUrl = safeGetOwn(safeRow, 'url');

  // Strict DOSafe provenance gate (#4817): build combined risk strictly from
  // the threat_source-gated dosafe_risk_score plus review/stored combined scores.
  // Never read the view's threat_risk_score because SQL GREATEST(t.risk_score,
  // m.risk_score, m.review_risk_score) leaks stale merchants.risk_score even
  // when dosafe.threat_intel has verified risk_score = 0.
  const dosafeRisk = trustViewDosafeRisk(safeRow);
  const pricingRisk = extractMerchantPricingRisk(
    safeClonedBreakdown,
    safeMerchantMetadata
  );
  const persistedReviewRisk = toSafeRiskScore100(rawReviewRiskScore, 0);
  const isOfficial = isStrictOfferOfficialFlag(rawMerchantOfficial);
  const cleanMerchantId = sanitizeOfferString(rawMerchantId, 128);
  const hasSeller = cleanMerchantId !== '';
  const safeFollowerCount = safeFiniteNumber(followerCount) ?? undefined;
  // The view reads 0 for a seller the importer never scored; use the same
  // baseline as the merchant pages (#685).
  // RS#708: the column is the combined risk; the review-only part counts
  // only with analysed reviews (DOS/Rate#1268).
  const riskSplit = storedRiskSplit(
    safeClonedBreakdown,
    undefined,
    rawReviewRiskScore
  );
  const unscored = isUnscoredTrustViewRow(safeRow);
  const cleanPlatform = sanitizeOfferString(rawPlatform, 64).toLowerCase();
  const reviewRisk = riskSplit
    ? normalizeZero(riskSplit.reviewOnly ?? 0)
    : !unscored
      ? persistedReviewRisk
      : hasSeller
        ? baselineReviewRisk({
            isOfficial,
            platform: cleanPlatform,
            followerCount: safeFollowerCount,
          })
        : null;
  const offerCurrency = normalizePriceCurrency(
    typeof rawCurrency === 'string'
      ? sanitizeOfferString(rawCurrency, 16)
      : null
  );
  const priceCurrent = toSafeOfferPrice(rawPriceCurrent, offerCurrency);
  const cleanLocation = sanitizeOfferString(rawMerchantLocation, 200);
  // A baseline seller carries a breakdown counting no review, so every
  // surface reads its score as "not enough data" (DOS/Rate#1258).
  const safeBreakdown =
    unscored && hasSeller
      ? { ...NO_ANALYSED_REVIEWS_BREAKDOWN }
      : safeClonedBreakdown;
  const validUpdatedAt = toOptionalOfferIsoTimestamp(
    safeGetOwn(safeRow, 'updated_at')
  );
  return {
    id: sanitizeOfferString(rawId, 128),
    platform: cleanPlatform,
    title: sanitizeOfferString(rawTitle, 512),
    price_current: priceCurrent,
    price_original: normalizeOfferOriginalPrice(
      priceCurrent,
      rawPriceOriginal,
      offerCurrency
    ),
    currency: offerCurrency,
    stock: toSafeNonNegativeVoteCount(rawStock, 100_000_000),
    rating_star: toSafeStarRating5(rawRatingStar),
    rating_count: toSafeNonNegativeVoteCount(rawRatingCount, 100_000_000),
    url: sanitizeOfferUrl(rawUrl),
    ...(validUpdatedAt ? { updated_at: validUpdatedAt } : {}),
    merchant: {
      id: cleanMerchantId,
      name: sanitizeOfferString(rawMerchantName, 200) || 'Gian hàng',
      platform: cleanPlatform,
      is_official: isOfficial,
      rating_star: null,
      follower_count: toSafeNonNegativeVoteCount(
        safeFollowerCount,
        100_000_000
      ),
      location: cleanLocation || null,
      // No verified DOSafe score and no stored review/combined score: no risk
      // number, so no "trust 100%" either (DOS/Rate#1484, #4817).
      risk_score:
        dosafeRisk == null && !riskSplit && unscored
          ? null
          : riskSplit
            ? normalizeZero(Math.max(dosafeRisk ?? 0, riskSplit.combined))
            : normalizeZero(
                Math.max(
                  dosafeRisk ?? 0,
                  reviewRisk ?? baselineReviewRisk({ platform: cleanPlatform })
                )
              ),
      dosafe_risk_score: dosafeRisk,
      pricing_risk_score: pricingRisk?.score ?? null,
      pricing_risk: pricingRisk,
      review_risk_score: reviewRisk,
      review_risk_breakdown: safeBreakdown,
      ...(extractMerchantBaitSignal(safeClonedBreakdown, safeMerchantMetadata)
        .hasAnyBaitWarning
        ? { bait_price_warning: true }
        : {}),
    },
  };
}

export function mapOfferRowToMerchantOffer(item: RawOfferRow): MerchantOffer {
  const safeItem: Record<string, unknown> = isPlainOrDelegatedRecord(item)
    ? item
    : {};
  const rawMerchantsField = safeGetOwn(safeItem, 'merchants');
  const rawMerchant = safeIsArray(rawMerchantsField)
    ? safeFirstArrayElement(rawMerchantsField)
    : rawMerchantsField;
  const merchantObj = isPlainOrDelegatedRecord(rawMerchant)
    ? rawMerchant
    : undefined;
  const meta = merchantObj
    ? cloneSafePlainRecord(safeGetOwn(merchantObj, 'metadata'))
    : null;
  const rawItemPlatform = safeGetOwn(safeItem, 'platform');
  const cleanItemPlatform = sanitizeOfferString(
    rawItemPlatform,
    64
  ).toLowerCase();
  const rawMerchantPlatform = merchantObj
    ? safeGetOwn(merchantObj, 'platform')
    : undefined;
  const cleanMerchantPlatform =
    sanitizeOfferString(rawMerchantPlatform, 64).toLowerCase() ||
    cleanItemPlatform;

  const isOfficial = isStrictOfferOfficialFlag(
    merchantObj ? safeGetOwn(merchantObj, 'is_official') : undefined
  );
  // Strict DOSafe provenance gate (#4817): never fall back to
  // merchants.metadata.dosafe_risk_score or stale merchants.risk_score without
  // verified DOSafe threat_source provenance.
  const merchantHasDosafeProvenance = hasDosafeProvenance(
    merchantObj ? safeGetOwn(merchantObj, 'threat_source') : undefined
  );
  const dosafeRisk = merchantHasDosafeProvenance
    ? (toOptionalRiskScore100(
        merchantObj ? safeGetOwn(merchantObj, 'dosafe_risk_score') : undefined
      ) ??
      toOptionalRiskScore100(
        merchantObj ? safeGetOwn(merchantObj, 'risk_score') : undefined
      ))
    : null;

  const rawMerchantReviewRiskScore = merchantObj
    ? safeGetOwn(merchantObj, 'review_risk_score')
    : undefined;
  const rawMerchantBreakdown = merchantObj
    ? safeGetOwn(merchantObj, 'review_risk_breakdown')
    : undefined;
  const safeMerchantBreakdown = cloneSafePlainRecord(rawMerchantBreakdown);
  const pricingRisk = extractMerchantPricingRisk(safeMerchantBreakdown, meta);
  // Without a stored score (column, then metadata) the seller gets the merchant
  // pages' baseline (#685). A never-scored column (0 / {}) is not a score.
  const columnReviewRisk = toSafeRiskScore100(rawMerchantReviewRiskScore, 0);
  // RS#708: the column is the combined risk; the review-only part counts
  // only with analysed reviews (DOS/Rate#1268).
  const riskSplit = storedRiskSplit(
    safeMerchantBreakdown,
    meta,
    rawMerchantReviewRiskScore
  );
  const rawMetaReviewRisk = meta
    ? safeGetOwn(meta, 'review_risk_score')
    : undefined;
  const hasMetaReviewRisk =
    typeof rawMetaReviewRisk === 'number' && Number.isFinite(rawMetaReviewRisk);
  // An offer with no merchant row has no seller to give a baseline (#1099).
  const hasStoredScore =
    riskSplit != null ||
    (rawMerchantReviewRiskScore != null &&
      hasPersistedReviewRisk(columnReviewRisk, safeMerchantBreakdown)) ||
    hasMetaReviewRisk;
  const rawFollowerCount = merchantObj
    ? safeGetOwn(merchantObj, 'follower_count')
    : undefined;
  const reviewRisk = riskSplit
    ? normalizeZero(riskSplit.reviewOnly ?? 0)
    : rawMerchantReviewRiskScore != null &&
        hasPersistedReviewRisk(columnReviewRisk, safeMerchantBreakdown)
      ? columnReviewRisk
      : hasMetaReviewRisk
        ? toSafeRiskScore100(rawMetaReviewRisk, 0)
        : merchantObj
          ? baselineReviewRisk({
              isOfficial,
              platform: cleanMerchantPlatform,
              followerCount: safeFiniteNumber(rawFollowerCount) ?? 0,
            })
          : null;
  const rawMetaCombined = meta
    ? safeGetOwn(meta, 'combined_risk_score')
    : undefined;
  const hasMetaCombined =
    typeof rawMetaCombined === 'number' && Number.isFinite(rawMetaCombined);
  // The split's combined score when there is one; older metadata otherwise.
  const metaCombined = riskSplit
    ? normalizeZero(riskSplit.combined)
    : hasMetaCombined
      ? toSafeRiskScore100(rawMetaCombined, 0)
      : 0;
  // An unknown seller is never safer than the baseline in trust and sorting.
  const scoredRisk = normalizeZero(
    Math.max(
      dosafeRisk ?? 0,
      reviewRisk ?? baselineReviewRisk({ platform: cleanItemPlatform }),
      metaCombined
    )
  );
  // No verified DOSafe score and no stored review or combined score: no risk
  // number, so no "trust 100%" either (DOS/Rate#1484, #4817).
  const combinedRisk =
    dosafeRisk == null && !hasStoredScore && !hasMetaCombined
      ? null
      : scoredRisk;
  const topLevelBreakdown =
    safeMerchantBreakdown && hasSafeOwnKeys(safeMerchantBreakdown)
      ? safeMerchantBreakdown
      : null;
  const metaBreakdown = meta
    ? cloneSafePlainRecord(safeGetOwn(meta, 'review_risk_breakdown'))
    : null;
  // A baseline seller carries a breakdown counting no review (#1258).
  const breakdown =
    merchantObj && !hasStoredScore
      ? { ...NO_ANALYSED_REVIEWS_BREAKDOWN }
      : (topLevelBreakdown ??
        (metaBreakdown && hasSafeOwnKeys(metaBreakdown)
          ? metaBreakdown
          : meta &&
              (Object.hasOwn(meta, 'review_risk_score') ||
                Object.hasOwn(meta, 'seeding_spam_ratio_pct'))
            ? meta
            : null));
  const rawCurrency = safeGetOwn(safeItem, 'currency');
  const offerCurrency = normalizePriceCurrency(
    typeof rawCurrency === 'string'
      ? sanitizeOfferString(rawCurrency, 16)
      : null
  );
  const priceCurrent = toSafeOfferPrice(
    safeGetOwn(safeItem, 'price_current'),
    offerCurrency
  );
  const rawMerchantRating = safeFiniteNumber(
    merchantObj ? safeGetOwn(merchantObj, 'rating_star') : undefined
  );
  const cleanMerchantLocation = sanitizeOfferString(
    merchantObj ? safeGetOwn(merchantObj, 'location') : undefined,
    200
  );
  const validLastCrawledAt = toOptionalOfferIsoTimestamp(
    safeGetOwn(safeItem, 'last_crawled_at')
  );
  const validUpdatedAt = toOptionalOfferIsoTimestamp(
    safeGetOwn(safeItem, 'updated_at')
  );
  return {
    id: sanitizeOfferString(safeGetOwn(safeItem, 'id'), 128),
    platform: cleanItemPlatform,
    title: sanitizeOfferString(safeGetOwn(safeItem, 'title'), 512),
    price_current: priceCurrent,
    price_original: normalizeOfferOriginalPrice(
      priceCurrent,
      safeGetOwn(safeItem, 'price_original'),
      offerCurrency
    ),
    currency: offerCurrency,
    stock: toSafeNonNegativeVoteCount(
      safeGetOwn(safeItem, 'stock'),
      100_000_000
    ),
    rating_star: toSafeStarRating5(safeGetOwn(safeItem, 'rating_star')),
    rating_count: toSafeNonNegativeVoteCount(
      safeGetOwn(safeItem, 'rating_count'),
      100_000_000
    ),
    url: sanitizeOfferUrl(safeGetOwn(safeItem, 'url')),
    ...(validLastCrawledAt
      ? { observed_at: validLastCrawledAt, last_crawled_at: validLastCrawledAt }
      : {}),
    ...(validUpdatedAt ? { updated_at: validUpdatedAt } : {}),
    merchant: {
      id: sanitizeOfferString(
        merchantObj ? safeGetOwn(merchantObj, 'id') : undefined,
        128
      ),
      name:
        sanitizeOfferString(
          merchantObj ? safeGetOwn(merchantObj, 'name') : undefined,
          200
        ) || 'Gian hàng',
      platform: cleanMerchantPlatform,
      is_official: isOfficial,
      rating_star:
        rawMerchantRating !== null && rawMerchantRating > 0
          ? normalizeZero(Math.min(5, rawMerchantRating))
          : null,
      follower_count: toSafeNonNegativeVoteCount(rawFollowerCount, 100_000_000),
      location: cleanMerchantLocation || null,
      risk_score: combinedRisk,
      dosafe_risk_score: dosafeRisk,
      pricing_risk_score: pricingRisk?.score ?? null,
      pricing_risk: pricingRisk,
      review_risk_score: reviewRisk,
      review_risk_breakdown: breakdown,
      ...(extractMerchantBaitSignal(safeMerchantBreakdown, meta)
        .hasAnyBaitWarning
        ? { bait_price_warning: true }
        : {}),
    },
  };
}

/**
 * Columns mapTrustViewRowToMerchantOffer reads (RawTrustViewRow). Not '*': the
 * view also carries descriptions, images and metadata, and offer reads are
 * uncapped now that they page.
 */
const TRUST_VIEW_SELECT =
  'id, cluster_id, merchant_id, platform, title, price_current, price_original, currency, stock, rating_star, rating_count, url, updated_at, merchant_name, merchant_is_official, merchant_location, threat_risk_score, threat_source, dosafe_risk_score, review_risk_score, review_risk_breakdown';

/**
 * Fetch all merchant listing offers for a master product.
 * Queries `rate.v_products_with_merchant_trust` (granted to anon/authenticated)
 * and fails closed (`RateDataUnavailableError`) if the trust view is unavailable
 * so flagged DOSafe scam sellers can never silently downgrade to unscored/low risk
 * or enter Data Cache (DOS/Rate#4817).
 */
export async function getMasterProductOffers(
  masterId: string
): Promise<MerchantOffer[]> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return [];
  const supabase = getRateClient();
  // Paged: one request stops at PostgREST max-rows (1000), so a product with
  // more listings would silently lose offers. id breaks price ties.
  const viewRows = await fetchAllRows(
    'v_products_with_merchant_trust',
    (from, to) =>
      supabase
        .from('v_products_with_merchant_trust')
        .select(TRUST_VIEW_SELECT, { count: 'exact' })
        .eq('cluster_id', cleanMasterId)
        .order('price_current', { ascending: true })
        .order('id')
        .range(from, to)
  );
  const rows = viewRows as unknown as RawTrustViewRow[];
  const [extras, availability] = await Promise.all([
    sellerExtrasForTrustViewRows(rows),
    getListingAvailability([cleanMasterId]),
  ]);
  const mappedOffers = rows.map((row) =>
    withOfferAvailability(
      mapTrustViewRowToMerchantOffer(
        row,
        extras.followerCounts.get(row.merchant_id),
        extras.metadataByMerchantId.get(row.merchant_id)
      ),
      availability
    )
  );

  return attachCommunityBaitSummariesToOffers(mappedOffers);
}

async function attachCommunityBaitSummariesToOffers(
  offers: MerchantOffer[]
): Promise<MerchantOffer[]> {
  if (offers.length === 0) return offers;
  const communityBaitSummaries = await fetchMerchantBaitReportSummaries(
    offers.map((o) => o.merchant.id),
    { failClosed: true }
  );
  if (communityBaitSummaries.size === 0) {
    return offers;
  }
  return offers.map((offer) =>
    communityBaitSummaries.has(offer.merchant.id) &&
    offer.merchant.bait_price_warning !== true
      ? {
          ...offer,
          merchant: {
            ...offer.merchant,
            bait_price_warning: true,
          },
        }
      : offer
  );
}

const BAIT_SUMMARY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BAIT_SUMMARY_CHUNK_SIZE = 200;

/**
 * Fail-soft batch reader for 90-day community bait-price report summaries
 * (`rate.get_merchant_bait_report_summary`). Chunks merchant IDs in slices of
 * 200 so large batch reads (Deal Radar, Combo Cart) never silently drop
 * community bait flags past the first 200 merchants. Returns an empty map if
 * the RPC is not deployed in the target environment or fails transiently.
 */
const BAIT_SUMMARY_MISSING_RPC_CODES = new Set([
  '42883',
  'PGRST202',
  'PGRST205',
  '42P01',
  '42501',
  '404',
]);

function safeStringifyError(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === 'string') {
      return err.message;
    }
    return typeof err === 'string' ? err : String(err);
  } catch {
    return 'RPC failed';
  }
}

function isMissingBaitSummaryRpcError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  if (isRateDataUnavailableErrorLocal(error)) return false;
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const rawCode =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (rawCode.length > 0) {
    return BAIT_SUMMARY_MISSING_RPC_CODES.has(rawCode);
  }
  if (effective.status === 404) {
    return true;
  }
  const msgProp = tryReadOwnErrorProp(error, 'message');
  if (!msgProp.ok) return false;
  const message =
    typeof msgProp.value === 'string' ? msgProp.value.toLowerCase() : '';
  return (
    message.includes('could not find the function') ||
    message.includes('could not find the table') ||
    ((message.includes('function') ||
      message.includes('relation') ||
      message.includes('table')) &&
      message.includes('does not exist'))
  );
}

export async function fetchMerchantBaitReportSummaries(
  merchantIds: readonly string[],
  options?: { failClosed?: boolean }
): Promise<Map<string, CommunityBaitReportSummary>> {
  const result = new Map<string, CommunityBaitReportSummary>();
  if (!safeIsArray(merchantIds) || merchantIds.length === 0) return result;
  const failClosed = options?.failClosed === true;
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < merchantIds.length; i += 1) {
    const raw = merchantIds[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!BAIT_SUMMARY_UUID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return result;
  try {
    const supabase = getRateClient();
    for (let i = 0; i < uniqueIds.length; i += BAIT_SUMMARY_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + BAIT_SUMMARY_CHUNK_SIZE);
      const rawRpcRes: unknown = await supabase.rpc(
        'get_merchant_bait_report_summary' as never,
        { p_merchant_ids: chunk } as never
      );
      const parsed = parseRateQueryEnvelope(rawRpcRes);
      if (!parsed.ok) {
        if (failClosed) {
          throw new RateDataUnavailableError('merchant bait report summary', {
            message: parsed.reason,
          });
        }
        continue;
      }
      if (parsed.error || isErrorlessHttpFailureStatus(parsed.status)) {
        if (
          parsed.error &&
          isMissingBaitSummaryRpcError(parsed.error, parsed.rawStatus)
        ) {
          if (isPermissionDeniedErrorCode(parsed.error)) {
            log.warn(
              'merchant bait report summary RPC permission denied (42501)',
              { merchantCount: uniqueIds.length }
            );
          }
          break;
        }
        if (failClosed) {
          const codeProp = tryReadOwnErrorProp(parsed.error, 'code');
          const msgProp = tryReadOwnErrorProp(parsed.error, 'message');
          const errCode =
            codeProp.ok && typeof codeProp.value === 'string'
              ? codeProp.value.trim().toUpperCase()
              : '';
          throw new RateDataUnavailableError(
            'merchant bait report summary',
            msgProp.ok && typeof msgProp.value === 'string'
              ? {
                  message: msgProp.value,
                  ...(errCode ? { code: errCode } : {}),
                }
              : {
                  message: isErrorlessHttpFailureStatus(parsed.status)
                    ? `HTTP ${parsed.status}`
                    : 'RPC failed',
                  ...(errCode ? { code: errCode } : {}),
                }
          );
        }
        continue;
      }
      if (!safeIsArray(parsed.data)) {
        if (failClosed) {
          throw new RateDataUnavailableError('merchant bait report summary', {
            message: 'Unexpected non-array RPC response',
          });
        }
        continue;
      }
      for (let j = 0; j < parsed.data.length; j += 1) {
        const parsedRow = parseCommunityBaitSummaryRow(parsed.data[j]);
        if (parsedRow) {
          result.set(parsedRow.merchantId, parsedRow);
        }
      }
    }
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (failClosed) {
      throw new RateDataUnavailableError('merchant bait report summary', {
        message: safeStringifyError(err),
      });
    }
    // Fail-soft for non-cached callers so pages render before the migration reaches all envs.
  }
  return result;
}

export interface ProductSocialSummaryResult {
  readonly summary: ProductSocialSummary | null;
  readonly degraded: boolean;
}

const PRODUCT_SOCIAL_MISSING_SCHEMA_CODES = new Set([
  '42883',
  'PGRST202',
  'PGRST205',
  '42P01',
  '42501',
  '404',
]);

function tryReadOwnErrorProp(
  obj: unknown,
  key: string
): { ok: true; value: unknown } | { ok: false } {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj)) {
    return { ok: false };
  }
  try {
    return {
      ok: true,
      value: Object.hasOwn(obj, key)
        ? (obj as Record<string, unknown>)[key]
        : undefined,
    };
  } catch {
    return { ok: false };
  }
}

type ParsedHttpStatus =
  | { readonly ok: true; readonly status: number | null }
  | { readonly ok: false; readonly status: null };

function resolveHttpStatus(raw: unknown): ParsedHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (Number.isInteger(raw) && raw >= 100 && raw <= 599) {
      return { ok: true, status: raw };
    }
    return { ok: false, status: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed <= 599) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function isErrorlessHttpFailureStatus(status: number | null): status is number {
  // postgrest-js maps an empty-body HTTP 404 to { status: 204, error: null, data: null }.
  return status !== null && (status === 0 || status === 204 || status >= 400);
}

function isRateDataUnavailableErrorLocal(
  error: unknown
): error is RateDataUnavailableError {
  try {
    if (error instanceof RateDataUnavailableError) return true;
  } catch {
    return false;
  }
  const nameProp = tryReadOwnErrorProp(error, 'name');
  return nameProp.ok && nameProp.value === 'RateDataUnavailableError';
}

function resolveEffectiveErrorStatus(
  error: unknown,
  responseStatus?: unknown
):
  | { readonly ok: true; readonly status: number | null }
  | { readonly ok: false } {
  const statusProp = tryReadOwnErrorProp(error, 'status');
  if (!statusProp.ok) return { ok: false };
  const errParsed = resolveHttpStatus(statusProp.value);
  const resParsed = resolveHttpStatus(responseStatus);
  if (!errParsed.ok || !resParsed.ok) {
    return { ok: false };
  }
  if (errParsed.status === 0 || resParsed.status === 0) {
    return { ok: false };
  }
  if (errParsed.status !== null && errParsed.status >= 500) {
    return { ok: true, status: errParsed.status };
  }
  if (resParsed.status !== null && resParsed.status >= 500) {
    return { ok: true, status: resParsed.status };
  }
  return { ok: true, status: errParsed.status ?? resParsed.status };
}

type ParsedRateQueryEnvelope =
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true;
      readonly data: unknown;
      readonly error: unknown;
      readonly count: unknown;
      readonly status: number | null;
      readonly rawStatus: unknown;
    };

function parseRateQueryEnvelope(raw: unknown): ParsedRateQueryEnvelope {
  if (!isPlainOrDelegatedRecord(raw)) {
    return { ok: false, reason: 'Malformed query response envelope' };
  }
  const statusProp = tryReadOwnErrorProp(raw, 'status');
  const errorProp = tryReadOwnErrorProp(raw, 'error');
  const dataProp = tryReadOwnErrorProp(raw, 'data');
  const countProp = tryReadOwnErrorProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return { ok: false, reason: 'Unreadable query response envelope' };
  }
  let hasKnownField = false;
  try {
    hasKnownField =
      Object.hasOwn(raw, 'data') ||
      Object.hasOwn(raw, 'error') ||
      Object.hasOwn(raw, 'count');
  } catch {
    return { ok: false, reason: 'Unreadable query response envelope' };
  }
  if (!hasKnownField) {
    return { ok: false, reason: 'Empty query response envelope' };
  }
  const parsedStatus = resolveHttpStatus(statusProp.value);
  if (!parsedStatus.ok) {
    return { ok: false, reason: 'Invalid query response HTTP status' };
  }
  return {
    ok: true,
    data: dataProp.value,
    error: errorProp.value,
    count: countProp.value,
    status: parsedStatus.status,
    rawStatus: statusProp.value,
  };
}

function failRateQuery(
  what: string,
  cause: { message?: string } | null,
  onError?: (err: RateDataUnavailableError) => void
): never {
  const err = new RateDataUnavailableError(what, cause);
  onError?.(err);
  throw err;
}

function assertRateQueryOk(
  raw: unknown,
  what: string,
  mode: 'list',
  onError?: (err: RateDataUnavailableError) => void
): readonly unknown[];
function assertRateQueryOk(
  raw: unknown,
  what: string,
  mode: 'maybeSingle',
  onError?: (err: RateDataUnavailableError) => void
): Record<string, unknown> | null;
function assertRateQueryOk(
  raw: unknown,
  what: string,
  mode: 'listOrSingle',
  onError?: (err: RateDataUnavailableError) => void
): readonly unknown[];
function assertRateQueryOk(
  raw: unknown,
  what: string,
  mode: 'head',
  onError?: (err: RateDataUnavailableError) => void
): number | null;
function assertRateQueryOk(
  raw: unknown,
  what: string,
  mode: 'list' | 'maybeSingle' | 'listOrSingle' | 'head',
  onError?: (err: RateDataUnavailableError) => void
): readonly unknown[] | Record<string, unknown> | number | null {
  const parsed = parseRateQueryEnvelope(raw);
  if (!parsed.ok) {
    return failRateQuery(what, { message: parsed.reason }, onError);
  }
  if (parsed.error) {
    const cause =
      typeof parsed.error === 'string'
        ? { message: parsed.error }
        : (parsed.error as { message?: string } | null);
    return failRateQuery(what, cause, onError);
  }
  if (isErrorlessHttpFailureStatus(parsed.status)) {
    return failRateQuery(what, { message: `HTTP ${parsed.status}` }, onError);
  }
  if (mode === 'head') {
    if (parsed.count === null) {
      return null;
    }
    if (
      typeof parsed.count !== 'number' ||
      !Number.isFinite(parsed.count) ||
      parsed.count < 0
    ) {
      return failRateQuery(
        what,
        { message: 'Unexpected non-finite count query payload' },
        onError
      );
    }
    return parsed.count === 0 ? 0 : parsed.count;
  }
  if (mode === 'list') {
    if (!safeIsArray(parsed.data)) {
      return failRateQuery(
        what,
        { message: 'Unexpected non-array query payload' },
        onError
      );
    }
    return parsed.data;
  }
  if (mode === 'listOrSingle') {
    if (safeIsArray(parsed.data)) {
      return parsed.data;
    }
    if (parsed.data === null) {
      return [];
    }
    if (isPlainOrDelegatedRecord(parsed.data)) {
      return [parsed.data];
    }
    return failRateQuery(
      what,
      { message: 'Unexpected query payload' },
      onError
    );
  }
  if (parsed.data === null) {
    return null;
  }
  if (!isPlainOrDelegatedRecord(parsed.data)) {
    return failRateQuery(
      what,
      { message: 'Unexpected non-record single query payload' },
      onError
    );
  }
  return parsed.data;
}

function isPermissionDeniedErrorCode(error: unknown): boolean {
  const codeProp = tryReadOwnErrorProp(error, 'code');
  return (
    codeProp.ok &&
    typeof codeProp.value === 'string' &&
    codeProp.value.trim().toUpperCase() === '42501'
  );
}

export function isMissingProductSocialRpcError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  if (isRateDataUnavailableErrorLocal(error)) return false;
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const rawCode =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (rawCode.length > 0) {
    return PRODUCT_SOCIAL_MISSING_SCHEMA_CODES.has(rawCode);
  }
  if (effective.status === 404) return true;
  const msgProp = tryReadOwnErrorProp(error, 'message');
  if (!msgProp.ok) return false;
  const message =
    typeof msgProp.value === 'string' ? msgProp.value.toLowerCase() : '';
  return (
    message.includes('could not find the function') ||
    message.includes('could not find the table') ||
    ((message.includes('function') ||
      message.includes('relation') ||
      message.includes('table')) &&
      message.includes('does not exist'))
  );
}

/**
 * Status-bearing aggregate read for AI-scored social reviews
 * (`rate.get_product_social_summary`). Distinguishes genuine empty results,
 * unconfigured env, and pre-rollout missing RPC/table (`42883`/`PGRST202`/
 * `PGRST205`/`42P01`) from transient RPC/DB outages (`degraded: true`) so ISR
 * pages can reject revalidation instead of caching missing social cards.
 */
export async function fetchProductSocialSummaryResult(
  masterId: string
): Promise<ProductSocialSummaryResult> {
  if (typeof masterId !== 'string') {
    return { summary: null, degraded: false };
  }
  const trimmed = masterId.trim();
  if (!BAIT_SUMMARY_UUID_RE.test(trimmed)) {
    return { summary: null, degraded: false };
  }
  if (!isRateClientConfigured()) {
    return { summary: null, degraded: false };
  }
  try {
    const supabase = getRateClient();
    const rawRes: unknown = await supabase.rpc(
      'get_product_social_summary' as never,
      { p_master_ids: [trimmed] } as never
    );
    const parsed = parseRateQueryEnvelope(rawRes);
    if (!parsed.ok) {
      return { summary: null, degraded: true };
    }
    if (parsed.error) {
      if (isMissingProductSocialRpcError(parsed.error, parsed.rawStatus)) {
        if (isPermissionDeniedErrorCode(parsed.error)) {
          log.warn('product social summary RPC permission denied (42501)', {
            masterId: trimmed,
          });
        }
        return { summary: null, degraded: false };
      }
      return { summary: null, degraded: true };
    }
    if (
      isErrorlessHttpFailureStatus(parsed.status) ||
      !safeIsArray(parsed.data)
    ) {
      return { summary: null, degraded: true };
    }
    if (parsed.data.length === 0) {
      return { summary: null, degraded: false };
    }
    return {
      summary: parseProductSocialSummaryRow(parsed.data[0]),
      degraded: false,
    };
  } catch (err) {
    if (isMissingProductSocialRpcError(err)) {
      return { summary: null, degraded: false };
    }
    return { summary: null, degraded: true };
  }
}

/**
 * Fail-soft aggregate read for AI-scored social reviews (`rate.get_product_social_summary`).
 * Returns `null` if the RPC is not yet deployed or has no active social reviews for this master.
 */
export async function fetchProductSocialSummary(
  masterId: string
): Promise<ProductSocialSummary | null> {
  const { summary } = await fetchProductSocialSummaryResult(masterId);
  return summary;
}
interface ListingState {
  availability: OfferAvailability | null;
  observedAt: string | null;
}

/**
 * Availability and last crawl time of every listing under the given masters
 * (at most IN_FILTER_CHUNK_SIZE), by listing id. The trust view predates the
 * columns (DOS-Me 20261020230000), so they are read from rate.products. A
 * failed read throws like the offer reads it completes (DOS/Rate#1174).
 */
async function getListingAvailability(
  masterIds: readonly string[]
): Promise<Map<string, ListingState>> {
  const supabase = getRateClient();
  type StateRow = {
    id: unknown;
    availability: unknown;
    last_crawled_at: unknown;
  };
  const rows = await fetchAllRows<StateRow>(
    'listing availability',
    (from, to) =>
      supabase
        .from('products')
        .select('id, availability, last_crawled_at', { count: 'exact' })
        .in('cluster_id', [...masterIds])
        .order('id')
        .range(from, to) as unknown as PromiseLike<{
        data: StateRow[] | null;
        error: { message: string } | null;
        count: number | null;
      }>
  );
  const byId = new Map<string, ListingState>();
  for (const row of rows) {
    const availability = toOfferAvailability(row?.availability);
    const observedAt =
      typeof row?.last_crawled_at === 'string' &&
      Number.isFinite(Date.parse(row.last_crawled_at))
        ? row.last_crawled_at
        : null;
    if ((availability || observedAt) && typeof row?.id === 'string') {
      byId.set(row.id, { availability, observedAt });
    }
  }
  return byId;
}

function withOfferAvailability(
  offer: MerchantOffer,
  states: ReadonlyMap<string, ListingState>
): MerchantOffer {
  const state = states.get(offer.id);
  return {
    ...offer,
    availability: state?.availability ?? offer.availability ?? null,
    observed_at: state?.observedAt ?? offer.observed_at ?? null,
  };
}

/**
 * Batch-fetch merchant listing offers for multiple master products in chunked `.in('cluster_id', ...)` queries.
 * Eliminates N+1 query storms in Cross-Platform Deal Radar and multi-product aggregations.
 */
export async function getMasterProductOffersBatch(
  masterIds: readonly string[]
): Promise<Map<string, MerchantOffer[]>> {
  const denseIds = denseArrayValues<unknown>(masterIds);
  if (denseIds.length === 0) {
    return new Map();
  }
  const uniqueIds = Array.from(
    new Set(denseIds.map(sanitizeRateEntityId).filter(Boolean))
  );
  const offersByMaster = new Map<string, MerchantOffer[]>(
    uniqueIds.map((id) => [id, []])
  );
  if (uniqueIds.length === 0) {
    return offersByMaster;
  }

  const supabase = getRateClient();
  const chunkSize = IN_FILTER_CHUNK_SIZE;

  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const batchIds = uniqueIds.slice(i, i + chunkSize);

    // Paged per chunk: 150 masters can easily hold more than 1000 offers.
    // Fail closed if `v_products_with_merchant_trust` errors so DOSafe scam
    // provenance can never silently drop on transient outages (DOS/Rate#4817).
    const [viewData, availability] = await Promise.all([
      timeStep('offers-view', () =>
        fetchAllRows('v_products_with_merchant_trust', (from, to) =>
          supabase
            .from('v_products_with_merchant_trust')
            .select(TRUST_VIEW_SELECT)
            .in('cluster_id', batchIds)
            .order('price_current', { ascending: true })
            .order('id')
            .range(from, to)
        )
      ),
      timeStep('availability', () => getListingAvailability(batchIds)),
    ]);

    const rows = viewData as unknown as RawTrustViewRow[];
    const extras = await timeStep('seller-extras', () =>
      sellerExtrasForTrustViewRows(rows)
    );
    const mappedEntries: Array<{ cid: string; offer: MerchantOffer }> = [];
    const batchMerchantIds: string[] = [];
    for (const row of rows) {
      const cid = row.cluster_id ? String(row.cluster_id) : '';
      if (!cid) continue;
      const offer = withOfferAvailability(
        mapTrustViewRowToMerchantOffer(
          row,
          extras.followerCounts.get(row.merchant_id),
          extras.metadataByMerchantId.get(row.merchant_id)
        ),
        availability
      );
      mappedEntries.push({ cid, offer });
      if (offer.merchant.id) batchMerchantIds.push(offer.merchant.id);
    }

    // Merge 90-day community bait reports on mapped rows directly before pushing
    // into `offersByMaster` so we never scan caller-injected sparse arrays.
    const communityBaitSummaries = await fetchMerchantBaitReportSummaries(
      batchMerchantIds,
      {
        failClosed: true,
      }
    );
    for (const entry of mappedEntries) {
      const offer =
        communityBaitSummaries.has(entry.offer.merchant.id) &&
        entry.offer.merchant.bait_price_warning !== true
          ? {
              ...entry.offer,
              merchant: {
                ...entry.offer.merchant,
                bait_price_warning: true,
              },
            }
          : entry.offer;
      const list = offersByMaster.get(entry.cid) ?? [];
      list.push(offer);
      offersByMaster.set(entry.cid, list);
    }
  }

  return offersByMaster;
}

interface RawReviewFlagRow {
  verdict?: 'authentic' | 'suspicious' | 'fake' | 'unanalyzed' | null;
  fake_probability?: number | string | null;
  flag_category?: ReviewFlagCategory | null;
  include_in_rating?: boolean | null;
  reason?: string | null;
  signals?: Record<string, unknown> | null;
}

/**
 * A review row with its analyzer flag and the writer's pros and cons
 * (form v2), which axis C reads with the comment (DOS/Rate#1583).
 * `*` selects all `rate.reviews` columns including `images`.
 */
const REVIEW_SELECT =
  '*, review_flags(*), review_points(kind, criterion_key, body, method)';

/**
 * Lightweight projection for DB-wide rating-eligible star histogram counts
 * (DOS/Rate#4708): fetches only the fields needed to evaluate eligibility and
 * bucket `rating_star` without pulling comments, images, or review_points.
 */
const REVIEW_STAR_COUNT_SELECT =
  'id, rating_star, upvotes, downvotes, report_count, helpfulness_weight, reviewer_type, review_flags(verdict, flag_category, include_in_rating)';

type RawReviewStarCountRow = Pick<
  RawReviewRow,
  | 'id'
  | 'rating_star'
  | 'upvotes'
  | 'downvotes'
  | 'report_count'
  | 'helpfulness_weight'
  | 'reviewer_type'
  | 'review_flags'
>;

interface RawReviewPointRow {
  kind?: string | null;
  criterion_key?: string | null;
  body?: string | null;
  method?: string | null;
}

interface RawReviewRow {
  id: string;
  author_name?: string | null;
  rating_star?: number | string | null;
  rating_exact?: number | string | null;
  comment?: string | null;
  variation?: string | null;
  images?: unknown;
  created_at: string;
  platform_created_at?: string | null;
  edited_at?: string | null;
  seller_reply?: string | null;
  seller_reply_at?: string | null;
  origin?: string | null;
  reviewer_type?: string | null;
  upvotes?: number | string | null;
  downvotes?: number | string | null;
  report_count?: number | string | null;
  helpfulness_weight?: number | string | null;
  criteria_ratings?: Record<string, number> | null;
  criteria_version?: number | null;
  review_flags?: RawReviewFlagRow | RawReviewFlagRow[] | null;
  /** The form v2 verdict line; the analyzer's verdict is in review_flags. */
  verdict?: string | null;
  review_points?: RawReviewPointRow[] | null;
  /** The public quality tier (DOS/Rate#1547). */
  value_tier?: string | null;
}

/**
 * Ids of every listing clustered under a master product. Paged: a popular
 * model can have more than the 1000 rows one PostgREST response returns, and
 * a truncated list silently drops those listings' reviews and analyses.
 */
async function getListingIdsForMaster(
  masterId: string,
  label: string
): Promise<string[]> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return [];
  const supabase = getRateClient();
  const rows = await fetchAllRows<{ id: string }>(label, (from, to) =>
    supabase
      .from('products')
      .select('id', { count: 'exact' })
      .eq('cluster_id', cleanMasterId)
      .order('id')
      .range(from, to)
  );
  return rows.map((row) => row.id);
}

const ITEM_DIRECT_REVIEW_MISSING_SCHEMA_CODES: ReadonlySet<string> = new Set([
  '42883',
  '42P01',
  '42703',
  'PGRST200',
  'PGRST202',
  'PGRST204',
  'PGRST205',
]);

const ITEM_DIRECT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isItemDirectReviewMissingSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  if (isRateDataUnavailableErrorLocal(error)) return false;
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  return code.length > 0 && ITEM_DIRECT_REVIEW_MISSING_SCHEMA_CODES.has(code);
}

function sanitizeOptionalItemUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (
    !ITEM_DIRECT_UUID_REGEX.test(cleaned) ||
    /^0+$/.test(cleaned.replace(/-/g, ''))
  ) {
    return null;
  }
  return cleaned;
}

/**
 * Resolves the parent `rate.items.id` linked to a master product so item-direct
 * community reviews (`reviews.product_id IS NULL AND reviews.item_id = item.id`)
 * load cleanly for organizations and places without retail listings (`DOS/Rate#2082`).
 * Degrades cleanly to `null` when `master_products.item_id` is absent.
 */
async function getItemIdForMaster(
  masterId: string,
  label: string
): Promise<string | null> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return null;
  const rawRes: unknown = await untypedRate()
    .from('master_products')
    .select('item_id')
    .eq('id', cleanMasterId)
    .maybeSingle();
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError(label, { message: parsed.reason });
  }
  if (parsed.error) {
    if (isItemDirectReviewMissingSchemaError(parsed.error, parsed.rawStatus)) {
      return null;
    }
    throw new RateDataUnavailableError(
      label,
      parsed.error as { message?: string } | null
    );
  }
  if (isErrorlessHttpFailureStatus(parsed.status)) {
    throw new RateDataUnavailableError(label, {
      message: `HTTP ${parsed.status}`,
    });
  }
  const data = parsed.data;
  if (!data || typeof data !== 'object' || safeIsArray(data)) return null;
  const itemIdProp = tryReadOwnErrorProp(data, 'item_id');
  return itemIdProp.ok ? sanitizeOptionalItemUuid(itemIdProp.value) : null;
}

export function resolveIncludeInRating(
  rawInclude: unknown,
  flagCategory: ReviewFlagCategory,
  verdict: string | null
): boolean {
  if (typeof rawInclude === 'boolean') return rawInclude;
  if (typeof rawInclude === 'number') {
    return Number.isFinite(rawInclude) && rawInclude === 1;
  }
  if (typeof rawInclude === 'string') {
    const lower = sanitizeBoundedText(rawInclude, 16).toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return flagCategory === 'authentic' && verdict !== 'fake';
}

/**
 * Fetch reviews across listings grouped under a master product,
 * including JReviews vote metrics and AI transparency flags.
 */
/**
 * Whether a master product id names a published product. Reads that take an id
 * from a request (reviews by `masterProductId`) serve only what the slug path
 * would (DOS/Rate#1309).
 */
export async function isPublishedMasterProduct(
  masterId: string
): Promise<boolean> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return false;
  const supabase = getRateClient();
  const rawRes: unknown = await supabase
    .from('master_products')
    .select('id')
    .eq('id', cleanMasterId)
    .eq('status', 'published')
    .maybeSingle();
  const data = assertRateQueryOk(
    rawRes,
    'master product',
    'maybeSingle',
    (err) => {
      log.error('master product status lookup failed', {
        masterId: cleanMasterId,
        message: err.message,
      });
    }
  );
  return Boolean(data);
}

/**
 * The review category of a published master product: the slug of its
 * `category_id`, as rate.submit_community_review_v2 reads it, with no guess
 * from metadata or the name (DOS/Rate#1544). `published` is false when the
 * id names no published product; `category` is null when it has no
 * category row.
 */
export async function getPublishedMasterProductCategorySlug(
  masterId: string
): Promise<{ published: boolean; category: string | null }> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return { published: false, category: null };
  const supabase = getRateClient();
  const rawRes: unknown = await supabase
    .from('master_products')
    .select('id, category_id')
    .eq('id', cleanMasterId)
    .eq('status', 'published')
    .maybeSingle();
  const data = assertRateQueryOk(
    rawRes,
    'master product',
    'maybeSingle',
    (err) => {
      log.error('master product category lookup failed', {
        masterId: cleanMasterId,
        message: err.message,
      });
    }
  );
  if (!data) return { published: false, category: null };
  const categoryId = safeGetOwn(data, 'category_id') as
    string | null | undefined;
  const categorySlugById =
    typeof categoryId === 'string' && categoryId
      ? await getCategorySlugMap()
      : null;
  return {
    published: true,
    category:
      (typeof categoryId === 'string' &&
        categoryId &&
        safeMapGet(categorySlugById, categoryId)) ||
      null,
  };
}

export const REVIEWS_PAGE_DEFAULT_LIMIT = 50;
export const REVIEWS_PAGE_MAX_LIMIT = 200;
const HIDE_FAKE_MAX_BATCHES = 10;
/**
 * `hideFake` batch cap for the uncached keyset (cursor) pages the public API
 * serves, so a caller varying `?cursor=` cannot make each request run the full
 * ten-batch loop (DOS/Rate#1961).
 */
export const HIDE_FAKE_CURSOR_MAX_BATCHES = 3;

export interface GetMasterProductReviewsOptions {
  limit?: number;
  cursor?: ReviewKeysetCursor | null;
  hideFake?: boolean;
  star?: ReviewStarTier | null;
  /**
   * Total to report on a cursor page. When set, the exact-count query a cursor
   * page otherwise runs per listing chunk is skipped (DOS/Rate#1961); the
   * public API passes the cached first-page total.
   */
  totalCountHint?: number | null;
  /** Overrides the `hideFake` batch cap (default 10), clamped to 1..10. */
  maxHideFakeBatches?: number;
}

export interface MasterProductReviewsPage {
  reviews: ReviewItem[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}

function resolveRawReviewWeightAndFlag(r: RawReviewStarCountRow) {
  const rawVf = Array.isArray(r.review_flags)
    ? r.review_flags[0]
    : r.review_flags;
  const vf =
    rawVf && typeof rawVf === 'object' && !Array.isArray(rawVf) ? rawVf : null;
  const verdict = vf?.verdict ?? null;
  const flagCategory: ReviewFlagCategory =
    vf?.flag_category ||
    (verdict === 'fake'
      ? 'seeding_fake'
      : verdict === 'suspicious'
        ? 'low_value_coin_spam'
        : 'authentic');
  const includeInRating = resolveIncludeInRating(
    vf?.include_in_rating,
    flagCategory,
    verdict
  );
  const upvotes = Number(r.upvotes ?? 0);
  const downvotes = Number(r.downvotes ?? 0);
  const reports = Number(r.report_count ?? 0);
  const computedWeight =
    r.helpfulness_weight != null
      ? Number(r.helpfulness_weight)
      : computeJReviewsWeight({
          upvotes,
          downvotes,
          reports,
          flagCategory,
          verdict,
          includeInRating,
        });
  const effectiveWeight = includeInRating ? computedWeight : 0;
  return {
    vf,
    verdict,
    flagCategory,
    includeInRating,
    upvotes,
    downvotes,
    reports,
    effectiveWeight,
  };
}

/**
 * Mirrors `mapRawReviewRowToItem` rating eligibility so DB-wide star histogram
 * counts exclude fake/spam/zero-weight reviews (DOS/Rate#4708).
 */
function isRawReviewEligibleForRating(row: RawReviewStarCountRow): boolean {
  const { includeInRating, effectiveWeight } =
    resolveRawReviewWeightAndFlag(row);
  return (
    includeInRating && Number.isFinite(effectiveWeight) && effectiveWeight > 0
  );
}

function mapRawReviewRowToItem(r: RawReviewRow): ReviewItem {
  const {
    vf,
    verdict,
    flagCategory,
    includeInRating,
    upvotes,
    downvotes,
    reports,
    effectiveWeight,
  } = resolveRawReviewWeightAndFlag(r);

  const writerPoints = extractWriterReviewPoints(r.review_points);
  const rawExact = r.rating_exact != null ? Number(r.rating_exact) : Number.NaN;
  const sellerReply = sanitizeSellerReply(r.seller_reply);
  const sellerReplyAt = sellerReply
    ? sanitizeReviewTimestamp(r.seller_reply_at)
    : null;
  const editedAt = sanitizeReviewTimestamp(r.edited_at);
  const platformCreatedAt = sanitizeReviewTimestamp(r.platform_created_at);

  const item: ReviewItem = {
    id: r.id,
    author_name: r.author_name || 'Khách hàng',
    rating_star: Number(r.rating_star || 5),
    rating_exact:
      Number.isFinite(rawExact) && rawExact >= 1 && rawExact <= 5
        ? rawExact
        : null,
    comment: r.comment || '',
    variation: r.variation || null,
    created_at: r.created_at,
    ...(platformCreatedAt ? { platform_created_at: platformCreatedAt } : {}),
    edited_at: editedAt,
    seller_reply: sellerReply,
    seller_reply_at: sellerReplyAt,
    origin: r.origin === 'community' || r.origin === 'crawl' ? r.origin : null,
    reviewer_type: r.reviewer_type === 'expert' ? 'expert' : 'user',
    upvotes,
    downvotes,
    report_count: reports,
    helpfulness_weight: effectiveWeight,
    include_in_rating: includeInRating,
    criteria_ratings: r.criteria_ratings || {},
    criteria_version:
      typeof r.criteria_version === 'number' &&
      Number.isInteger(r.criteria_version)
        ? r.criteria_version
        : null,
    verdict,
    fake_probability:
      vf?.fake_probability != null ? Number(vf.fake_probability) : null,
    flag_category: flagCategory,
    reason: vf?.reason || null,
    signals: vf?.signals || null,
    images: sanitizeReviewImages(r.images),
    value_tier: parseReviewValueTier(r.value_tier),
    ...(typeof r.verdict === 'string' && r.verdict.trim()
      ? { writer_verdict: r.verdict.trim() }
      : {}),
    ...(writerPoints.pros.length > 0 ? { writer_pros: writerPoints.pros } : {}),
    ...(writerPoints.cons.length > 0 ? { writer_cons: writerPoints.cons } : {}),
    ...(Object.keys(writerPoints.criterionPoints).length > 0
      ? { writer_criterion_points: writerPoints.criterionPoints }
      : {}),
  };
  item.trust_assessment = evaluateReviewTrustAssessment(item, {
    verdict: r.verdict,
    points: r.review_points,
  });
  return item;
}

async function readReviewChunkBatch(
  supabase: RateSchemaClient,
  productIds: readonly string[],
  label: string,
  perChunkLimit: number,
  cursor: ReviewKeysetCursor | null,
  includeCount: boolean,
  star: ReviewStarTier | null = null,
  itemId: string | null = null
): Promise<{
  rows: RawReviewRow[];
  truncatedChunkLasts: RawReviewRow[];
  exactCount: number | null;
}> {
  const rows: RawReviewRow[] = [];
  const truncatedChunkLasts: RawReviewRow[] = [];
  let countSum = 0;
  let allChunksHaveCount = includeCount;

  for (let i = 0; i < productIds.length; i += IN_FILTER_CHUNK_SIZE) {
    const chunk = productIds.slice(i, i + IN_FILTER_CHUNK_SIZE);
    let query = (
      includeCount
        ? supabase.from('reviews').select(REVIEW_SELECT, { count: 'exact' })
        : supabase.from('reviews').select(REVIEW_SELECT)
    )
      .in('product_id', chunk)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(perChunkLimit);
    if (star !== null) {
      query = query.eq('rating_star', star);
    }
    if (cursor) {
      const quotedCreatedAt = quotePostgrestFilterLiteral(cursor.createdAt);
      query = query.or(
        `created_at.lt.${quotedCreatedAt},and(created_at.eq.${quotedCreatedAt},id.lt.${cursor.id})`
      );
    }
    const chunkRes: unknown = await query;
    const chunkParsed = parseRateQueryEnvelope(chunkRes);
    if (!chunkParsed.ok) {
      throw new RateDataUnavailableError(label, {
        message: chunkParsed.reason,
      });
    }
    if (chunkParsed.error) {
      throw new RateDataUnavailableError(
        label,
        chunkParsed.error as { message?: string } | null
      );
    }
    if (
      isErrorlessHttpFailureStatus(chunkParsed.status) ||
      !safeIsArray(chunkParsed.data)
    ) {
      throw new RateDataUnavailableError(label, {
        message: isErrorlessHttpFailureStatus(chunkParsed.status)
          ? `HTTP ${chunkParsed.status}`
          : 'Unexpected non-array reviews payload',
      });
    }
    const chunkRows = chunkParsed.data as unknown as RawReviewRow[];
    rows.push(...chunkRows);
    if (chunkRows.length >= perChunkLimit) {
      const last = chunkRows[chunkRows.length - 1];
      if (last) truncatedChunkLasts.push(last);
    }
    if (
      includeCount &&
      typeof chunkParsed.count === 'number' &&
      Number.isFinite(chunkParsed.count)
    ) {
      countSum += chunkParsed.count;
    } else {
      allChunksHaveCount = false;
    }
  }

  // Item-direct community reviews (`product_id IS NULL, item_id = item.id`),
  // degrading cleanly when `reviews.item_id` has not been migrated yet (#2082).
  if (itemId) {
    let itemQuery = (
      includeCount
        ? supabase.from('reviews').select(REVIEW_SELECT, { count: 'exact' })
        : supabase.from('reviews').select(REVIEW_SELECT)
    )
      .is('product_id', null)
      .filter('item_id', 'eq', itemId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(perChunkLimit);
    if (star !== null) {
      itemQuery = itemQuery.eq('rating_star', star);
    }
    if (cursor) {
      const quotedCreatedAt = quotePostgrestFilterLiteral(cursor.createdAt);
      itemQuery = itemQuery.or(
        `created_at.lt.${quotedCreatedAt},and(created_at.eq.${quotedCreatedAt},id.lt.${cursor.id})`
      );
    }
    const itemRes: unknown = await itemQuery;
    const itemParsed = parseRateQueryEnvelope(itemRes);
    if (!itemParsed.ok) {
      throw new RateDataUnavailableError(label, { message: itemParsed.reason });
    }
    if (itemParsed.error) {
      if (
        !isItemDirectReviewMissingSchemaError(
          itemParsed.error,
          itemParsed.rawStatus
        )
      ) {
        throw new RateDataUnavailableError(
          label,
          itemParsed.error as { message?: string } | null
        );
      }
    } else if (
      isErrorlessHttpFailureStatus(itemParsed.status) ||
      !safeIsArray(itemParsed.data)
    ) {
      throw new RateDataUnavailableError(label, {
        message: isErrorlessHttpFailureStatus(itemParsed.status)
          ? `HTTP ${itemParsed.status}`
          : 'Unexpected non-array item reviews payload',
      });
    } else {
      const itemRows = itemParsed.data as unknown as RawReviewRow[];
      rows.push(...itemRows);
      if (itemRows.length >= perChunkLimit) {
        const last = itemRows[itemRows.length - 1];
        if (last) truncatedChunkLasts.push(last);
      }
      if (includeCount) {
        if (
          typeof itemParsed.count === 'number' &&
          Number.isFinite(itemParsed.count)
        ) {
          countSum += itemParsed.count;
        } else {
          allChunksHaveCount = false;
        }
      }
    }
  }

  return {
    rows,
    truncatedChunkLasts,
    exactCount: allChunksHaveCount ? countSum : null,
  };
}

async function countMasterProductReviews(
  supabase: RateSchemaClient,
  productIds: readonly string[],
  label: string,
  star: ReviewStarTier | null = null,
  itemId: string | null = null
): Promise<number | null> {
  let countSum = 0;
  for (let i = 0; i < productIds.length; i += IN_FILTER_CHUNK_SIZE) {
    const chunk = productIds.slice(i, i + IN_FILTER_CHUNK_SIZE);
    let query = supabase
      .from('reviews')
      .select('id', { count: 'exact', head: true })
      .in('product_id', chunk);
    if (star !== null) {
      query = query.eq('rating_star', star);
    }
    const countRes: unknown = await query;
    const countParsed = parseRateQueryEnvelope(countRes);
    if (!countParsed.ok) {
      throw new RateDataUnavailableError(label, {
        message: countParsed.reason,
      });
    }
    if (countParsed.error) {
      throw new RateDataUnavailableError(
        label,
        countParsed.error as { message?: string } | null
      );
    }
    if (isErrorlessHttpFailureStatus(countParsed.status)) {
      throw new RateDataUnavailableError(label, {
        message: `HTTP ${countParsed.status}`,
      });
    }
    if (
      typeof countParsed.count !== 'number' ||
      !Number.isFinite(countParsed.count)
    ) {
      return null;
    }
    countSum += countParsed.count;
  }
  if (itemId) {
    let itemQuery = supabase
      .from('reviews')
      .select('id', { count: 'exact', head: true })
      .is('product_id', null)
      .filter('item_id', 'eq', itemId);
    if (star !== null) {
      itemQuery = itemQuery.eq('rating_star', star);
    }
    const itemCountRes: unknown = await itemQuery;
    const itemCountParsed = parseRateQueryEnvelope(itemCountRes);
    if (!itemCountParsed.ok) {
      throw new RateDataUnavailableError(label, {
        message: itemCountParsed.reason,
      });
    }
    if (itemCountParsed.error) {
      if (
        !isItemDirectReviewMissingSchemaError(
          itemCountParsed.error,
          itemCountParsed.rawStatus
        )
      ) {
        throw new RateDataUnavailableError(
          label,
          itemCountParsed.error as { message?: string } | null
        );
      }
    } else if (isErrorlessHttpFailureStatus(itemCountParsed.status)) {
      throw new RateDataUnavailableError(label, {
        message: `HTTP ${itemCountParsed.status}`,
      });
    } else if (
      typeof itemCountParsed.count === 'number' &&
      Number.isFinite(itemCountParsed.count)
    ) {
      countSum += itemCountParsed.count;
    } else {
      return null;
    }
  }
  return countSum;
}

/**
 * Fetches exact DB-wide rating-eligible review counts per star tier (1..5) and
 * total across all listings clustered under a master product plus item-direct
 * community reviews (DOS/Rate#4708). Excluded fake/spam and zero-weight reviews
 * are omitted so the histogram and headline count match the buyer rating set.
 */
export async function getMasterProductReviewStarCounts(
  masterId: string
): Promise<ReviewStarCounts> {
  const [productIds, itemId] = await Promise.all([
    getListingIdsForMaster(masterId, `listings for master ${masterId}`),
    getItemIdForMaster(masterId, `item id for master ${masterId}`),
  ]);
  const out: ReviewStarCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, total: 0 };
  if (productIds.length === 0 && !itemId) {
    return out;
  }
  const supabase = getRateClient();
  const label = `review star counts for master ${masterId}`;
  const [listingRows, itemRows] = await Promise.all([
    productIds.length > 0
      ? fetchAllRowsInChunks(label, productIds, (chunk, from, to) =>
          supabase
            .from('reviews')
            .select(REVIEW_STAR_COUNT_SELECT, { count: 'exact' })
            .in('product_id', chunk)
            .order('id', { ascending: true })
            .range(from, to)
        )
      : Promise.resolve([]),
    itemId
      ? fetchAllRows(label, async (from, to) => {
          const rawRes: unknown = await supabase
            .from('reviews')
            .select(REVIEW_STAR_COUNT_SELECT, { count: 'exact' })
            .is('product_id', null)
            .filter('item_id', 'eq', itemId)
            .order('id', { ascending: true })
            .range(from, to);
          const parsed = parseRateQueryEnvelope(rawRes);
          if (!parsed.ok) {
            throw new RateDataUnavailableError(label, {
              message: parsed.reason,
            });
          }
          if (parsed.error) {
            if (
              isItemDirectReviewMissingSchemaError(
                parsed.error,
                parsed.rawStatus
              )
            ) {
              return { data: [], error: null, count: 0 };
            }
            const cause = safeItemModelErrorCause(parsed.error);
            const effective = resolveEffectiveErrorStatus(
              parsed.error,
              parsed.rawStatus
            );
            if (
              effective.ok &&
              (effective.status === null || effective.status < 500) &&
              !isRateDataUnavailableErrorLocal(parsed.error) &&
              cause.code === 'PGRST103'
            ) {
              return {
                data: null,
                error: {
                  code: 'PGRST103',
                  message: cause.message ?? 'Requested range not satisfiable',
                },
                ...(effective.status !== null
                  ? { status: effective.status }
                  : {}),
                count: null,
              };
            }
            throw new RateDataUnavailableError(
              label,
              parsed.error as { message?: string } | null
            );
          }
          if (
            isErrorlessHttpFailureStatus(parsed.status) ||
            !safeIsArray(parsed.data)
          ) {
            throw new RateDataUnavailableError(label, {
              message: isErrorlessHttpFailureStatus(parsed.status)
                ? `HTTP ${parsed.status}`
                : 'Unexpected non-array review star counts payload',
            });
          }
          return rawRes as {
            data: RawReviewStarCountRow[] | null;
            error: { message: string; code?: string } | null;
            count?: number | null;
          };
        })
      : Promise.resolve([]),
  ]);
  const allRows = [
    ...(listingRows as unknown as RawReviewStarCountRow[]),
    ...(itemRows as unknown as RawReviewStarCountRow[]),
  ];
  const seen = new Set<string>();
  for (const row of allRows) {
    if (!row || typeof row.id !== 'string' || !row.id) continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (!isRawReviewEligibleForRating(row)) continue;
    const star = Math.round(Number(row.rating_star));
    if (star >= 1 && star <= 5) {
      out[star as ReviewStarTier] += 1;
      out.total += 1;
    }
  }
  return out;
}

function isVisibleWhenHideFake(item: ReviewItem): boolean {
  return (
    item.verdict !== 'fake' &&
    item.flag_category === 'authentic' &&
    !isFilteredOutReview(item)
  );
}

/**
 * Fetches one keyset-ordered page (`created_at DESC, id DESC`) of reviews across
 * all listings grouped under a master product, with optional `hideFake` and `star` filters.
 */
export async function getMasterProductReviewsPage(
  masterId: string,
  options?: GetMasterProductReviewsOptions
): Promise<MasterProductReviewsPage> {
  const safeOptions = isPlainOrDelegatedRecord(options) ? options : undefined;
  const rawLimit = safeOptions
    ? safeFiniteNumber(safeGetOwn(safeOptions, 'limit'))
    : null;
  const limit =
    rawLimit !== null
      ? Math.max(1, Math.min(REVIEWS_PAGE_MAX_LIMIT, Math.floor(rawLimit)))
      : REVIEWS_PAGE_DEFAULT_LIMIT;
  const rawCursor = safeOptions ? safeGetOwn(safeOptions, 'cursor') : null;
  const initialCursor = isPlainOrDelegatedRecord(rawCursor)
    ? (rawCursor as unknown as ReviewKeysetCursor)
    : null;
  const hideFake = Boolean(
    safeOptions ? safeGetOwn(safeOptions, 'hideFake') : false
  );
  const rawStar = safeOptions ? safeGetOwn(safeOptions, 'star') : null;
  const star: ReviewStarTier | null =
    rawStar === 1 ||
    rawStar === 2 ||
    rawStar === 3 ||
    rawStar === 4 ||
    rawStar === 5
      ? rawStar
      : null;
  const rawMaxBatches = safeOptions
    ? safeFiniteNumber(safeGetOwn(safeOptions, 'maxHideFakeBatches'))
    : null;
  const maxHideFakeBatches =
    rawMaxBatches !== null
      ? Math.max(1, Math.min(HIDE_FAKE_MAX_BATCHES, Math.floor(rawMaxBatches)))
      : HIDE_FAKE_MAX_BATCHES;
  const rawTotalHint = safeOptions
    ? safeFiniteNumber(safeGetOwn(safeOptions, 'totalCountHint'))
    : null;
  const totalCountHint =
    rawTotalHint !== null && rawTotalHint >= 0
      ? Math.floor(rawTotalHint)
      : null;

  const [productIds, itemId] = await Promise.all([
    getListingIdsForMaster(masterId, `listings for master ${masterId}`),
    getItemIdForMaster(masterId, `item id for master ${masterId}`),
  ]);
  if (productIds.length === 0 && !itemId) {
    return { reviews: [], nextCursor: null, hasMore: false, totalCount: 0 };
  }
  const supabase = getRateClient();
  const label = `reviews for master ${masterId}`;

  if (!hideFake) {
    const { rows, exactCount } = await readReviewChunkBatch(
      supabase,
      productIds,
      label,
      limit + 1,
      initialCursor,
      !initialCursor,
      star,
      itemId
    );
    const seen = new Set<string>();
    const filtered: RawReviewRow[] = [];
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id) continue;
      if (seen.has(row.id)) continue;
      if (!isAfterReviewCursor(row, initialCursor)) continue;
      seen.add(row.id);
      filtered.push(row);
    }
    filtered.sort(compareReviewOrderDesc);
    const hasMoreRows = filtered.length > limit;
    const reviews = filtered.slice(0, limit).map(mapRawReviewRowToItem);
    const nextCursor =
      hasMoreRows && reviews.length > 0
        ? encodeReviewCursor(reviews[reviews.length - 1])
        : null;
    const totalCount = initialCursor
      ? (totalCountHint ??
        (await countMasterProductReviews(
          supabase,
          productIds,
          label,
          star,
          itemId
        )) ??
        reviews.length)
      : (exactCount ?? filtered.length);

    return {
      reviews,
      nextCursor,
      hasMore: nextCursor !== null,
      totalCount,
    };
  }

  const batchLimit = Math.min(
    REVIEWS_PAGE_MAX_LIMIT,
    Math.max(limit + 1, REVIEWS_PAGE_DEFAULT_LIMIT)
  );
  let batchCursor = initialCursor;
  const kept: ReviewItem[] = [];
  const seenIds = new Set<string>();
  let firstBatchExactCount: number | null = null;
  let firstBatchRawCount = 0;
  let lastFrontierRow: RawReviewRow | null = null;
  let moreDbRows = false;
  let batchesRun = 0;

  while (batchesRun < maxHideFakeBatches) {
    const { rows, truncatedChunkLasts, exactCount } =
      await readReviewChunkBatch(
        supabase,
        productIds,
        label,
        batchLimit,
        batchCursor,
        batchesRun === 0 && !initialCursor,
        star,
        itemId
      );
    const batchRows: RawReviewRow[] = [];
    const batchRowIds = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id) continue;
      if (seenIds.has(row.id) || batchRowIds.has(row.id)) continue;
      if (!isAfterReviewCursor(row, batchCursor)) continue;
      batchRowIds.add(row.id);
      batchRows.push(row);
    }
    batchRows.sort(compareReviewOrderDesc);
    if (batchesRun === 0 && !initialCursor) {
      firstBatchExactCount = exactCount;
      firstBatchRawCount = batchRows.length;
    }
    batchesRun += 1;

    // A multi-chunk read is globally complete only down to the newest boundary
    // among truncated chunks; rows past that boundary stay unseen for the next batch.
    const validTruncated = truncatedChunkLasts
      .filter((r) => isAfterReviewCursor(r, batchCursor))
      .sort(compareReviewOrderDesc);
    const frontierRow =
      validTruncated.length > 0 ? (validTruncated[0] ?? null) : null;
    const completeRows = frontierRow
      ? batchRows.filter((r) => compareReviewOrderDesc(r, frontierRow) <= 0)
      : batchRows;

    for (const rawRow of completeRows) {
      seenIds.add(rawRow.id);
      const mapped = mapRawReviewRowToItem(rawRow);
      if (isVisibleWhenHideFake(mapped)) {
        kept.push(mapped);
        if (kept.length > limit) break;
      }
    }

    lastFrontierRow =
      frontierRow ?? batchRows[batchRows.length - 1] ?? lastFrontierRow;
    moreDbRows = frontierRow !== null && completeRows.length > 0;
    if (kept.length > limit || !moreDbRows) break;

    const nextBatchCursor = parseReviewCursor(encodeReviewCursor(frontierRow));
    if (!nextBatchCursor) break;
    batchCursor = nextBatchCursor;
  }

  const hasExtraKept = kept.length > limit;
  const reviews = kept.slice(0, limit);
  const nextCursor = hasExtraKept
    ? reviews.length > 0
      ? encodeReviewCursor(reviews[reviews.length - 1])
      : null
    : batchesRun >= maxHideFakeBatches && moreDbRows && lastFrontierRow
      ? encodeReviewCursor(lastFrontierRow)
      : null;
  const totalCount = initialCursor
    ? (totalCountHint ??
      (await countMasterProductReviews(
        supabase,
        productIds,
        label,
        star,
        itemId
      )) ??
      reviews.length)
    : (firstBatchExactCount ?? firstBatchRawCount);

  return {
    reviews,
    nextCursor,
    hasMore: nextCursor !== null,
    totalCount,
  };
}

export async function getMasterProductReviews(
  masterId: string
): Promise<ReviewItem[]> {
  const page = await getMasterProductReviewsPage(masterId, {
    limit: REVIEWS_PAGE_DEFAULT_LIMIT,
  });
  return page.reviews;
}

interface RawReviewAnalysisRow {
  total_reviews_analyzed?: number | string | null;
  authenticity_score?: number | string | null;
  sentiment_positive_ratio?: number | string | null;
  ai_summary?: string | null;
  pros?: unknown;
  cons?: unknown;
}

/**
 * Fetch aggregated AI Review Analysis (Pros, Cons, AI Summary, Authenticity %)
 * across listings belonging to a master product.
 */
export async function getMasterProductReviewSummary(
  masterId: string,
  reviewsFallback: ReviewItem[] = []
): Promise<ReviewAnalysisSummary> {
  // Unanalyzed community reviews are neither authentic nor suspicious yet, so
  // they stay out of every percentage.
  const safeFallback = denseArrayValues<unknown>(reviewsFallback).filter(
    (r): r is ReviewItem => isPlainOrDelegatedRecord(r)
  );
  const analyzedReviews = safeFallback.filter((r) => !isPendingReview(r));
  const totalFromReviews = analyzedReviews.length;
  const authenticFromReviews = analyzedReviews.filter(
    (r) => r.include_in_rating
  ).length;
  const fakeFromReviews = analyzedReviews.filter(
    (r) =>
      r.flag_category === 'seeding_fake' ||
      r.flag_category === 'competitor_sabotage' ||
      r.flag_category === 'review_bombing' ||
      r.verdict === 'fake'
  ).length;
  const suspiciousFromReviews = Math.max(
    0,
    totalFromReviews - authenticFromReviews - fakeFromReviews
  );

  const fallbackAuthenticPct =
    totalFromReviews > 0
      ? Math.round((authenticFromReviews / totalFromReviews) * 1000) / 10
      : 100;
  const fallbackSuspiciousPct =
    totalFromReviews > 0
      ? Math.round((suspiciousFromReviews / totalFromReviews) * 1000) / 10
      : 0;
  const fallbackFakePct =
    totalFromReviews > 0
      ? Math.round((fakeFromReviews / totalFromReviews) * 1000) / 10
      : 0;

  const productIds = await getListingIdsForMaster(
    masterId,
    `review summary listings for master ${masterId}`
  );
  if (productIds.length > 0) {
    const uniqueProductIds = Array.from(new Set(productIds));
    const supabase = getRateClient();
    const analysisRows = await fetchAllRowsInChunks(
      `review analysis for master ${masterId}`,
      uniqueProductIds,
      (chunk, from, to) =>
        supabase
          .from('review_analysis')
          .select('*', { count: 'exact' })
          .in('product_id', chunk)
          .order('analyzed_at', { ascending: false })
          .order('product_id', { ascending: true })
          .range(from, to),
      {
        chunkSize: REVIEW_ANALYSIS_IN_CHUNK_SIZE,
        stopOnShortPage: true,
      }
    );

    const analyses = (
      analysisRows as unknown as Array<
        RawReviewAnalysisRow & {
          analyzed_at?: string | null;
          product_id?: string | null;
        }
      >
    ).sort((a, b) => {
      const timeDiff =
        (Date.parse(b.analyzed_at ?? '') || 0) -
        (Date.parse(a.analyzed_at ?? '') || 0);
      if (timeDiff !== 0) return timeDiff;
      const aPid = typeof a.product_id === 'string' ? a.product_id : '';
      const bPid = typeof b.product_id === 'string' ? b.product_id : '';
      return aPid < bPid ? -1 : aPid > bPid ? 1 : 0;
    });

    if (analyses.length > 0) {
      const typedAnalyses = analyses as unknown as RawReviewAnalysisRow[];
      const prosSet = new Set<string>();
      const consSet = new Set<string>();
      let totalAnalyzed = 0;
      let weightedAuthenticity = 0;
      let latestSummary: string | null = null;
      let summaryTaken = false;

      for (const row of typedAnalyses) {
        const count = Number(row.total_reviews_analyzed || 0);
        totalAnalyzed += count;
        weightedAuthenticity +=
          Number(row.authenticity_score ?? fallbackAuthenticPct) *
          Math.max(1, count);
        if (!summaryTaken && typeof row.ai_summary === 'string') {
          const rawSummary = row.ai_summary;
          if (!isBoilerplateReviewSummary(rawSummary)) {
            // Says it covers one listing, old rows too (DOS/Rate#1225). Skip
            // count-only heuristic templates so an older listing's genuine LLM
            // summary is still picked (DOS/Rate#3866). Once a genuine LLM
            // summary is seen, keep #1244 semantics: a hidden one does not fall
            // back to an older batch.
            summaryTaken = true;
            latestSummary = listingReviewSummary(rawSummary);
          }
        }
        if (Array.isArray(row.pros)) {
          for (const p of row.pros) {
            if (typeof p === 'string') {
              const trimmed = p.trim();
              if (trimmed && !isGenericFallbackPro(trimmed)) {
                prosSet.add(trimmed);
              }
            }
          }
        }
        if (Array.isArray(row.cons)) {
          for (const c of row.cons) {
            if (typeof c === 'string' && c.trim()) consSet.add(c.trim());
          }
        }
      }

      const denom = typedAnalyses.reduce(
        (acc, r) => acc + Math.max(1, Number(r.total_reviews_analyzed || 0)),
        0
      );
      const avgAuthScore =
        denom > 0
          ? Math.round((weightedAuthenticity / denom) * 10) / 10
          : fallbackAuthenticPct;

      return {
        total_analyzed: totalAnalyzed || totalFromReviews,
        authentic_pct:
          totalFromReviews > 0 ? fallbackAuthenticPct : avgAuthScore,
        suspicious_pct: totalFromReviews > 0 ? fallbackSuspiciousPct : 0,
        fake_pct:
          totalFromReviews > 0
            ? fallbackFakePct
            : Math.max(0, Math.round((100 - avgAuthScore) * 10) / 10),
        pros: Array.from(prosSet).slice(0, 6),
        cons: Array.from(consSet).slice(0, 6),
        ai_summary: latestSummary,
      };
    }
  }

  return {
    total_analyzed: totalFromReviews,
    authentic_pct: fallbackAuthenticPct,
    suspicious_pct: fallbackSuspiciousPct,
    fake_pct: fallbackFakePct,
    pros: [],
    cons: [],
    ai_summary: null,
  };
}

/**
 * Fetch comparison data for multiple master products while preserving the requested slug order.
 */
export async function compareMasterProducts(
  slugs: string[]
): Promise<MasterProduct[]> {
  const denseSlugs = denseArrayValues<unknown>(slugs);
  if (denseSlugs.length === 0) return [];
  const uniqueSlugs = Array.from(
    new Set(
      denseSlugs
        .map((s) => sanitizeBoundedText(s, 128))
        .filter(
          (s) =>
            PRODUCT_SLUG_REGEX.test(s) &&
            !s.includes('..') &&
            !SENTINEL_RATE_API_TOKENS.has(s.toLowerCase()) &&
            !UNSAFE_KEYS.has(s.toLowerCase())
        )
    )
  ).slice(0, 4);
  if (uniqueSlugs.length === 0) return [];

  const supabase = getRateClient();
  const rawRes: unknown = await supabase
    .from('master_products')
    .select('*')
    .in('slug', uniqueSlugs)
    .eq('status', 'published');

  const data = assertRateQueryOk(rawRes, 'compare', 'list', (err) => {
    log.error('compare lookup failed', { message: err.message });
  });
  if (data.length === 0) {
    return [];
  }
  const categorySlugById = await getCategorySlugMap();
  const rows = await attachMasterProductsExpertScoreOrigins(
    denseArrayValues<MasterProduct>(data).map((row) =>
      normalizeMasterProductRow(row, null, categorySlugById)
    )
  );
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const ordered = uniqueSlugs
    .map((slug) => bySlug.get(slug))
    .filter((item): item is MasterProduct => Boolean(item));

  if (ordered.length <= 1) {
    return ordered;
  }

  // Enforce strict same-category comparison: lock to the first product's category
  const primaryCat = getMasterProductCategorySlug(ordered[0]!);
  return ordered.filter((p) => getMasterProductCategorySlug(p) === primaryCat);
}

export type DiscountVerdictType =
  'fake_discount' | 'suspicious_discount' | 'genuine_deal' | 'normal_price';

export interface PriceHistoryPoint {
  id: number;
  product_id: string;
  merchant_name: string;
  platform: string;
  is_official: boolean;
  price: number;
  price_original: number | null;
  currency?: 'VND' | 'PCT';
  recorded_at: string;
  source: string | null;
}

export interface OfferDiscountAnalysis {
  product_id: string;
  merchant_name: string;
  platform: string;
  price_current: number;
  price_original: number | null;
  currency?: 'VND' | 'PCT';
  claimed_discount_pct: number;
  real_discount_vs_median_pct: number;
  historical_min_price: number;
  historical_max_price: number;
  historical_median_price: number;
  observation_count: number;
  verdict: DiscountVerdictType;
  badge_label: string;
  explanation: string;
  availability?: OfferAvailability;
}

export interface MasterProductPriceHistorySummary {
  points: PriceHistoryPoint[];
  byOffer: Record<string, OfferDiscountAnalysis>;
  lowestEverPrice: number | null;
  lowestEverDate: string | null;
  lowestEverMerchant: string | null;
  highestEverPrice: number | null;
  currentMinPrice: number | null;
  fakeDiscountCount: number;
  genuineDealCount: number;
}

interface RawPriceHistoryRow {
  id: number | string;
  product_id: string;
  price: number | string;
  price_original?: number | string | null;
  recorded_at: string;
  source?: string | null;
}

function computeMedian(values: number[], currency?: string | null): number {
  const finiteValues = values.filter(
    (v) => typeof v === 'number' && Number.isFinite(v)
  );
  if (finiteValues.length === 0) return 0;
  const sorted = [...finiteValues].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return normalizeZero(sorted[mid] ?? 0);
  }
  return normalizeZero(
    sanitizeCurrencyPriceValue(
      ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2,
      currency
    )
  );
}

/** fetchAllRows over `ids` in chunks, so no in() overflows the request line. */
async function fetchAllRowsInChunks<T>(
  label: string,
  ids: readonly string[],
  buildPage: (
    chunk: string[],
    from: number,
    to: number
  ) => PromiseLike<{
    data: T[] | null;
    error: { message: string; code?: string } | null;
    count?: number | null;
  }>,
  options?: {
    chunkSize?: number;
    pageSize?: number;
    logFailure?: boolean;
    stopOnShortPage?: boolean;
  }
): Promise<T[]> {
  const parsedChunkSize = safeFiniteNumber(options?.chunkSize);
  const chunkSize =
    parsedChunkSize !== null && parsedChunkSize >= 1
      ? Math.min(IN_FILTER_CHUNK_SIZE, Math.floor(parsedChunkSize))
      : IN_FILTER_CHUNK_SIZE;
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    appendAllItems(
      rows,
      await fetchAllRows(
        label,
        (from, to) => buildPage(chunk, from, to),
        options?.pageSize,
        options?.logFailure,
        options?.stopOnShortPage
      )
    );
  }
  return rows;
}

/**
 * Fetch time-series price history across all merchant offers for a master product
 * and run Fake Discount Detection (nâng khống giá gốc / giảm giá ảo).
 */
export async function getMasterProductPriceHistory(
  masterId: string,
  existingOffers?: MerchantOffer[],
  /**
   * `allTime: false` skips the all-time low/high reads (for callers using only
   * `byOffer`). `skipPoints: true` skips the 1000-row `price_history` window
   * query and returns `points: []` (for pill-mode summary lookups).
   */
  options: { allTime?: boolean; skipPoints?: boolean } = {}
): Promise<MasterProductPriceHistorySummary> {
  const safeOptions = isPlainOrDelegatedRecord(options) ? options : {};
  const rawAllTime = safeGetOwn(safeOptions, 'allTime');
  const allTime = typeof rawAllTime === 'boolean' ? rawAllTime : true;
  const rawSkipPoints = safeGetOwn(safeOptions, 'skipPoints');
  const skipPoints = typeof rawSkipPoints === 'boolean' ? rawSkipPoints : false;
  const cleanMasterId = sanitizeRateEntityId(masterId);
  // Bait-price listings far below every other store take no part: no chart
  // points, no market median, no current or all-time low, and no discount
  // verdict (DOS/Rate#797). The highest offer is never flagged, so a
  // non-empty list stays non-empty.
  const rawOffers = safeIsArray(existingOffers)
    ? denseArrayValues<unknown>(existingOffers)
    : cleanMasterId
      ? await getMasterProductOffers(cleanMasterId)
      : [];
  // Bait prices are judged among the in-stock listings, as the stored
  // min_price is; a sold-out listing keeps its chart unless it is itself a
  // bait listing (DOS/Rate#1141, #1697). Exclude non-new / already-activated
  // listing titles so they cannot set lowest-ever or current-min prices
  // before re-ingest removes them (DOS/Rate#4818).
  const safeRawOffers = rawOffers.filter(
    (o): o is MerchantOffer => isPlainOrDelegatedRecord(o) && !isOfferNonNew(o)
  );
  const inStockOffers = safeRawOffers.filter((o) => isOfferCurrent(o));
  const baitIds = implausiblyLowOfferIds(inStockOffers);
  const offers =
    inStockOffers.length > 0
      ? safeRawOffers.filter(
          (o) => !isOfferImplausiblyLowAgainstInStock(o, inStockOffers, baitIds)
        )
      : plausibleOffers(safeRawOffers);
  if (offers.length === 0) {
    return {
      points: [],
      byOffer: {},
      lowestEverPrice: null,
      lowestEverDate: null,
      lowestEverMerchant: null,
      highestEverPrice: null,
      currentMinPrice: null,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    };
  }

  const offerMap = new Map<string, MerchantOffer>();
  for (const off of offers) {
    offerMap.set(off.id, off);
    const canonicalOffId = normalizeOfferId(off.id);
    if (canonicalOffId && !offerMap.has(canonicalOffId)) {
      offerMap.set(canonicalOffId, off);
    }
  }

  const productIds = Array.from(
    new Set(
      offers
        .map((o) => normalizeOfferId(o.id) || sanitizeRateEntityId(o.id))
        .filter(Boolean)
    )
  );
  const supabase = getRateClient();
  let rawRows: unknown[];
  let extremeRows: unknown[];
  // The chart and per-offer analysis use the newest 1000 observations; the
  // all-time low and high must look at the whole history, or a low recorded
  // before that window is lost (DOS/Rate#464). One cheapest and one dearest
  // valid row per chunk.
  const extremes = (ascending: boolean) =>
    readInChunks(productIds, 'price history extremes', (chunk) =>
      supabase
        .from('price_history')
        .select('id, product_id, price, price_original, recorded_at, source')
        .in('product_id', chunk)
        .gt('price', 0)
        .lte('price', MAX_VALID_VND_PRICE)
        .order('price', { ascending })
        .order('recorded_at', { ascending: true })
        .limit(1)
    );
  try {
    const [windowRows, lowRows, highRows] =
      productIds.length > 0
        ? await Promise.all([
            skipPoints
              ? Promise.resolve([])
              : readInChunks(productIds, 'price history', (chunk) =>
                  supabase
                    .from('price_history')
                    .select(
                      'id, product_id, price, price_original, recorded_at, source'
                    )
                    .in('product_id', chunk)
                    .order('recorded_at', { ascending: false })
                    .limit(1000)
                ),
            allTime ? extremes(true) : Promise.resolve([]),
            allTime ? extremes(false) : Promise.resolve([]),
          ])
        : [[], [], []];
    rawRows = windowRows;
    extremeRows = [...lowRows, ...highRows];
  } catch (err) {
    log.error('price_history fetch failed', {
      masterId,
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const cappedNewestRows = (rawRows as unknown as RawPriceHistoryRow[])
    .sort(
      (a, b) =>
        new Date(b.recorded_at).getTime() - new Date(a.recorded_at).getTime()
    )
    .slice(0, 1000);
  const chronologicalRows = [...cappedNewestRows].reverse();

  const points: PriceHistoryPoint[] = [];
  const pricesByOffer = new Map<string, number[]>();
  const origPricesByOffer = new Map<string, number[]>();

  for (const row of chronologicalRows) {
    const off =
      offerMap.get(row.product_id) ??
      offerMap.get(normalizeOfferId(row.product_id));
    if (!off) continue;
    const price = Number(row.price || 0);
    if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) {
      continue;
    }
    const priceOriginal = normalizeOfferOriginalPrice(
      price,
      row.price_original,
      off.currency
    );

    points.push({
      id: Number(row.id),
      product_id: off.id,
      merchant_name: off.merchant.name,
      platform: off.platform,
      is_official: off.merchant.is_official,
      price,
      price_original: priceOriginal,
      currency: off.currency,
      recorded_at: row.recorded_at,
      source: row.source || null,
    });

    const list = pricesByOffer.get(off.id) ?? [];
    list.push(price);
    pricesByOffer.set(off.id, list);

    if (priceOriginal) {
      const origList = origPricesByOffer.get(off.id) ?? [];
      origList.push(priceOriginal);
      origPricesByOffer.set(off.id, origList);
    }
  }

  // Ensure every active offer with a valid VND price has at least its current price represented
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (!skipPoints) {
    for (const off of offers) {
      if (
        !Number.isFinite(off.price_current) ||
        off.price_current <= 0 ||
        off.price_current > MAX_VALID_VND_PRICE
      ) {
        continue;
      }
      const existingList = pricesByOffer.get(off.id);
      if (!existingList || existingList.length === 0) {
        const normalizedOrig = normalizeOfferOriginalPrice(
          off.price_current,
          off.price_original,
          off.currency
        );
        pricesByOffer.set(off.id, [off.price_current]);
        points.push({
          id: -1 * (points.length + 1),
          product_id: off.id,
          merchant_name: off.merchant.name,
          platform: off.platform,
          is_official: off.merchant.is_official,
          price: off.price_current,
          price_original: normalizedOrig,
          currency: off.currency,
          recorded_at: nowIso,
          source: 'live_listing',
        });
      }
    }

    // Sort all points chronologically
    points.sort(
      (a, b) =>
        new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime()
    );
  }

  // Market median across plausible in-stock offers, falling back to plausible
  // unavailable offers only when zero plausible in-stock offers exist (#1697).
  const inStockPlausiblePrices = offers
    .filter((o) => isOfferCurrent(o))
    .map((o) => o.price_current)
    .filter((p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE);
  const validOfferPrices =
    inStockPlausiblePrices.length > 0
      ? inStockPlausiblePrices
      : (inStockOffers.length > 0 ? plausibleOffers(offers) : offers)
          .map((o) => o.price_current)
          .filter(
            (p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE
          );
  const marketCurrency = resolveListingPriceCurrency({ offers });
  const marketMedianPrice = computeMedian(validOfferPrices, marketCurrency);

  const byOffer: Record<string, OfferDiscountAnalysis> = {};
  let fakeDiscountCount = 0;
  let genuineDealCount = 0;

  for (const off of offers) {
    const validCurrentPrice =
      Number.isFinite(off.price_current) &&
      off.price_current > 0 &&
      off.price_current <= MAX_VALID_VND_PRICE;
    if (!validCurrentPrice) continue;

    const histPrices = pricesByOffer.get(off.id) ?? [off.price_current];
    const lastHistPrice = histPrices[histPrices.length - 1];
    const rawSamples =
      lastHistPrice === off.price_current
        ? histPrices
        : [...histPrices, off.price_current];
    const allSamples = rawSamples.filter(
      (p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE
    );
    if (allSamples.length === 0) continue;

    const histMin = minFiniteNumber(allSamples) ?? off.price_current;
    const histMax = maxFiniteNumber(allSamples) ?? off.price_current;
    const histMedian = computeMedian(allSamples, off.currency);
    const referenceBasePrice =
      histPrices.length >= 2
        ? histMedian
        : Math.max(histMedian, marketMedianPrice);

    const fmtHistVal = (val: number) =>
      off.currency === 'PCT'
        ? `${formatPlainPercent(val, 'vi')}%`
        : `${val.toLocaleString('vi-VN')} ₫`;
    const priceCurrent = off.price_current;
    const normalizedOrig = normalizeOfferOriginalPrice(
      priceCurrent,
      off.price_original,
      off.currency
    );
    const priceOriginal =
      normalizedOrig && normalizedOrig > priceCurrent ? normalizedOrig : null;

    const claimedDiscountPct = priceOriginal
      ? Math.round(((priceOriginal - priceCurrent) / priceOriginal) * 1000) / 10
      : 0;

    const realDiscountVsMedianPct =
      referenceBasePrice > 0
        ? Math.round(
            ((referenceBasePrice - priceCurrent) / referenceBasePrice) * 1000
          ) / 10
        : 0;

    let verdict: DiscountVerdictType = 'normal_price';
    let badgeLabel = 'Giá ổn định';
    let explanation = `Giá bán hiện tại (${fmtHistVal(priceCurrent)}) khớp với mức trung vị lịch sử (${fmtHistVal(histMedian)}).`;

    const offerAvailability = toOfferAvailability(off.availability);
    // A stale offer's last price is no deal either (DOS/Rate#2531).
    const offerUnavailable = !isOfferCurrent(off, nowMs);
    if (priceOriginal && claimedDiscountPct >= 5) {
      // Case 1: Shop claims >= 8% discount, but current price is at or above historical median
      // AND original price was inflated above historical max actual selling price
      if (
        priceCurrent >= referenceBasePrice * 0.98 &&
        (priceOriginal > histMax * 1.05 ||
          claimedDiscountPct - realDiscountVsMedianPct >= 10)
      ) {
        verdict = 'fake_discount';
        badgeLabel = 'Cảnh báo giảm giá ảo';
        explanation = `Gian hàng niêm yết giá gạch ngang ${fmtHistVal(priceOriginal)} (-${formatPlainPercent(claimedDiscountPct, 'vi')}%), nhưng giá bán thực tế lịch sử chưa từng vượt ${fmtHistVal(histMax)} (trung vị: ${fmtHistVal(histMedian)}).`;
        fakeDiscountCount += 1;
      } else if (claimedDiscountPct - realDiscountVsMedianPct >= 6) {
        verdict = 'suspicious_discount';
        badgeLabel = 'Nghi nâng giá gốc';
        explanation = `Mức giảm công bố (-${formatPlainPercent(claimedDiscountPct, 'vi')}%) cao hơn đáng kể so với mức giảm thực tế (-${formatPlainPercent(Math.max(0, realDiscountVsMedianPct), 'vi')}%) khi đối chiếu lịch sử giá (${fmtHistVal(histMedian)}).`;
        fakeDiscountCount += 1;
      } else if (
        !offerUnavailable &&
        (realDiscountVsMedianPct >= 3 || priceCurrent <= histMin)
      ) {
        verdict = 'genuine_deal';
        badgeLabel = 'Giảm giá thật';
        explanation = `Giá hiện tại thấp hơn ${formatPlainPercent(Math.max(realDiscountVsMedianPct, claimedDiscountPct), 'vi')}% so với mức trung vị lịch sử (${fmtHistVal(histMedian)}).`;
        genuineDealCount += 1;
      }
    } else if (
      !offerUnavailable &&
      (realDiscountVsMedianPct >= 3 ||
        (histPrices.length >= 2 &&
          priceCurrent <= histMin &&
          histMin < histMax))
    ) {
      verdict = 'genuine_deal';
      badgeLabel = 'Đáy giá lịch sử';
      explanation = `Đang ở vùng giá thấp nhất ghi nhận được (${fmtHistVal(priceCurrent)} so với đỉnh ${fmtHistVal(histMax)}).`;
      genuineDealCount += 1;
    }

    setSafeOwnProperty(byOffer, off.id, {
      product_id: off.id,
      merchant_name: off.merchant.name,
      platform: off.platform,
      price_current: priceCurrent,
      price_original: priceOriginal,
      currency: off.currency,
      claimed_discount_pct: claimedDiscountPct,
      real_discount_vs_median_pct: realDiscountVsMedianPct,
      historical_min_price: histMin,
      historical_max_price: histMax,
      historical_median_price: histMedian,
      observation_count: histPrices.length,
      verdict,
      badge_label: badgeLabel,
      explanation,
      ...(offerAvailability ? { availability: offerAvailability } : {}),
    });
  }

  let lowestPoint: Pick<
    PriceHistoryPoint,
    'price' | 'recorded_at' | 'merchant_name'
  > | null = null;
  let highestEverPrice: number | null = null;

  const extremeCandidates = (
    extremeRows as unknown as RawPriceHistoryRow[]
  ).flatMap((row) => {
    const off =
      offerMap.get(row.product_id) ??
      offerMap.get(normalizeOfferId(row.product_id));
    const price = Number(row.price || 0);
    return off &&
      Number.isFinite(price) &&
      price > 0 &&
      price <= MAX_VALID_VND_PRICE
      ? [
          {
            price,
            recorded_at: row.recorded_at,
            merchant_name: off.merchant.name,
          },
        ]
      : [];
  });
  const fallbackOfferCandidates =
    skipPoints && extremeCandidates.length === 0
      ? offers.flatMap((off) =>
          Number.isFinite(off.price_current) &&
          off.price_current > 0 &&
          off.price_current <= MAX_VALID_VND_PRICE
            ? [
                {
                  price: off.price_current,
                  recorded_at: nowIso,
                  merchant_name: off.merchant.name,
                },
              ]
            : []
        )
      : [];
  const allTimeCandidates = [
    ...points,
    ...extremeCandidates,
    ...fallbackOfferCandidates,
  ];
  for (const pt of allTimeCandidates) {
    // On equal prices keep the first time it was seen.
    if (
      !lowestPoint ||
      pt.price < lowestPoint.price ||
      (pt.price === lowestPoint.price &&
        Date.parse(pt.recorded_at) < Date.parse(lowestPoint.recorded_at))
    ) {
      lowestPoint = pt;
    }
    if (highestEverPrice === null || pt.price > highestEverPrice) {
      highestEverPrice = pt.price;
    }
  }

  // The lowest in-stock price, like the stored min_price: a sold-out listing
  // keeps its last price (DOS/Rate#1141). Unknown availability counts. An offer
  // last observed longer ago than its platform's threshold is not current
  // (DOS/Rate#2531).
  const inStockOfferPrices = offers
    .filter((o) => isOfferCurrent(o, nowMs))
    .map((o) => o.price_current)
    .filter((p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE);
  const currentMinPrice = minFiniteNumber(inStockOfferPrices);

  return {
    points,
    byOffer,
    lowestEverPrice: lowestPoint ? lowestPoint.price : currentMinPrice,
    lowestEverDate: lowestPoint ? lowestPoint.recorded_at : null,
    lowestEverMerchant: lowestPoint ? lowestPoint.merchant_name : null,
    highestEverPrice,
    currentMinPrice,
    fakeDiscountCount,
    genuineDealCount,
  };
}

export interface MerchantProductListing {
  id: string;
  platform: string;
  platform_item_id: string;
  title: string;
  price_current: number;
  price_original: number | null;
  currency?: 'VND' | 'PCT';
  stock: number;
  historical_sold: number;
  /** Marketplace label (e.g. "20k+") when historical_sold is only its floor. */
  historical_sold_display: string | null;
  rating_star: number;
  rating_count: number;
  url: string;
  image: string | null;
  /** As the retailer last reported it; null when unknown (counts as in stock). */
  availability: OfferAvailability | null;
  /** Last crawler observation timestamp (`rate.products.last_crawled_at`). */
  observed_at?: string | null;
  master_product: {
    id: string;
    slug: string;
    name: string;
    display_names?: LocalizedDisplayNames;
    brand: string;
    category_slug: string;
    market_min_price: number;
    market_max_price: number;
    merchant_count: number;
    /** Last update timestamp (`rate.master_products.updated_at`). */
    updated_at?: string | null;
  } | null;
  discount_analysis: OfferDiscountAnalysis | null;
}

export interface MerchantProfileDetail extends MerchantSummary {
  bait_price_signal?: MerchantBaitPriceSignal;
  listings: MerchantProductListing[];
  recent_reviews: Array<
    ReviewItem & {
      product_id: string;
      product_title: string;
      product_display_names?: LocalizedDisplayNames;
      master_slug: string | null;
      master_category_slug: string | null;
    }
  >;
}

/**
 * Resolves the localized product display title for a merchant recent review entry,
 * falling back to the raw listing `product_title` when absent or blank.
 */
export function resolveMerchantReviewProductTitle(
  rev: {
    product_title: string;
    product_display_names?: LocalizedDisplayNames | null;
  },
  locale?: string | null
): string {
  if (!isPlainOrDelegatedRecord(rev)) return '';
  const loc = toFormatLocale(
    typeof locale === 'string' ? sanitizeBoundedText(locale, 32) : locale
  );
  const displayNames = safeGetOwnRecord(rev, 'product_display_names');
  const localized = displayNames
    ? sanitizeBoundedText(safeGetOwn(displayNames, loc), 512)
    : '';
  if (localized) return localized;
  return sanitizeBoundedText(safeGetOwn(rev, 'product_title'), 512);
}

export interface RatePlatformStats {
  masterProductsCount: number;
  listingsCount: number;
  merchantsCount: number;
  priceObservationsCount: number;
  totalReviewsCount: number;
  authenticReviewsCount: number;
  filteredSeedingCount: number;
  authenticRatioPct: number;
  categoriesWithCounts: Array<
    RateCategoryItem & {
      productCount: number;
      routeHref: string;
      authenticReviewCount?: number;
      sampleThumbnail?: string | null;
    }
  >;
  recentReviewsSample: Array<
    ReviewItem & {
      productTitle: string;
      productDisplayNames?: LocalizedDisplayNames;
      masterSlug: string | null;
      /** The master's id, so the web layer can point the link at its Item (DOS/Rate#2411). */
      masterId?: string | null;
      masterRouteHref?: string | null;
    }
  >;
}

const CURATED_CATEGORY_STUDIO_THUMBNAILS: Readonly<Record<string, string>> = {
  smartphones: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
  laptops: '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
  tablets: '/img/devices/apple-ipad-pro-m4-11-inch-256gb.jpg',
  smartwatches: '/img/devices/apple-watch-ultra-2-64gb.jpg',
  earbuds: '/img/devices/apple-airpods-pro-2-usb-c.jpg',
};

const PROMO_BANNER_IMAGE_RE =
  /(?:^|[/_.-])(?:banner|promo|promotion|voucher|coupon|frame|badge|overlay|campaign|flash[-_]?sale)(?:[/_.-]|$)/i;

export function isCleanCategorySampleImageUrl(
  url: string | null | undefined
): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (PROMO_BANNER_IMAGE_RE.test(trimmed)) return false;
  return true;
}

export function resolveCategoryRepresentativeThumbnail(
  categorySlug: string | null | undefined,
  dbSampleThumbnail?: string | null
): string | null {
  const normalized =
    typeof categorySlug === 'string'
      ? categorySlug.trim().replace(/^\/+/, '').toLowerCase()
      : '';
  if (
    normalized &&
    Object.hasOwn(CURATED_CATEGORY_STUDIO_THUMBNAILS, normalized)
  ) {
    return CURATED_CATEGORY_STUDIO_THUMBNAILS[normalized] ?? null;
  }
  const candidate = productImageUrl({
    thumbnail: typeof dbSampleThumbnail === 'string' ? dbSampleThumbnail : null,
    images: null,
  });
  return isCleanCategorySampleImageUrl(candidate) ? candidate : null;
}

/**
 * Resolves the localized product display title for a recent review sample entry,
 * falling back to the raw listing `productTitle` when absent or blank.
 */
export function resolveRecentReviewProductTitle(
  rev: {
    productTitle: string;
    productDisplayNames?: LocalizedDisplayNames | null;
  },
  locale?: string | null
): string {
  if (!isPlainOrDelegatedRecord(rev)) return '';
  const loc = toFormatLocale(
    typeof locale === 'string' ? sanitizeBoundedText(locale, 32) : locale
  );
  const displayNames = safeGetOwnRecord(rev, 'productDisplayNames');
  const localized = displayNames
    ? sanitizeBoundedText(safeGetOwn(displayNames, loc), 512)
    : '';
  if (localized) return localized;
  return sanitizeBoundedText(safeGetOwn(rev, 'productTitle'), 512);
}

interface RawProductRow {
  id: string;
  merchant_id: string;
  platform: string;
  platform_item_id: string;
  title: string;
  price_current: number | string;
  price_original?: number | string | null;
  currency?: string | null;
  stock?: number | null;
  historical_sold?: number | null;
  historical_sold_display?: string | null;
  rating_star?: number | string | null;
  rating_count?: number | null;
  images?: string[] | null;
  url: string;
  cluster_id?: string | null;
  availability?: string | null;
  last_crawled_at?: string | null;
}

// Category id to slug, read at most every 5 minutes per server instance
// (30 seconds after a failed read). Concurrent reads share one query. A
// failed read keeps the last map, or none: rows then keep their own hints.
const CATEGORY_SLUG_MAP_TTL_MS = 5 * 60_000;
const CATEGORY_SLUG_MAP_RETRY_MS = 30_000;
let categorySlugMapMemo: {
  at: number;
  ttl: number;
  map: ReadonlyMap<string, string> | null;
} | null = null;
let categorySlugMapInFlight: Promise<ReadonlyMap<
  string,
  string
> | null> | null = null;

async function readCategorySlugMap(): Promise<ReadonlyMap<
  string,
  string
> | null> {
  const lastMap = categorySlugMapMemo?.map ?? null;
  try {
    const rawRes: unknown = await getRateClient()
      .from('categories')
      .select('id, slug');
    const data = assertRateQueryOk(rawRes, 'categories', 'list');
    const map = new Map<string, string>();
    for (const c of denseArrayValues<unknown>(data)) {
      if (!isPlainOrDelegatedRecord(c)) continue;
      const id = safeGetOwn(c, 'id');
      const slug = safeGetOwn(c, 'slug');
      if (typeof id !== 'string' || typeof slug !== 'string') continue;
      // Read as getMasterProductCategorySlug reads a hint, so the stamp and
      // the map-based links agree on a padded or capitalised slug.
      map.set(
        id,
        slug
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      );
    }
    categorySlugMapMemo = {
      at: Date.now(),
      ttl: CATEGORY_SLUG_MAP_TTL_MS,
      map,
    };
    return map;
  } catch {
    categorySlugMapMemo = {
      at: Date.now(),
      ttl: CATEGORY_SLUG_MAP_RETRY_MS,
      map: lastMap,
    };
    return lastMap;
  }
}

/**
 * The `categories` id-to-slug map product reads stamp onto their rows, so a
 * product link built without the map names the same category as the
 * sitemap and the category-path redirect (DOS/Rate#1380). Null when it
 * cannot be read.
 */
export async function getCategorySlugMap(): Promise<ReadonlyMap<
  string,
  string
> | null> {
  if (
    categorySlugMapMemo &&
    Date.now() - categorySlugMapMemo.at < categorySlugMapMemo.ttl
  ) {
    return categorySlugMapMemo.map;
  }
  categorySlugMapInFlight ??= readCategorySlugMap().finally(() => {
    categorySlugMapInFlight = null;
  });
  return categorySlugMapInFlight;
}

export function normalizeMasterProductRow(
  row: MasterProduct,
  categorySlugHint?: CanonicalCategorySlug | null,
  categorySlugById?: ReadonlyMap<string, string> | null
): MasterProduct {
  if (!isPlainOrDelegatedRecord(row)) return row;
  const rawSlug = safeGetOwn(row, 'slug');
  const cleanSlug = sanitizeBoundedText(rawSlug, 128);
  if (
    !cleanSlug ||
    !PRODUCT_SLUG_REGEX.test(cleanSlug) ||
    cleanSlug.includes('..') ||
    SENTINEL_RATE_API_TOKENS.has(cleanSlug.toLowerCase()) ||
    UNSAFE_KEYS.has(cleanSlug.toLowerCase())
  ) {
    return row;
  }
  let changed = false;
  const ensureCloned = (() => {
    let copy: Record<string, unknown> | null = null;
    return (): Record<string, unknown> | null => {
      if (!copy) {
        copy = cloneSafePlainRecord(row);
      }
      return copy;
    };
  })();

  if (cleanSlug !== rawSlug) {
    const copy = ensureCloned();
    if (!copy) return row;
    setSafeOwnProperty(copy, 'slug', cleanSlug);
    changed = true;
  }
  if (KNOWN_LOCAL_DEVICE_IMAGES.has(cleanSlug)) {
    const copy = ensureCloned();
    if (!copy) return row;
    const localImg = `/img/devices/${cleanSlug}.jpg`;
    setSafeOwnProperty(copy, 'thumbnail', localImg);
    setSafeOwnProperty(copy, 'images', [localImg]);
    changed = true;
  }
  const specsObj = safeGetOwnRecord(row, 'specifications');
  const specCatSlug = specsObj
    ? safeGetOwn(specsObj, 'category_slug')
    : undefined;
  const cleanHint =
    typeof categorySlugHint === 'string'
      ? sanitizeBoundedText(categorySlugHint, 64).toLowerCase()
      : categorySlugHint;
  const validHint = isCanonicalCategorySlug(cleanHint) ? cleanHint : null;
  const cleanSpecCatSlug =
    typeof specCatSlug === 'string'
      ? sanitizeBoundedText(specCatSlug, 64).toLowerCase()
      : specCatSlug;
  const effectiveCatHint: CanonicalCategorySlug | null =
    validHint ??
    (isCanonicalCategorySlug(cleanSpecCatSlug) ? cleanSpecCatSlug : null);

  const rawMeta = safeGetOwn(row, 'metadata');
  const existingMetaObj = isPlainOrDelegatedRecord(rawMeta) ? rawMeta : null;
  const currentMetaSlug = existingMetaObj
    ? safeGetOwn(existingMetaObj, 'category_slug')
    : undefined;

  // The category row wins: links built without the category map then name
  // the category the sitemap and the category-path redirect use (#1380).
  const rawCategoryId = safeGetOwn(row, 'category_id');
  const rawIdCatSlug =
    typeof rawCategoryId === 'string'
      ? safeMapGet(categorySlugById, rawCategoryId)
      : undefined;
  const idCatSlug =
    typeof rawIdCatSlug === 'string'
      ? sanitizeBoundedText(rawIdCatSlug, 64).toLowerCase()
      : undefined;
  if (isCanonicalCategorySlug(idCatSlug)) {
    if (currentMetaSlug !== idCatSlug) {
      const copy = ensureCloned();
      if (!copy) return row;
      const nextMeta = cloneSafePlainRecord(existingMetaObj) ?? {};
      setSafeOwnProperty(nextMeta, 'category_slug', idCatSlug);
      setSafeOwnProperty(copy, 'metadata', nextMeta);
      changed = true;
    }
    return changed ? (ensureCloned() as unknown as MasterProduct) : row;
  }

  if (effectiveCatHint && typeof currentMetaSlug !== 'string') {
    const copy = ensureCloned();
    if (!copy) return row;
    const nextMeta = cloneSafePlainRecord(existingMetaObj) ?? {};
    setSafeOwnProperty(nextMeta, 'category_slug', effectiveCatHint);
    setSafeOwnProperty(copy, 'metadata', nextMeta);
    changed = true;
  }
  return changed ? (ensureCloned() as unknown as MasterProduct) : row;
}

export interface SitemapRows {
  products: Array<{
    slug: string;
    name: string | null;
    model: string | null;
    category_id: string | null;
    metadata: Record<string, unknown> | null;
    specifications?: Record<string, unknown> | null;
    updated_at: string | null;
  }>;
  merchants: Array<{ id: string; updated_at: string | null }>;
  categorySlugById: Map<string, string>;
  /**
   * RATE_ITEM_MODEL on: variant slug to Item slug, the map the product rows
   * were grouped with, so the sitemap's versus pairs use the same (#1275).
   */
  itemSlugByVariantSlug?: ReadonlyMap<string, string> | null;
}

/**
 * Every published product and every merchant, with only the columns their
 * sitemap URLs need. Paged: the sitemap must list the whole catalogue, not the
 * first page of a ranked list (DOS/Rate#460).
 */
export async function getSitemapRows(): Promise<SitemapRows> {
  const supabase = getRateClient();
  const [productRows, merchants, catsRes] = await Promise.all([
    fetchAllRows('sitemap products', (from, to) =>
      supabase
        .from('master_products')
        .select(
          'slug, name, model, category_id, metadata, specifications, updated_at'
        )
        .eq('status', 'published')
        .order('id')
        .range(from, to)
    ),
    fetchAllRows<SitemapRows['merchants'][number]>(
      'sitemap merchants',
      (from, to) =>
        supabase
          .from('merchants')
          .select('id, updated_at')
          .order('id')
          .range(from, to)
    ),
    supabase.from('categories').select('id, slug'),
  ]);
  const catRows = assertRateQueryOk(catsRes, 'sitemap categories', 'list');
  const categorySlugById = new Map<string, string>();
  for (const rawCat of denseArrayValues<unknown>(catRows)) {
    if (!isPlainOrDelegatedRecord(rawCat)) continue;
    const id = safeGetOwn(rawCat, 'id');
    const slug = safeGetOwn(rawCat, 'slug');
    if (typeof id === 'string' && typeof slug === 'string') {
      categorySlugById.set(id, slug);
    }
  }
  const products = productRows.map((row) => ({
    ...row,
    metadata:
      row.metadata &&
      typeof row.metadata === 'object' &&
      !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : null,
    specifications:
      row.specifications &&
      typeof row.specifications === 'object' &&
      !Array.isArray(row.specifications)
        ? (row.specifications as Record<string, unknown>)
        : null,
  }));
  return { products, merchants, categorySlugById };
}

// Text a platform fills in from the star rating itself, as in the importer's
// isRatingOnlyComment (apps/importer/src/shopee/ai-review-analyzer.ts).
const RATING_ONLY_LABEL_RE =
  /^(?:(?:cực\s*k[ìỳ]|rất)\s+)?(?:không\s+)?hài\s+lòng$|^bình\s+thường$/i;

function isRatingOnlyText(comment: string | null | undefined): boolean {
  if (typeof comment !== 'string') return true;
  const text = sanitizeBoundedText(comment, 512)
    .normalize('NFC')
    .replace(/[\s.!,]+$/u, '')
    .trim();
  return text.length === 0 || RATING_ONLY_LABEL_RE.test(text);
}

export interface DynamicReviewRiskMerchant {
  isOfficial?: boolean | null;
  platform?: string | null;
  followerCount?: number | null;
}

/** The importer's seller adjustments: official -15, free channels +10, 50k+ followers -5. */
function merchantRiskAdjustment(merchant: DynamicReviewRiskMerchant): number {
  if (!isPlainOrDelegatedRecord(merchant)) return 0;
  let delta = 0;
  const cleanPlatform = sanitizeBoundedText(
    safeGetOwn(merchant, 'platform'),
    64
  ).toLowerCase();
  if (isStrictOfferOfficialFlag(safeGetOwn(merchant, 'isOfficial')))
    delta -= 15;
  else if (cleanPlatform === 'facebook' || cleanPlatform === 'website')
    delta += 10;
  const followers = toSafeNonNegativeVoteCount(
    safeGetOwn(merchant, 'followerCount'),
    100_000_000
  );
  if (followers >= 50000) delta -= 5;
  return normalizeZero(delta);
}

/**
 * The importer's review risk for a seller with no review signal: baseline 15
 * plus the seller adjustments. Offer cards use it for sellers without a
 * persisted score, so they match the merchant pages (DOS/Rate#685).
 */
export function baselineReviewRisk(
  merchant: DynamicReviewRiskMerchant
): number {
  return normalizeZero(
    Math.max(0, Math.min(100, 15 + merchantRiskAdjustment(merchant)))
  );
}

/** A persisted review risk exists once the importer wrote a score or breakdown. */
/**
 * The importer's stored review risk for a merchant row: the column when the
 * importer wrote it (score or breakdown), else the metadata fallback, else 0.
 * The column defaults to 0 / {}, so a bare 0 there is no score (#684).
 */
export function persistedReviewRiskOf(row: {
  review_risk_score?: number | string | null;
  review_risk_breakdown?: unknown;
  metadata?: unknown;
}): number {
  if (!isPlainOrDelegatedRecord(row)) return 0;
  const rawBreakdown = safeGetOwn(row, 'review_risk_breakdown');
  const rawMetadata = safeGetOwn(row, 'metadata');
  const rawScore = safeGetOwn(row, 'review_risk_score');
  const safeBreakdown = cloneSafePlainRecord(rawBreakdown);
  const safeMeta = cloneSafePlainRecord(rawMetadata);
  // RS#708: the column is the combined risk, not the review-only part.
  const split = storedRiskSplit(safeBreakdown, safeMeta);
  if (split) return normalizeZero(split.reviewOnly ?? 0);
  const column = toSafeRiskScore100(rawScore, 0);
  if (rawScore != null && hasPersistedReviewRisk(column, safeBreakdown))
    return column;
  const metaScore = safeMeta
    ? safeGetOwn(safeMeta, 'review_risk_score')
    : undefined;
  return typeof metaScore === 'number' && Number.isFinite(metaScore)
    ? toSafeRiskScore100(metaScore, 0)
    : 0;
}

/**
 * True when the importer stored a review risk for the merchant row: a scored
 * column (score or breakdown) or the metadata fallback. Pages then show that
 * score instead of one computed from the reviews they read (#684).
 */
export function hasStoredReviewRisk(row: {
  review_risk_score?: number | string | null;
  review_risk_breakdown?: unknown;
  metadata?: unknown;
}): boolean {
  if (!isPlainOrDelegatedRecord(row)) return false;
  const rawBreakdown = safeGetOwn(row, 'review_risk_breakdown');
  const rawMetadata = safeGetOwn(row, 'metadata');
  const rawScore = safeGetOwn(row, 'review_risk_score');
  const safeBreakdown = cloneSafePlainRecord(rawBreakdown);
  const safeMeta = cloneSafePlainRecord(rawMetadata);
  if (storedRiskSplit(safeBreakdown, safeMeta)) return true;
  if (
    rawScore != null &&
    hasPersistedReviewRisk(toSafeRiskScore100(rawScore, 0), safeBreakdown)
  )
    return true;
  const metaScore = safeMeta
    ? safeGetOwn(safeMeta, 'review_risk_score')
    : undefined;
  return (
    typeof metaScore === 'number' &&
    Number.isFinite(metaScore) &&
    metaScore >= 0
  );
}

const PRICING_ONLY_BREAKDOWN_KEYS: ReadonlySet<string> = new Set([
  'dosafe_risk_score',
  'pricing_risk_score',
  'algorithm_meta',
  'reason_codes',
  'fake_sale_ratio_pct',
  'bait_price_ratio_pct',
  'seo_bait_oos_ratio_pct',
  'fake_sale_count',
  'bait_price_count',
  'seo_bait_oos_count',
  'bait_price_warning',
  'bait_price_listing_count',
  'seo_bait_oos_warning',
  'seo_bait_oos_listing_count',
  'low_store_rating_penalty',
  'official_store_verified',
]);

function hasPersistedReviewRisk(score: number, breakdown: unknown): boolean {
  if (score > 0) return true;
  if (!isPlainOrDelegatedRecord(breakdown)) return false;
  let keys: string[];
  try {
    keys = Object.keys(breakdown);
  } catch {
    return false;
  }
  const reviewKeys = keys.filter(
    (key) => !PRICING_ONLY_BREAKDOWN_KEYS.has(key)
  );
  if (reviewKeys.length === 0) return false;
  // Respect an explicit zero review count (`total_reviews === 0` or non-positive)
  // so pricing-only snapshots like `{ total_reviews: 0, pricing_risk_score: 5 }`
  // are never treated as measured review evidence with risk_score = 0.
  const hasExplicitZeroReviews =
    Object.hasOwn(breakdown, 'total_reviews') &&
    !hasReviewRiskEvidence(breakdown as { total_reviews?: unknown });
  if (hasExplicitZeroReviews) {
    return reviewKeys.some((key) => {
      if (key === 'total_reviews') return false;
      const val = safeGetOwn(breakdown, key);
      if (typeof val === 'number') return Number.isFinite(val) && val > 0;
      if (typeof val === 'string') return val.trim().length > 0;
      if (Array.isArray(val)) return val.length > 0;
      if (typeof val === 'boolean') return val === true;
      return false;
    });
  }
  return true;
}

/**
 * Review risk from the reviews the page has, with the importer's formula
 * (`evaluateMerchantRisk` in apps/importer/src/shopee/ai-review-analyzer.ts)
 * so both agree (DOS/Rate#671): baseline 15, seeding up to +45, genuine 1-2
 * star complaints up to +25, official store -15, free channels +10, 50k+
 * followers -5. The price-anomaly term needs canonical prices and stays in the
 * importer; pages show max(dynamic, persisted).
 */
export function computeDynamicReviewRisk(
  allReviews: ReviewItem[],
  merchant: DynamicReviewRiskMerchant = {}
): {
  reviewRiskScore: number;
  breakdown: MerchantRiskBreakdown;
} {
  // Unanalyzed community reviews carry no risk signal yet.
  const safeReviews = denseArrayValues<unknown>(allReviews).filter(
    (r): r is Record<string, unknown> => isPlainOrDelegatedRecord(r)
  );
  const reviews: Array<{
    flag_category: unknown;
    verdict: unknown;
    include_in_rating: unknown;
    rating_star: unknown;
    comment: unknown;
  }> = [];
  for (let i = 0; i < safeReviews.length; i += 1) {
    const r = safeReviews[i]!;
    const verdict = safeGetOwn(r, 'verdict');
    const flagCategory = safeGetOwn(r, 'flag_category');
    if (
      isPendingReview({
        verdict: typeof verdict === 'string' ? verdict : null,
      } as ReviewItem)
    ) {
      continue;
    }
    reviews.push({
      flag_category: flagCategory,
      verdict,
      include_in_rating: safeGetOwn(r, 'include_in_rating'),
      rating_star: safeGetOwn(r, 'rating_star'),
      comment: safeGetOwn(r, 'comment'),
    });
  }
  const total = reviews.length;

  let authentic = 0;
  let coinSpam = 0;
  let seedingFake = 0;
  let sabotageOrBombing = 0;

  for (const r of reviews) {
    // The importer stores verdict 'fake' for sabotage and bombing too, so the
    // category decides first; verdict only fills in a missing category.
    if (
      r.flag_category === 'competitor_sabotage' ||
      r.flag_category === 'review_bombing'
    ) {
      sabotageOrBombing += 1;
    } else if (r.flag_category === 'seeding_fake' || r.verdict === 'fake') {
      seedingFake += 1;
    } else if (
      r.flag_category === 'low_value_coin_spam' ||
      !r.include_in_rating
    ) {
      coinSpam += 1;
    } else {
      authentic += 1;
    }
  }

  const flaggedTotal = coinSpam + seedingFake + sabotageOrBombing;
  const suspiciousRatioPct =
    total > 0
      ? normalizeZero(Math.round((flaggedTotal / total) * 1000) / 10)
      : 0;

  // Coin-farming comments, sabotage and review bombing are filtered out but
  // add no risk (DOS/Rate#645, #654).
  const divisor = Math.max(1, total);
  let risk = 15;
  const seedingRatio = Number((seedingFake / divisor).toFixed(3));
  // Same seeding term as the importer: seedingRiskPenalty in @repo/shared-data,
  // copied here so this client-bundled module does not pull in that package's
  // runtime; core-rate-architecture.test.ts checks the two agree (#671).
  if (seedingRatio > 0) risk += Math.min(45, Math.round(seedingRatio * 75));
  // Genuine complaints; a star-only low rating counts at a quarter.
  let lowStar = 0;
  for (const r of reviews) {
    const star = safeFiniteNumber(r.rating_star);
    if (
      star !== null &&
      star > 0 &&
      star <= 2 &&
      r.flag_category === 'authentic' &&
      // A 'fake' verdict already counted as seeding above (#691).
      r.verdict !== 'fake' &&
      r.include_in_rating
    ) {
      lowStar += isRatingOnlyText(
        typeof r.comment === 'string' ? r.comment : null
      )
        ? 0.25
        : 1;
    }
  }
  const lowStarRatio = lowStar / divisor;
  if (lowStarRatio >= 0.2) risk += Math.min(25, Math.round(lowStarRatio * 45));
  risk += merchantRiskAdjustment(merchant);
  const reviewRiskScore = normalizeZero(Math.max(0, Math.min(100, risk)));

  return {
    reviewRiskScore,
    breakdown: {
      total_reviews: total,
      authentic_count: authentic,
      coin_spam_count: coinSpam,
      seeding_fake_count: seedingFake,
      sabotage_or_bombing_count: sabotageOrBombing,
      suspicious_ratio_pct: suspiciousRatioPct,
    },
  };
}

/**
 * Fetch all tracked merchants with computed Dual Risk Scores (DOSafe + AI Review Risk)
 * and active listing statistics. Uses explicit non-PII column selection.
 */
function rankMerchantOfficialNullsLast(raw: unknown): 2 | 1 | 0 {
  if (isStrictOfferOfficialFlag(raw)) return 2;
  if (
    raw === false ||
    raw === 0 ||
    (typeof raw === 'string' &&
      sanitizeBoundedText(raw, 16).toLowerCase() === 'false')
  ) {
    return 1;
  }
  return 0;
}

export async function getMerchantsList(
  params?: MerchantListFilterParams
): Promise<MerchantSummary[]> {
  const safeParams = isPlainOrDelegatedRecord(params) ? params : undefined;

  const rawIds = safeParams ? safeGetOwn(safeParams, 'ids') : undefined;
  const sanitizedIds = safeIsArray(rawIds)
    ? Array.from(
        new Set(
          denseArrayValues<unknown>(rawIds)
            .map((id) => sanitizeRateEntityId(id).toLowerCase())
            .filter(Boolean)
        )
      )
    : undefined;
  const rawPlatformShopIds = safeParams
    ? safeGetOwn(safeParams, 'platformShopIds')
    : undefined;
  const sanitizedPlatformShopIds = safeIsArray(rawPlatformShopIds)
    ? Array.from(
        new Set(
          denseArrayValues<unknown>(rawPlatformShopIds)
            .map((id) => sanitizeRateEntityId(id))
            .filter(Boolean)
        )
      )
    : undefined;
  if (
    (sanitizedIds !== undefined && sanitizedIds.length === 0) ||
    (sanitizedPlatformShopIds !== undefined &&
      sanitizedPlatformShopIds.length === 0)
  ) {
    return [];
  }
  const supabase = getRateClient();
  const cleanPlatform = sanitizeBoundedText(
    safeParams ? safeGetOwn(safeParams, 'platform') : undefined,
    64
  ).toLowerCase();
  const cleanNameContains = sanitizeBoundedText(
    safeParams ? safeGetOwn(safeParams, 'nameContains') : undefined,
    200
  )
    .replace(/[\\%_]/g, (c) => `\\${c}`)
    .replace(/\*/g, '');
  const officialOnly = isStrictOfferOfficialFlag(
    safeParams ? safeGetOwn(safeParams, 'officialOnly') : undefined
  );
  const rawQ = safeParams ? safeGetOwn(safeParams, 'q') : undefined;
  const rawMinTrust = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'minTrust'))
    : null;
  const rawSort = safeParams ? safeGetOwn(safeParams, 'sort') : undefined;
  const rawLimit = safeParams
    ? safeFiniteNumber(safeGetOwn(safeParams, 'limit'))
    : null;

  const buildMerchantsQuery = (
    idsFilter: readonly string[] | undefined,
    platformShopIdsFilter: readonly string[] | undefined
  ) => {
    let q = supabase
      .from('merchants')
      .select(
        'id, platform, platform_shop_id, name, slug, url, is_official, rating_star, follower_count, location, risk_score, review_risk_score, review_risk_breakdown, metadata, updated_at'
      )
      .order('is_official', { ascending: false, nullsFirst: false })
      .order('follower_count', { ascending: false, nullsFirst: false })
      // Tiebreak so pages never overlap or skip rows.
      .order('id', { ascending: true });
    if (cleanPlatform && cleanPlatform !== 'all') {
      q = q.eq('platform', cleanPlatform);
    }
    if (officialOnly) {
      q = q.eq('is_official', true);
    }
    if (idsFilter) q = q.in('id', [...idsFilter]);
    if (platformShopIdsFilter) {
      q = q.in('platform_shop_id', [...platformShopIdsFilter]);
    }
    if (cleanNameContains) {
      q = q.ilike('name', `%${cleanNameContains}%`);
    }
    return q;
  };
  const hasPostQueryFilterOrSort = Boolean(
    (typeof rawQ === 'string' && rawQ.trim()) || rawMinTrust !== null || rawSort
  );
  const directLimit =
    !hasPostQueryFilterOrSort && rawLimit !== null && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), 5000)
      : null;

  const fetchMerchantSlice = (
    idsFilter: readonly string[] | undefined,
    platformShopIdsFilter: readonly string[] | undefined,
    sliceLimit: number | null
  ): Promise<unknown[]> =>
    sliceLimit !== null
      ? fetchUpToLimitRows('merchants', sliceLimit, (from, to) =>
          buildMerchantsQuery(idsFilter, platformShopIdsFilter).range(from, to)
        )
      : fetchAllRows('merchants', (from, to) =>
          buildMerchantsQuery(idsFilter, platformShopIdsFilter).range(from, to)
        );

  // Paginate directLimit in <=1000-row slices so PostgREST max-rows never
  // silently truncates directLimit > 1000, and chunk large .in() filters with
  // IN_FILTER_CHUNK_SIZE to avoid HTTP 414 URI Too Long (DOS/Rate#4868).
  const idsCount = sanitizedIds?.length ?? 0;
  const shopIdsCount = sanitizedPlatformShopIds?.length ?? 0;
  const combinedInExceedsBudget =
    sanitizedIds !== undefined &&
    sanitizedPlatformShopIds !== undefined &&
    idsCount + shopIdsCount > IN_FILTER_CHUNK_SIZE;
  const idsNeedChunk = idsCount > IN_FILTER_CHUNK_SIZE;
  const shopIdsNeedChunk = shopIdsCount > IN_FILTER_CHUNK_SIZE;
  let merchantRows: unknown[] = [];
  let mergedAcrossChunks = false;

  if (combinedInExceedsBudget && sanitizedIds && sanitizedPlatformShopIds) {
    // Combined id + platform_shop_id filters exceed IN_FILTER_CHUNK_SIZE total
    // URL budget: chunk the smaller list in SQL (without premature directLimit
    // slicing) and enforce the AND intersection against the other set in memory.
    mergedAcrossChunks = true;
    if (sanitizedIds.length <= sanitizedPlatformShopIds.length) {
      const allowedShopIds = new Set(sanitizedPlatformShopIds);
      for (let i = 0; i < sanitizedIds.length; i += IN_FILTER_CHUNK_SIZE) {
        const idChunk = sanitizedIds.slice(i, i + IN_FILTER_CHUNK_SIZE);
        const chunkRows = await fetchMerchantSlice(idChunk, undefined, null);
        for (const row of chunkRows) {
          const shopId = isPlainOrDelegatedRecord(row)
            ? safeGetOwn(row, 'platform_shop_id')
            : undefined;
          if (typeof shopId === 'string' && allowedShopIds.has(shopId)) {
            merchantRows.push(row);
          }
        }
      }
    } else {
      const allowedIds = new Set(sanitizedIds.map((id) => id.toLowerCase()));
      for (
        let i = 0;
        i < sanitizedPlatformShopIds.length;
        i += IN_FILTER_CHUNK_SIZE
      ) {
        const shopChunk = sanitizedPlatformShopIds.slice(
          i,
          i + IN_FILTER_CHUNK_SIZE
        );
        const chunkRows = await fetchMerchantSlice(undefined, shopChunk, null);
        for (const row of chunkRows) {
          const id = isPlainOrDelegatedRecord(row)
            ? safeGetOwn(row, 'id')
            : undefined;
          if (typeof id === 'string' && allowedIds.has(id.toLowerCase())) {
            merchantRows.push(row);
          }
        }
      }
    }
  } else if (!idsNeedChunk && !shopIdsNeedChunk) {
    merchantRows = await fetchMerchantSlice(
      sanitizedIds,
      sanitizedPlatformShopIds,
      directLimit
    );
  } else if (idsNeedChunk && sanitizedIds) {
    mergedAcrossChunks = true;
    for (let i = 0; i < sanitizedIds.length; i += IN_FILTER_CHUNK_SIZE) {
      const idChunk = sanitizedIds.slice(i, i + IN_FILTER_CHUNK_SIZE);
      appendAllItems(
        merchantRows,
        await fetchMerchantSlice(idChunk, sanitizedPlatformShopIds, directLimit)
      );
    }
  } else if (shopIdsNeedChunk && sanitizedPlatformShopIds) {
    mergedAcrossChunks = true;
    for (
      let i = 0;
      i < sanitizedPlatformShopIds.length;
      i += IN_FILTER_CHUNK_SIZE
    ) {
      const shopChunk = sanitizedPlatformShopIds.slice(
        i,
        i + IN_FILTER_CHUNK_SIZE
      );
      appendAllItems(
        merchantRows,
        await fetchMerchantSlice(sanitizedIds, shopChunk, directLimit)
      );
    }
  }
  // Pages are not one snapshot: a row that moves between reads can repeat.
  let merchants = [
    ...new Map(
      (merchantRows as unknown as RawMerchantSafeRow[]).map((m) => [
        typeof m.id === 'string' ? m.id.toLowerCase() : m.id,
        m,
      ])
    ).values(),
  ];
  if (mergedAcrossChunks && merchants.length > 1) {
    merchants.sort((a, b) => {
      const officialDiff =
        rankMerchantOfficialNullsLast(b.is_official) -
        rankMerchantOfficialNullsLast(a.is_official);
      if (officialDiff !== 0) return officialDiff;
      const aFollowers =
        safeFiniteNumber(a.follower_count) ?? Number.NEGATIVE_INFINITY;
      const bFollowers =
        safeFiniteNumber(b.follower_count) ?? Number.NEGATIVE_INFINITY;
      if (bFollowers !== aFollowers) return bFollowers - aFollowers;
      const aId = typeof a.id === 'string' ? a.id.toLowerCase() : '';
      const bId = typeof b.id === 'string' ? b.id.toLowerCase() : '';
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    });
  }
  if (directLimit !== null && merchants.length > directLimit) {
    merchants = merchants.slice(0, directLimit);
  }
  if (merchants.length === 0) return [];

  const merchantIds = merchants.map((m) => m.id);
  const [prodRows, dosafeByMerchantId, communityBaitSummaries] =
    await Promise.all([
      fetchAllRowsInChunks('products', merchantIds, (chunk, from, to) =>
        supabase
          .from('products')
          .select('id, merchant_id, price_current, availability')
          .in('merchant_id', chunk)
          .order('id')
          .range(from, to)
      ),
      fetchDosafeProvenanceByMerchantIds(merchantIds),
      fetchMerchantBaitReportSummaries(merchantIds, { failClosed: true }),
    ]);

  const products =
    (prodRows as Array<{
      id: string;
      merchant_id: string;
      price_current: number | string;
      availability?: unknown;
    }>) || [];

  const prodToMerchant = new Map<string, string>();
  const prodsByMerchant = new Map<string, number[]>();
  // The price range is what the store sells now: sold-out listings keep
  // their last price but count only as listings (DOS/Rate#1248).
  const livePricesByMerchant = new Map<string, number[]>();
  const productIdsByMerchant = new Map<string, string[]>();

  for (const p of products) {
    prodToMerchant.set(p.id, p.merchant_id);
    const list = prodsByMerchant.get(p.merchant_id) ?? [];
    const price = Number(p.price_current || 0);
    if (Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE) {
      list.push(price);
      if (
        !isOfferUnavailable({
          availability: toOfferAvailability(p.availability),
        })
      ) {
        const live = livePricesByMerchant.get(p.merchant_id) ?? [];
        live.push(price);
        livePricesByMerchant.set(p.merchant_id, live);
      }
    }
    prodsByMerchant.set(p.merchant_id, list);

    const idList = productIdsByMerchant.get(p.merchant_id) ?? [];
    idList.push(p.id);
    productIdsByMerchant.set(p.merchant_id, idList);
  }

  // Reviews are read for every store without a persisted breakdown, also
  // one with a stored score: the breakdown says whether reviews were
  // analysed, as on the profile, which reads them too (DOS/Rate#1258).
  const unscoredProductIds: string[] = [];
  for (const m of merchants) {
    if (!extractPersistedBreakdown(m)) {
      const mProdIds = productIdsByMerchant.get(m.id);
      if (mProdIds && mProdIds.length > 0) {
        unscoredProductIds.push(...mProdIds);
      }
    }
  }

  const mappedReviewsByMerchant = new Map<string, ReviewItem[]>();
  if (unscoredProductIds.length > 0) {
    const reviewRows = await fetchAllRowsInChunks(
      'reviews',
      unscoredProductIds,
      (chunk, from, to) =>
        supabase
          .from('reviews')
          .select(
            // rating_star and comment feed the complaint term (#671).
            'id, product_id, rating_star, comment, review_flags(verdict, flag_category, include_in_rating)'
          )
          .in('product_id', chunk)
          .order('id')
          .range(from, to)
    );

    for (const r of (reviewRows as unknown as Array<
      RawReviewRow & { product_id: string }
    >) || []) {
      const mId = prodToMerchant.get(r.product_id);
      if (!mId) continue;
      const rawVf = Array.isArray(r.review_flags)
        ? r.review_flags[0]
        : r.review_flags;
      const vf =
        rawVf && typeof rawVf === 'object' && !Array.isArray(rawVf)
          ? rawVf
          : null;
      const verdict = vf?.verdict ?? null;
      const flagCategory: ReviewFlagCategory =
        vf?.flag_category ||
        (verdict === 'fake'
          ? 'seeding_fake'
          : verdict === 'suspicious'
            ? 'low_value_coin_spam'
            : 'authentic');
      const includeInRating = resolveIncludeInRating(
        vf?.include_in_rating,
        flagCategory,
        verdict
      );
      const upvotes = Number(r.upvotes ?? 0);
      const downvotes = Number(r.downvotes ?? 0);
      const reports = Number(r.report_count ?? 0);

      const item: ReviewItem = {
        id: r.id,
        author_name: r.author_name || 'Khách hàng',
        rating_star: Number(r.rating_star || 5),
        comment: r.comment || '',
        variation: r.variation || null,
        created_at: r.created_at,
        reviewer_type: r.reviewer_type === 'expert' ? 'expert' : 'user',
        upvotes,
        downvotes,
        report_count: reports,
        helpfulness_weight: includeInRating
          ? Number(r.helpfulness_weight ?? 1)
          : 0,
        include_in_rating: includeInRating,
        criteria_ratings: r.criteria_ratings || {},
        verdict,
        fake_probability:
          vf?.fake_probability != null ? Number(vf.fake_probability) : null,
        flag_category: flagCategory,
        reason: vf?.reason || null,
        signals: vf?.signals || null,
        value_tier: parseReviewValueTier(r.value_tier),
      };

      const existing = mappedReviewsByMerchant.get(mId) ?? [];
      existing.push(item);
      mappedReviewsByMerchant.set(mId, existing);
    }
  }

  const results: MerchantSummary[] = merchants.map((m) => {
    const prices = prodsByMerchant.get(m.id) ?? [];
    const livePrices = livePricesByMerchant.get(m.id) ?? [];
    const persistedBreakdown = extractPersistedBreakdown(m);
    const mReviews = mappedReviewsByMerchant.get(m.id) ?? [];
    const dynamicRisk = persistedBreakdown
      ? null
      : computeDynamicReviewRisk(mReviews, {
          isOfficial: isStrictOfferOfficialFlag(m.is_official),
          platform: m.platform,
          followerCount: Number(m.follower_count) || 0,
        });
    const meta = (
      m.metadata && typeof m.metadata === 'object' && !Array.isArray(m.metadata)
        ? m.metadata
        : {}
    ) as Record<string, unknown>;
    const pricingRisk = extractMerchantPricingRisk(
      m.review_risk_breakdown,
      meta
    );
    const hasBaitWarning =
      extractMerchantBaitSignal(m.review_risk_breakdown, meta)
        .hasAnyBaitWarning || communityBaitSummaries.has(m.id);
    const rowRecord = m as unknown as Record<string, unknown>;
    const rowHasDosafeProvenance = hasDosafeProvenance(
      safeGetOwn(rowRecord, 'threat_source')
    );
    // Strict DOSafe provenance gate (#4817): never treat metadata.dosafe_risk_score
    // or stale merchants.risk_score without verified threat_source as DOSafe risk.
    const verifiedDosafeRisk =
      safeMapGet(dosafeByMerchantId, m.id) ??
      (rowHasDosafeProvenance
        ? (toOptionalRiskScore100(safeGetOwn(rowRecord, 'dosafe_risk_score')) ??
          toOptionalRiskScore100(m.risk_score))
        : null);
    const dosafeKnown = verifiedDosafeRisk !== null;
    const dosafeRisk = verifiedDosafeRisk;
    const persistedReviewRisk = persistedReviewRiskOf(m);
    // A stored score covers all of the seller's reviews: it wins over the
    // one computed here, as on the profile (#684).
    const effectiveReviewRisk =
      persistedBreakdown || hasStoredReviewRisk(m)
        ? persistedReviewRisk
        : Math.max(dynamicRisk?.reviewRiskScore ?? 0, persistedReviewRisk);
    const breakdown = persistedBreakdown ??
      dynamicRisk?.breakdown ?? {
        total_reviews: 0,
        authentic_count: 0,
        coin_spam_count: 0,
        seeding_fake_count: 0,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 0,
      };
    // The split's combined score when there is one; older metadata otherwise.
    const metaCombined =
      storedRiskSplit(m.review_risk_breakdown, m.metadata, m.review_risk_score)
        ?.combined ??
      (typeof meta.combined_risk_score === 'number' &&
      Number.isFinite(meta.combined_risk_score)
        ? toSafeRiskScore100(meta.combined_risk_score, 0)
        : null);
    // Only known signals count; none known is no score (DOS/Rate#1484).
    const { risk_score: combinedRisk, trust_score: trustScore } =
      merchantRiskFromSignals({
        dosafeKnown,
        dosafeRisk: dosafeRisk ?? 0,
        baseRisk: dosafeRisk ?? 0,
        // A stored importer score whose breakdown has no count still counts.
        reviewKnown:
          hasReviewRiskEvidence(breakdown) ||
          (hasStoredReviewRisk(m) &&
            hasReviewRiskEvidence(m.review_risk_breakdown)),
        reviewRisk: effectiveReviewRisk,
        storedCombined: metaCombined,
      });

    return {
      id: m.id,
      platform: m.platform,
      platform_shop_id: m.platform_shop_id,
      name: m.name,
      slug: m.slug || null,
      url:
        sanitizeOfferUrl(m.url) ||
        (m.platform === 'shopee' && m.platform_shop_id
          ? `https://shopee.vn/shop/${m.platform_shop_id}`
          : null),
      logo_url: extractMerchantLogoUrl(m),
      is_official: isStrictOfferOfficialFlag(m.is_official),
      rating_star:
        m.rating_star != null ? toSafeStarRating5(m.rating_star) : null,
      follower_count: toSafeNonNegativeVoteCount(m.follower_count, 100_000_000),
      location: m.location || null,
      dosafe_risk_score: dosafeRisk,
      dosafe_risk_known: dosafeKnown,
      pricing_risk_score: pricingRisk?.score ?? null,
      pricing_risk: pricingRisk,
      ...(hasBaitWarning ? { bait_price_warning: true } : {}),
      review_risk_score: effectiveReviewRisk,
      risk_score: combinedRisk,
      trust_score: trustScore,
      product_count: prices.length,
      min_price: minFiniteNumber(livePrices),
      max_price: maxFiniteNumber(livePrices),
      review_risk_breakdown: breakdown,
      updated_at: m.updated_at || m.created_at || null,
    };
  });

  return filterAndSortMerchants(
    results,
    safeParams as MerchantListFilterParams | undefined
  );
}

// Ids per in.() filter: a merchant can list hundreds of products, and one
// in.() with all of them overflows the gateway's request-line limit (#290).
const IN_FILTER_CHUNK_SIZE = 150;
// Tighter UUID budget for paginated review_analysis .in() chunks (DOS/Rate#4911).
const REVIEW_ANALYSIS_IN_CHUNK_SIZE = 100;

// Parallel price-history reads per merchant profile. Each one is a paged
// offers read plus chunked price_history reads, so a large store listing
// hundreds of models must not open them all at once (DOS/Rate#462).
const PRICE_HISTORY_CONCURRENCY = 6;

/** Runs `task` over `items` with at most `limit` in flight; rejects on the first failure. */
export async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  if (typeof task !== 'function') return;
  const denseItems = denseArrayValues<T>(items);
  if (denseItems.length === 0) return;
  const parsedLimit = safeFiniteNumber(limit);
  const safeLimit =
    parsedLimit !== null && parsedLimit >= 1
      ? Math.min(50, Math.floor(parsedLimit))
      : 1;
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < denseItems.length) {
      const item = denseItems[next++] as T;
      try {
        await task(item);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(safeLimit, denseItems.length) }, worker)
  );
}

/** Runs `read` per chunk of `ids` and concatenates the rows; any error throws. */
async function readInChunks(
  ids: readonly string[],
  what: string,
  read: (chunk: string[]) => PromiseLike<{
    data: unknown[] | null;
    error: { message?: string } | null;
    status?: number;
  }>
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let i = 0; i < ids.length; i += IN_FILTER_CHUNK_SIZE) {
    const rawRes: unknown = await read(ids.slice(i, i + IN_FILTER_CHUNK_SIZE));
    const data = assertRateQueryOk(rawRes, what, 'list');
    appendAllItems(rows, denseArrayValues<unknown>(data));
  }
  return rows;
}

/**
 * Per-master readers for a merchant profile's discount analysis. The server
 * layer passes the cached readers the product pages use (DOS/Rate#1217).
 */
export interface MerchantProfileMasterReaders {
  offers: (masterId: string) => Promise<MerchantOffer[]>;
  priceHistory: (
    masterId: string,
    offers: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary>;
}

const UNCACHED_MASTER_READERS: MerchantProfileMasterReaders = {
  offers: (masterId) => getMasterProductOffers(masterId),
  // Only byOffer is used here: skip the all-time low/high reads.
  priceHistory: (masterId, offers) =>
    getMasterProductPriceHistory(masterId, offers, { allTime: false }),
};

/**
 * A merchant profile without its listings' discount analysis, plus the master
 * each listing belongs to (published or not), so the analysis can be added
 * after the profile leaves the Data Cache.
 */
export interface MerchantProfileBase {
  profile: MerchantProfileDetail;
  listingMasterIds: Record<string, string>;
}

/**
 * Fetch detailed profile for a single Merchant by UUID id, slug, or platform_shop_id,
 * including all listings with Fake Discount verdicts and buyer reviews with AI flags.
 */
export async function getMerchantProfileById(
  idOrSlug: string
): Promise<MerchantProfileDetail | null> {
  const base = await getMerchantProfileBase(idOrSlug);
  return base
    ? attachMerchantDiscountAnalysis(base, UNCACHED_MASTER_READERS)
    : null;
}

export interface MerchantDiscountAnalysisWindow {
  /** Zero-based index into `base.profile.listings` (default 0). */
  readonly offset?: number;
  /** Maximum number of listings in `base.profile.listings` to analyse. */
  readonly limit: number;
}

export interface AttachMerchantDiscountAnalysisOptions {
  /**
   * When provided, computes discount analysis only for buyable listings in
   * `[offset, offset + limit)` of `base.profile.listings` instead of every
   * master on the merchant (DOS/Rate#4302). Listings outside the window stay
   * in base stored-price order with `discount_analysis: null` so pagination
   * boundaries never drift across pages. Merchant-level `min_price` and
   * `max_price` still span all valid buyable listings (analyzed prices inside
   * the window, stored base prices outside) (DOS/Rate#4322).
   */
  readonly window?: MerchantDiscountAnalysisWindow;
}

/**
 * Adds each listing's discount analysis, read per master through `readers`.
 * Runs outside the profile's own cache entry: a nested unstable_cache skips
 * the cache read, so the product pages' warm entries are reachable only from
 * here (DOS/Rate#1217). A failed read throws, never a profile without its
 * analysis (DOS/Rate#329).
 */
export async function attachMerchantDiscountAnalysis(
  base: MerchantProfileBase,
  readers: MerchantProfileMasterReaders,
  options?: AttachMerchantDiscountAnalysisOptions
): Promise<MerchantProfileDetail> {
  const rawWindow =
    isPlainOrDelegatedRecord(options) &&
    isPlainOrDelegatedRecord(safeGetOwn(options, 'window'))
      ? (safeGetOwn(options, 'window') as Record<string, unknown>)
      : null;
  const rawLimit = rawWindow
    ? safeFiniteNumber(safeGetOwn(rawWindow, 'limit'))
    : null;
  const hasWindow = rawLimit !== null && rawLimit >= 0;
  const totalListings = base.profile.listings.length;
  const rawOffset =
    hasWindow && rawWindow
      ? safeFiniteNumber(safeGetOwn(rawWindow, 'offset'))
      : null;
  const windowStart = hasWindow
    ? Math.min(
        totalListings,
        rawOffset !== null && rawOffset >= 0 ? Math.floor(rawOffset) : 0
      )
    : 0;
  const windowEnd = hasWindow
    ? Math.min(totalListings, windowStart + Math.floor(rawLimit))
    : totalListings;

  const targetListings = hasWindow
    ? base.profile.listings.slice(windowStart, windowEnd)
    : base.profile.listings;
  const masterIdSet = new Set<string>();
  for (const listing of targetListings) {
    // A sold-out listing gets no verdict (DOS/Rate#1248): skip reading
    // offers/price history for masters that only have unavailable listings.
    if (isOfferUnavailable(listing)) continue;
    const masterId = Object.hasOwn(base.listingMasterIds, listing.id)
      ? base.listingMasterIds[listing.id]
      : undefined;
    if (masterId) masterIdSet.add(masterId);
  }
  const masterIds = Array.from(masterIdSet);
  const discountByOfferId = new Map<string, OfferDiscountAnalysis>();
  await forEachWithConcurrency(
    masterIds,
    PRICE_HISTORY_CONCURRENCY,
    async (masterId) => {
      const offers = await readers.offers(masterId);
      const ph = await readers.priceHistory(masterId, offers);
      for (const [offerId, analysis] of Object.entries(ph.byOffer)) {
        discountByOfferId.set(offerId, analysis);
      }
    }
  );
  // A listing with a verdict shows the price the verdict was computed on: the
  // profile entry and the price-history entry expire apart, and an old price
  // next to a verdict quoting the new one would contradict itself
  // (DOS/Rate#1240). A verdict's price is always a valid one. Stock, rating
  // and title stay as the profile read them.
  const applyAnalysis = (listing: MerchantProductListing) => {
    // A sold-out listing's last price is no deal and no historical low
    // (DOS/Rate#1248): it gets no verdict.
    const analysis = isOfferUnavailable(listing)
      ? null
      : discountByOfferId.get(listing.id) || null;
    return {
      ...listing,
      ...(analysis
        ? {
            price_current: analysis.price_current,
            price_original: analysis.price_original,
          }
        : {}),
      discount_analysis: analysis,
    };
  };
  const compareListings = (
    a: MerchantProductListing,
    b: MerchantProductListing
  ) =>
    Number(isOfferUnavailable(a)) - Number(isOfferUnavailable(b)) ||
    a.price_current - b.price_current;

  const toUnanalyzedListing = (
    listing: MerchantProductListing
  ): MerchantProductListing => ({
    ...listing,
    discount_analysis: null,
  });

  const analyzedWindow = hasWindow
    ? targetListings.map(applyAnalysis).sort(compareListings)
    : [];
  const listings = hasWindow
    ? [
        ...base.profile.listings.slice(0, windowStart).map(toUnanalyzedListing),
        // Windowed mode (DOS/Rate#4302): keep page boundaries anchored to the
        // base stored-price order while sorting displayed prices inside the
        // analyzed window.
        ...analyzedWindow,
        ...base.profile.listings.slice(windowEnd).map(toUnanalyzedListing),
      ]
    : base.profile.listings
        .map(applyAnalysis)
        // Stable: equal prices keep the profile's id order. Sold-out last.
        .sort(compareListings);
  // Compute merchant-level min_price/max_price across all valid buyable
  // listings (analyzed prices inside the active window, stored base prices
  // outside it) so paginated requests report a consistent whole-merchant price
  // range while preserving windowed discount analysis (DOS/Rate#4322).
  const prices = listings
    .filter((l) => !isOfferUnavailable(l))
    .map((l) => l.price_current)
    .filter((p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE);
  return {
    ...base.profile,
    min_price: minFiniteNumber(prices),
    max_price: maxFiniteNumber(prices),
    listings,
  };
}

export interface MerchantProfileOfferAuditResult {
  readonly activeOfferCount: number;
  readonly fakeDiscountCount: number;
  readonly hasUnauditedDiscount: boolean;
}

export interface AuditMerchantProfileOffersOptions {
  readonly maxMasters?: number;
  readonly timeoutMs?: number;
}

const DEFAULT_MERCHANT_OFFER_AUDIT_MAX_MASTERS = 24;
const DEFAULT_MERCHANT_OFFER_AUDIT_TIMEOUT_MS = 1_500;

/**
 * Audits current new-unit strikethrough listings of a merchant profile for
 * fake/suspicious discounts independently of the 10-row UI display window.
 * Bounded by `maxMasters` and `timeoutMs` so large stores never re-introduce
 * unbounded SSR fan-out (#4302): skipped, over-cap, or errored masters mark
 * `hasUnauditedDiscount = true` (fail-closed for `verified_safe`) without
 * failing the page render.
 */
export async function auditMerchantProfileOffers(
  base: MerchantProfileBase,
  readers: MerchantProfileMasterReaders,
  options?: AuditMerchantProfileOffersOptions
): Promise<MerchantProfileOfferAuditResult> {
  const maxMasters =
    typeof options?.maxMasters === 'number' &&
    Number.isFinite(options.maxMasters) &&
    options.maxMasters >= 0
      ? Math.floor(options.maxMasters)
      : DEFAULT_MERCHANT_OFFER_AUDIT_MAX_MASTERS;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
      ? options.timeoutMs
      : DEFAULT_MERCHANT_OFFER_AUDIT_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;

  const activeListings = base.profile.listings.filter((l) => isOfferCurrent(l));
  const activeOfferCount = activeListings.length;
  // Non-new / already-activated listings are excluded from new-unit price
  // history (`byOffer`), so they must not permanently mark a clean merchant as
  // having unaudited discounts (DOS/Rate#4818).
  const discountedListings = activeListings.filter((l) => {
    if (isOfferNonNew(l)) return false;
    const current =
      typeof l.price_current === 'number' && Number.isFinite(l.price_current)
        ? Math.max(0, l.price_current)
        : 0;
    return (
      typeof l.price_original === 'number' &&
      Number.isFinite(l.price_original) &&
      l.price_original > current
    );
  });

  if (discountedListings.length === 0) {
    return {
      activeOfferCount,
      fakeDiscountCount: 0,
      hasUnauditedDiscount: false,
    };
  }

  let hasUnauditedDiscount = false;
  const masterIdSet = new Set<string>();
  for (const listing of discountedListings) {
    const masterId = Object.hasOwn(base.listingMasterIds, listing.id)
      ? base.listingMasterIds[listing.id]
      : undefined;
    if (masterId) {
      masterIdSet.add(masterId);
    } else {
      hasUnauditedDiscount = true;
    }
  }

  const allMasterIds = Array.from(masterIdSet);
  const cappedMasterIds =
    allMasterIds.length > maxMasters
      ? allMasterIds.slice(0, maxMasters)
      : allMasterIds;
  if (allMasterIds.length > maxMasters) {
    hasUnauditedDiscount = true;
  }

  const discountByOfferId = new Map<string, OfferDiscountAnalysis>();
  let timedOut = false;
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  const workPromise = forEachWithConcurrency(
    cappedMasterIds,
    PRICE_HISTORY_CONCURRENCY,
    async (masterId) => {
      if (timedOut || Date.now() >= deadlineMs) {
        hasUnauditedDiscount = true;
        return;
      }
      try {
        const offers = await readers.offers(masterId);
        if (timedOut || Date.now() >= deadlineMs) {
          hasUnauditedDiscount = true;
          return;
        }
        const ph = await readers.priceHistory(masterId, offers);
        if (timedOut) return;
        for (const [offerId, analysis] of Object.entries(ph.byOffer)) {
          discountByOfferId.set(offerId, analysis);
        }
      } catch {
        if (!timedOut) hasUnauditedDiscount = true;
      }
    }
  );
  // Prevent unhandled rejection if workPromise settles after timeout.
  workPromise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      hasUnauditedDiscount = true;
      resolve('timeout');
    }, remainingMs);
  });
  try {
    await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  let fakeDiscountCount = 0;
  for (const listing of discountedListings) {
    const analysis = discountByOfferId.get(listing.id) ?? null;
    if (!analysis?.verdict) {
      hasUnauditedDiscount = true;
      continue;
    }
    if (
      analysis.verdict === 'fake_discount' ||
      analysis.verdict === 'suspicious_discount'
    ) {
      fakeDiscountCount += 1;
    }
  }

  return {
    activeOfferCount,
    fakeDiscountCount,
    hasUnauditedDiscount,
  };
}

// Linear single-pass check for merchant UUIDs, slugs, and dotted handles
// (e.g. `anker.vn`, `viettel.store`); `..` and trailing `.` are rejected below.
const MERCHANT_IDENTIFIER_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function sanitizeMerchantLookupIdentifier(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 256) return '';
  const cleaned = raw.trim();
  const lower = cleaned.toLowerCase();
  if (
    cleaned.length === 0 ||
    cleaned.length > 120 ||
    !MERCHANT_IDENTIFIER_REGEX.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    SENTINEL_RATE_API_TOKENS.has(lower) ||
    UNSAFE_KEYS.has(lower)
  ) {
    return '';
  }
  return cleaned;
}

function quotePostgrestFilterLiteral(token: string): string {
  return `"${token.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The merchant profile without discount analysis; see MerchantProfileBase. */
export async function getMerchantProfileBase(
  idOrSlug: string
): Promise<MerchantProfileBase | null> {
  const cleaned = sanitizeMerchantLookupIdentifier(idOrSlug);
  if (!cleaned) return null;

  const supabase = getRateClient();
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      cleaned
    );

  const selectCols =
    'id, platform, platform_shop_id, name, slug, url, is_official, rating_star, follower_count, location, risk_score, review_risk_score, review_risk_breakdown, metadata, created_at, updated_at';

  // Secondary reads throw too: a profile with silently empty listings or
  // reviews would otherwise be cached as if it were true (DOS/Rate#329).
  // Paged: retailers can list more than PostgREST's 1000-row cap.
  const readListings = (merchantId: string, logFailure = true) =>
    fetchAllRows(
      'merchant listings',
      (from, to) =>
        supabase
          .from('products')
          .select(
            'id, merchant_id, platform, platform_item_id, title, price_current, price_original, currency, stock, historical_sold, historical_sold_display, rating_star, rating_count, images, url, cluster_id, availability, last_crawled_at'
          )
          .eq('merchant_id', merchantId)
          .order('price_current', { ascending: true })
          .order('id')
          .range(from, to),
      undefined,
      logFailure
    );

  let merchantRow: RawMerchantSafeRow | null = null;
  // A UUID is almost always the merchant's own id: read its listings while
  // the merchant row loads instead of after it, one round trip fewer on a
  // cold render (DOS/Rate#1217). Used only when the id matches.
  let listingsByUuid: Promise<unknown[]> | null = null;

  if (isUuid) {
    // Unlogged: a UUID that is no merchant id discards this read, failed or
    // not (DOS/Rate#1240). A failure is logged below if the read is used.
    listingsByUuid = readListings(cleaned, false);
    // Settled here so a failure is never unhandled while the merchant loads;
    // it is rethrown below when these listings are used.
    listingsByUuid.catch(() => undefined);
    const rawRes: unknown = await supabase
      .from('merchants')
      .select(selectCols)
      .eq('id', cleaned)
      .maybeSingle();
    const data = assertRateQueryOk(rawRes, 'merchant', 'maybeSingle');
    merchantRow = data ? (data as unknown as RawMerchantSafeRow) : null;
  }

  if (!merchantRow) {
    const quoted = quotePostgrestFilterLiteral(cleaned);
    const rawRes: unknown = await supabase
      .from('merchants')
      .select(selectCols)
      .or(`slug.eq.${quoted},platform_shop_id.eq.${quoted}`)
      .limit(1)
      .maybeSingle();
    const data = assertRateQueryOk(rawRes, 'merchant', 'maybeSingle');
    merchantRow = data ? (data as unknown as RawMerchantSafeRow) : null;
  }

  if (!merchantRow) {
    return null;
  }

  const merchantId = merchantRow.id;
  const prodRows =
    listingsByUuid && merchantId.toLowerCase() === cleaned.toLowerCase()
      ? await listingsByUuid.catch((err: unknown) => {
          log.error('paged read failed', {
            table: 'merchant listings',
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        })
      : await readListings(merchantId);

  const rawProducts = prodRows as unknown as RawProductRow[];
  const clusterIds = Array.from(
    new Set(rawProducts.map((p) => p.cluster_id).filter(Boolean))
  ) as string[];
  const [masterRows, catsRes, dosafeByMerchantId] = await Promise.all([
    // Published only: the product page serves no other status, so a draft
    // master would be linked to a 404 (DOS/Rate#769). Its listings show as
    // unclustered.
    readInChunks(clusterIds, 'merchant profile', (chunk) =>
      supabase
        .from('master_products')
        .select(
          'id, slug, name, model, brand, category_id, metadata, specifications, min_price, max_price, merchant_count, updated_at'
        )
        .in('id', chunk)
        .eq('status', 'published')
    ),
    supabase.from('categories').select('id, slug'),
    fetchDosafeProvenanceByMerchantIds([merchantId]),
  ]);
  // Reviews of a listing whose product is not published (draft, archived) stay
  // out, as on the product's own review paths (DOS/Rate#1309); an unclustered
  // listing's reviews show.
  const publishedMasterIds = new Set(
    (masterRows as Array<{ id: string }>).map((m) => m.id)
  );
  const productIds = rawProducts
    .filter((p) => !p.cluster_id || publishedMasterIds.has(p.cluster_id))
    .map((p) => p.id);
  const reviewRows = await readInChunks(
    productIds,
    'merchant profile',
    (chunk) =>
      supabase
        .from('reviews')
        .select(REVIEW_SELECT)
        .in('product_id', chunk)
        .order('created_at', { ascending: false })
        .limit(60)
  );
  const catRows = assertRateQueryOk(catsRes, 'merchant profile', 'list');
  const masterRes = { data: masterRows };
  // Each chunk returns its newest 60; keep the newest 60 overall.
  const reviewsRes = {
    data: (reviewRows as Array<{ created_at?: string | null }>)
      .sort(
        (a, b) =>
          (Date.parse(b.created_at ?? '') || 0) -
          (Date.parse(a.created_at ?? '') || 0)
      )
      .slice(0, 60),
  };

  const catSlugById = new Map<string, string>();
  for (const c of denseArrayValues<unknown>(catRows)) {
    if (!isPlainOrDelegatedRecord(c)) continue;
    const id = safeGetOwn(c, 'id');
    const slug = safeGetOwn(c, 'slug');
    if (typeof id === 'string' && typeof slug === 'string') {
      catSlugById.set(id, slug);
    }
  }

  const masterById = new Map<
    string,
    NonNullable<MerchantProductListing['master_product']>
  >();

  for (const m of (masterRes.data || []) as Array<{
    id: string;
    slug: string;
    name: string;
    model?: string | null;
    brand: string;
    category_id: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?: Record<string, unknown> | null;
    min_price: number | string;
    max_price: number | string;
    merchant_count: number | null;
    updated_at?: string | null;
  }>) {
    const categorySlug = getMasterProductCategorySlug(m, catSlugById);
    const displayNames = buildLocalizedDisplayNames(m, { categorySlug });
    masterById.set(m.id, {
      id: m.id,
      slug: m.slug,
      name: m.name,
      ...(displayNames ? { display_names: displayNames } : {}),
      brand: isPlaceCategorySlug(categorySlug)
        ? displayPlaceBrand(m.brand)
        : m.brand,
      category_slug: categorySlug,
      market_min_price: Number(m.min_price || 0),
      market_max_price: Number(m.max_price || 0),
      merchant_count: Number(m.merchant_count || 0),
      updated_at: toOptionalOfferIsoTimestamp(m.updated_at),
    });
  }

  const listings: MerchantProductListing[] = rawProducts.map((p) => {
    const masterInfo = p.cluster_id
      ? masterById.get(p.cluster_id) || null
      : null;
    const listingCurrency = normalizePriceCurrency(p.currency);
    const priceCurrent = toSafeOfferPrice(p.price_current, listingCurrency);
    return {
      id: p.id,
      platform: p.platform,
      platform_item_id: p.platform_item_id,
      title: p.title,
      price_current: priceCurrent,
      price_original: normalizeOfferOriginalPrice(
        priceCurrent,
        p.price_original,
        listingCurrency
      ),
      currency: listingCurrency,
      stock: toSafeNonNegativeVoteCount(p.stock, 10_000_000),
      historical_sold: toSafeNonNegativeVoteCount(
        p.historical_sold,
        100_000_000
      ),
      historical_sold_display:
        typeof p.historical_sold_display === 'string' &&
        p.historical_sold_display.trim()
          ? p.historical_sold_display.trim()
          : null,
      rating_star: toSafeStarRating5(p.rating_star),
      rating_count: toSafeNonNegativeVoteCount(p.rating_count, 100_000_000),
      url: sanitizeOfferUrl(p.url),
      image: firstImageUrl(p.images),
      availability: toOfferAvailability(p.availability),
      observed_at: toOptionalOfferIsoTimestamp(p.last_crawled_at),
      master_product: masterInfo,
      discount_analysis: null,
    };
  });
  // Sold-out listings keep their last price: listed after the buyable ones,
  // as on the product page (DOS/Rate#1248). Stable, so price order stays.
  listings.sort(
    (a, b) => Number(isOfferUnavailable(a)) - Number(isOfferUnavailable(b))
  );

  const prodById = new Map(listings.map((l) => [l.id, l]));
  const recentReviews: MerchantProfileDetail['recent_reviews'] = (
    (reviewsRes.data || []) as unknown as Array<
      RawReviewRow & { product_id: string }
    >
  ).map((r) => {
    const rawVf = Array.isArray(r.review_flags)
      ? r.review_flags[0]
      : r.review_flags;
    const vf =
      rawVf && typeof rawVf === 'object' && !Array.isArray(rawVf)
        ? rawVf
        : null;
    const verdict = vf?.verdict ?? null;
    const flagCategory: ReviewFlagCategory =
      vf?.flag_category ||
      (verdict === 'fake'
        ? 'seeding_fake'
        : verdict === 'suspicious'
          ? 'low_value_coin_spam'
          : 'authentic');
    const includeInRating = resolveIncludeInRating(
      vf?.include_in_rating,
      flagCategory,
      verdict
    );
    const upvotes = Number(r.upvotes ?? 0);
    const downvotes = Number(r.downvotes ?? 0);
    const reports = Number(r.report_count ?? 0);
    const computedWeight =
      r.helpfulness_weight != null
        ? Number(r.helpfulness_weight)
        : computeJReviewsWeight({
            upvotes,
            downvotes,
            reports,
            flagCategory,
            verdict,
            includeInRating,
          });
    const prod = prodById.get(r.product_id);
    const platformCreatedAt = sanitizeReviewTimestamp(r.platform_created_at);

    const item: MerchantProfileDetail['recent_reviews'][number] = {
      id: r.id,
      product_id: r.product_id,
      product_title: prod?.title || 'Sản phẩm niêm yết',
      ...(prod?.master_product?.display_names
        ? { product_display_names: prod.master_product.display_names }
        : {}),
      master_slug: prod?.master_product?.slug || null,
      master_category_slug: prod?.master_product?.category_slug || null,
      author_name: r.author_name || 'Khách hàng',
      rating_star: Number(r.rating_star || 5),
      comment: r.comment || '',
      variation: r.variation || null,
      created_at: r.created_at,
      ...(platformCreatedAt ? { platform_created_at: platformCreatedAt } : {}),
      origin:
        r.origin === 'community' || r.origin === 'crawl' ? r.origin : null,
      reviewer_type: r.reviewer_type === 'expert' ? 'expert' : 'user',
      upvotes,
      downvotes,
      report_count: reports,
      helpfulness_weight: includeInRating ? computedWeight : 0,
      include_in_rating: includeInRating,
      criteria_ratings: r.criteria_ratings || {},
      verdict,
      fake_probability:
        vf?.fake_probability != null ? Number(vf.fake_probability) : null,
      flag_category: flagCategory,
      reason: vf?.reason || null,
      signals: vf?.signals || null,
      value_tier: parseReviewValueTier(r.value_tier),
    };
    item.trust_assessment = evaluateReviewTrustAssessment(item, {
      verdict: r.verdict,
      points: r.review_points,
    });
    return item;
  });

  const persistedBreakdown = extractPersistedBreakdown(merchantRow);
  const dynamicRisk = computeDynamicReviewRisk(recentReviews, {
    isOfficial: isStrictOfferOfficialFlag(merchantRow.is_official),
    platform: merchantRow.platform,
    followerCount: Number(merchantRow.follower_count) || 0,
  });
  const meta = (
    merchantRow.metadata &&
    typeof merchantRow.metadata === 'object' &&
    !Array.isArray(merchantRow.metadata)
      ? merchantRow.metadata
      : {}
  ) as Record<string, unknown>;
  const pricingRisk = extractMerchantPricingRisk(
    merchantRow.review_risk_breakdown,
    meta
  );
  const merchantRowRecord = merchantRow as unknown as Record<string, unknown>;
  const rowHasDosafeProvenance = hasDosafeProvenance(
    safeGetOwn(merchantRowRecord, 'threat_source')
  );
  // Strict DOSafe provenance gate (#4817): never treat metadata.dosafe_risk_score
  // or stale merchants.risk_score without verified threat_source as DOSafe risk.
  const verifiedDosafeRisk =
    safeMapGet(dosafeByMerchantId, merchantRow.id) ??
    (rowHasDosafeProvenance
      ? (toOptionalRiskScore100(
          safeGetOwn(merchantRowRecord, 'dosafe_risk_score')
        ) ?? toOptionalRiskScore100(merchantRow.risk_score))
      : null);
  const dosafeKnown = verifiedDosafeRisk !== null;
  const dosafeRisk = verifiedDosafeRisk;
  const persistedReviewRisk = persistedReviewRiskOf(merchantRow);
  // A persisted importer score covers all of the seller's reviews; the dynamic
  // one only the newest page. Use the persisted score when there is one, as
  // the merchant list and offer cards do (#684).
  const effectiveReviewRisk =
    persistedBreakdown || hasStoredReviewRisk(merchantRow)
      ? persistedReviewRisk
      : Math.max(dynamicRisk.reviewRiskScore, persistedReviewRisk);
  const breakdown = persistedBreakdown ?? dynamicRisk.breakdown;
  // The split's combined score when there is one; older metadata otherwise.
  const metaCombined =
    storedRiskSplit(
      merchantRow.review_risk_breakdown,
      merchantRow.metadata,
      merchantRow.review_risk_score
    )?.combined ??
    (typeof meta.combined_risk_score === 'number' &&
    Number.isFinite(meta.combined_risk_score)
      ? toSafeRiskScore100(meta.combined_risk_score, 0)
      : null);
  // Only known signals count; none known is no score (DOS/Rate#1484).
  const { risk_score: combinedRisk, trust_score: trustScore } =
    merchantRiskFromSignals({
      dosafeKnown,
      dosafeRisk: dosafeRisk ?? 0,
      baseRisk: dosafeRisk ?? 0,
      // A stored importer score whose breakdown has no count still counts.
      reviewKnown:
        hasReviewRiskEvidence(breakdown) ||
        (hasStoredReviewRisk(merchantRow) &&
          hasReviewRiskEvidence(merchantRow.review_risk_breakdown)),
      reviewRisk: effectiveReviewRisk,
      storedCombined: metaCombined,
    });
  // The store's price range is what it sells now: sold-out listings are out.
  const prices = listings
    .filter((l) => !isOfferUnavailable(l))
    .map((l) => l.price_current)
    .filter((p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE);

  const profile: MerchantProfileDetail = {
    id: merchantRow.id,
    platform: merchantRow.platform,
    platform_shop_id: merchantRow.platform_shop_id,
    name: merchantRow.name,
    slug: merchantRow.slug || null,
    url:
      sanitizeOfferUrl(merchantRow.url) ||
      (merchantRow.platform === 'shopee' && merchantRow.platform_shop_id
        ? `https://shopee.vn/shop/${merchantRow.platform_shop_id}`
        : null),
    logo_url: extractMerchantLogoUrl(merchantRow),
    is_official: isStrictOfferOfficialFlag(merchantRow.is_official),
    rating_star:
      merchantRow.rating_star != null
        ? toSafeStarRating5(merchantRow.rating_star)
        : null,
    follower_count: toSafeNonNegativeVoteCount(
      merchantRow.follower_count,
      100_000_000
    ),
    location: merchantRow.location || null,
    dosafe_risk_score: dosafeRisk,
    dosafe_risk_known: dosafeKnown,
    pricing_risk_score: pricingRisk?.score ?? null,
    pricing_risk: pricingRisk,
    review_risk_score: effectiveReviewRisk,
    risk_score: combinedRisk,
    trust_score: trustScore,
    product_count: listings.length,
    min_price: minFiniteNumber(prices),
    max_price: maxFiniteNumber(prices),
    review_risk_breakdown: breakdown,
    bait_price_signal: mergeCommunityBaitSummary(
      extractMerchantBaitSignal(
        merchantRow.review_risk_breakdown,
        merchantRow.metadata
      ),
      (
        await fetchMerchantBaitReportSummaries([merchantRow.id], {
          failClosed: true,
        })
      ).get(merchantRow.id)
    ),
    updated_at: merchantRow.updated_at || merchantRow.created_at || null,
    listings,
    recent_reviews: recentReviews,
  };

  const listingMasterIds: Record<string, string> = {};
  for (const p of rawProducts) {
    if (p.cluster_id) setSafeOwnProperty(listingMasterIds, p.id, p.cluster_id);
  }
  return { profile, listingMasterIds };
}

/** Counters shown when platform stats cannot be read; never cached. */
export const EMPTY_RATE_PLATFORM_STATS: RatePlatformStats = {
  masterProductsCount: 0,
  listingsCount: 0,
  merchantsCount: 0,
  priceObservationsCount: 0,
  totalReviewsCount: 0,
  authenticReviewsCount: 0,
  filteredSeedingCount: 0,
  authenticRatioPct: 100,
  categoriesWithCounts: [],
  recentReviewsSample: [],
};

/**
 * Fetch live platform statistics, category product counts, and recent verified/flagged
 * reviews from the `rate` schema to power the Homepage with 100% real database data.
 */
/**
 * Stored reviews the analyser kept out of the rating, per master product id
 * (DOS/Rate#1139). Same rule as the platform's filteredSeedingCount below:
 * include_in_rating false, or NULL with a flagged category or a fake verdict,
 * and never a review still pending analysis. Masters with none are absent.
 * The leaderboard must not derive this from master_products.total_reviews,
 * which is the marketplaces' own rating count, not reviews Rate read.
 */
export async function getFilteredReviewCountsByMaster(): Promise<
  Record<string, number>
> {
  const supabase = getRateClient();
  const [explicitRows, derivedRows] = await Promise.all([
    fetchAllRows<{ review_id: string }>('filtered review flags', (from, to) =>
      supabase
        .from('review_flags')
        .select('review_id')
        .eq('include_in_rating', false)
        .or('verdict.is.null,verdict.neq.unanalyzed')
        .order('review_id')
        .range(from, to)
    ),
    fetchAllRows<{ review_id: string }>('filtered review flags', (from, to) =>
      supabase
        .from('review_flags')
        .select('review_id')
        .is('include_in_rating', null)
        .or(
          'and(flag_category.neq.authentic,or(verdict.is.null,verdict.neq.unanalyzed)),verdict.eq.fake,and(flag_category.is.null,verdict.eq.suspicious)'
        )
        .order('review_id')
        .range(from, to)
    ),
  ]);
  const reviewIds = Array.from(
    new Set(
      [...explicitRows, ...derivedRows]
        .map((r) => String(r.review_id ?? ''))
        .filter(Boolean)
    )
  );
  if (reviewIds.length === 0) return {};

  const reviewRows = await fetchAllRowsInChunks<{
    id: string;
    product_id: string | null;
  }>('filtered reviews', reviewIds, (chunk, from, to) =>
    supabase
      .from('reviews')
      .select('id, product_id')
      .in('id', chunk)
      .order('id')
      .range(from, to)
  );
  const productIds = Array.from(
    new Set(reviewRows.map((r) => String(r.product_id ?? '')).filter(Boolean))
  );
  if (productIds.length === 0) return {};

  const productRows = await fetchAllRowsInChunks<{
    id: string;
    cluster_id: string | null;
  }>('filtered review products', productIds, (chunk, from, to) =>
    supabase
      .from('products')
      .select('id, cluster_id')
      .in('id', chunk)
      .order('id')
      .range(from, to)
  );
  const masterByProduct = new Map(
    productRows.map((p) => [String(p.id), String(p.cluster_id ?? '')])
  );

  const counts: Record<string, number> = {};
  for (const r of reviewRows) {
    const masterId = masterByProduct.get(String(r.product_id ?? ''));
    if (!masterId || UNSAFE_KEYS.has(masterId)) continue;
    const prev = Object.hasOwn(counts, masterId) ? (counts[masterId] ?? 0) : 0;
    setSafeOwnProperty(counts, masterId, prev + 1);
  }
  return counts;
}

async function loadCatalogEntryCounts(
  masterRows: ReadonlyArray<{
    id: string;
    slug: string;
    category_id: string | null;
    authentic_review_count?: number | string | null;
    metadata?: Record<string, unknown> | null;
    specifications?: Record<string, unknown> | null;
  }>,
  catSlugById: ReadonlyMap<string, string>,
  catIdBySlug: ReadonlyMap<string, string>
): Promise<{
  entryCounts: Map<string, number>;
  reviewCounts: Map<string, number>;
} | null> {
  try {
    const linkRows = (await fetchAllRows(
      'catalog entry links',
      (from, to) =>
        untypedRate()
          .from('master_products')
          .select('id, item_id')
          .eq('status', 'published')
          .order('id')
          .range(from, to)
          .then(
            throwIfItemSchemaMissing('catalog entry links')
          ) as unknown as PromiseLike<{
          data: unknown[] | null;
          error: { message: string } | null;
        }>
    )) as Array<{ id?: unknown; item_id?: unknown }>;
    const itemIdByMaster = new Map<string, string>();
    for (const r of linkRows) {
      const itemId = sanitizeRateEntityId(r.item_id);
      if (itemId) itemIdByMaster.set(String(r.id ?? ''), itemId);
    }
    const linkedIds = Array.from(new Set(itemIdByMaster.values()));
    const publishedItemIds = new Set<string>();
    const itemReviewCountById = new Map<string, number>();
    if (linkedIds.length > 0) {
      const itemRows = (await readInChunks(
        linkedIds,
        'catalog entry items',
        (chunk) =>
          untypedRate()
            .from('items')
            .select('id, authentic_review_count')
            .in('id', chunk)
            .eq('status', 'published')
            .then(
              throwIfItemSchemaMissing('catalog entry items')
            ) as PromiseLike<{
            data: unknown[] | null;
            error: { message?: string } | null;
          }>
      )) as Array<{ id?: unknown; authentic_review_count?: unknown }>;
      for (const r of itemRows) {
        const id = sanitizeRateEntityId(r.id);
        if (!id) continue;
        publishedItemIds.add(id);
        if (
          r.authentic_review_count !== undefined &&
          r.authentic_review_count !== null
        ) {
          itemReviewCountById.set(
            id,
            Math.trunc(toNonNegative(r.authentic_review_count))
          );
        }
      }
    }
    const normalizedEntries = masterRows.map((m) => {
      const resolvedSlug = getMasterProductCategorySlug(m, catSlugById);
      return {
        id: m.id,
        categoryId:
          (m.category_id && catSlugById.has(m.category_id)
            ? m.category_id
            : null) ?? catIdBySlug.get(resolvedSlug),
        itemId: itemIdByMaster.get(m.id) ?? null,
        authenticReviewCount: m.authentic_review_count ?? null,
      };
    });
    return {
      entryCounts: countCatalogEntriesByCategory(
        normalizedEntries,
        publishedItemIds
      ),
      reviewCounts: sumCatalogEntryReviewsByCategory(
        normalizedEntries,
        publishedItemIds,
        itemReviewCountById
      ),
    };
  } catch (error) {
    log.warn('catalog entry counts fell back to variants', {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function getRatePlatformStats(): Promise<RatePlatformStats> {
  const supabase = getRateClient();

  const [
    catsRes,
    masterRes,
    prodsCountRes,
    merchantsRes,
    priceHistCountRes,
    reviewsCountRes,
    reviewIdsRes,
    unanalyzedCountRes,
    filteredExplicitCountRes,
    filteredDerivedCountRes,
  ] = await Promise.all([
    supabase
      .from('categories')
      .select('id, parent_id, name, slug, icon, display_order')
      .order('display_order', { ascending: true }),
    fetchAllRows('master_products', (from, to) =>
      supabase
        .from('master_products')
        .select(
          'id, slug, name, brand, model, category_id, thumbnail, images, authentic_review_count, key_specs, metadata, specifications'
        )
        .eq('status', 'published')
        .order('id')
        .range(from, to)
    ).then((data) => ({ data })),
    supabase.from('products').select('id', { count: 'exact', head: true }),
    supabase.from('merchants').select('id', { count: 'exact', head: true }),
    supabase
      .from('price_history')
      .select('id', { count: 'estimated', head: true }),
    supabase.from('reviews').select('id', { count: 'exact', head: true }),
    // Two-step newest-60 review lookup (DOS/Rate#4153): read ordered IDs first
    // without REVIEW_SELECT embeds so Postgres sorts and limits on reviews
    // before joining review_flags and review_points.
    supabase
      .from('reviews')
      .select('id')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(60),
    // Platform-wide review verdict counts (DOS/Rate#455), with the same rules
    // as the per-review mapping below: a review without a flag row counts as
    // authentic, 'unanalyzed' counts as neither, and include_in_rating decides
    // the rest (a NULL include_in_rating falls back to the flag category,
    // derived from the verdict when the category is NULL). review_id is the
    // primary key, so one flag row per review.
    supabase
      .from('review_flags')
      .select('review_id', { count: 'exact', head: true })
      .eq('verdict', 'unanalyzed'),
    supabase
      .from('review_flags')
      .select('review_id', { count: 'exact', head: true })
      .eq('include_in_rating', false)
      .or('verdict.is.null,verdict.neq.unanalyzed'),
    supabase
      .from('review_flags')
      .select('review_id', { count: 'exact', head: true })
      .is('include_in_rating', null)
      .or(
        'and(flag_category.neq.authentic,or(verdict.is.null,verdict.neq.unanalyzed)),verdict.eq.fake,and(flag_category.is.null,verdict.eq.suspicious)'
      ),
  ]);
  // Zero counters would otherwise be cached as the platform's real totals.
  const catRows = assertRateQueryOk(catsRes, 'platform stats', 'list');
  const prodsCount = assertRateQueryOk(prodsCountRes, 'platform stats', 'head');
  const merchantsCount = assertRateQueryOk(
    merchantsRes,
    'platform stats',
    'head'
  );
  const priceHistCount = assertRateQueryOk(
    priceHistCountRes,
    'platform stats',
    'head'
  );
  const reviewsCount = assertRateQueryOk(
    reviewsCountRes,
    'platform stats',
    'head'
  );
  const reviewIdRows = assertRateQueryOk(
    reviewIdsRes,
    'platform stats',
    'list'
  );
  const unanalyzedCount = assertRateQueryOk(
    unanalyzedCountRes,
    'platform stats',
    'head'
  );
  const filteredExplicitCount = assertRateQueryOk(
    filteredExplicitCountRes,
    'platform stats',
    'head'
  );
  const filteredDerivedCount = assertRateQueryOk(
    filteredDerivedCountRes,
    'platform stats',
    'head'
  );

  const categories = denseArrayValues<RateCategoryItem>(catRows);
  const masterRows =
    (masterRes.data as Array<{
      id: string;
      slug: string;
      name: string;
      brand?: string | null;
      model?: string | null;
      category_id: string | null;
      thumbnail?: string | null;
      images?: unknown[] | null;
      authentic_review_count?: number | string | null;
      key_specs?: KeySpecs | null;
      metadata?: Record<string, unknown> | null;
      specifications?: Record<string, unknown> | null;
    }>) || [];

  const seenReviewIds = new Set<string>();
  const reviewIds: string[] = [];
  for (const row of denseArrayValues<{ id?: unknown }>(reviewIdRows)) {
    const id = isPlainOrDelegatedRecord(row)
      ? safeGetOwn(row, 'id')
      : undefined;
    if (
      typeof id === 'string' &&
      id.trim().length > 0 &&
      !seenReviewIds.has(id)
    ) {
      seenReviewIds.add(id);
      reviewIds.push(id);
    }
  }

  type SampleReviewRow = RawReviewRow & { product_id: string };
  const rawReviews: SampleReviewRow[] = [];
  if (reviewIds.length > 0) {
    const reviewsRes: unknown = await supabase
      .from('reviews')
      .select(REVIEW_SELECT)
      .in('id', reviewIds);
    const reviewRows = assertRateQueryOk(reviewsRes, 'platform stats', 'list');
    const reviewById = new Map<string, SampleReviewRow>();
    for (const row of denseArrayValues<SampleReviewRow>(reviewRows)) {
      const id = isPlainOrDelegatedRecord(row)
        ? safeGetOwn(row, 'id')
        : undefined;
      if (typeof id === 'string' && !reviewById.has(id)) {
        reviewById.set(id, row);
      }
    }
    for (const id of reviewIds) {
      const row = reviewById.get(id);
      if (row) {
        rawReviews.push(row);
      }
    }
  }
  const sampleProductIds = Array.from(
    new Set(rawReviews.map((r) => r.product_id).filter(Boolean))
  );
  let prodRows: Array<{
    id: string;
    title: string;
    cluster_id: string | null;
  }> = [];
  if (sampleProductIds.length > 0) {
    const sampleProdsRes: unknown = await supabase
      .from('products')
      .select('id, title, cluster_id')
      .in('id', sampleProductIds);
    const sampleProds = assertRateQueryOk(
      sampleProdsRes,
      'platform stats',
      'list'
    );
    prodRows = denseArrayValues<{
      id: string;
      title: string;
      cluster_id: string | null;
    }>(sampleProds);
  }

  const catSlugById = new Map<string, string>();
  const catIdBySlug = new Map<string, string>();
  for (const c of categories) {
    catSlugById.set(c.id, c.slug);
    catIdBySlug.set(c.slug, c.id);
  }

  // One entry count and one review rollup per catalog entry, matching category
  // pages (#2202, #4163). When Item tables cannot be read, productCount falls
  // back to variant count while authenticReviewCount is omitted so mirrored
  // sibling variant counts are never double-counted.
  const catalogRollupsByCatId = await loadCatalogEntryCounts(
    masterRows,
    catSlugById,
    catIdBySlug
  );
  const countByCatId = new Map<string, number>();
  const reviewCountByCatId = new Map<string, number>();
  const bestThumbByCatId = new Map<string, { url: string; score: number }>();
  const masterSlugById = new Map<string, string>();
  const masterRouteById = new Map<string, string>();
  const masterById = new Map<
    string,
    { master: (typeof masterRows)[number]; categorySlug: string }
  >();
  for (const m of masterRows) {
    const resolvedCatSlug = getMasterProductCategorySlug(m, catSlugById);
    masterSlugById.set(m.id, m.slug);
    masterRouteById.set(m.id, `/${resolvedCatSlug}/${m.slug}`);
    masterById.set(m.id, { master: m, categorySlug: resolvedCatSlug });
    const resolvedCatId =
      (m.category_id && catSlugById.has(m.category_id)
        ? m.category_id
        : null) || catIdBySlug.get(resolvedCatSlug);
    if (resolvedCatId) {
      countByCatId.set(
        resolvedCatId,
        (countByCatId.get(resolvedCatId) || 0) + 1
      );
      const authRevs = Math.trunc(toNonNegative(m.authentic_review_count));
      const rawCandidateImages = [
        m.thumbnail,
        ...(safeIsArray(m.images) ? m.images : []),
      ];
      let cleanThumb: string | null = null;
      for (const rawUrl of rawCandidateImages) {
        if (typeof rawUrl !== 'string') continue;
        const checked = productImageUrl({ thumbnail: rawUrl, images: null });
        if (isCleanCategorySampleImageUrl(checked)) {
          cleanThumb = checked;
          break;
        }
      }
      if (cleanThumb) {
        const score =
          (/^\/img\/devices\//.test(cleanThumb) ? 1_000_000 : 10) +
          Math.min(500_000, authRevs);
        const prev = bestThumbByCatId.get(resolvedCatId);
        if (!prev || score > prev.score) {
          bestThumbByCatId.set(resolvedCatId, { url: cleanThumb, score });
        }
      }
    }
  }
  if (catalogRollupsByCatId) {
    countByCatId.clear();
    for (const [catId, n] of catalogRollupsByCatId.entryCounts) {
      countByCatId.set(catId, n);
    }
    for (const [catId, n] of catalogRollupsByCatId.reviewCounts) {
      if (n > 0) reviewCountByCatId.set(catId, n);
    }
  }

  const displayNamesByClusterId = new Map<
    string,
    LocalizedDisplayNames | undefined
  >();
  const getClusterDisplayNames = (
    clusterId: string | null | undefined
  ): LocalizedDisplayNames | undefined => {
    if (!clusterId) return undefined;
    if (displayNamesByClusterId.has(clusterId)) {
      return displayNamesByClusterId.get(clusterId);
    }
    const entry = masterById.get(clusterId);
    const computed = entry
      ? buildLocalizedDisplayNames(entry.master, {
          categorySlug: entry.categorySlug,
        })
      : undefined;
    const nonEmpty =
      computed &&
      Object.values(computed).some(
        (v) => typeof v === 'string' && v.trim().length > 0
      )
        ? computed
        : undefined;
    displayNamesByClusterId.set(clusterId, nonEmpty);
    return nonEmpty;
  };

  const prodInfoById = new Map<
    string,
    {
      title: string;
      productDisplayNames?: LocalizedDisplayNames;
      masterId: string | null;
      masterSlug: string | null;
      masterRouteHref: string | null;
    }
  >();
  for (const p of prodRows) {
    const displayNames = getClusterDisplayNames(p.cluster_id);
    prodInfoById.set(p.id, {
      title: p.title,
      ...(displayNames ? { productDisplayNames: displayNames } : {}),
      masterId:
        p.cluster_id && masterSlugById.has(p.cluster_id) ? p.cluster_id : null,
      masterSlug: p.cluster_id
        ? masterSlugById.get(p.cluster_id) || null
        : null,
      masterRouteHref: p.cluster_id
        ? masterRouteById.get(p.cluster_id) || null
        : null,
    });
  }

  // A review of a listing whose product is not published (draft, archived) is
  // not sampled; an unclustered listing's is (DOS/Rate#1309). masterRows holds
  // the published masters only.
  const sampledListingIds = new Set(
    prodRows
      .filter((p) => !p.cluster_id || masterSlugById.has(p.cluster_id))
      .map((p) => p.id)
  );
  const mappedReviews: RatePlatformStats['recentReviewsSample'] = rawReviews
    .filter((r) => sampledListingIds.has(r.product_id))
    .map((r) => {
      const rawVf = Array.isArray(r.review_flags)
        ? r.review_flags[0]
        : r.review_flags;
      const vf =
        rawVf && typeof rawVf === 'object' && !Array.isArray(rawVf)
          ? rawVf
          : null;
      const verdict = vf?.verdict ?? null;
      const flagCategory: ReviewFlagCategory =
        vf?.flag_category ||
        (verdict === 'fake'
          ? 'seeding_fake'
          : verdict === 'suspicious'
            ? 'low_value_coin_spam'
            : 'authentic');
      const includeInRating = resolveIncludeInRating(
        vf?.include_in_rating,
        flagCategory,
        verdict
      );
      const upvotes = Number(r.upvotes ?? 0);
      const downvotes = Number(r.downvotes ?? 0);
      const reports = Number(r.report_count ?? 0);
      const computedWeight =
        r.helpfulness_weight != null
          ? Number(r.helpfulness_weight)
          : computeJReviewsWeight({
              upvotes,
              downvotes,
              reports,
              flagCategory,
              verdict,
              includeInRating,
            });
      const pInfo = prodInfoById.get(r.product_id);
      const item: RatePlatformStats['recentReviewsSample'][number] = {
        id: r.id,
        author_name: r.author_name || 'Khách hàng',
        rating_star: Number(r.rating_star || 5),
        comment: r.comment || '',
        variation: r.variation || null,
        created_at: r.created_at,
        reviewer_type: r.reviewer_type === 'expert' ? 'expert' : 'user',
        upvotes,
        downvotes,
        report_count: reports,
        helpfulness_weight: includeInRating ? computedWeight : 0,
        include_in_rating: includeInRating,
        criteria_ratings: r.criteria_ratings || {},
        verdict,
        fake_probability:
          vf?.fake_probability != null ? Number(vf.fake_probability) : null,
        flag_category: flagCategory,
        reason: vf?.reason || null,
        signals: vf?.signals || null,
        productTitle: pInfo?.title || 'Sản phẩm công nghệ',
        ...(pInfo?.productDisplayNames
          ? { productDisplayNames: pInfo.productDisplayNames }
          : {}),
        masterSlug: pInfo?.masterSlug || null,
        masterId: pInfo?.masterId || null,
        masterRouteHref: pInfo?.masterRouteHref || null,
      };
      item.trust_assessment = evaluateReviewTrustAssessment(item, {
        verdict: r.verdict,
        points: r.review_points,
      });
      return item;
    });

  const totalRev = reviewsCount ?? mappedReviews.length;
  const filteredCount =
    (filteredExplicitCount ?? 0) + (filteredDerivedCount ?? 0);
  // Pending community reviews are neither authentic nor filtered yet.
  const authenticCount = Math.max(
    0,
    totalRev - (unanalyzedCount ?? 0) - filteredCount
  );
  const analyzedRev = authenticCount + filteredCount;
  const authenticRatioPct =
    analyzedRev > 0
      ? Math.round((authenticCount / analyzedRev) * 1000) / 10
      : 100;

  return {
    masterProductsCount: masterRows.length,
    listingsCount: prodsCount ?? prodRows.length,
    merchantsCount: merchantsCount ?? 0,
    priceObservationsCount: priceHistCount ?? 0,
    totalReviewsCount: totalRev,
    authenticReviewsCount: authenticCount,
    filteredSeedingCount: filteredCount,
    authenticRatioPct,
    categoriesWithCounts: categories.map((cat) => {
      const authenticReviewCount = reviewCountByCatId.get(cat.id) ?? 0;
      const sampleThumbnail = resolveCategoryRepresentativeThumbnail(
        cat.slug,
        bestThumbByCatId.get(cat.id)?.url ?? null
      );
      return {
        ...cat,
        productCount: countByCatId.get(cat.id) || 0,
        routeHref: getCategoryRouteHref(cat.slug),
        ...(authenticReviewCount > 0 ? { authenticReviewCount } : {}),
        ...(sampleThumbnail ? { sampleThumbnail } : {}),
      };
    }),
    recentReviewsSample: mappedReviews.slice(0, 6),
  };
}

export interface UrlInspectionResult {
  query: string;
  matchedType:
    | 'product_listing'
    | 'master_product'
    | 'merchant'
    | 'search_suggestions'
    | 'not_found';
  parsedUrl: ParsedEcommerceUrl;
  masterProduct: MasterProduct | null;
  matchedOffer: MerchantOffer | null;
  allOffers: MerchantOffer[];
  discountAnalysis: OfferDiscountAnalysis | null;
  priceHistory: MasterProductPriceHistorySummary | null;
  reviewSummary: ReviewAnalysisSummary | null;
  merchantProfile: MerchantSummary | null;
  suggestions: MasterProduct[];
  radarSignal?: import('./deal-radar').RadarSignal | null;
  /** Canonical Item URL by master id, for masters that have an Item (#2384). */
  canonicalHrefs?: Record<string, string>;
}

const PLATFORM_ITEM_ID_PREFIX: Partial<
  Record<NonNullable<ParsedEcommerceUrl['platform']>, string>
> = {
  tiktok: 'tts-',
  cellphones: 'cps-',
  tgdd: 'tgdd-',
  dienmayxanh: 'dmx-',
  topzone: 'tz-',
  fptshop: 'fpt-',
  hoangha: 'hhm-',
  didongviet: 'ddv-',
  phongvu: 'pv-',
  gearvn: 'gearvn-',
  nguyenkim: 'nk-',
  shopdunk: 'shopdunk-',
  hacom: 'hacom-',
  clickbuy: 'cb-',
  viettelstore: 'vts-',
  pico: 'pico-',
  mediamart: 'mm-',
  memoryzone: 'mz-',
  anphatpc: 'ap-',
};

const WAVE_UNDERSCORE_ENCODED_PLATFORMS = new Set<
  NonNullable<ParsedEcommerceUrl['platform']>
>([
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
]);

function lookupOfferDiscountAnalysis(
  byOffer: Record<string, OfferDiscountAnalysis> | null | undefined,
  rawId: unknown
): OfferDiscountAnalysis | null {
  if (!isPlainOrDelegatedRecord(byOffer) || typeof rawId !== 'string') {
    return null;
  }
  const direct = safeGetOwn(byOffer, rawId);
  if (direct !== undefined) {
    return (direct as OfferDiscountAnalysis | null) ?? null;
  }
  const canonicalId = normalizeOfferId(rawId);
  if (canonicalId) {
    const canonical = safeGetOwn(byOffer, canonicalId);
    if (canonical !== undefined) {
      return (canonical as OfferDiscountAnalysis | null) ?? null;
    }
  }
  return null;
}

export function selectOfferForUrlInspection(
  offers: readonly MerchantOffer[],
  matchedMerchantByShopId:
    Pick<MerchantSummary, 'id' | 'platform_shop_id'> | null | undefined
): MerchantOffer | null {
  const safeOffers = denseArrayValues<unknown>(offers).filter(
    (o): o is MerchantOffer => {
      if (!isPlainOrDelegatedRecord(o)) return false;
      const merchant = safeGetOwnRecord(o, 'merchant');
      return merchant !== null;
    }
  );
  if (safeOffers.length === 0) return null;
  const inStockOffers = safeOffers.filter((o) => isOfferCurrent(o));
  const plausibleInStock = plausibleOffers(inStockOffers);
  const safeMatchedMerchant = isPlainOrDelegatedRecord(matchedMerchantByShopId)
    ? matchedMerchantByShopId
    : null;
  const matchedId = safeMatchedMerchant
    ? safeGetOwn(safeMatchedMerchant, 'id')
    : undefined;
  const matchedShopId = safeMatchedMerchant
    ? safeGetOwn(safeMatchedMerchant, 'platform_shop_id')
    : undefined;
  if (
    safeMatchedMerchant &&
    ((typeof matchedId === 'string' && matchedId.length > 0) ||
      (typeof matchedShopId === 'string' && matchedShopId.length > 0))
  ) {
    const isShopOffer = (o: MerchantOffer) => {
      const merchant = safeGetOwnRecord(
        o as unknown as Record<string, unknown>,
        'merchant'
      );
      if (!merchant) return false;
      const offerMerchantId = safeGetOwn(merchant, 'id');
      if (typeof offerMerchantId !== 'string' || !offerMerchantId) return false;
      return (
        (typeof matchedId === 'string' && offerMerchantId === matchedId) ||
        (typeof matchedShopId === 'string' &&
          matchedShopId.length > 0 &&
          offerMerchantId === matchedShopId)
      );
    };
    const plausibleShopInStock = plausibleInStock.find(isShopOffer);
    if (plausibleShopInStock) return plausibleShopInStock;
    const inStockBaitIds = implausiblyLowOfferIds(inStockOffers);
    const nonBaitOffers =
      inStockOffers.length > 0
        ? safeOffers.filter(
            (o) =>
              !isOfferImplausiblyLowAgainstInStock(
                o,
                inStockOffers,
                inStockBaitIds
              )
          )
        : plausibleOffers(safeOffers);
    const plausibleShopAny = nonBaitOffers.find(isShopOffer);
    if (plausibleShopAny) return plausibleShopAny;
    const inStockShopAny = inStockOffers.find(isShopOffer);
    if (inStockShopAny) return inStockShopAny;
    const anyShopOffer = safeOffers.find(isShopOffer);
    if (anyShopOffer) return anyShopOffer;
  }
  // The cheapest plausible in-stock new-unit offer, computing outlier
  // plausibility on the new-only pool so cheap used/activated listings cannot
  // skew the reference for new listings (DOS/Rate#797, #1177, #4818).
  const newInStockOffers = inStockOffers.filter((o) => !isOfferNonNew(o));
  const plausibleNewInStock = plausibleOffers(newInStockOffers);
  return plausibleNewInStock[0] || null;
}

/**
 * Normalizes a URL product keyword into a lowercase ASCII slug without
 * leading or trailing hyphens.
 */
export function slugifyUrlKeyword(urlProductKeyword: string): string {
  if (typeof urlProductKeyword !== 'string' || !urlProductKeyword) return '';
  const trimmedOuter = trimOuterChars(urlProductKeyword.trim(), '-');
  if (!trimmedOuter) return '';
  const bounded = trimmedOuter
    .slice(0, 2048)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '');
  if (!bounded) return '';
  const normalized = bounded
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-');
  return trimOuterChars(trimOuterChars(normalized, '-').slice(0, 200), '-');
}

/**
 * Inspect an e-commerce product/shop URL (all 22 platforms) or keyword:
 * - Resolves exact `platform_item_id` or `url` against `rate.products`
 * - Or resolves `platform_shop_id` / merchant name against `rate.merchants`
 * - Or resolves product slug / keyword against `rate.master_products`
 * Returns complete price comparison, Fake Discount analysis, JReviews summary, and Merchant Dual Risk Score.
 */
export async function inspectProductOrShopUrl(
  rawQuery: string
): Promise<UrlInspectionResult> {
  const query = sanitizeBoundedText(rawQuery, 2048);
  const parsedUrl = parseEcommerceUrlOrQuery(query);

  if (!query) {
    return {
      query: '',
      matchedType: 'not_found',
      parsedUrl,
      masterProduct: null,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    };
  }

  const supabase = getRateClient();

  // The listing is known but its model is not published (DOS/Rate#769):
  // the merchant id of that listing, else null.
  let unpublishedListingMerchantId: string | null = null;

  // 1. Direct lookup by platform_item_id if parsed from URL
  if (parsedUrl.platformItemId) {
    const rawItemId = parsedUrl.platformItemId;
    const lowerItemId = rawItemId.toLowerCase();
    const candidateIds = new Set<string>([rawItemId, lowerItemId]);
    const prefix = parsedUrl.platform
      ? PLATFORM_ITEM_ID_PREFIX[parsedUrl.platform]
      : undefined;
    const isOverlongRetailSlug = (slug: string): boolean =>
      Boolean(prefix && parsedUrl.platform !== 'anphatpc' && slug.length > 120);
    const barePrefixedInput =
      prefix &&
      lowerItemId.startsWith(prefix) &&
      rawItemId.length > prefix.length
        ? rawItemId.slice(prefix.length)
        : rawItemId;
    if (!isOverlongRetailSlug(barePrefixedInput)) {
      candidateIds.add(rawItemId);
      candidateIds.add(lowerItemId);
    } else {
      candidateIds.clear();
    }
    if (!prefix && parsedUrl.platformShopId && !rawItemId.includes('_')) {
      candidateIds.add(`${parsedUrl.platformShopId}_${rawItemId}`);
    }
    if (prefix) {
      const rawSlugs = [rawItemId];
      if (lowerItemId.startsWith(prefix) && rawItemId.length > prefix.length) {
        rawSlugs.push(rawItemId.slice(prefix.length));
      }
      for (const slugCandidate of rawSlugs) {
        if (isOverlongRetailSlug(slugCandidate)) continue;
        const lowerSlug = slugCandidate.toLowerCase();
        if (`${prefix}${slugCandidate}`.length <= 128) {
          candidateIds.add(`${prefix}${slugCandidate}`);
        }
        if (`${prefix}${lowerSlug}`.length <= 128) {
          candidateIds.add(`${prefix}${lowerSlug}`);
        }
        if (
          parsedUrl.platform &&
          WAVE_UNDERSCORE_ENCODED_PLATFORMS.has(parsedUrl.platform) &&
          lowerSlug.includes('_')
        ) {
          const waveEncoded = `${prefix}${lowerSlug.replace(/_/g, '_5f')}`;
          if (waveEncoded.length <= 128) candidateIds.add(waveEncoded);
        }
        if (parsedUrl.platform === 'anphatpc') {
          const apEncoded = sanitizeAnPhatItemId(slugCandidate);
          if (apEncoded && apEncoded.length <= 128) {
            candidateIds.add(apEncoded);
          }
        }
      }
    }
    if (
      parsedUrl.platform === 'topzone' ||
      parsedUrl.platform === 'dienmayxanh'
    ) {
      const bareMwg = rawItemId.replace(/^(?:tz|dmx|tgdd)-/i, '');
      if (bareMwg && bareMwg.length <= 120) {
        if (prefix && /^tgdd-/i.test(rawItemId)) {
          candidateIds.add(`${prefix}${bareMwg}`);
          candidateIds.add(`${prefix}${bareMwg.toLowerCase()}`);
        }
        candidateIds.add(`tgdd-${bareMwg}`);
        candidateIds.add(`tgdd-${bareMwg.toLowerCase()}`);
      }
    }

    type ListingLookupRow = {
      id: string;
      cluster_id: string | null;
      merchant_id: string;
      platform?: string | null;
      platform_item_id: string;
    };
    const orderedCandidates = Array.from(candidateIds);
    let matchedProd: ListingLookupRow | null = null;

    if (orderedCandidates.length > 0) {
      let prodQuery = supabase
        .from('products')
        .select('id, cluster_id, merchant_id, platform, platform_item_id')
        .in('platform_item_id', orderedCandidates);
      if (parsedUrl.platform && parsedUrl.platform !== 'rate') {
        prodQuery = prodQuery.eq('platform', parsedUrl.platform);
      }
      const prodRes: unknown = await prodQuery.limit(10);
      const prodData = assertRateQueryOk(
        prodRes,
        'URL product listing lookup',
        'listOrSingle'
      );

      const rawProdRows = denseArrayValues<ListingLookupRow>(prodData).filter(
        (row): row is ListingLookupRow => isPlainOrDelegatedRecord(row)
      );
      const scopedProdRows = rawProdRows
        .filter(
          (r) =>
            !parsedUrl.platform ||
            parsedUrl.platform === 'rate' ||
            !r.platform ||
            r.platform === parsedUrl.platform
        )
        .sort((a, b) => {
          const ai = orderedCandidates.indexOf(a.platform_item_id);
          const bi = orderedCandidates.indexOf(b.platform_item_id);
          return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
        });
      matchedProd =
        scopedProdRows.find((r) => Boolean(r.cluster_id)) ??
        scopedProdRows[0] ??
        null;
    }

    if (matchedProd?.cluster_id) {
      // A draft master has no product page (DOS/Rate#769). The listing is
      // then known to be that model, so only the shop lookup below applies.
      const masterRes: unknown = await supabase
        .from('master_products')
        .select('*')
        .eq('id', matchedProd.cluster_id)
        .eq('status', 'published')
        .maybeSingle();

      const masterData = assertRateQueryOk(
        masterRes,
        'URL master product lookup',
        'maybeSingle'
      );

      const normalizedMaster = masterData
        ? normalizeMasterProductRow(
            masterData as unknown as MasterProduct,
            null,
            await getCategorySlugMap()
          )
        : null;
      const masterProduct = normalizedMaster
        ? ((
            await attachMasterProductsExpertScoreOrigins([normalizedMaster])
          )[0] ?? normalizedMaster)
        : null;
      if (masterProduct) {
        const [offers, reviews, merchantsList] = await Promise.all([
          getMasterProductOffers(masterProduct.id),
          getMasterProductReviews(masterProduct.id),
          getMerchantsList({ ids: [matchedProd.merchant_id], limit: 1 }),
        ]);
        const [priceHistory, reviewSummary] = await Promise.all([
          getMasterProductPriceHistory(masterProduct.id, offers),
          getMasterProductReviewSummary(masterProduct.id, reviews),
        ]);
        // No bait-price or sold-out listing as the fallback match
        // (DOS/Rate#797, #1177).
        const canonicalMatchedProdId = normalizeOfferId(matchedProd.id);
        const matchedOffer =
          offers.find(
            (o) =>
              o.id === matchedProd.id ||
              (canonicalMatchedProdId !== '' &&
                normalizeOfferId(o.id) === canonicalMatchedProdId)
          ) ||
          plausibleOffers(
            offers.filter((o) => isOfferCurrent(o) && !isOfferNonNew(o))
          )[0] ||
          null;
        const discountAnalysis = matchedOffer
          ? lookupOfferDiscountAnalysis(priceHistory.byOffer, matchedOffer.id)
          : null;
        const merchantProfile =
          merchantsList.find((m) => m.id === matchedProd.merchant_id) || null;

        return {
          query,
          matchedType: 'product_listing',
          parsedUrl,
          masterProduct,
          matchedOffer,
          allOffers: offers,
          discountAnalysis,
          priceHistory,
          reviewSummary,
          merchantProfile,
          suggestions: [],
        };
      }
      unpublishedListingMerchantId = matchedProd.merchant_id;
    }
  }

  // 2. Direct lookup by Shopee/platform shop ID if present on the URL.
  // For Lazada product URLs (`-i<itemId>-s<skuId>.html`), `platformShopId` holds
  // the `-s<sku>` number rather than a shop ID, so skip shop lookup there and
  // always filter by platform to prevent cross-platform numeric ID collisions (#532).
  let matchedMerchantByShopId: MerchantSummary | null = null;
  const shouldLookupShopByUrlId =
    Boolean(parsedUrl.platformShopId) &&
    !(parsedUrl.platform === 'lazada' && parsedUrl.platformItemId);
  if (shouldLookupShopByUrlId && parsedUrl.platformShopId) {
    const merchants = await getMerchantsList({
      platform: parsedUrl.platform || undefined,
      platformShopIds: [parsedUrl.platformShopId],
      limit: 1,
    });
    matchedMerchantByShopId =
      merchants.find(
        (m) =>
          m.platform_shop_id === parsedUrl.platformShopId &&
          (!parsedUrl.platform || m.platform === parsedUrl.platform)
      ) || null;
    if (matchedMerchantByShopId && !parsedUrl.platformItemId) {
      const suggestions = await getMasterProducts({ limit: 3 });
      return {
        query,
        matchedType: 'merchant',
        parsedUrl,
        masterProduct: null,
        matchedOffer: null,
        allOffers: [],
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: matchedMerchantByShopId,
        suggestions,
      };
    }
  }

  // A keyword guess could only find a different model than the listing's,
  // so answer with the listing's store, if tracked.
  if (unpublishedListingMerchantId) {
    const [suggestions, listingMerchants] = await Promise.all([
      getMasterProducts({ limit: 3 }),
      matchedMerchantByShopId
        ? Promise.resolve([matchedMerchantByShopId])
        : getMerchantsList({ ids: [unpublishedListingMerchantId], limit: 1 }),
    ]);
    const merchantProfile =
      listingMerchants.find(
        (m) =>
          m.id === unpublishedListingMerchantId ||
          m.id === matchedMerchantByShopId?.id
      ) || null;
    return {
      query,
      matchedType: merchantProfile ? 'merchant' : 'not_found',
      parsedUrl,
      masterProduct: null,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile,
      suggestions,
    };
  }

  const pickOfferForUrlInspection = (
    offers: MerchantOffer[]
  ): MerchantOffer | null =>
    selectOfferForUrlInspection(offers, matchedMerchantByShopId);

  // 3. Internal slug or exact master product slug match (including slugified URL keyword)
  const urlProductKeyword = parsedUrl.isUrl
    ? extractProductKeywordFromUrl(query)
    : '';
  const slugifiedUrlKeyword = slugifyUrlKeyword(urlProductKeyword);
  const candidateSlug =
    parsedUrl.internalSlug ||
    (parsedUrl.isUrl ? slugifiedUrlKeyword : query.toLowerCase());
  const exactMaster = candidateSlug
    ? await getMasterProductBySlug(candidateSlug)
    : null;
  if (exactMaster) {
    const [offers, reviews] = await Promise.all([
      getMasterProductOffers(exactMaster.id),
      getMasterProductReviews(exactMaster.id),
    ]);
    const matchedOffer = pickOfferForUrlInspection(offers);
    const hasShopOfferMatch = Boolean(
      matchedMerchantByShopId &&
      matchedOffer &&
      (matchedOffer.merchant.id === matchedMerchantByShopId.id ||
        (matchedMerchantByShopId.platform_shop_id &&
          matchedOffer.merchant.id ===
            matchedMerchantByShopId.platform_shop_id))
    );
    const shouldFetchOfferMerchant = Boolean(
      matchedOffer && (!matchedMerchantByShopId || !hasShopOfferMatch)
    );
    const [priceHistory, reviewSummary, merchantsList] = await Promise.all([
      getMasterProductPriceHistory(exactMaster.id, offers),
      getMasterProductReviewSummary(exactMaster.id, reviews),
      shouldFetchOfferMerchant && matchedOffer
        ? getMerchantsList({
            ids: [matchedOffer.merchant.id],
            limit: 1,
          })
        : Promise.resolve(
            matchedMerchantByShopId ? [matchedMerchantByShopId] : []
          ),
    ]);
    const discountAnalysis = matchedOffer
      ? lookupOfferDiscountAnalysis(priceHistory.byOffer, matchedOffer.id)
      : null;
    const merchantProfile = hasShopOfferMatch
      ? matchedMerchantByShopId
      : matchedOffer
        ? merchantsList.find((m) => m.id === matchedOffer.merchant.id) || null
        : matchedMerchantByShopId;

    return {
      query,
      matchedType: 'master_product',
      parsedUrl,
      masterProduct: exactMaster,
      matchedOffer,
      allOffers: offers,
      discountAnalysis,
      priceHistory,
      reviewSummary,
      merchantProfile,
      suggestions: [],
    };
  }

  // 4. Search across merchants and master products by keyword. Merchant
  // lookups are filtered in the database: this public endpoint must not read
  // the whole directory on every request.
  const effectiveSearchQuery = parsedUrl.isUrl ? urlProductKeyword : query;
  const [nameMatches, shopMatches, searchedProducts] = effectiveSearchQuery
    ? await Promise.all([
        // No merchant name is this long; skipping also keeps a 1024-char query out
        // of the request URL.
        !parsedUrl.isUrl && effectiveSearchQuery.length <= 200
          ? getMerchantsList({ nameContains: effectiveSearchQuery, limit: 1 })
          : Promise.resolve([]),
        // Only shop-id-shaped input reaches the in() filter syntax.
        !parsedUrl.isUrl && /^[A-Za-z0-9_.-]{1,64}$/.test(effectiveSearchQuery)
          ? getMerchantsList({
              platformShopIds: [effectiveSearchQuery],
              limit: 1,
            })
          : Promise.resolve([]),
        // More rows than are shown, so the ranking sees an older exact model.
        getMasterProducts({ search: effectiveSearchQuery, limit: 48 }),
      ])
    : [[], [], []];
  // Best model match first, the same ranking as the extension lookup: the
  // search returns "iPhone 16e" for "iPhone 16" too (DOS/Rate#1379).
  const matchedProducts = rankModelCandidates(
    effectiveSearchQuery,
    searchedProducts
  ).slice(0, 6);
  const matchedMerchantByName =
    matchedMerchantByShopId ?? nameMatches[0] ?? shopMatches[0] ?? null;
  const merchantById = async (id: string) =>
    (await getMerchantsList({ ids: [id], limit: 1 }))[0] ?? null;

  if (matchedProducts.length === 1) {
    const single = matchedProducts[0]!;
    const [offers, reviews] = await Promise.all([
      getMasterProductOffers(single.id),
      getMasterProductReviews(single.id),
    ]);
    const [priceHistory, reviewSummary] = await Promise.all([
      getMasterProductPriceHistory(single.id, offers),
      getMasterProductReviewSummary(single.id, reviews),
    ]);
    const matchedOffer = pickOfferForUrlInspection(offers);
    const hasShopOfferMatch = Boolean(
      matchedMerchantByShopId &&
      matchedOffer &&
      (matchedOffer.merchant.id === matchedMerchantByShopId.id ||
        (matchedMerchantByShopId.platform_shop_id &&
          matchedOffer.merchant.id ===
            matchedMerchantByShopId.platform_shop_id))
    );
    const discountAnalysis = matchedOffer
      ? lookupOfferDiscountAnalysis(priceHistory.byOffer, matchedOffer.id)
      : null;
    const merchantProfile = hasShopOfferMatch
      ? matchedMerchantByShopId
      : matchedOffer
        ? await merchantById(matchedOffer.merchant.id)
        : matchedMerchantByName;

    return {
      query,
      matchedType: 'master_product',
      parsedUrl,
      masterProduct: single,
      matchedOffer,
      allOffers: offers,
      discountAnalysis,
      priceHistory,
      reviewSummary,
      merchantProfile,
      suggestions: matchedProducts,
    };
  }

  if (matchedProducts.length > 1) {
    const top = matchedProducts[0]!;
    const [offers, reviews] = await Promise.all([
      getMasterProductOffers(top.id),
      getMasterProductReviews(top.id),
    ]);
    const [priceHistory, reviewSummary] = await Promise.all([
      getMasterProductPriceHistory(top.id, offers),
      getMasterProductReviewSummary(top.id, reviews),
    ]);
    const matchedOffer = pickOfferForUrlInspection(offers);
    const hasShopOfferMatch = Boolean(
      matchedMerchantByShopId &&
      matchedOffer &&
      (matchedOffer.merchant.id === matchedMerchantByShopId.id ||
        (matchedMerchantByShopId.platform_shop_id &&
          matchedOffer.merchant.id ===
            matchedMerchantByShopId.platform_shop_id))
    );
    const discountAnalysis = matchedOffer
      ? lookupOfferDiscountAnalysis(priceHistory.byOffer, matchedOffer.id)
      : null;
    const merchantProfile = hasShopOfferMatch
      ? matchedMerchantByShopId
      : matchedOffer
        ? await merchantById(matchedOffer.merchant.id)
        : matchedMerchantByName;

    return {
      query,
      matchedType: 'search_suggestions',
      parsedUrl,
      masterProduct: top,
      matchedOffer,
      allOffers: offers,
      discountAnalysis,
      priceHistory,
      reviewSummary,
      merchantProfile,
      suggestions: matchedProducts,
    };
  }

  if (matchedMerchantByName) {
    const fallbackProducts = await getMasterProducts({ limit: 3 });
    return {
      query,
      matchedType: 'merchant',
      parsedUrl,
      masterProduct: null,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: matchedMerchantByName,
      suggestions: fallbackProducts,
    };
  }

  const fallbackSuggestions = await getMasterProducts({ limit: 3 });
  return {
    query,
    matchedType: 'not_found',
    parsedUrl,
    masterProduct: null,
    matchedOffer: null,
    allOffers: [],
    discountAnalysis: null,
    priceHistory: null,
    reviewSummary: null,
    merchantProfile: null,
    suggestions: fallbackSuggestions,
  };
}

// ---------------------------------------------------------------------------
// Item / variant / listing model (DOS/Rate#1153; design doc
// `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, sections 4, 5.1).
// These read `rate.items`, `master_products.item_id` and `products.item_id`,
// which exist only after the DOS-Me M1+M2 migration (#1150). Callers reach
// them only through `server/rate/item-model.ts` while `RATE_ITEM_MODEL` is on;
// with the flag off nothing here runs.
// ---------------------------------------------------------------------------

/** A published `rate.items` row, as the web reads it. */
export interface RateItem {
  id: string;
  item_key: string;
  slug: string;
  name: string;
  brand: string;
  model: string;
  description?: string | null;
  category_id: string | null;
  default_variant_id: string | null;
  min_price: number;
  max_price: number;
  price_variant_count: number;
  merchant_count: number;
  listing_count: number;
  unknown_variant_listing_count: number;
  updated_at: string | null;
}

/** A published variant (`rate.master_products` row) of an Item. */
export interface RateItemVariant {
  id: string;
  item_id: string;
  slug: string;
  name: string;
  variant_key: string;
  variant_name: string | null;
  sort_order: number | null;
  storage_gb: number | null;
  min_price: number;
  max_price: number;
  merchant_count: number;
}

/** An Item's offers: per variant, and the listings with no stated size. */
export interface RateItemOffers {
  byVariant: Map<string, MerchantOffer[]>;
  unknownVariant: MerchantOffer[];
}

/**
 * `resolveCatalogSlug`: a catalogue slug is either an Item's own slug or an
 * old variant slug (the URL every page used before Items, design doc 5.1).
 */
export type CatalogSlugResolution =
  | { kind: 'item'; item: RateItem; variant: null }
  | {
      kind: 'variant';
      item: RateItem;
      variant: RateItemVariant;
      /** An archived variant, e.g. a retired `unknown` (design doc 7.2). */
      retired: boolean;
    }
  /**
   * A master with no Item yet (`item_id` NULL before the backfill): its page
   * stays today's variant page.
   */
  | { kind: 'unlinked'; item: null; variant: null };

/**
 * The Item tables or columns are missing (M1+M2 not applied where the flag
 * is on). Callers treat it as "flag off" instead of failing every page.
 */
export class ItemModelUnavailableError extends Error {
  constructor(what: string, cause: { message?: string; code?: string }) {
    super(
      `rate-api: item model unavailable (${what}): ${cause.code ?? ''} ${cause.message ?? ''}`.trim()
    );
    this.name = 'ItemModelUnavailableError';
  }
}

// undefined_table, undefined_column, and PostgREST's schema-cache misses.
const MISSING_SCHEMA_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

function isMissingItemModelSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  if (isRateDataUnavailableErrorLocal(error)) return false;
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  return code.length > 0 && MISSING_SCHEMA_CODES.has(code);
}

function safeItemModelErrorCause(error: unknown): {
  message?: string;
  code?: string;
} {
  const codeProp = tryReadOwnErrorProp(error, 'code');
  const msgProp = tryReadOwnErrorProp(error, 'message');
  const code =
    codeProp.ok && typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : undefined;
  const message =
    msgProp.ok && typeof msgProp.value === 'string' ? msgProp.value : undefined;
  const out = Object.create(null) as { message?: string; code?: string };
  if (code) setSafeOwnProperty(out, 'code', code);
  if (message) setSafeOwnProperty(out, 'message', message);
  return out;
}

/** Rethrows a missing-schema read error as ItemModelUnavailableError and fails closed on error-less 5xx or malformed envelopes. */
function throwIfItemSchemaMissing<
  R extends { error: unknown; status?: unknown },
>(what: string): (result: R) => R {
  return (result) => {
    const parsed = parseRateQueryEnvelope(result);
    if (!parsed.ok) {
      throw new RateDataUnavailableError(what, { message: parsed.reason });
    }
    if (parsed.error) {
      if (isMissingItemModelSchemaError(parsed.error, parsed.rawStatus)) {
        throw new ItemModelUnavailableError(
          what,
          safeItemModelErrorCause(parsed.error)
        );
      }
      const cause = safeItemModelErrorCause(parsed.error);
      const effective = resolveEffectiveErrorStatus(
        parsed.error,
        parsed.rawStatus
      );
      if (
        effective.ok &&
        (effective.status === null || effective.status < 500) &&
        !isRateDataUnavailableErrorLocal(parsed.error) &&
        cause.code === 'PGRST103'
      ) {
        return {
          data: null,
          error: {
            code: 'PGRST103',
            message: cause.message ?? 'Requested range not satisfiable',
          },
          ...(effective.status !== null ? { status: effective.status } : {}),
        } as unknown as R;
      }
      throw itemReadError(what, parsed.error, parsed.rawStatus);
    }
    if (
      isErrorlessHttpFailureStatus(parsed.status) ||
      !safeIsArray(parsed.data)
    ) {
      throw new RateDataUnavailableError(what, {
        message: isErrorlessHttpFailureStatus(parsed.status)
          ? `HTTP ${parsed.status}`
          : 'Unexpected non-array query response',
      });
    }
    return result;
  };
}

function itemReadError(
  what: string,
  error: unknown,
  responseStatus?: unknown
): Error {
  if (isRateDataUnavailableErrorLocal(error)) {
    return error;
  }
  return isMissingItemModelSchemaError(error, responseStatus)
    ? new ItemModelUnavailableError(what, safeItemModelErrorCause(error))
    : new RateDataUnavailableError(what, error as { message?: string } | null);
}

const ITEM_SELECT =
  'id, item_key, slug, name, brand, model, description, category_id, default_variant_id, min_price, max_price, price_variant_count, merchant_count, listing_count, unknown_variant_listing_count, updated_at, entity_type';
const ITEM_VARIANT_SELECT =
  'id, item_id, slug, name, variant_key, variant_name, sort_order, storage_gb, min_price, max_price, merchant_count';

// rate.items and the item columns are not in the generated Database types
// until #1150 lands, so these reads go through an untyped view of the client.
type UntypedRateQuery = {
  select: (cols: string) => UntypedRateQuery;
  eq: (col: string, val: unknown) => UntypedRateQuery;
  contains: (col: string, val: unknown) => UntypedRateQuery;
  or: (filters: string) => UntypedRateQuery;
  is: (col: string, val: null) => UntypedRateQuery;
  in: (col: string, vals: readonly unknown[]) => UntypedRateQuery;
  gte: (col: string, val: unknown) => UntypedRateQuery;
  lte: (col: string, val: unknown) => UntypedRateQuery;
  ilike: (col: string, pattern: string) => UntypedRateQuery;
  order: (
    col: string,
    opts?: { ascending?: boolean; nullsFirst?: boolean }
  ) => UntypedRateQuery;
  limit: (count: number) => UntypedRateQuery;
  range: (from: number, to: number) => UntypedRateQuery;
  maybeSingle: () => PromiseLike<{
    data: unknown;
    error: { message: string; code?: string } | null;
    status?: number | null;
  }>;
} & PromiseLike<{
  data: unknown[] | null;
  error: { message: string; code?: string } | null;
  status?: number | null;
}>;
const untypedRate = (): { from: (table: string) => UntypedRateQuery } =>
  getRateClient() as unknown as { from: (table: string) => UntypedRateQuery };

const toNonNegative = (raw: unknown): number => {
  const n = safeFiniteNumber(raw);
  return n !== null && n > 0 ? normalizeZero(n) : 0;
};

function mapItemRow(raw: unknown): RateItem | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const id = sanitizeRateEntityId(safeGetOwn(raw, 'id'));
  const slug = sanitizeBoundedText(safeGetOwn(raw, 'slug'), 128);
  if (!id || !slug) return null;
  const str = (v: unknown, maxLen = 512): string =>
    sanitizeBoundedText(v, maxLen);
  const rawBrand = str(safeGetOwn(raw, 'brand'), 200);
  const rawDescription = safeGetOwn(raw, 'description');
  const cleanDescription =
    typeof rawDescription === 'string'
      ? sanitizeBoundedText(rawDescription, 1024)
      : '';
  const entityType = safeGetOwn(raw, 'entity_type');
  const updatedAtRaw = safeGetOwn(raw, 'updated_at');
  return {
    id,
    item_key: str(safeGetOwn(raw, 'item_key'), 256),
    slug,
    name: str(safeGetOwn(raw, 'name'), 512),
    brand: entityType === 'place' ? displayPlaceBrand(rawBrand) : rawBrand,
    model: str(safeGetOwn(raw, 'model'), 256),
    ...(cleanDescription ? { description: cleanDescription } : {}),
    category_id: sanitizeRateEntityId(safeGetOwn(raw, 'category_id')) || null,
    default_variant_id:
      sanitizeRateEntityId(safeGetOwn(raw, 'default_variant_id')) || null,
    min_price: toNonNegative(safeGetOwn(raw, 'min_price')),
    max_price: toNonNegative(safeGetOwn(raw, 'max_price')),
    price_variant_count: toNonNegative(safeGetOwn(raw, 'price_variant_count')),
    merchant_count: toNonNegative(safeGetOwn(raw, 'merchant_count')),
    listing_count: toNonNegative(safeGetOwn(raw, 'listing_count')),
    unknown_variant_listing_count: toNonNegative(
      safeGetOwn(raw, 'unknown_variant_listing_count')
    ),
    updated_at:
      typeof updatedAtRaw === 'string'
        ? sanitizeBoundedText(updatedAtRaw, 64) || null
        : null,
  };
}

function mapItemVariantRow(raw: unknown): RateItemVariant | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const id = sanitizeRateEntityId(safeGetOwn(raw, 'id'));
  const itemId = sanitizeRateEntityId(safeGetOwn(raw, 'item_id'));
  const slug = sanitizeBoundedText(safeGetOwn(raw, 'slug'), 128);
  const variantKey = sanitizeBoundedText(safeGetOwn(raw, 'variant_key'), 128);
  if (!id || !itemId || !slug || !variantKey) return null;
  const sortOrder = safeFiniteNumber(safeGetOwn(raw, 'sort_order'));
  const storage = safeFiniteNumber(safeGetOwn(raw, 'storage_gb'));
  const variantNameRaw = safeGetOwn(raw, 'variant_name');
  return {
    id,
    item_id: itemId,
    slug,
    name: sanitizeBoundedText(safeGetOwn(raw, 'name'), 512),
    variant_key: variantKey,
    variant_name:
      typeof variantNameRaw === 'string'
        ? sanitizeBoundedText(variantNameRaw, 256)
        : null,
    sort_order: sortOrder,
    storage_gb: storage !== null && storage > 0 ? storage : null,
    min_price: toNonNegative(safeGetOwn(raw, 'min_price')),
    max_price: toNonNegative(safeGetOwn(raw, 'max_price')),
    merchant_count: toNonNegative(safeGetOwn(raw, 'merchant_count')),
  };
}

const isSafeCatalogSlug = (slug: string): boolean =>
  PRODUCT_SLUG_REGEX.test(slug) &&
  !slug.includes('..') &&
  !SENTINEL_RATE_API_TOKENS.has(slug.toLowerCase()) &&
  !UNSAFE_KEYS.has(slug.toLowerCase());

async function readItem(
  column: 'slug' | 'id',
  value: string
): Promise<RateItem | null> {
  const rawRes: unknown = await untypedRate()
    .from('items')
    .select(ITEM_SELECT)
    .eq(column, value)
    .eq('status', 'published')
    .maybeSingle();
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('item', { message: parsed.reason });
  }
  if (parsed.error) {
    log.error('item lookup failed', {
      column,
      value,
      message: safeItemModelErrorCause(parsed.error).message,
    });
    throw itemReadError('item', parsed.error, parsed.rawStatus);
  }
  if (isErrorlessHttpFailureStatus(parsed.status)) {
    throw new RateDataUnavailableError('item', {
      message: `HTTP ${parsed.status}`,
    });
  }
  if (parsed.data !== null && !isPlainOrDelegatedRecord(parsed.data)) {
    throw new RateDataUnavailableError('item', {
      message: 'Unexpected non-record item payload',
    });
  }
  return mapItemRow(parsed.data);
}

/** A published Item by its own slug. Needs M1+M2 (#1150). */
export async function getItemBySlug(slug: string): Promise<RateItem | null> {
  const clean = sanitizeBoundedText(slug, 128);
  if (!isSafeCatalogSlug(clean)) return null;
  return readItem('slug', clean);
}

/**
 * The published Item whose `metadata.previous_slugs` lists `slug`: the URL an
 * Item had before a re-key changed its slug (DOS/Rate#2279). Read only for a
 * slug nothing else resolves, so live pages never pay for it. Null when no
 * published Item with published variants claims the slug; when two do, the
 * most recently updated one wins, so a slug never flips between Items.
 */
export async function getItemByPreviousSlug(
  slug: string
): Promise<RateItem | null> {
  const clean = sanitizeBoundedText(slug, 128);
  if (!isSafeCatalogSlug(clean)) return null;
  const rawRes: unknown = await untypedRate()
    .from('items')
    .select(ITEM_SELECT)
    .contains('metadata', { previous_slugs: [clean] })
    .eq('status', 'published')
    .order('updated_at', { ascending: false })
    .limit(1);
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('item', { message: parsed.reason });
  }
  if (parsed.error) {
    log.error('previous item slug lookup failed', {
      slug: clean,
      message: safeItemModelErrorCause(parsed.error).message,
    });
    throw itemReadError('item', parsed.error, parsed.rawStatus);
  }
  if (
    isErrorlessHttpFailureStatus(parsed.status) ||
    !safeIsArray(parsed.data)
  ) {
    throw new RateDataUnavailableError('item', {
      message: isErrorlessHttpFailureStatus(parsed.status)
        ? `HTTP ${parsed.status}`
        : 'Unexpected non-array item lookup payload',
    });
  }
  const item = mapItemRow((parsed.data as unknown[])[0]);
  // The target must render: an Item with no published variant is a 404 page.
  if (!item || item.slug === clean) return null;
  return (await getItemVariants(item.id)).length > 0 ? item : null;
}

/** A published Item by id. Needs M1+M2 (#1150). */
export async function getItemById(itemId: string): Promise<RateItem | null> {
  const clean = sanitizeRateEntityId(itemId);
  if (!clean) return null;
  return readItem('id', clean);
}

/**
 * An Item's published variants: sized ones by storage, then the rest. A
 * retired (archived) `unknown` variant is not one of them (design doc 4.4).
 */
export async function getItemVariants(
  itemId: string
): Promise<RateItemVariant[]> {
  const clean = sanitizeRateEntityId(itemId);
  if (!clean) return [];
  const rows = await fetchAllRows(
    'item variants',
    (from, to) =>
      untypedRate()
        .from('master_products')
        .select(ITEM_VARIANT_SELECT)
        .eq('item_id', clean)
        .eq('status', 'published')
        .order('id')
        .range(from, to)
        .then(
          throwIfItemSchemaMissing('item variants')
        ) as unknown as PromiseLike<{
        data: unknown[] | null;
        error: { message: string } | null;
      }>
  );
  return sortItemVariants(
    rows.map(mapItemVariantRow).filter((v): v is RateItemVariant => v !== null)
  );
}

/** sort_order first, then storage ascending, then the key, so the order is stable. */
export function sortItemVariants(
  variants: readonly RateItemVariant[]
): RateItemVariant[] {
  const safeVariants = denseArrayValues<unknown>(variants).filter(
    (v): v is RateItemVariant => isPlainOrDelegatedRecord(v)
  );
  return safeVariants.sort((a, b) => {
    const aRec = a as unknown as Record<string, unknown>;
    const bRec = b as unknown as Record<string, unknown>;
    const ao =
      safeFiniteNumber(safeGetOwn(aRec, 'sort_order')) ??
      Number.MAX_SAFE_INTEGER;
    const bo =
      safeFiniteNumber(safeGetOwn(bRec, 'sort_order')) ??
      Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    const as =
      safeFiniteNumber(safeGetOwn(aRec, 'storage_gb')) ??
      Number.MAX_SAFE_INTEGER;
    const bs =
      safeFiniteNumber(safeGetOwn(bRec, 'storage_gb')) ??
      Number.MAX_SAFE_INTEGER;
    if (as !== bs) return as - bs;
    const ak = sanitizeBoundedText(safeGetOwn(aRec, 'variant_key'), 128);
    const bk = sanitizeBoundedText(safeGetOwn(bRec, 'variant_key'), 128);
    return ak.localeCompare(bk);
  });
}

/**
 * The listings of an Item with no stated size (`item_id` set, `cluster_id`
 * NULL). The trust view has no `item_id` (#1242 leaves it unchanged), so the
 * listing ids come from rate.products and their offers from the view.
 */
export async function getItemUnknownVariantOffers(
  itemId: string
): Promise<MerchantOffer[]> {
  const idRows = await fetchAllRows(
    'item unknown-variant listings',
    (from, to) =>
      untypedRate()
        .from('products')
        .select('id, availability, last_crawled_at')
        .eq('item_id', itemId)
        .is('cluster_id', null)
        .order('id')
        .range(from, to)
        .then(
          throwIfItemSchemaMissing('item unknown-variant listings')
        ) as unknown as PromiseLike<{
        data: unknown[] | null;
        error: { message: string } | null;
      }>
  );
  const availability = new Map<string, ListingState>();
  const ids: string[] = [];
  for (const raw of idRows as Array<{
    id?: unknown;
    availability?: unknown;
    last_crawled_at?: unknown;
  }>) {
    const id = typeof raw?.id === 'string' ? raw.id : '';
    if (!id) continue;
    ids.push(id);
    const a = toOfferAvailability(raw.availability);
    const observedAt =
      typeof raw.last_crawled_at === 'string' &&
      Number.isFinite(Date.parse(raw.last_crawled_at))
        ? raw.last_crawled_at
        : null;
    if (a || observedAt) availability.set(id, { availability: a, observedAt });
  }
  if (ids.length === 0) return [];
  const supabase = getRateClient();
  const viewRows: RawTrustViewRow[] = [];
  for (let i = 0; i < ids.length; i += IN_FILTER_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_FILTER_CHUNK_SIZE);
    const rows = await fetchAllRows(
      'v_products_with_merchant_trust',
      (from, to) =>
        supabase
          .from('v_products_with_merchant_trust')
          .select(TRUST_VIEW_SELECT)
          .in('id', chunk)
          .order('price_current', { ascending: true })
          .order('id')
          .range(from, to)
    );
    viewRows.push(...(rows as unknown as RawTrustViewRow[]));
  }
  const extras = await sellerExtrasForTrustViewRows(viewRows);
  const sortedOffers = viewRows
    .map((row) =>
      withOfferAvailability(
        mapTrustViewRowToMerchantOffer(
          row,
          extras.followerCounts.get(row.merchant_id),
          extras.metadataByMerchantId.get(row.merchant_id)
        ),
        availability
      )
    )
    .sort((a, b) => a.price_current - b.price_current);
  return attachCommunityBaitSummariesToOffers(sortedOffers);
}

/**
 * An Item's offers grouped by variant, plus the "size not stated" group,
 * which never feeds a variant's prices (design doc 4.4, Q2).
 */
export async function getItemOffers(
  itemId: string,
  variants: readonly RateItemVariant[]
): Promise<RateItemOffers> {
  const clean = sanitizeRateEntityId(itemId);
  if (!clean) return { byVariant: new Map(), unknownVariant: [] };
  const variantIds = denseArrayValues<unknown>(variants)
    .map((v) => (isPlainOrDelegatedRecord(v) ? safeGetOwn(v, 'id') : undefined))
    .filter((id): id is string => typeof id === 'string');
  const [byVariant, unknownVariant] = await Promise.all([
    getMasterProductOffersBatch(variantIds),
    getItemUnknownVariantOffers(clean),
  ]);
  return { byVariant, unknownVariant };
}

/**
 * A catalogue slug as an Item: its own slug first, then an old variant slug
 * (design doc 5.1, Q1). Null when neither is published. Needs M1+M2 (#1150).
 */
export async function resolveCatalogSlug(
  slug: string
): Promise<CatalogSlugResolution | null> {
  const direct = await resolveCurrentCatalogSlug(slug);
  if (direct) return direct;
  // No row carries this slug any more: it may be an Item's slug from before a
  // re-key, which `metadata.previous_slugs` keeps (DOS/Rate#2279). It resolves
  // to the current Item, whose `slug` differs from the one asked for: the page
  // and versus routes redirect to it, the APIs answer with it (DOS/Rate#2290).
  const moved = await getItemByPreviousSlug(slug);
  return moved ? { kind: 'item', item: moved, variant: null } : null;
}

async function resolveCurrentCatalogSlug(
  slug: string
): Promise<CatalogSlugResolution | null> {
  const clean = sanitizeBoundedText(slug, 128);
  if (!isSafeCatalogSlug(clean)) return null;
  const item = await readItem('slug', clean);
  if (item) {
    const variants = await getItemVariants(item.id);
    if (variants.length > 0) return { kind: 'item', item, variant: null };
  }
  // An archived variant (a retired `unknown`, an archived duplicate) still
  // redirects its old URL to its Item; it is never offered as a size.
  const rawRes: unknown = await untypedRate()
    .from('master_products')
    .select(`${ITEM_VARIANT_SELECT}, status`)
    .eq('slug', clean)
    .in('status', ['published', 'archived'])
    .maybeSingle();
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('variant', { message: parsed.reason });
  }
  if (parsed.error) {
    log.error('variant slug lookup failed', {
      slug: clean,
      message: safeItemModelErrorCause(parsed.error).message,
    });
    throw itemReadError('variant', parsed.error, parsed.rawStatus);
  }
  if (isErrorlessHttpFailureStatus(parsed.status)) {
    throw new RateDataUnavailableError('variant', {
      message: `HTTP ${parsed.status}`,
    });
  }
  if (parsed.data !== null && !isPlainOrDelegatedRecord(parsed.data)) {
    throw new RateDataUnavailableError('variant', {
      message: 'Unexpected non-record variant payload',
    });
  }
  const data = parsed.data;
  const variant = mapItemVariantRow(data);
  if (!variant) {
    // A published master not yet linked to a sized Item (item_id NULL or a
    // legacy non-colon master with variant_key NULL) keeps its own page; only
    // a slug that is no published master at all (or a malformed/archived row)
    // is unknown here.
    const row = data as {
      id?: unknown;
      item_id?: unknown;
      variant_key?: unknown;
      status?: unknown;
    } | null;
    const hasVariantKey =
      typeof row?.variant_key === 'string' && row.variant_key.length > 0;
    return row &&
      sanitizeRateEntityId(row.id) &&
      row.status === 'published' &&
      (row.item_id == null || !hasVariantKey)
      ? { kind: 'unlinked', item: null, variant: null }
      : null;
  }
  const owner = await readItem('id', variant.item_id);
  if (!owner) return null;
  const retired = (data as { status?: unknown }).status === 'archived';
  return { kind: 'variant', item: owner, variant, retired };
}

/** A catalogue master's Item, with every published variant of that Item. */
export interface MasterItemLink {
  item: RateItem;
  variants: RateItemVariant[];
}

/**
 * The published Item of each master, by master id, with the Item's
 * published variants (DOS/Rate#1155). A master with no Item yet, or whose
 * Item is not published, is absent: it stays its own catalogue entry.
 * Needs M1+M2 (#1150); a missing table or column throws
 * ItemModelUnavailableError.
 */
export async function getItemLinksForMasters(
  masterIds: readonly string[]
): Promise<Map<string, MasterItemLink>> {
  const ids = Array.from(
    new Set(
      denseArrayValues<unknown>(masterIds)
        .map((id) => sanitizeRateEntityId(id))
        .filter(Boolean)
    )
  );
  const links = new Map<string, MasterItemLink>();
  if (ids.length === 0) return links;
  const db = untypedRate();
  const read = async (
    what: string,
    keys: readonly string[],
    query: (chunk: string[]) => UntypedRateQuery
  ): Promise<unknown[]> =>
    readInChunks(
      keys,
      what,
      (chunk) =>
        query(chunk).then(throwIfItemSchemaMissing(what)) as PromiseLike<{
          data: unknown[] | null;
          error: { message?: string } | null;
        }>
    );

  const masterRows = (await read('item links', ids, (chunk) =>
    db.from('master_products').select('id, item_id').in('id', chunk)
  )) as Array<{ id?: unknown; item_id?: unknown }>;
  const itemIdByMaster = new Map<string, string>();
  for (const row of masterRows) {
    const id = sanitizeRateEntityId(row.id);
    const itemId = sanitizeRateEntityId(row.item_id);
    if (id && itemId) itemIdByMaster.set(id, itemId);
  }
  const itemIds = Array.from(new Set(itemIdByMaster.values()));
  if (itemIds.length === 0) return links;

  const [itemRows, variantsByItem] = await Promise.all([
    read('items', itemIds, (chunk) =>
      db
        .from('items')
        .select(ITEM_SELECT)
        .in('id', chunk)
        .eq('status', 'published')
    ),
    getItemVariantsBatch(itemIds),
  ]);
  const itemsById = new Map<string, RateItem>();
  for (const raw of itemRows) {
    const item = mapItemRow(raw);
    if (item) itemsById.set(item.id, item);
  }
  for (const [masterId, itemId] of itemIdByMaster) {
    const item = itemsById.get(itemId);
    const variants = variantsByItem.get(itemId) ?? [];
    if (!item || variants.length === 0) continue;
    links.set(masterId, {
      item,
      variants,
    });
  }
  return links;
}

/**
 * Brand facets counted in Items, not variants (DOS/Rate#1155): one count per
 * published Item of the category, and one per published master not linked
 * to an Item yet. Needs M1+M2 (#1150).
 */
export async function getCategoryItemBrandFacets(
  categoryId: string,
  categorySlug?: string
): Promise<{ name: string; count: number }[]> {
  const cleanId = sanitizeRateEntityId(categoryId);
  if (!cleanId) return [];
  const rows = (await fetchAllRows(
    'item brand facets',
    (from, to) =>
      untypedRate()
        .from('master_products')
        .select('id, brand, item_id')
        .eq('category_id', cleanId)
        .eq('status', 'published')
        .order('id')
        .range(from, to)
        .then(
          throwIfItemSchemaMissing('item brand facets')
        ) as unknown as PromiseLike<{
        data: unknown[] | null;
        error: { message: string } | null;
      }>
  )) as Array<{ id?: unknown; brand?: unknown; item_id?: unknown }>;
  const linkedIds = Array.from(
    new Set(rows.map((r) => sanitizeRateEntityId(r.item_id)).filter(Boolean))
  );
  const publishedItems = new Set<string>();
  if (linkedIds.length > 0) {
    const itemRows = (await readInChunks(
      linkedIds,
      'item brand facets',
      (chunk) =>
        untypedRate()
          .from('items')
          .select('id')
          .in('id', chunk)
          .eq('status', 'published')
          .then(throwIfItemSchemaMissing('item brand facets')) as PromiseLike<{
          data: unknown[] | null;
          error: { message?: string } | null;
        }>
    )) as Array<{ id?: unknown }>;
    for (const r of itemRows) {
      const id = sanitizeRateEntityId(r.id);
      if (id) publishedItems.add(id);
    }
  }
  return countBrandsByItem(
    rows.map((r) => {
      const itemId = sanitizeRateEntityId(r.item_id);
      return {
        brand: typeof r.brand === 'string' ? r.brand : '',
        // A master whose Item is not published counts as itself.
        key:
          itemId && publishedItems.has(itemId)
            ? `item:${itemId}`
            : `master:${String(r.id ?? '')}`,
      };
    }),
    { placeCategory: isPlaceCategorySlug(categorySlug) }
  );
}

/** Published Items, for "products tracked" (DOS/Rate#1155). Needs M1+M2. */
export async function countPublishedItems(): Promise<number> {
  const rawRes: unknown = await (
    getRateClient() as unknown as {
      from: (table: string) => {
        select: (
          cols: string,
          opts: { count: 'exact'; head: true }
        ) => {
          eq: (
            col: string,
            val: unknown
          ) => PromiseLike<{
            count: number | null;
            error: { message: string; code?: string } | null;
            status?: number | null;
          }>;
        };
      };
    }
  )
    .from('items')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'published');
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('item count', {
      message: parsed.reason,
    });
  }
  if (parsed.error) {
    throw itemReadError('item count', parsed.error, parsed.rawStatus);
  }
  if (isErrorlessHttpFailureStatus(parsed.status)) {
    throw new RateDataUnavailableError('item count', {
      message: `HTTP ${parsed.status}`,
    });
  }
  if (
    typeof parsed.count !== 'number' ||
    !Number.isSafeInteger(parsed.count) ||
    parsed.count < 0
  ) {
    throw new RateDataUnavailableError('item count', {
      message: 'Unexpected non-integer item count payload',
    });
  }
  return parsed.count === 0 ? 0 : parsed.count;
}

/**
 * Variant slug to published Item slug, over every published master linked
 * to a published Item (DOS/Rate#1155: the sitemap lists Item URLs). Needs
 * M1+M2 (#1150).
 */
export async function getItemSlugByVariantSlug(): Promise<Map<string, string>> {
  const db = untypedRate();
  const page =
    (what: string, table: string, cols: string) => (from: number, to: number) =>
      db
        .from(table)
        .select(cols)
        .eq('status', 'published')
        .order('id')
        .range(from, to)
        .then(throwIfItemSchemaMissing(what)) as unknown as PromiseLike<{
        data: unknown[] | null;
        error: { message: string } | null;
      }>;
  const [masterRows, itemRows] = await Promise.all([
    fetchAllRows(
      'sitemap item links',
      page(
        'sitemap item links',
        'master_products',
        'slug, item_id, variant_key'
      )
    ),
    fetchAllRows('sitemap items', page('sitemap items', 'items', 'id, slug')),
  ]);
  const itemSlugById = new Map<string, string>();
  for (const raw of itemRows as Array<{ id?: unknown; slug?: unknown }>) {
    const id = sanitizeRateEntityId(raw.id);
    if (id && typeof raw.slug === 'string' && raw.slug) {
      itemSlugById.set(id, raw.slug);
    }
  }
  const out = new Map<string, string>();
  for (const raw of masterRows as Array<{
    slug?: unknown;
    item_id?: unknown;
    variant_key?: unknown;
  }>) {
    const hasVariantKey =
      !('variant_key' in raw) ||
      (typeof raw.variant_key === 'string' && raw.variant_key.length > 0);
    if (!hasVariantKey) continue;
    const itemSlug = itemSlugById.get(sanitizeRateEntityId(raw.item_id));
    if (itemSlug && typeof raw.slug === 'string' && raw.slug) {
      out.set(raw.slug, itemSlug);
    }
  }
  return out;
}

/** `listItems` filters: what API v1 `group=item` supports (DOS/Rate#1158). */
export interface ItemListParams {
  categoryId?: string | null;
  brands?: readonly string[];
  search?: string;
  minPrice?: number;
  maxPrice?: number;
  sort?: 'default' | 'price_asc' | 'price_desc' | 'merchants_desc' | 'newest';
  limit: number;
  offset: number;
}

/**
 * Published Items for API v1 `group=item`, one row per Item with its "from"
 * price. Spec filters stay variant-level until `search_items_v1` (#1155).
 * Needs M1+M2 (#1150).
 */
export async function listItems(params: ItemListParams): Promise<RateItem[]> {
  const safeParams = isPlainOrDelegatedRecord(params) ? params : {};
  let query = untypedRate()
    .from('items')
    .select(ITEM_SELECT)
    .eq('status', 'published');
  const categoryId = sanitizeRateEntityId(safeGetOwn(safeParams, 'categoryId'));
  if (categoryId) query = query.eq('category_id', categoryId);
  const rawBrands = safeGetOwn(safeParams, 'brands');
  const brands = safeIsArray(rawBrands)
    ? denseArrayValues<unknown>(rawBrands)
        .map((b) => sanitizeBoundedText(b, 80))
        .filter(Boolean)
        .slice(0, 50)
    : [];
  if (brands.length > 0) {
    query = query.in('brand', brands);
  }
  const search = sanitizeBoundedText(safeGetOwn(safeParams, 'search'), 160)
    // LIKE wildcards, escapes and PostgREST filter syntax are no search text.
    .replace(/[%_*\\,()]/g, ' ')
    .trim()
    .slice(0, 160);
  if (search) query = query.ilike('name', `%${search}%`);
  const minPrice = safeFiniteNumber(safeGetOwn(safeParams, 'minPrice'));
  const maxPrice = safeFiniteNumber(safeGetOwn(safeParams, 'maxPrice'));
  // A price filter means a price: an Item with none (0) is no match.
  if (minPrice !== null || maxPrice !== null) {
    query = query.gte('min_price', Math.max(1, minPrice ?? 1));
  }
  if (maxPrice !== null) {
    query = query.lte('min_price', maxPrice);
  }
  const rawSort = safeGetOwn(safeParams, 'sort');
  const sort =
    rawSort === 'price_asc' ||
    rawSort === 'price_desc' ||
    rawSort === 'merchants_desc' ||
    rawSort === 'newest'
      ? rawSort
      : 'default';
  query =
    sort === 'price_asc'
      ? query.order('min_price', { ascending: true })
      : sort === 'price_desc'
        ? query.order('min_price', { ascending: false })
        : sort === 'merchants_desc'
          ? query.order('merchant_count', { ascending: false })
          : sort === 'newest'
            ? query.order('updated_at', { ascending: false })
            : query.order('listing_count', { ascending: false });
  const rawOffset = safeFiniteNumber(safeGetOwn(safeParams, 'offset'));
  const safeOffset =
    rawOffset !== null && rawOffset >= 0
      ? Math.min(Math.floor(rawOffset), 100_000)
      : 0;
  const rawLimit = safeFiniteNumber(safeGetOwn(safeParams, 'limit'));
  const safeLimit =
    rawLimit !== null && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), 500)
      : 50;
  const rawRes: unknown = await query
    .order('id')
    .range(safeOffset, safeOffset + safeLimit - 1);
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('items', { message: parsed.reason });
  }
  if (parsed.error) {
    log.error('item list failed', {
      message: safeItemModelErrorCause(parsed.error).message,
    });
    throw itemReadError('items', parsed.error, parsed.rawStatus);
  }
  if (
    isErrorlessHttpFailureStatus(parsed.status) ||
    !safeIsArray(parsed.data)
  ) {
    throw new RateDataUnavailableError('items', {
      message: isErrorlessHttpFailureStatus(parsed.status)
        ? `HTTP ${parsed.status}`
        : 'Unexpected non-array items list payload',
    });
  }
  return denseArrayValues<unknown>(parsed.data)
    .map(mapItemRow)
    .filter((i): i is RateItem => i !== null);
}

/**
 * The published variants of several Items, by Item id, each in variant order
 * (DOS/Rate#1158; shared with `getItemLinksForMasters`, #1155). Needs M1+M2
 * (#1150); a missing table or column throws ItemModelUnavailableError.
 */
export async function getItemVariantsBatch(
  itemIds: readonly string[]
): Promise<Map<string, RateItemVariant[]>> {
  const ids = Array.from(
    new Set(
      denseArrayValues<unknown>(itemIds)
        .map((id) => sanitizeRateEntityId(id))
        .filter(Boolean)
    )
  );
  const byItem = new Map<string, RateItemVariant[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return byItem;
  const rows = await fetchAllRowsInChunks(
    'item variants',
    ids,
    (chunk, from, to) =>
      untypedRate()
        .from('master_products')
        .select(ITEM_VARIANT_SELECT)
        .in('item_id', chunk)
        .eq('status', 'published')
        .order('id')
        .range(from, to)
        .then(
          throwIfItemSchemaMissing('item variants')
        ) as unknown as PromiseLike<{
        data: unknown[] | null;
        error: { message: string; code?: string } | null;
      }>
  );
  for (const variant of rows.map(mapItemVariantRow)) {
    if (variant) byItem.get(variant.item_id)?.push(variant);
  }
  for (const [id, variants] of byItem) {
    byItem.set(id, sortItemVariants(variants));
  }
  return byItem;
}

const PLACE_DETAIL_SELECT =
  'master_id, place_key, branch_group_key, geo_lat, geo_lng, geohash7, address, province_code, district_code, price_min, price_max, price_tier, price_unit, opening_hours, phone, website, cuisine, star_rating, overture_confidence, created_at, updated_at';

const PLACE_BRANCH_SELECT =
  'master_id, address, province_code, district_code, price_min, price_max, price_tier, price_unit, master_products!inner(id, slug, name, model, category_id, metadata, specifications, status, entity_type, rating_score, total_reviews)';

const PLACE_BATCH_SUMMARY_SELECT =
  'master_id, province_code, district_code, price_min, price_max, price_tier, price_unit, cuisine, star_rating';

export type { PlaceDetail, PlaceBranchSibling };

export type PlaceListingSummary = Pick<
  PlaceDetail,
  | 'master_id'
  | 'province_code'
  | 'district_code'
  | 'price_min'
  | 'price_max'
  | 'price_tier'
  | 'price_unit'
  | 'cuisine'
  | 'star_rating'
>;

function parsePlacePriceInt(value: unknown): number | null {
  const num = safeFiniteNumber(value);
  if (num === null || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return null;
  }
  return normalizeZero(Math.round(num));
}

function parsePlaceFiniteRange(
  value: unknown,
  min: number,
  max: number
): number | null {
  const num = safeFiniteNumber(value);
  if (num === null || num < min || num > max) return null;
  return normalizeZero(num);
}

function normalizePlaceDetailRow(row: unknown): PlaceDetail | null {
  if (!isPlainOrDelegatedRecord(row)) return null;
  const masterId = sanitizeRateEntityId(safeGetOwn(row, 'master_id'));
  const placeKey = sanitizePlaceText(safeGetOwn(row, 'place_key'), 350);
  const branchGroupKey = sanitizePlaceBranchGroupKey(
    safeGetOwn(row, 'branch_group_key')
  );
  const provinceCode = sanitizePlaceAdminCode(safeGetOwn(row, 'province_code'));
  if (!masterId || !placeKey || !branchGroupKey || !provinceCode) return null;

  const coords = sanitizePlaceCoordinates(
    safeGetOwn(row, 'geo_lat'),
    safeGetOwn(row, 'geo_lng')
  );
  const priceMin = parsePlacePriceInt(safeGetOwn(row, 'price_min'));
  const priceMaxRaw = parsePlacePriceInt(safeGetOwn(row, 'price_max'));
  const priceMax =
    priceMin !== null && priceMaxRaw !== null && priceMaxRaw < priceMin
      ? priceMin
      : priceMaxRaw;

  const geohashRaw = sanitizePlaceText(safeGetOwn(row, 'geohash7'), 16);
  const geohash7 =
    geohashRaw && /^[0-9bcdefghjkmnpqrstuvwxyz]{7}$/.test(geohashRaw)
      ? geohashRaw
      : null;

  return {
    master_id: masterId,
    place_key: placeKey,
    branch_group_key: branchGroupKey,
    geo_lat: coords?.lat ?? null,
    geo_lng: coords?.lng ?? null,
    geohash7,
    address: sanitizePlaceText(safeGetOwn(row, 'address'), 500),
    province_code: provinceCode,
    district_code: sanitizePlaceAdminCode(safeGetOwn(row, 'district_code')),
    price_min: priceMin,
    price_max: priceMax,
    price_tier: sanitizePlacePriceTier(safeGetOwn(row, 'price_tier')),
    price_unit: sanitizePlacePriceUnit(safeGetOwn(row, 'price_unit')),
    opening_hours: sanitizePlaceText(safeGetOwn(row, 'opening_hours'), 500),
    phone: sanitizePlaceText(safeGetOwn(row, 'phone'), 64),
    website: sanitizePlaceWebsiteUrl(safeGetOwn(row, 'website')),
    cuisine: sanitizePlaceText(safeGetOwn(row, 'cuisine'), 200),
    star_rating: parsePlaceFiniteRange(safeGetOwn(row, 'star_rating'), 1, 5),
    overture_confidence: parsePlaceFiniteRange(
      safeGetOwn(row, 'overture_confidence'),
      0,
      1
    ),
    created_at: sanitizeBoundedText(safeGetOwn(row, 'created_at'), 64),
    updated_at: sanitizeBoundedText(safeGetOwn(row, 'updated_at'), 64),
  };
}

/**
 * Fetches `rate.place_details` metadata for a single published `place` master record.
 */
export async function getMasterPlaceDetail(
  masterId: string,
  options?: { client?: RateSchemaClient }
): Promise<PlaceDetail | null> {
  const cleanMasterId = sanitizeRateEntityId(masterId);
  if (!cleanMasterId) return null;

  const safeOptions = isPlainOrDelegatedRecord(options) ? options : undefined;
  const client =
    (safeOptions
      ? (safeGetOwn(safeOptions, 'client') as RateSchemaClient | undefined)
      : undefined) ?? getRateClient();
  const rawRes: unknown = await client
    .from('place_details')
    .select(PLACE_DETAIL_SELECT)
    .eq('master_id', cleanMasterId)
    .maybeSingle();

  const data = assertRateQueryOk(
    rawRes,
    'place detail',
    'maybeSingle',
    (err) => {
      log.error('place detail query failed', {
        masterId: cleanMasterId,
        message: err.message,
      });
    }
  );
  return normalizePlaceDetailRow(data);
}

/**
 * Fetches published sibling branches in the same `branch_group_key` chain,
 * rejecting malformed keys and enforcing `status = 'published'` and `entity_type = 'place'`.
 */
export async function getPlaceBranchSiblings(
  branchGroupKey: string,
  excludeMasterId: string,
  options?: {
    client?: RateSchemaClient;
    categorySlugById?: Map<string, string>;
  }
): Promise<PlaceBranchSibling[]> {
  const cleanGroupKey = sanitizePlaceBranchGroupKey(branchGroupKey);
  const cleanExcludeId = sanitizeRateEntityId(excludeMasterId);
  if (!cleanGroupKey || !cleanExcludeId) return [];

  const safeOptions = isPlainOrDelegatedRecord(options) ? options : undefined;
  const client =
    (safeOptions
      ? (safeGetOwn(safeOptions, 'client') as RateSchemaClient | undefined)
      : undefined) ?? getRateClient();
  const optCategorySlugById = safeOptions
    ? safeGetOwn(safeOptions, 'categorySlugById')
    : undefined;
  const [rawRes, catSlugById] = await Promise.all([
    client
      .from('place_details')
      .select(PLACE_BRANCH_SELECT)
      .eq('branch_group_key', cleanGroupKey)
      .eq('master_products.status', 'published')
      .eq('master_products.entity_type', 'place')
      .neq('master_id', cleanExcludeId)
      .limit(24),
    safeIsMap(optCategorySlugById)
      ? Promise.resolve(optCategorySlugById as Map<string, string>)
      : getCategorySlugMap().catch(() => new Map<string, string>()),
  ]);

  const rows = assertRateQueryOk(
    rawRes,
    'place branch siblings',
    'list',
    (err) => {
      log.error('place branch siblings query failed', {
        branchGroupKey: cleanGroupKey,
        message: err.message,
      });
    }
  );

  const siblings: PlaceBranchSibling[] = [];
  for (const raw of denseArrayValues<unknown>(rows)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const rowMasterId = sanitizeRateEntityId(row.master_id);
    if (!rowMasterId || rowMasterId === cleanExcludeId) continue;

    const mpRaw = Array.isArray(row.master_products)
      ? row.master_products[0]
      : row.master_products;
    if (!mpRaw || typeof mpRaw !== 'object' || Array.isArray(mpRaw)) continue;
    const mp = mpRaw as Record<string, unknown>;
    if (mp.status !== 'published' || mp.entity_type !== 'place') continue;

    const slug = sanitizePlaceText(mp.slug, 200);
    const name = sanitizePlaceText(mp.name, 300);
    const provinceCode = sanitizePlaceAdminCode(row.province_code);
    if (!slug || !name || !provinceCode) continue;

    const href = getMasterProductHref(
      {
        slug,
        name,
        model: typeof mp.model === 'string' ? mp.model : null,
        category_id: typeof mp.category_id === 'string' ? mp.category_id : null,
        metadata:
          mp.metadata && typeof mp.metadata === 'object'
            ? (mp.metadata as Record<string, unknown>)
            : null,
        specifications:
          mp.specifications && typeof mp.specifications === 'object'
            ? (mp.specifications as Record<string, unknown>)
            : null,
      },
      catSlugById ?? undefined
    );

    const priceMin = parsePlacePriceInt(row.price_min);
    const priceMaxRaw = parsePlacePriceInt(row.price_max);
    const priceMax =
      priceMin !== null && priceMaxRaw !== null && priceMaxRaw < priceMin
        ? priceMin
        : priceMaxRaw;
    const ratingScore = parsePlaceFiniteRange(mp.rating_score, 0, 5);
    const rawReviews =
      typeof mp.total_reviews === 'number' && Number.isFinite(mp.total_reviews)
        ? Math.max(0, Math.round(mp.total_reviews))
        : 0;

    siblings.push({
      master_id: rowMasterId,
      slug,
      name,
      href,
      address: sanitizePlaceText(row.address, 500),
      province_code: provinceCode,
      district_code: sanitizePlaceAdminCode(row.district_code),
      price_min: priceMin,
      price_max: priceMax,
      price_tier: sanitizePlacePriceTier(row.price_tier),
      price_unit: sanitizePlacePriceUnit(row.price_unit),
      rating_score: ratingScore,
      total_reviews: rawReviews,
    });
  }

  return siblings;
}

const PLACE_DETAILS_BATCH_CHUNK_SIZE = 100;

/**
 * Fetches summary `rate.place_details` metadata for catalog card rendering in batches.
 */
export async function getMasterPlaceDetailsBatch(
  masterIds: readonly string[],
  options?: { client?: RateSchemaClient }
): Promise<Map<string, PlaceListingSummary>> {
  const cleanIds = Array.from(
    new Set(
      denseArrayValues<unknown>(masterIds)
        .map((id) => sanitizeRateEntityId(id))
        .filter((id) => id.length > 0)
    )
  ).slice(0, 200);
  const map = new Map<string, PlaceListingSummary>();
  if (cleanIds.length === 0) return map;

  const safeOptions = isPlainOrDelegatedRecord(options) ? options : undefined;
  const client =
    (safeOptions
      ? (safeGetOwn(safeOptions, 'client') as RateSchemaClient | undefined)
      : undefined) ?? getRateClient();

  for (let i = 0; i < cleanIds.length; i += PLACE_DETAILS_BATCH_CHUNK_SIZE) {
    const chunk = cleanIds.slice(i, i + PLACE_DETAILS_BATCH_CHUNK_SIZE);
    const rawRes: unknown = await client
      .from('place_details')
      .select(PLACE_BATCH_SUMMARY_SELECT)
      .in('master_id', chunk);

    const rows = assertRateQueryOk(
      rawRes,
      'place details batch',
      'list',
      (err) => {
        log.error('place details batch query failed', { message: err.message });
      }
    );
    for (const raw of denseArrayValues<unknown>(rows)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      const masterId = sanitizeRateEntityId(r.master_id);
      const provinceCode = sanitizePlaceAdminCode(r.province_code);
      if (!masterId || !provinceCode) continue;
      const priceMin = parsePlacePriceInt(r.price_min);
      const priceMaxRaw = parsePlacePriceInt(r.price_max);
      const priceMax =
        priceMin !== null && priceMaxRaw !== null && priceMaxRaw < priceMin
          ? priceMin
          : priceMaxRaw;
      map.set(masterId, {
        master_id: masterId,
        province_code: provinceCode,
        district_code: sanitizePlaceAdminCode(r.district_code),
        price_min: priceMin,
        price_max: priceMax,
        price_tier: sanitizePlacePriceTier(r.price_tier),
        price_unit: sanitizePlacePriceUnit(r.price_unit),
        cuisine: sanitizePlaceText(r.cuisine, 200),
        star_rating: parsePlaceFiniteRange(r.star_rating, 1, 5),
      });
    }
  }
  return map;
}

const EXPERT_CITATION_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeExpertCitationUuid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return EXPERT_CITATION_UUID_REGEX.test(cleaned) &&
    !/^0+$/.test(cleaned.replace(/-/g, ''))
    ? cleaned
    : '';
}

function isMissingExpertCitationsSchemaErrorForRateApi(
  error: unknown,
  responseStatus?: unknown
): boolean {
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  return isExpertCitationsMissingSchemaError(error, responseStatus);
}

/**
 * Reads published external expert review citations for an Item or Master
 * Product (`rate.expert_citations` joined to `rate.expert_sources`) using
 * explicit public columns only (DOS/Rate#2031).
 *
 * Returns `[]` cleanly when the citation schema has not been migrated yet
 * (`42P01`, `42703`, `PGRST200`, `PGRST204`, `PGRST205`), and throws
 * `RateDataUnavailableError` on genuine DB outages so `unstable_cache` never
 * caches transient failures.
 */
export async function getMasterProductExpertCitations(params: {
  itemId?: string | null;
  masterProductId: string;
}): Promise<ExpertCitationItem[]> {
  if (!isPlainOrDelegatedRecord(params)) return [];
  const cleanMasterId = sanitizeExpertCitationUuid(
    safeGetOwn(params, 'masterProductId')
  );
  const cleanItemId = sanitizeExpertCitationUuid(safeGetOwn(params, 'itemId'));
  if (!cleanMasterId && !cleanItemId) return [];

  let query = untypedRate()
    .from('expert_citations')
    .select(EXPERT_CITATION_PUBLIC_SELECT)
    .eq('status', 'published');

  if (cleanItemId && cleanMasterId) {
    query = query.or(
      `item_id.eq.${cleanItemId},master_product_id.eq.${cleanMasterId}`
    );
  } else if (cleanMasterId) {
    query = query.eq('master_product_id', cleanMasterId);
  } else {
    query = query.eq('item_id', cleanItemId);
  }

  const rawRes: unknown = await query
    .order('published_at', { ascending: false })
    .limit(20);
  const parsed = parseRateQueryEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError('expert citations', {
      message: parsed.reason,
    });
  }

  if (parsed.error) {
    if (
      isMissingExpertCitationsSchemaErrorForRateApi(
        parsed.error,
        parsed.rawStatus
      )
    ) {
      return [];
    }
    const cause = safeItemModelErrorCause(parsed.error);
    log.error('expert citations lookup failed', {
      masterProductId: cleanMasterId || null,
      itemId: cleanItemId || null,
      code: cause.code,
      message: cause.message,
    });
    throw new RateDataUnavailableError(
      'expert citations',
      parsed.error as { message?: string } | null
    );
  }
  if (
    isErrorlessHttpFailureStatus(parsed.status) ||
    !safeIsArray(parsed.data)
  ) {
    throw new RateDataUnavailableError('expert citations', {
      message: isErrorlessHttpFailureStatus(parsed.status)
        ? `HTTP ${parsed.status}`
        : 'Unexpected non-array expert citations payload',
    });
  }

  return normalizeExpertCitationRows(parsed.data as unknown[]);
}

const EXPERT_ORIGIN_BATCH_CHUNK_SIZE = 100;

/**
 * Batch-resolves `ExpertScoreOrigin` (`'external_expert' | 'automated_benchmark' | 'mixed'`)
 * across sets of `item_id` and/or `master_product_id` UUIDs without N+1 queries.
 * Fails soft to empty maps when Supabase env is unset or citation tables are unavailable.
 */
export async function resolveExpertScoreOriginsBatch(params: {
  itemIds?: readonly (string | null | undefined)[];
  masterProductIds?: readonly (string | null | undefined)[];
}): Promise<{
  byItemId: Map<string, ExpertScoreOrigin>;
  byMasterProductId: Map<string, ExpertScoreOrigin>;
  countByItemId: Map<string, number>;
  countByMasterProductId: Map<string, number>;
  rowsByItemId: Map<string, unknown[]>;
  rowsByMasterProductId: Map<string, unknown[]>;
}> {
  const byItemId = new Map<string, ExpertScoreOrigin>();
  const byMasterProductId = new Map<string, ExpertScoreOrigin>();
  const countByItemId = new Map<string, number>();
  const countByMasterProductId = new Map<string, number>();
  const itemRowsByKey = new Map<string, unknown[]>();
  const masterRowsByKey = new Map<string, unknown[]>();
  if (!isPlainOrDelegatedRecord(params)) {
    return {
      byItemId,
      byMasterProductId,
      countByItemId,
      countByMasterProductId,
      rowsByItemId: itemRowsByKey,
      rowsByMasterProductId: masterRowsByKey,
    };
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) {
    return {
      byItemId,
      byMasterProductId,
      countByItemId,
      countByMasterProductId,
      rowsByItemId: itemRowsByKey,
      rowsByMasterProductId: masterRowsByKey,
    };
  }

  const rawItemIds = safeGetOwn(params, 'itemIds');
  const rawMasterIds = safeGetOwn(params, 'masterProductIds');
  const uniqueItemIds = Array.from(
    new Set(
      (safeIsArray(rawItemIds) ? denseArrayValues(rawItemIds) : [])
        .map((id) => sanitizeExpertCitationUuid(id))
        .filter(Boolean)
    )
  );
  const uniqueMasterIds = Array.from(
    new Set(
      (safeIsArray(rawMasterIds) ? denseArrayValues(rawMasterIds) : [])
        .map((id) => sanitizeExpertCitationUuid(id))
        .filter(Boolean)
    )
  );

  if (uniqueItemIds.length === 0 && uniqueMasterIds.length === 0) {
    return {
      byItemId,
      byMasterProductId,
      countByItemId,
      countByMasterProductId,
      rowsByItemId: itemRowsByKey,
      rowsByMasterProductId: masterRowsByKey,
    };
  }

  const collectRows = (rows: unknown) => {
    if (!safeIsArray(rows)) return;
    for (const raw of denseArrayValues(rows)) {
      if (!isPlainOrDelegatedRecord(raw)) continue;
      const itemId = sanitizeExpertCitationUuid(safeGetOwn(raw, 'item_id'));
      const masterId = sanitizeExpertCitationUuid(
        safeGetOwn(raw, 'master_product_id')
      );
      if (itemId) {
        let bucket = itemRowsByKey.get(itemId);
        if (!bucket) {
          bucket = [];
          itemRowsByKey.set(itemId, bucket);
        }
        bucket.push(raw);
      }
      if (masterId) {
        let bucket = masterRowsByKey.get(masterId);
        if (!bucket) {
          bucket = [];
          masterRowsByKey.set(masterId, bucket);
        }
        bucket.push(raw);
      }
    }
  };

  const MAX_ORIGIN_PAGES = 25;

  const queryColumnChunks = async (
    column: 'item_id' | 'master_product_id',
    ids: readonly string[]
  ) => {
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < ids.length; i += EXPERT_ORIGIN_BATCH_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + EXPERT_ORIGIN_BATCH_CHUNK_SIZE);
      const pageSize = Math.max(200, chunk.length * 8);
      tasks.push(
        (async () => {
          for (let page = 0; page < MAX_ORIGIN_PAGES; page += 1) {
            let baseQuery: {
              order?: (
                col: string,
                opts: { ascending: boolean }
              ) => {
                range?: (
                  from: number,
                  to: number
                ) => PromiseLike<{
                  data: unknown;
                  error: { code?: string; message?: string } | null;
                }>;
                limit: (n: number) => PromiseLike<{
                  data: unknown;
                  error: { code?: string; message?: string } | null;
                }>;
              };
              limit: (n: number) => PromiseLike<{
                data: unknown;
                error: { code?: string; message?: string } | null;
              }>;
            };
            try {
              baseQuery = untypedRate()
                .from('expert_citations')
                .select(EXPERT_CITATION_ORIGIN_SELECT)
                .eq('status', 'published')
                .in(column, chunk);
            } catch (err) {
              if (err instanceof TypeError) {
                return;
              }
              throw err;
            }

            const ordered =
              typeof baseQuery.order === 'function'
                ? baseQuery.order('id', { ascending: true })
                : null;
            const supportsRange =
              ordered !== null && typeof ordered.range === 'function';
            const offset = page * pageSize;
            const rawRes: unknown = supportsRange
              ? await ordered!.range!(offset, offset + pageSize - 1)
              : await (ordered ?? baseQuery).limit(pageSize);
            const parsed = parseRateQueryEnvelope(rawRes);
            if (!parsed.ok) {
              throw new RateDataUnavailableError('expert citation provenance', {
                message: parsed.reason,
              });
            }

            if (parsed.error) {
              if (
                isMissingExpertCitationsSchemaErrorForRateApi(
                  parsed.error,
                  parsed.rawStatus
                )
              ) {
                return;
              }
              const cause = safeItemModelErrorCause(parsed.error);
              log.error('expert citation provenance batch lookup failed', {
                column,
                code: cause.code,
                message: cause.message,
              });
              throw new RateDataUnavailableError(
                'expert citation provenance',
                parsed.error as { message?: string } | null
              );
            }
            if (
              isErrorlessHttpFailureStatus(parsed.status) ||
              !safeIsArray(parsed.data)
            ) {
              throw new RateDataUnavailableError('expert citation provenance', {
                message: isErrorlessHttpFailureStatus(parsed.status)
                  ? `HTTP ${parsed.status}`
                  : 'Unexpected non-array expert citation provenance payload',
              });
            }

            collectRows(parsed.data);
            if (!supportsRange || parsed.data.length < pageSize) {
              break;
            }
          }
        })()
      );
    }
    await Promise.all(tasks);
  };

  await Promise.all([
    uniqueItemIds.length > 0
      ? queryColumnChunks('item_id', uniqueItemIds)
      : Promise.resolve(),
    uniqueMasterIds.length > 0
      ? queryColumnChunks('master_product_id', uniqueMasterIds)
      : Promise.resolve(),
  ]);

  for (const [itemId, rows] of itemRowsByKey.entries()) {
    const origin = resolveExpertScoreOrigin(rows);
    if (origin) byItemId.set(itemId, origin);
    const count = countDistinctPublishedExpertCitations(rows);
    if (count > 0) countByItemId.set(itemId, count);
  }
  for (const [masterId, rows] of masterRowsByKey.entries()) {
    const origin = resolveExpertScoreOrigin(rows);
    if (origin) byMasterProductId.set(masterId, origin);
    const count = countDistinctPublishedExpertCitations(rows);
    if (count > 0) countByMasterProductId.set(masterId, count);
  }

  return {
    byItemId,
    byMasterProductId,
    countByItemId,
    countByMasterProductId,
    rowsByItemId: itemRowsByKey,
    rowsByMasterProductId: masterRowsByKey,
  };
}

const RAW_EXPERT_CRITERIA_BY_PRODUCT = new WeakMap<object, unknown>();

/**
 * Returns the original unfiltered `expert_criteria_scores` stored on a
 * `MasterProduct` before `attachMasterProductsExpertScoreOrigins` stripped
 * subjective automated-benchmark keys, so callers that merge additional
 * citation provenance (e.g. upgrading `automated_benchmark` to `mixed` on
 * `/api/v1/rate/products/[slug]`) can apply `filterExpertCriteriaScoresForOrigin`
 * against the final merged origin.
 */
export function readRawExpertCriteriaScores(record: unknown): unknown {
  if (!isPlainOrDelegatedRecord(record)) return undefined;
  if (RAW_EXPERT_CRITERIA_BY_PRODUCT.has(record)) {
    return RAW_EXPERT_CRITERIA_BY_PRODUCT.get(record);
  }
  return safeGetOwn(record, 'expert_criteria_scores');
}

function hasSameOwnEntries(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): boolean {
  let leftKeys: string[];
  let rightKeys: string[];
  try {
    leftKeys = Object.keys(left);
    rightKeys = Object.keys(right);
  } catch {
    return false;
  }
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (let i = 0; i < leftKeys.length; i += 1) {
    const key = leftKeys[i]!;
    if (!Object.hasOwn(right, key)) {
      return false;
    }
    if (!Object.is(safeGetOwn(left, key), safeGetOwn(right, key))) {
      return false;
    }
  }
  return true;
}

/**
 * Attaches `expert_score_origin` to normalized `MasterProduct` rows that carry a
 * positive `expert_rating`, resolving by `item_id` first (matching sibling-variant
 * score rollups in `rate.apply_expert_score_for_target`) and falling back to
 * `master_product_id` (`row.id`) when `item_id` is absent or unmatched.
 */
export async function attachMasterProductsExpertScoreOrigins<
  T extends MasterProduct,
>(products: readonly T[]): Promise<T[]> {
  if (!safeIsArray(products) || products.length === 0) {
    return products as T[];
  }

  const candidateIndices: number[] = [];
  const itemIdsToQuery: string[] = [];
  const masterIdsToQuery: string[] = [];

  let preSanitized = false;
  const initialOut = products.slice();
  for (let i = 0; i < products.length; i += 1) {
    const row = products[i];
    if (!isPlainOrDelegatedRecord(row)) continue;
    const existingOrigin = readExpertScoreOrigin(row);
    if (existingOrigin !== null) {
      if (existingOrigin === 'automated_benchmark') {
        const rawExpertCriteria = safeGetOwn(row, 'expert_criteria_scores');
        if (isPlainOrDelegatedRecord(rawExpertCriteria)) {
          const catSlug = getMasterProductCategorySlug(
            row as unknown as MasterProduct
          );
          const filtered = filterExpertCriteriaScoresForOrigin(
            rawExpertCriteria,
            catSlug,
            existingOrigin
          );
          if (
            isPlainOrDelegatedRecord(filtered) &&
            !hasSameOwnEntries(rawExpertCriteria, filtered)
          ) {
            const copy = cloneSafePlainRecord(row);
            if (copy) {
              const preservedRaw = RAW_EXPERT_CRITERIA_BY_PRODUCT.has(row)
                ? RAW_EXPERT_CRITERIA_BY_PRODUCT.get(row)
                : rawExpertCriteria;
              RAW_EXPERT_CRITERIA_BY_PRODUCT.set(copy, preservedRaw);
              setSafeOwnProperty(copy, 'expert_criteria_scores', filtered);
              initialOut[i] = copy as T;
              preSanitized = true;
            }
          }
        }
      }
      continue;
    }
    const rawRating = safeGetOwn(row, 'expert_rating');
    const numRating =
      typeof rawRating === 'number'
        ? rawRating
        : typeof rawRating === 'string'
          ? Number(rawRating)
          : 0;
    if (!Number.isFinite(numRating) || numRating <= 0) continue;

    const cleanItemId = sanitizeExpertCitationUuid(safeGetOwn(row, 'item_id'));
    const cleanMasterId = sanitizeExpertCitationUuid(safeGetOwn(row, 'id'));
    if (!cleanItemId && !cleanMasterId) continue;

    candidateIndices.push(i);
    if (cleanItemId) {
      itemIdsToQuery.push(cleanItemId);
    }
    if (cleanMasterId) {
      masterIdsToQuery.push(cleanMasterId);
    }
  }

  if (candidateIndices.length === 0) {
    return preSanitized ? initialOut : (products as T[]);
  }

  const batch = await resolveExpertScoreOriginsBatch({
    itemIds: itemIdsToQuery,
    masterProductIds: masterIdsToQuery,
  });

  // Pool citation rows across all sibling variants sharing an item_id so
  // multi-variant Items deduplicate by (source_id, source_url) accurately (#4649).
  const masterIdsByItemId = new Map<string, Set<string>>();
  for (const idx of candidateIndices) {
    const row = products[idx];
    if (!isPlainOrDelegatedRecord(row)) continue;
    const cleanItemId = sanitizeExpertCitationUuid(safeGetOwn(row, 'item_id'));
    const cleanMasterId = sanitizeExpertCitationUuid(safeGetOwn(row, 'id'));
    if (cleanItemId && cleanMasterId) {
      let set = masterIdsByItemId.get(cleanItemId);
      if (!set) {
        set = new Set<string>();
        masterIdsByItemId.set(cleanItemId, set);
      }
      set.add(cleanMasterId);
    }
  }
  const pooledItemCounts = new Map<string, number>();
  for (const [itemId, siblingMasterIds] of masterIdsByItemId.entries()) {
    const pooledRows: unknown[] = [];
    const itemRows = batch.rowsByItemId.get(itemId);
    if (itemRows) pooledRows.push(...itemRows);
    for (const mid of siblingMasterIds) {
      const masterRows = batch.rowsByMasterProductId.get(mid);
      if (masterRows) pooledRows.push(...masterRows);
    }
    const distinctCount = countDistinctPublishedExpertCitations(pooledRows);
    if (distinctCount > 0) {
      pooledItemCounts.set(itemId, distinctCount);
    }
  }

  let mutated = preSanitized;
  const out = initialOut;
  for (const idx of candidateIndices) {
    const row = products[idx];
    if (!isPlainOrDelegatedRecord(row)) continue;
    const cleanItemId = sanitizeExpertCitationUuid(safeGetOwn(row, 'item_id'));
    const cleanMasterId = sanitizeExpertCitationUuid(safeGetOwn(row, 'id'));
    const fromItem = cleanItemId ? batch.byItemId.get(cleanItemId) : null;
    const fromMaster = cleanMasterId
      ? batch.byMasterProductId.get(cleanMasterId)
      : null;
    const resolved = mergeExpertScoreOrigins(fromItem, fromMaster);
    const resolvedCount = (() => {
      const existingCount = readExpertReviewCount(row);
      if (existingCount !== null) return existingCount;
      if (cleanItemId) {
        const pooled = pooledItemCounts.get(cleanItemId);
        if (pooled && pooled > 0) return pooled;
        const directItem = batch.countByItemId.get(cleanItemId);
        if (directItem && directItem > 0) return directItem;
      }
      if (cleanMasterId) {
        const directMaster = batch.countByMasterProductId.get(cleanMasterId);
        if (directMaster && directMaster > 0) return directMaster;
      }
      return null;
    })();
    if (!resolved && resolvedCount === null) continue;
    const copy = cloneSafePlainRecord(row);
    if (!copy) continue;
    if (resolved) {
      setSafeOwnProperty(copy, 'expert_score_origin', resolved);
    }
    if (resolvedCount !== null) {
      setSafeOwnProperty(copy, 'expert_review_count', resolvedCount);
    }
    if (resolved === 'automated_benchmark') {
      const rawExpertCriteria = safeGetOwn(copy, 'expert_criteria_scores');
      if (rawExpertCriteria !== undefined && rawExpertCriteria !== null) {
        const preservedRaw = RAW_EXPERT_CRITERIA_BY_PRODUCT.has(row)
          ? RAW_EXPERT_CRITERIA_BY_PRODUCT.get(row)
          : rawExpertCriteria;
        RAW_EXPERT_CRITERIA_BY_PRODUCT.set(copy, preservedRaw);
        const catSlug = getMasterProductCategorySlug(
          copy as unknown as MasterProduct
        );
        setSafeOwnProperty(
          copy,
          'expert_criteria_scores',
          filterExpertCriteriaScoresForOrigin(
            rawExpertCriteria,
            catSlug,
            resolved
          )
        );
      }
    }
    out[idx] = copy as T;
    mutated = true;
  }

  return mutated ? out : (products as T[]);
}

export type { PlacePhotoItem, PlacePhotosSummary } from './place-photo-urls';

export const EMPTY_PLACE_PHOTOS_SUMMARY: PlacePhotosSummary = Object.freeze({
  ownPhotoCount: 0,
  photos: Object.freeze([]),
});

export interface PlacePhotosSummaryResult {
  readonly summary: PlacePhotosSummary;
  readonly degraded: boolean;
}

const PLACE_PHOTOS_MISSING_SCHEMA_CODES = new Set([
  'PGRST205',
  '42P01',
  '42501',
  '404',
]);

export function isMissingPlacePhotosSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  if (isRateDataUnavailableErrorLocal(error)) return false;
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (!effective.ok || (effective.status !== null && effective.status >= 500)) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const rawCode =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (rawCode.length > 0) {
    return PLACE_PHOTOS_MISSING_SCHEMA_CODES.has(rawCode);
  }
  if (effective.status === 404) return true;
  const msgProp = tryReadOwnErrorProp(error, 'message');
  if (!msgProp.ok) return false;
  const message =
    typeof msgProp.value === 'string' ? msgProp.value.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    ((message.includes('relation') || message.includes('table')) &&
      message.includes('does not exist'))
  );
}

/**
 * Status-bearing read for approved community and owner photos of a place
 * (`rate.place_photos`), ordered with the primary photo first, then newest
 * approved. Distinguishes genuine empty galleries, unconfigured env, and
 * pre-rollout missing optional schema (`PGRST205`/`42P01`) from transient
 * query errors (`degraded: true`) so ISR pages do not cache empty galleries
 * during DB outages.
 */
export async function getPlacePhotosSummaryResult(
  placeId: string
): Promise<PlacePhotosSummaryResult> {
  const cleanPlaceId = sanitizeRateEntityId(placeId);
  if (!cleanPlaceId) {
    return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: false };
  }

  if (!isRateClientConfigured()) {
    return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: false };
  }

  try {
    const rawRes: unknown = await untypedRate()
      .from('place_photos')
      .select(
        'id, place_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
      )
      .eq('place_id', cleanPlaceId)
      .eq('status', 'approved')
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(24);

    const parsed = parseRateQueryEnvelope(rawRes);
    if (!parsed.ok) {
      return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true };
    }

    if (parsed.error) {
      if (isMissingPlacePhotosSchemaError(parsed.error, parsed.rawStatus)) {
        if (isPermissionDeniedErrorCode(parsed.error)) {
          log.warn('place_photos query permission denied (42501)', {
            placeId: cleanPlaceId,
          });
        }
        return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: false };
      }
      return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true };
    }

    if (
      isErrorlessHttpFailureStatus(parsed.status) ||
      !safeIsArray(parsed.data)
    ) {
      return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true };
    }

    const photos: PlacePhotoItem[] = [];
    for (const raw of parsed.data) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      const id = typeof row.id === 'string' ? row.id : '';
      const storagePath =
        typeof row.storage_path === 'string' ? row.storage_path : '';
      const thumbPath =
        typeof row.thumb_storage_path === 'string'
          ? row.thumb_storage_path
          : storagePath;
      if (!id || !storagePath) continue;
      const url = buildPlacePhotoPublicUrl(storagePath);
      const thumbUrl = buildPlacePhotoPublicUrl(thumbPath) ?? url;
      if (!url || !thumbUrl) continue;

      photos.push({
        id,
        place_id: cleanPlaceId,
        uploader_display_name:
          typeof row.uploader_display_name === 'string' &&
          row.uploader_display_name.trim()
            ? row.uploader_display_name.trim()
            : 'Rate Member',
        source: row.source === 'owner' ? 'owner' : 'review',
        review_id: typeof row.review_id === 'string' ? row.review_id : null,
        url,
        thumb_url: thumbUrl,
        width:
          typeof row.width === 'number' && Number.isFinite(row.width)
            ? row.width
            : 0,
        height:
          typeof row.height === 'number' && Number.isFinite(row.height)
            ? row.height
            : 0,
        status: 'approved',
        is_primary: row.is_primary === true,
        created_at:
          typeof row.created_at === 'string'
            ? row.created_at
            : new Date(0).toISOString(),
      });
    }

    return {
      summary: {
        ownPhotoCount: photos.length,
        photos,
      },
      degraded: false,
    };
  } catch (err) {
    if (isMissingPlacePhotosSchemaError(err)) {
      return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: false };
    }
    return { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true };
  }
}

/**
 * Fetches approved community and owner photos for a place (`rate.place_photos`),
 * ordered with the primary photo first, then newest approved.
 * Fails open with `{ ownPhotoCount: 0, photos: [] }` when the table is not yet
 * deployed or env is unavailable so place pages stay resilient (DOS/Rate#3576).
 */
export async function getPlacePhotosSummary(
  placeId: string
): Promise<PlacePhotosSummary> {
  const { summary } = await getPlacePhotosSummaryResult(placeId);
  return summary;
}
