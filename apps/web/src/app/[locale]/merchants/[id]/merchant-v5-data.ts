import { cache } from 'react';
import { isValidPublicBusinessSlug } from '@/lib/business-directory';
import {
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
} from '@/lib/client-guards';
import { getRateClient, RateDataUnavailableError } from '@/lib/rate-api';
import { sanitizeSellerReply } from '@/lib/review-display';
import type { MerchantSummary } from '@/lib/rate-domain-core';
import { getCachedMerchantsList } from '@/server/rate';
import {
  RATE_CACHE_TAGS,
  merchantCacheTag,
  withRateDataCache,
} from '@/server/rate/cache-tags';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STAR_LEVELS = [5, 4, 3, 2, 1] as const;
export type StarLevel = (typeof STAR_LEVELS)[number];

export interface StarDistributionBucket {
  readonly star: StarLevel;
  readonly count: number;
  readonly pct: number;
}

export interface StarDistributionSummary {
  readonly total: number;
  readonly buckets: readonly StarDistributionBucket[];
}

export interface LinkedVerifiedBusiness {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly primaryDomain: string | null;
}

export interface SimilarMerchantItem {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly isOfficial: boolean;
  readonly ratingStar: number;
  readonly reviewCount: number;
  readonly trustScore: number | null;
  readonly productCount: number;
}

export function normalizeReviewStarBucket(value: unknown): StarLevel | null {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0) return null;
  const rounded = Math.min(5, Math.max(1, Math.round(num)));
  return rounded as StarLevel;
}

export function computeStarDistribution(
  reviews: ReadonlyArray<{
    readonly rating_star?: unknown;
  }>
): StarDistributionSummary {
  const counts: Record<StarLevel, number> = {
    5: 0,
    4: 0,
    3: 0,
    2: 0,
    1: 0,
  };
  let total = 0;

  for (const review of reviews) {
    const star = normalizeReviewStarBucket(review?.rating_star);
    if (star !== null) {
      counts[star] += 1;
      total += 1;
    }
  }

  const buckets: StarDistributionBucket[] = STAR_LEVELS.map((star) => ({
    star,
    count: counts[star],
    pct: total > 0 ? Math.round((counts[star] / total) * 100) : 0,
  }));

  return {
    total,
    buckets,
  };
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeTrustScore(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

function safeRatingStar(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(5, value);
}

export function selectSimilarMerchants(
  current: {
    readonly id: string;
    readonly platform: string;
    readonly is_official: boolean;
  },
  candidates: ReadonlyArray<MerchantSummary>,
  limit = 3
): SimilarMerchantItem[] {
  const maxItems = Math.max(0, Math.min(10, Math.floor(limit)));
  if (maxItems === 0 || !Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const currentId =
    typeof current?.id === 'string' ? current.id.trim().toLowerCase() : '';
  const currentPlatform =
    typeof current?.platform === 'string'
      ? current.platform.trim().toLowerCase()
      : '';
  if (!currentId || !currentPlatform) {
    return [];
  }
  const seen = new Set<string>([currentId]);

  const scored: Array<{
    score: number;
    item: SimilarMerchantItem;
    followers: number;
  }> = [];

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const rawId = asNonEmptyString(candidate.id);
    const name = asNonEmptyString(candidate.name);
    const platform = asNonEmptyString(candidate.platform);
    if (!rawId || !UUID_RE.test(rawId) || !name || !platform) continue;

    const normalizedId = rawId.toLowerCase();
    if (seen.has(normalizedId)) continue;
    seen.add(normalizedId);

    const trustScore = safeTrustScore(candidate.trust_score);
    const ratingStar = safeRatingStar(candidate.rating_star);
    const productCount =
      typeof candidate.product_count === 'number' &&
      Number.isFinite(candidate.product_count) &&
      candidate.product_count > 0
        ? Math.round(candidate.product_count)
        : 0;
    const reviewCount =
      typeof candidate.review_risk_breakdown?.total_reviews === 'number' &&
      Number.isFinite(candidate.review_risk_breakdown.total_reviews) &&
      candidate.review_risk_breakdown.total_reviews > 0
        ? Math.round(candidate.review_risk_breakdown.total_reviews)
        : 0;
    const followers =
      typeof candidate.follower_count === 'number' &&
      Number.isFinite(candidate.follower_count) &&
      candidate.follower_count > 0
        ? Math.round(candidate.follower_count)
        : 0;

    // Never recommend high-risk / flagged merchants as similar peers without a
    // warning, and require at least one concrete data signal so zero-data rows
    // are skipped.
    if (trustScore !== null && trustScore <= 50) continue;

    const hasSignal =
      trustScore !== null ||
      productCount > 0 ||
      reviewCount > 0 ||
      ratingStar > 0;
    if (!hasSignal) continue;

    let score = 0;
    if (platform.toLowerCase() === currentPlatform) score += 40;
    if (Boolean(candidate.is_official) === Boolean(current.is_official)) {
      score += 15;
    }
    if (trustScore !== null) score += 25 + Math.round(trustScore / 10);
    if (productCount > 0) score += 20;
    if (reviewCount > 0 || ratingStar > 0) score += 15;

    scored.push({
      score,
      followers,
      item: {
        id: rawId,
        name,
        platform,
        isOfficial: candidate.is_official === true,
        ratingStar,
        reviewCount,
        trustScore,
        productCount,
      },
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const trustDiff = (b.item.trustScore ?? -1) - (a.item.trustScore ?? -1);
    if (trustDiff !== 0) return trustDiff;
    if (b.item.productCount !== a.item.productCount) {
      return b.item.productCount - a.item.productCount;
    }
    if (b.followers !== a.followers) return b.followers - a.followers;
    return a.item.name.localeCompare(b.item.name);
  });

  return scored.slice(0, maxItems).map((entry) => entry.item);
}

interface LinkedListingRow {
  readonly business_id?: string | null;
}

interface VerifiedBusinessRow {
  readonly id?: string | null;
  readonly slug?: string | null;
  readonly name?: string | null;
  readonly primary_domain?: string | null;
  readonly verification_status?: string | null;
}

interface RateMerchantReadClient {
  from: (table: string) => {
    select: (cols: string) => {
      eq: (
        col: string,
        val: string
      ) => {
        eq: (
          col: string,
          val: string
        ) => {
          order: (
            col: string,
            opts: { ascending: boolean }
          ) => {
            limit: (n: number) => Promise<{
              data: readonly LinkedListingRow[] | null;
              error: unknown;
              status?: number | null;
            }>;
          };
        };
      };
      in: (
        col: string,
        vals: readonly string[]
      ) => {
        eq: (
          col: string,
          val: string
        ) => {
          order: (
            col: string,
            opts: { ascending: boolean; nullsFirst?: boolean }
          ) => {
            limit: (n: number) => Promise<{
              data: readonly VerifiedBusinessRow[] | null;
              error: unknown;
              status?: number | null;
            }>;
          };
        };
      };
    };
  };
}

function toUnavailableCause(err: unknown): { message?: string } | null {
  if (err instanceof Error) return err;
  if (isPlainRecord(err)) {
    const rawMsg = readSafeOwnProp(err, 'message');
    if (typeof rawMsg === 'string') return { message: rawMsg };
    const rawCode = readSafeOwnProp(err, 'code');
    if (typeof rawCode === 'string') return { message: rawCode };
  }
  if (typeof err === 'string') return { message: err };
  return null;
}

function parsePostgrestArrayEnvelope<T>(
  raw: unknown,
  subject: string
):
  | { readonly ok: true; readonly rows: readonly T[] }
  | { readonly ok: false; readonly error: RateDataUnavailableError } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: new RateDataUnavailableError(subject, {
        message: 'Malformed database response envelope',
      }),
    };
  }
  const rawError = readSafeOwnProp(raw, 'error');
  if (rawError !== null && rawError !== undefined && rawError !== false) {
    return {
      ok: false,
      error:
        rawError instanceof RateDataUnavailableError
          ? rawError
          : new RateDataUnavailableError(subject, toUnavailableCause(rawError)),
    };
  }
  const rawStatus = readSafeOwnProp(raw, 'status');
  const status =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus)
      ? rawStatus
      : undefined;
  if (status !== undefined && status >= 500) {
    return {
      ok: false,
      error: new RateDataUnavailableError(subject, {
        message: `HTTP ${status}`,
      }),
    };
  }
  const rawData = readSafeOwnProp(raw, 'data');
  if (!safeIsArray(rawData)) {
    return {
      ok: false,
      error: new RateDataUnavailableError(subject, {
        message: 'Malformed database response data',
      }),
    };
  }
  return { ok: true, rows: rawData as readonly T[] };
}

export async function readLinkedVerifiedBusinessWithClient(
  client: RateMerchantReadClient,
  cleanId: string,
  options?: { readonly throwOnError?: boolean }
): Promise<LinkedVerifiedBusiness | null> {
  if (!UUID_RE.test(cleanId)) return null;
  const throwOnError = options?.throwOnError === true;
  try {
    const listingRes: unknown = await client
      .from('business_listings')
      .select('business_id')
      .eq('merchant_id', cleanId)
      .eq('status', 'approved')
      .order('created_at', { ascending: false })
      .limit(5);

    const parsedListings = parsePostgrestArrayEnvelope<LinkedListingRow>(
      listingRes,
      'merchant linked verified business'
    );
    if (!parsedListings.ok) {
      if (throwOnError) throw parsedListings.error;
      return null;
    }
    const listingRows = parsedListings.rows;
    if (listingRows.length === 0) {
      return null;
    }

    const businessIds = Array.from(
      new Set(
        listingRows
          .map((row) => asNonEmptyString(row?.business_id))
          .filter((id): id is string => id !== null && UUID_RE.test(id))
      )
    );
    if (businessIds.length === 0) return null;

    const bizRes: unknown = await client
      .from('businesses')
      .select('id, slug, name, primary_domain, verification_status')
      .in('id', businessIds)
      .eq('verification_status', 'verified')
      .order('verified_at', { ascending: false, nullsFirst: false })
      .limit(1);

    const parsedBiz = parsePostgrestArrayEnvelope<VerifiedBusinessRow>(
      bizRes,
      'merchant linked verified business'
    );
    if (!parsedBiz.ok) {
      if (throwOnError) throw parsedBiz.error;
      return null;
    }
    const bizRows = parsedBiz.rows;
    if (bizRows.length === 0) {
      return null;
    }

    const row = bizRows[0];
    const id = asNonEmptyString(row?.id);
    const slug = asNonEmptyString(row?.slug)?.toLowerCase() ?? null;
    const name = asNonEmptyString(row?.name);
    if (
      !id ||
      !slug ||
      !name ||
      !isValidPublicBusinessSlug(slug) ||
      row?.verification_status !== 'verified'
    ) {
      return null;
    }

    return {
      id,
      slug,
      name,
      primaryDomain: asNonEmptyString(row?.primary_domain),
    };
  } catch (err) {
    if (throwOnError) {
      if (err instanceof RateDataUnavailableError) throw err;
      throw new RateDataUnavailableError(
        'merchant linked verified business',
        toUnavailableCause(err)
      );
    }
    return null;
  }
}

async function _readLinkedVerifiedBusiness(
  cleanId: string
): Promise<LinkedVerifiedBusiness | null> {
  if (
    (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) ||
    (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY &&
      !process.env.SUPABASE_ANON_KEY)
  ) {
    return null;
  }
  const client = getRateClient() as unknown as RateMerchantReadClient;
  // Throw on transient PostgREST/network errors so withRateDataCache does not
  // negative-cache a verified business link for 30 minutes.
  return readLinkedVerifiedBusinessWithClient(client, cleanId, {
    throwOnError: true,
  });
}

const _getCachedLinkedVerifiedBusiness = cache(async (cleanId: string) =>
  withRateDataCache(
    _readLinkedVerifiedBusiness,
    ['rate-merchant-linked-business', cleanId],
    {
      revalidate: 1800,
      tags: [
        RATE_CACHE_TAGS.MERCHANTS,
        RATE_CACHE_TAGS.BUSINESSES,
        merchantCacheTag(cleanId),
      ],
    }
  )(cleanId)
);

/**
 * Fail-open, ISR-cached lookup linking a merchant UUID to its verified public
 * business profile (`/businesses/[slug]`) via `rate.business_listings` and
 * `rate.businesses` using safe public columns only (DOS/Rate#3725).
 */
export async function getLinkedVerifiedBusinessForMerchant(
  merchantId: string
): Promise<LinkedVerifiedBusiness | null> {
  const cleanId =
    typeof merchantId === 'string' ? merchantId.trim().toLowerCase() : '';
  if (!UUID_RE.test(cleanId)) return null;
  try {
    return await _getCachedLinkedVerifiedBusiness(cleanId);
  } catch {
    return null;
  }
}

interface ReviewReplyRow {
  readonly id?: string | null;
  readonly seller_reply?: unknown;
}

interface RateReviewReplyReadClient {
  from: (table: string) => {
    select: (cols: string) => {
      in: (
        col: string,
        vals: readonly string[]
      ) => Promise<{
        data: readonly ReviewReplyRow[] | null;
        error: unknown;
        status?: number | null;
      }>;
    };
  };
}

export async function readSellerRepliesWithClient(
  client: RateReviewReplyReadClient,
  reviewIds: readonly string[],
  options?: { readonly throwOnError?: boolean }
): Promise<Record<string, string>> {
  const cleanIds = Array.from(
    new Set(
      reviewIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => UUID_RE.test(id))
    )
  ).slice(0, 20);
  if (cleanIds.length === 0) return {};

  const throwOnError = options?.throwOnError === true;
  try {
    const res: unknown = await client
      .from('reviews')
      .select('id, seller_reply')
      .in('id', cleanIds);

    const parsed = parsePostgrestArrayEnvelope<ReviewReplyRow>(
      res,
      'merchant review seller replies'
    );
    if (!parsed.ok) {
      if (throwOnError) throw parsed.error;
      return {};
    }
    const data = parsed.rows;
    if (data.length === 0) {
      return {};
    }

    const replies: Record<string, string> = {};
    for (const row of data) {
      const id = asNonEmptyString(row?.id);
      if (!id) continue;
      const sanitized = sanitizeSellerReply(row?.seller_reply);
      if (sanitized) {
        replies[id] = sanitized;
      }
    }
    return replies;
  } catch (err) {
    if (throwOnError) {
      if (err instanceof RateDataUnavailableError) throw err;
      throw new RateDataUnavailableError(
        'merchant review seller replies',
        toUnavailableCause(err)
      );
    }
    return {};
  }
}

async function _readSellerReplies(
  idsCsv: string
): Promise<Record<string, string>> {
  if (
    (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) ||
    (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY &&
      !process.env.SUPABASE_ANON_KEY)
  ) {
    return {};
  }
  const ids = idsCsv.split(',').filter(Boolean);
  if (ids.length === 0) return {};
  const client = getRateClient() as unknown as RateReviewReplyReadClient;
  return readSellerRepliesWithClient(client, ids, { throwOnError: true });
}

const _getCachedSellerReplies = cache(
  async (cleanMerchantId: string, idsCsv: string) =>
    withRateDataCache(
      _readSellerReplies,
      ['rate-merchant-review-replies', cleanMerchantId, idsCsv],
      {
        revalidate: 1800,
        tags: [RATE_CACHE_TAGS.MERCHANTS, merchantCacheTag(cleanMerchantId)],
      }
    )(idsCsv)
);

/**
 * Fail-open, ISR-cached lookup hydrating sanitized `seller_reply` text for
 * displayed merchant reviews (`rate.reviews`) without mutating shared
 * `rate-api.ts` mappers (DOS/Rate#3725).
 */
export async function getSellerRepliesForReviewIds(
  merchantId: string,
  reviewIds: readonly string[]
): Promise<Record<string, string>> {
  const cleanMerchantId =
    typeof merchantId === 'string' ? merchantId.trim().toLowerCase() : '';
  if (!UUID_RE.test(cleanMerchantId)) return {};

  const cleanIds = Array.from(
    new Set(
      reviewIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => UUID_RE.test(id))
    )
  )
    .sort()
    .slice(0, 20);
  if (cleanIds.length === 0) return {};

  try {
    return await _getCachedSellerReplies(cleanMerchantId, cleanIds.join(','));
  } catch {
    return {};
  }
}

/**
 * Fail-open similar merchants selector backed by the shared cached directory
 * list (`getCachedMerchantsList`). Scans the full cached directory before
 * truncating so same-platform peers are never starved by global top-N.
 */
export async function getSimilarMerchantsForProfile(
  current: {
    readonly id: string;
    readonly platform: string;
    readonly is_official: boolean;
  },
  limit = 3
): Promise<SimilarMerchantItem[]> {
  if (typeof getCachedMerchantsList !== 'function') {
    return [];
  }
  try {
    const candidates = await getCachedMerchantsList();
    return selectSimilarMerchants(current, candidates, limit);
  } catch {
    return [];
  }
}
