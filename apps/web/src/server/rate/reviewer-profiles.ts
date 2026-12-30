import { NextResponse } from 'next/server';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  isRateDataUnavailableError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  RateDataUnavailableError,
  getCategorySlugMap,
  getRateClient,
} from '@/lib/rate-api';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_URL,
  EXPERT_CITATIONS_MISSING_SCHEMA_CODES,
  isAutomatedBenchmarkSource,
  type ExpertSourceKind,
} from '@/lib/expert-citations';
import type {
  ExpertClaimMethod,
  InitiateExpertClaimResult,
  PublicReviewerProfile,
  RankProgress,
  ReviewerAchievementItem,
  ReviewerExpertScoreItem,
  ReviewerExpertSourceMeta,
  ReviewerIdentityLevelKey,
  ReviewerMemberReviewItem,
  ReviewerMemberStats,
  ReviewerProfileKind,
  ReviewerRankTier,
  ReviewerXpBreakdown,
} from '@/lib/reviewer-profiles-shared';
import {
  BoundedSlidingWindowRateLimiter,
  type RateLimitCheckResult,
} from './api-handler';
import { getPlacePhotosAdminClient } from './place-photos';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from './request-auth';
import {
  hasUnsafeOwnKey,
  isPlainRecord,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';

export type {
  ExpertClaimMethod,
  InitiateExpertClaimResult,
  PublicReviewerProfile,
  RankProgress,
  ReviewerAchievementItem,
  ReviewerExpertScoreItem,
  ReviewerExpertSourceMeta,
  ReviewerIdentityLevelKey,
  ReviewerMemberReviewItem,
  ReviewerMemberStats,
  ReviewerProfileKind,
  ReviewerRankTier,
  ReviewerXpBreakdown,
};

/**
 * Explicit public-only column projection for `rate.reviewer_profiles`.
 * STRICT PRIVACY: NEVER select `user_id` or join `rate.reviewer_profile_bindings`.
 */
export const REVIEWER_PROFILE_PUBLIC_SELECT =
  'id, slug, display_name, avatar_url, bio, profile_kind, identity_level, expert_source_id, trust_xp, level, rank_tier, created_at';

export const REVIEWER_PROFILE_SITEMAP_SELECT = 'slug, created_at';

export const EXPERT_SOURCE_PUBLIC_SELECT =
  'id, slug, name, domain, source_kind, is_active';

export const EXPERT_SOURCE_SITEMAP_SELECT = 'slug';

export const REVIEWER_SITEMAP_MAX_ENTRIES = 5_000;

export interface ReviewerSitemapRowInput {
  readonly slug: string;
  readonly created_at: string | null;
}

const log = createLogger('server.reviewer-profiles');

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

const REVIEWER_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_REVIEWER_SLUG_LENGTH = 80;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

const VALID_PROFILE_KINDS: ReadonlySet<ReviewerProfileKind> = new Set([
  'rate_member',
  'external_expert',
  'verified_expert',
]);

const VALID_RANK_TIERS: ReadonlySet<ReviewerRankTier> = new Set([
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
]);

const VALID_SOURCE_KINDS: ReadonlySet<ExpertSourceKind> = new Set([
  'lab_benchmark',
  'editorial_publication',
  'public_telemetry',
]);

interface RankBand {
  readonly tier: ReviewerRankTier;
  readonly minXp: number;
  readonly maxXp: number | null;
  readonly minLevel: number;
  readonly levelSpan: number;
  readonly nextTier: ReviewerRankTier | null;
  readonly nextLevel: number | null;
}

const RANK_BANDS: readonly RankBand[] = [
  {
    tier: 'bronze',
    minXp: 0,
    maxXp: 500,
    minLevel: 1,
    levelSpan: 4,
    nextTier: 'silver',
    nextLevel: 5,
  },
  {
    tier: 'silver',
    minXp: 500,
    maxXp: 1500,
    minLevel: 5,
    levelSpan: 5,
    nextTier: 'gold',
    nextLevel: 10,
  },
  {
    tier: 'gold',
    minXp: 1500,
    maxXp: 5000,
    minLevel: 10,
    levelSpan: 5,
    nextTier: 'platinum',
    nextLevel: 15,
  },
  {
    tier: 'platinum',
    minXp: 5000,
    maxXp: 12000,
    minLevel: 15,
    levelSpan: 10,
    nextTier: 'diamond',
    nextLevel: 25,
  },
  {
    tier: 'diamond',
    minXp: 12000,
    maxXp: null,
    minLevel: 25,
    levelSpan: 1,
    nextTier: null,
    nextLevel: null,
  },
];

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeKey(key)) return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1024 || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

export function isValidReviewerSlug(slug: unknown): slug is string {
  if (typeof slug !== 'string') return false;
  if (
    slug.length === 0 ||
    slug.length > MAX_REVIEWER_SLUG_LENGTH ||
    CONTROL_CHARS_RE.test(slug) ||
    HAS_LONE_SURROGATE_RE.test(slug) ||
    isUnsafeKey(slug)
  ) {
    return false;
  }
  return REVIEWER_SLUG_RE.test(slug);
}

function normalizeReviewerSitemapLimit(rawLimit: unknown): number {
  if (rawLimit === undefined) return REVIEWER_SITEMAP_MAX_ENTRIES;
  if (typeof rawLimit !== 'number' || Number.isNaN(rawLimit)) {
    return REVIEWER_SITEMAP_MAX_ENTRIES;
  }
  if (Object.is(rawLimit, -0) || rawLimit <= 0) {
    return 0;
  }
  if (!Number.isFinite(rawLimit)) {
    return REVIEWER_SITEMAP_MAX_ENTRIES;
  }
  const floored = Math.floor(rawLimit);
  if (
    !Number.isSafeInteger(floored) ||
    floored > REVIEWER_SITEMAP_MAX_ENTRIES
  ) {
    return REVIEWER_SITEMAP_MAX_ENTRIES;
  }
  return floored;
}

function denseArrayIndices(arr: readonly unknown[]): number[] {
  const len = arr.length;
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len <= 0) {
    return [];
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(arr);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && ARRAY_INDEX_KEY_RE.test(key)) {
      const idx = Number.parseInt(key, 10);
      if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
        indices.push(idx);
      }
    }
  }
  indices.sort((a, b) => a - b);
  return indices;
}

/**
 * Lists public reviewer and active expert slugs for `/sitemap.xml` in bounded
 * pages. Fails open on build-time, unconfigured-DB, or pre-rollout missing
 * schema (`PGRST205`/`42P01`), and throws `RateDataUnavailableError` on
 * runtime DB outages so hourly ISR keeps the previous complete sitemap.
 * STRICT PRIVACY: NEVER selects `user_id` or joins `reviewer_profile_bindings`.
 */
export async function listPublicReviewerSitemapRows(
  limit: number = REVIEWER_SITEMAP_MAX_ENTRIES,
  deps?: {
    client?: ReviewerQueryClient | null;
    throwOnRuntimeError?: boolean;
  }
): Promise<readonly ReviewerSitemapRowInput[]> {
  const client =
    deps && 'client' in deps ? (deps.client ?? null) : getDefaultClient();
  if (!client) {
    return [];
  }

  const boundedLimit = normalizeReviewerSitemapLimit(limit);
  if (boundedLimit <= 0) {
    return [];
  }

  const failClosed =
    deps?.throwOnRuntimeError ?? !isBuildOrUnconfiguredRateEnv();
  const PAGE_SIZE = 1_000;
  const maxPages = Math.ceil(boundedLimit / PAGE_SIZE);
  const rows: ReviewerSitemapRowInput[] = [];
  const seenSlugs = new Set<string>();

  // 1. Public reviewer profiles (slug + created_at only).
  let profileOffset = 0;
  let profilePagesFetched = 0;
  try {
    while (
      rows.length < boundedLimit &&
      profileOffset < boundedLimit &&
      profilePagesFetched < maxPages
    ) {
      const pageLimit = Math.min(PAGE_SIZE, boundedLimit - profileOffset);
      profilePagesFetched += 1;
      const query = client.from('reviewer_profiles') as {
        select: (cols: string) => {
          eq: (
            col: string,
            val: boolean
          ) => {
            order: (
              col2: string,
              opts: { ascending: boolean }
            ) => {
              order: (
                col3: string,
                opts: { ascending: boolean }
              ) => {
                range: (
                  from: number,
                  to: number
                ) => Promise<QueryResult<Record<string, unknown>>>;
              };
            };
          };
        };
      };
      const rawRes = await query
        .select(REVIEWER_PROFILE_SITEMAP_SELECT)
        .eq('is_public', true)
        .order('created_at', { ascending: false })
        .order('slug', { ascending: true })
        .range(profileOffset, profileOffset + pageLimit - 1);

      const envelope = validateReviewerPostgrestEnvelope(rawRes, {
        expectData: 'array',
        allowSparseRows: true,
      });
      if (!envelope.ok) {
        if (
          !failClosed ||
          (!isOutageEnvelopeFailure(envelope) &&
            isMissingSchemaTableError(envelope.error))
        ) {
          break;
        }
        throw toRuntimeRateDataUnavailableError(
          'reviewer profiles sitemap rows',
          envelope.error
        );
      }
      const data = envelope.data;

      const indices = denseArrayIndices(data);
      for (let i = 0; i < indices.length; i += 1) {
        if (rows.length >= boundedLimit) break;
        const idx = indices[i]!;
        try {
          if (!Object.prototype.hasOwnProperty.call(data, idx)) continue;
          const raw = data[idx];
          if (!isSafePlainRecord(raw)) continue;
          const rawSlug = ownProp(raw, 'slug');
          if (!isValidReviewerSlug(rawSlug) || seenSlugs.has(rawSlug)) {
            continue;
          }
          const rawCreatedAt = ownProp(raw, 'created_at');
          const createdAt =
            typeof rawCreatedAt === 'string' &&
            rawCreatedAt.length <= 64 &&
            !CONTROL_CHARS_RE.test(rawCreatedAt) &&
            !HAS_LONE_SURROGATE_RE.test(rawCreatedAt) &&
            rawCreatedAt.trim().length > 0
              ? rawCreatedAt.trim()
              : null;
          seenSlugs.add(rawSlug);
          rows.push({
            slug: rawSlug,
            created_at: createdAt,
          });
        } catch {
          continue;
        }
      }

      if (data.length < pageLimit) {
        break;
      }
      profileOffset += data.length;
    }
  } catch (err) {
    if (isRateDataUnavailableError(err)) {
      throw err;
    }
    if (
      (hasErrorOutageStatus(err) || !isMissingSchemaTableError(err)) &&
      failClosed
    ) {
      throw toRuntimeRateDataUnavailableError(
        'reviewer profiles sitemap rows',
        err
      );
    }
    // Fail open on missing schema or build/unconfigured env so active
    // expert_sources can still populate the sitemap.
  }

  // 2. Active expert sources (graceful fallback + unclaimed expert profiles).
  let sourceOffset = 0;
  let sourcePagesFetched = 0;
  try {
    while (
      rows.length < boundedLimit &&
      sourceOffset < boundedLimit &&
      sourcePagesFetched < maxPages
    ) {
      const pageLimit = Math.min(PAGE_SIZE, boundedLimit - sourceOffset);
      sourcePagesFetched += 1;
      const query = client.from('expert_sources') as {
        select: (cols: string) => {
          eq: (
            col: string,
            val: boolean
          ) => {
            order: (
              col2: string,
              opts: { ascending: boolean }
            ) => {
              range: (
                from: number,
                to: number
              ) => Promise<QueryResult<Record<string, unknown>>>;
            };
          };
        };
      };
      const rawRes = await query
        .select(EXPERT_SOURCE_SITEMAP_SELECT)
        .eq('is_active', true)
        .order('slug', { ascending: true })
        .range(sourceOffset, sourceOffset + pageLimit - 1);

      const envelope = validateReviewerPostgrestEnvelope(rawRes, {
        expectData: 'array',
        allowSparseRows: true,
      });
      if (!envelope.ok) {
        if (
          !failClosed ||
          (!isOutageEnvelopeFailure(envelope) &&
            isMissingSchemaTableError(envelope.error))
        ) {
          break;
        }
        throw toRuntimeRateDataUnavailableError(
          'expert sources sitemap rows',
          envelope.error
        );
      }
      const data = envelope.data;

      const indices = denseArrayIndices(data);
      for (let i = 0; i < indices.length; i += 1) {
        if (rows.length >= boundedLimit) break;
        const idx = indices[i]!;
        try {
          if (!Object.prototype.hasOwnProperty.call(data, idx)) continue;
          const raw = data[idx];
          if (!isSafePlainRecord(raw)) continue;
          const rawSlug = ownProp(raw, 'slug');
          if (!isValidReviewerSlug(rawSlug) || seenSlugs.has(rawSlug)) {
            continue;
          }
          seenSlugs.add(rawSlug);
          rows.push({
            slug: rawSlug,
            created_at: null,
          });
        } catch {
          continue;
        }
      }

      if (data.length < pageLimit) {
        break;
      }
      sourceOffset += data.length;
    }
  } catch (err) {
    if (isRateDataUnavailableError(err)) {
      throw err;
    }
    if (
      (hasErrorOutageStatus(err) || !isMissingSchemaTableError(err)) &&
      failClosed
    ) {
      throw toRuntimeRateDataUnavailableError(
        'expert sources sitemap rows',
        err
      );
    }
    // Fail open on missing schema or build/unconfigured env: preserve any
    // public reviewer profile rows already collected.
  }

  return rows;
}

export function computeRankProgress(rawTrustXp: number): RankProgress {
  const trustXp =
    typeof rawTrustXp === 'number' && Number.isFinite(rawTrustXp)
      ? Math.max(0, Math.floor(rawTrustXp))
      : 0;

  let band = RANK_BANDS[0]!;
  for (let i = 0; i < RANK_BANDS.length; i += 1) {
    const candidate = RANK_BANDS[i]!;
    if (
      trustXp >= candidate.minXp &&
      (candidate.maxXp === null || trustXp < candidate.maxXp)
    ) {
      band = candidate;
      break;
    }
  }

  if (band.maxXp === null) {
    const extraLevels = Math.floor((trustXp - band.minXp) / 2000);
    return {
      tier: band.tier,
      nextTier: null,
      level: band.minLevel + extraLevels,
      nextLevel: null,
      trustXp,
      currentThreshold: band.minXp,
      nextThreshold: null,
      xpToNext: 0,
      percentage: 100,
    };
  }

  const spanXp = Math.max(1, band.maxXp - band.minXp);
  const withinBand = Math.max(0, trustXp - band.minXp);
  const levelOffset = Math.min(
    band.levelSpan - 1,
    Math.floor((withinBand / spanXp) * band.levelSpan)
  );
  const percentage = Math.min(
    100,
    Math.max(0, Math.round((trustXp / band.maxXp) * 1000) / 10)
  );

  return {
    tier: band.tier,
    nextTier: band.nextTier,
    level: band.minLevel + levelOffset,
    nextLevel: band.nextLevel,
    trustXp,
    currentThreshold: band.minXp,
    nextThreshold: band.maxXp,
    xpToNext: Math.max(0, band.maxXp - trustXp),
    percentage,
  };
}

export function resolveReviewWeight(
  rankTier: ReviewerRankTier,
  verifiedPurchase: boolean
): number {
  const safeTier: ReviewerRankTier = VALID_RANK_TIERS.has(rankTier)
    ? rankTier
    : 'bronze';
  if (verifiedPurchase) {
    return safeTier === 'bronze' || safeTier === 'silver' ? 2.5 : 3.0;
  }
  return safeTier === 'bronze' ? 1.0 : 1.5;
}

export function identityLevelKey(level: number): ReviewerIdentityLevelKey {
  if (!Number.isFinite(level)) return 'unverified';
  const normalized = Math.floor(level);
  if (normalized >= 3) return 'vneid';
  if (normalized === 2) return 'phone';
  if (normalized === 1) return 'email';
  return 'unverified';
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasUnsafeOwnKey(value, UNSAFE_KEYS);
}

function isReadableErrorObject(
  error: unknown
): error is Record<string, unknown> {
  if (!error || typeof error !== 'object') return false;
  const arrCheck = safeCheckEnvelopeArray(error);
  if (!arrCheck.ok || arrCheck.isArray) {
    return false;
  }
  try {
    Object.getPrototypeOf(error);
    return true;
  } catch {
    return false;
  }
}

function safeReadErrorPropResult(
  error: unknown,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (!isReadableErrorObject(error)) {
    return { ok: false };
  }
  try {
    return {
      ok: true,
      value: (error as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function parseErrorHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined || raw === null) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0') {
      return { ok: true, status: 0 };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function isOutageHttpStatus(raw: unknown): boolean {
  const parsed = parseErrorHttpStatus(raw);
  if (!parsed.ok) {
    return true;
  }
  if (parsed.status === null) {
    return false;
  }
  return (
    parsed.status === 0 ||
    parsed.status < 200 ||
    parsed.status === 204 ||
    parsed.status === 205 ||
    (parsed.status >= 300 && parsed.status < 400) ||
    parsed.status === 429 ||
    parsed.status >= 500
  );
}

function hasErrorOutageStatus(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  if (!isReadableErrorObject(error)) {
    return true;
  }
  const statusProp = safeReadErrorPropResult(error, 'status');
  if (!statusProp.ok) {
    return true;
  }
  return isOutageHttpStatus(statusProp.value);
}

export function isMissingReviewerSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isReadableErrorObject(error)) return false;
  const errStatusProp = safeReadErrorPropResult(error, 'status');
  if (!errStatusProp.ok) return false;
  if (
    isOutageHttpStatus(errStatusProp.value) ||
    isOutageHttpStatus(responseStatus)
  ) {
    return false;
  }
  const parsedErrStatus = parseErrorHttpStatus(errStatusProp.value);
  const parsedResStatus = parseErrorHttpStatus(responseStatus);
  const status = parsedErrStatus.status ?? parsedResStatus.status ?? 0;

  const codeProp = safeReadErrorPropResult(error, 'code');
  if (!codeProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (code.length > 0) {
    return EXPERT_CITATIONS_MISSING_SCHEMA_CODES.has(code);
  }
  if (status === 404) {
    return true;
  }
  const msgProp = safeReadErrorPropResult(error, 'message');
  if (!msgProp.ok) return false;
  const message =
    typeof msgProp.value === 'string' ? msgProp.value.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    ((message.includes('relation') ||
      message.includes('table') ||
      message.includes('column')) &&
      message.includes('does not exist'))
  );
}

export type ReviewerPostgrestEnvelopeFailure = {
  readonly ok: false;
  readonly error: unknown;
  readonly status: number | null;
  readonly malformed: boolean;
  readonly errorLessNon2xx: boolean;
};

export type ReviewerPostgrestEnvelopeValidation<TData> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly count: number | null;
      readonly status: number | null;
    }
  | ReviewerPostgrestEnvelopeFailure;

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function validatePlainRecordArray(
  raw: unknown
):
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false } {
  const arrCheck = safeCheckEnvelopeArray(raw);
  if (!arrCheck.ok || !arrCheck.isArray) {
    return { ok: false };
  }
  const arr = raw as readonly unknown[];
  let length: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false };
    }
    length = rawLen;
  } catch {
    return { ok: false };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(arr, key);
      entry = present ? arr[i] : undefined;
    } catch {
      return { ok: false };
    }
    if (!present || !isSafePlainRecord(entry)) {
      return { ok: false };
    }
    rows.push(entry);
  }
  return { ok: true, rows };
}

function safeReadOwnEnvelopeProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseReviewerEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw !== 'number' || Object.is(raw, -0)) {
    return { ok: false, status: null };
  }
  if (raw === 0) {
    return { ok: true, status: 0 };
  }
  if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
    return { ok: false, status: null };
  }
  return { ok: true, status: raw };
}

function isPoisonedNonOutageEnvelopeError(error: unknown): boolean {
  return (
    !isReadableErrorObject(error) ||
    isMissingReviewerSchemaError(error) ||
    isNonOutageExpertClaimProbeError(error)
  );
}

function isOutageEnvelopeFailure(
  envelope: ReviewerPostgrestEnvelopeFailure
): boolean {
  return (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    (envelope.status !== null && isOutageHttpStatus(envelope.status)) ||
    hasErrorOutageStatus(envelope.error)
  );
}

/**
 * Self-contained PostgREST envelope validator for reviewer-profile queries and
 * expert-claim mutations. Preserves compatibility when `status` is `undefined`
 * in unit-test mocks, rejects non-plain envelopes and rows (including `Date`,
 * `Map`, `RegExp`, custom class instances, own `__proto__`, sparse arrays,
 * revoked proxies, and throwing getters), invalid statuses (`-0`, non-integer,
 * non-finite, non-number, `< 100`, `>= 600`), transport-failure `status: 0`,
 * HTTP `1xx` (`< 200`), `204`, `205`, `3xx` (`300-399`), `429`, `>= 500`
 * (including error-less `4xx`/`5xx`), non-null `error`, invalid `count`, and
 * mismatched `data` shapes.
 *
 * @internal Exported for unit tests.
 */
export function validateReviewerPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'array'; readonly allowSparseRows?: boolean }
): ReviewerPostgrestEnvelopeValidation<unknown[]>;
export function validateReviewerPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectData: 'object' }
): ReviewerPostgrestEnvelopeValidation<Record<string, unknown>>;
export function validateReviewerPostgrestEnvelope(
  raw: unknown,
  options:
    | { readonly expectData: 'array'; readonly allowSparseRows?: boolean }
    | { readonly expectData: 'object' }
): ReviewerPostgrestEnvelopeValidation<unknown[] | Record<string, unknown>> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const parsedStatus = parseReviewerEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;

  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 0) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 204) {
    return {
      ok: false,
      error: new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 429) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    if (!isReadableErrorObject(rawError)) {
      return {
        ok: false,
        error: new Error(
          'Malformed error object in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      error: rawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  if (status !== null && (status < 200 || status >= 300)) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
  }

  let count: number | null = null;
  if (
    countProp.present &&
    countProp.value !== null &&
    countProp.value !== undefined
  ) {
    if (
      typeof countProp.value !== 'number' ||
      Object.is(countProp.value, -0) ||
      !Number.isSafeInteger(countProp.value) ||
      countProp.value < 0
    ) {
      return {
        ok: false,
        error: new Error('Invalid count in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    count = countProp.value;
  }

  if (!dataProp.present) {
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (options.expectData === 'array') {
    if (options.allowSparseRows === true) {
      const dataArrayCheck = safeCheckEnvelopeArray(dataProp.value);
      if (!dataArrayCheck.ok || !dataArrayCheck.isArray) {
        return {
          ok: false,
          error: new Error(
            'Expected array data in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      let lenOk = false;
      try {
        const rawLen = (dataProp.value as readonly unknown[]).length;
        lenOk =
          typeof rawLen === 'number' &&
          !Object.is(rawLen, -0) &&
          Number.isSafeInteger(rawLen) &&
          rawLen >= 0;
      } catch {
        lenOk = false;
      }
      if (!lenOk) {
        return {
          ok: false,
          error: new Error(
            'Expected array data in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: dataProp.value as unknown[],
        count,
        status,
      };
    }

    const validatedRows = validatePlainRecordArray(dataProp.value);
    if (!validatedRows.ok) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: validatedRows.rows,
      count,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error('Expected object data in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    count,
    status,
  };
}

interface QueryResult<T> {
  readonly data: readonly T[] | null;
  readonly error: unknown;
  readonly count?: number | null;
  readonly status?: number | null;
}

interface ReviewerQueryClient {
  from: (table: string) => unknown;
}

export interface ReviewerProfilesTestOverrides {
  adminClient?: ReviewerQueryClient | null;
  publicClient?: ReviewerQueryClient | null;
  claimEnabled?: boolean;
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
}

const EXPERT_CLAIM_CAPABILITY_CACHE_TTL_MS = 60_000;

let reviewerProfilesTestOverrides: ReviewerProfilesTestOverrides | null = null;
let expertClaimCapabilityCache: {
  readonly enabled: boolean;
  readonly expiresAt: number;
} | null = null;

export const EXPERT_CLAIM_RATE_LIMIT = 5;
export const EXPERT_CLAIM_WINDOW_SECONDS = 600;

function createExpertClaimLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: EXPERT_CLAIM_WINDOW_SECONDS * 1_000,
    maxRequests: EXPERT_CLAIM_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

let expertClaimRateLimiter = createExpertClaimLimiter();

export function setReviewerProfilesTestOverrides(
  overrides: ReviewerProfilesTestOverrides | null
): void {
  reviewerProfilesTestOverrides = overrides;
  expertClaimCapabilityCache = null;
}

export function resetReviewerProfilesTestOverrides(): void {
  reviewerProfilesTestOverrides = null;
  expertClaimCapabilityCache = null;
}

export function resetReviewerProfilesRateLimitersForTests(): void {
  expertClaimRateLimiter = createExpertClaimLimiter();
}

export function checkExpertClaimRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = expertClaimRateLimiter.check(`expert-claim:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: EXPERT_CLAIM_WINDOW_SECONDS,
  };
}

function safeIsResponse(value: unknown): value is Response {
  if (!value || typeof value !== 'object') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

const PROTO_ONLY_KEYS: ReadonlySet<string> = new Set(['__proto__']);

function buildSanitizedAuthFailureHeaders(
  headers?: Record<string, string>
): Record<string, string> {
  const safeHeaders: Record<string, string> = {};
  if (isPlainRecord(headers) && !hasUnsafeOwnKey(headers, PROTO_ONLY_KEYS)) {
    try {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === '__proto__' ||
          lower === 'constructor' ||
          lower === 'prototype' ||
          lower === 'cache-control'
        ) {
          continue;
        }
        if (typeof value === 'string') {
          safeHeaders[key] = value;
        }
      }
    } catch {
      // Ignore throwing header entries and preserve private no-store fallback.
    }
  }
  safeHeaders['Cache-Control'] = 'private, no-store';
  return safeHeaders;
}

function buildAuthInternalErrorRejection(
  headers?: Record<string, string>
): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      },
      {
        status: 500,
        headers: buildSanitizedAuthFailureHeaders(headers),
      }
    ),
  };
}

function buildAuthUnavailableRejection(
  headers?: Record<string, string>
): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        error:
          'Expert claim service is temporarily unavailable. Please try again shortly.',
      },
      {
        status: 503,
        headers: buildSanitizedAuthFailureHeaders(headers),
      }
    ),
  };
}

function isAnonymousAuthUser(
  user: unknown
): { readonly ok: true; readonly anonymous: boolean } | { readonly ok: false } {
  if (!isSafePlainRecord(user)) {
    return { ok: false };
  }
  const prop = safeReadOwnEnvelopeProp(user, 'is_anonymous');
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === undefined || prop.value === null) {
    return { ok: true, anonymous: false };
  }
  if (typeof prop.value !== 'boolean') {
    return { ok: false };
  }
  return { ok: true, anonymous: prop.value };
}

export async function authenticateReviewerClaimUser(
  request: Request,
  action: string,
  headers?: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  let rawAuth: unknown;
  try {
    rawAuth = reviewerProfilesTestOverrides?.authenticate
      ? await reviewerProfilesTestOverrides.authenticate(
          request,
          action,
          headers
        )
      : await authenticateRateRequest(request, action, headers);
  } catch (err) {
    if (isRateDataUnavailableError(err)) {
      log.warn('authenticateReviewerClaimUser auth provider unavailable');
      return buildAuthUnavailableRejection(headers);
    }
    log.warn('authenticateReviewerClaimUser auth provider threw');
    return buildAuthInternalErrorRejection(headers);
  }

  if (!isSafePlainRecord(rawAuth)) {
    log.warn('authenticateReviewerClaimUser malformed auth envelope', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  const okProp = safeReadOwnEnvelopeProp(rawAuth, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    log.warn('authenticateReviewerClaimUser unreadable auth ok field', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  if (!okProp.value) {
    const responseProp = safeReadOwnEnvelopeProp(rawAuth, 'response');
    if (
      !responseProp.ok ||
      !responseProp.present ||
      !safeIsResponse(responseProp.value)
    ) {
      log.warn('authenticateReviewerClaimUser malformed rejection response', {
        malformed: true,
      });
      return buildAuthInternalErrorRejection(headers);
    }
    return {
      ok: false,
      response: responseProp.value as NextResponse,
    };
  }

  const userIdProp = safeReadOwnEnvelopeProp(rawAuth, 'userId');
  const emailProp = safeReadOwnEnvelopeProp(rawAuth, 'email');
  const userProp = safeReadOwnEnvelopeProp(rawAuth, 'user');
  const rateClientProp = safeReadOwnEnvelopeProp(rawAuth, 'rateClient');
  if (
    !userIdProp.ok ||
    !userIdProp.present ||
    typeof userIdProp.value !== 'string' ||
    !userIdProp.value.trim() ||
    !emailProp.ok ||
    (emailProp.present &&
      emailProp.value !== null &&
      emailProp.value !== undefined &&
      typeof emailProp.value !== 'string') ||
    !userProp.ok ||
    !userProp.present ||
    !rateClientProp.ok
  ) {
    log.warn('authenticateReviewerClaimUser malformed authenticated payload', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  const anonCheck = isAnonymousAuthUser(userProp.value);
  if (!anonCheck.ok) {
    log.warn('authenticateReviewerClaimUser malformed auth user object', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  if (anonCheck.anonymous) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          code: 'ANONYMOUS_NOT_ALLOWED',
          error: `Sign in with a full Rate account to ${action}.`,
        },
        {
          status: 403,
          headers: buildSanitizedAuthFailureHeaders(headers),
        }
      ),
    };
  }

  return {
    ok: true,
    userId: userIdProp.value,
    email: typeof emailProp.value === 'string' ? emailProp.value : null,
    user: userProp.value as unknown as AuthenticatedRateRequest['user'],
    rateClient: rateClientProp.value as AuthenticatedRateRequest['rateClient'],
  };
}

const EXPERT_CLAIM_CONTRACT_COLUMNS =
  'id, claimant_user_id, profile_slug, expert_source_id, method, verification_target, note, status, created_at';

export function getReviewerProfilesAdminClient(): ReviewerQueryClient | null {
  if (
    reviewerProfilesTestOverrides &&
    'adminClient' in reviewerProfilesTestOverrides
  ) {
    return reviewerProfilesTestOverrides.adminClient ?? null;
  }
  const baseAdmin = getPlacePhotosAdminClient();
  if (!baseAdmin) return null;
  return baseAdmin.schema('rate') as unknown as ReviewerQueryClient;
}

export interface ExpertClaimAvailabilityResult {
  readonly enabled: boolean;
  readonly degraded: boolean;
}

const NON_OUTAGE_EXPERT_CLAIM_PROBE_CODES = new Set([
  'PGRST205',
  'PGRST204',
  'PGRST200',
  'PGRST301',
  'PGRST302',
  'PGRST303',
  '42P01',
  '42703',
  '42501',
  '401',
  '403',
  '404',
]);

function isNonOutageExpertClaimProbeError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isReadableErrorObject(error)) return false;
  const errStatusProp = safeReadErrorPropResult(error, 'status');
  if (!errStatusProp.ok) return false;
  if (
    isOutageHttpStatus(errStatusProp.value) ||
    isOutageHttpStatus(responseStatus)
  ) {
    return false;
  }
  const parsedErrStatus = parseErrorHttpStatus(errStatusProp.value);
  const parsedResStatus = parseErrorHttpStatus(responseStatus);
  const status = parsedErrStatus.status ?? parsedResStatus.status ?? 0;

  const codeProp = safeReadErrorPropResult(error, 'code');
  if (!codeProp.ok) return false;

  // Revoked, rotated, or invalid admin credentials (HTTP 401/403) are
  // deterministic auth failures, never transient DB outages, even when
  // PostgREST returns a JWT code (e.g. PGRST301) or code-less gateway body.
  if (status === 401 || status === 403) {
    return true;
  }
  const rawCode =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (rawCode.length > 0) {
    return NON_OUTAGE_EXPERT_CLAIM_PROBE_CODES.has(rawCode);
  }
  if (status === 404) {
    return true;
  }
  const msgProp = safeReadErrorPropResult(error, 'message');
  if (!msgProp.ok) return false;
  const message =
    typeof msgProp.value === 'string' ? msgProp.value.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    ((message.includes('relation') ||
      message.includes('table') ||
      message.includes('column')) &&
      message.includes('does not exist'))
  );
}

/**
 * Status-bearing companion to `isExpertClaimEnabled` that separates disabled
 * rollout flags, missing admin credentials, and pre-rollout/partial schema
 * (`degraded: false`) from transient DB/network probe outages (`degraded: true`)
 * without poisoning the in-memory capability cache.
 */
export async function getExpertClaimAvailabilityResult(deps?: {
  client?: ReviewerQueryClient | null;
  flagEnabled?: boolean;
  bypassCache?: boolean;
}): Promise<ExpertClaimAvailabilityResult> {
  if (
    deps?.client === undefined &&
    deps?.flagEnabled === undefined &&
    reviewerProfilesTestOverrides &&
    typeof reviewerProfilesTestOverrides.claimEnabled === 'boolean'
  ) {
    return {
      enabled: reviewerProfilesTestOverrides.claimEnabled,
      degraded: false,
    };
  }

  const flagEnabled =
    typeof deps?.flagEnabled === 'boolean'
      ? deps.flagEnabled
      : process.env.RATE_EXPERT_CLAIM_ENABLED === '1';

  const canUseCache =
    deps?.client === undefined &&
    deps?.flagEnabled === undefined &&
    !deps?.bypassCache &&
    reviewerProfilesTestOverrides === null;

  if (!flagEnabled) {
    return { enabled: false, degraded: false };
  }

  const now = Date.now();
  if (
    canUseCache &&
    expertClaimCapabilityCache &&
    expertClaimCapabilityCache.expiresAt > now
  ) {
    return { enabled: expertClaimCapabilityCache.enabled, degraded: false };
  }

  const client =
    deps?.client !== undefined ? deps.client : getReviewerProfilesAdminClient();

  if (!client) {
    return { enabled: false, degraded: false };
  }

  try {
    // Use a bounded GET (not HEAD) over the full write-contract column list
    // because PostgREST 404 on a missing table has no body for HEAD (masked as
    // 204 by postgrest-js) and a `select('id')` probe misses partial rollouts
    // lacking required insert columns.
    const query = client.from('expert_claim_requests') as {
      select: (cols: string) => {
        limit: (n: number) => Promise<{
          data?: unknown;
          error?: unknown;
          status?: number | null;
        }>;
      };
    };
    const rawRes = await query.select(EXPERT_CLAIM_CONTRACT_COLUMNS).limit(1);
    const envelope = validateReviewerPostgrestEnvelope(rawRes, {
      expectData: 'array',
    });
    if (envelope.ok) {
      if (canUseCache) {
        expertClaimCapabilityCache = {
          enabled: true,
          expiresAt: now + EXPERT_CLAIM_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: true, degraded: false };
    }
    if (
      !isOutageEnvelopeFailure(envelope) &&
      isNonOutageExpertClaimProbeError(envelope.error, envelope.status)
    ) {
      if (canUseCache) {
        expertClaimCapabilityCache = {
          enabled: false,
          expiresAt: now + EXPERT_CLAIM_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: false, degraded: false };
    }
    // Transient DB/network outage or unexpected response shape: never cache
    // `false` so subsequent probes recover immediately once the outage clears.
    return { enabled: false, degraded: true };
  } catch (err) {
    if (isNonOutageExpertClaimProbeError(err)) {
      if (canUseCache) {
        expertClaimCapabilityCache = {
          enabled: false,
          expiresAt: now + EXPERT_CLAIM_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: false, degraded: false };
    }
    return { enabled: false, degraded: true };
  }
}

/**
 * Checks whether the expert claim write contract (`RATE_EXPERT_CLAIM_ENABLED=1`
 * AND `rate.expert_claim_requests` with all required columns accessible via the
 * server admin client) is live. Fails closed (`false`) unless both the rollout
 * capability flag is enabled and the full column contract probe succeeds, so
 * SSR never renders a dead claim form during partial or unstarted rollouts.
 */
export async function isExpertClaimEnabled(deps?: {
  client?: ReviewerQueryClient | null;
  flagEnabled?: boolean;
  bypassCache?: boolean;
}): Promise<boolean> {
  const { enabled } = await getExpertClaimAvailabilityResult(deps);
  return enabled;
}

function getDefaultClient(): ReviewerQueryClient | null {
  if (
    reviewerProfilesTestOverrides &&
    'publicClient' in reviewerProfilesTestOverrides
  ) {
    return reviewerProfilesTestOverrides.publicClient ?? null;
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) {
    return null;
  }
  try {
    return getRateClient() as unknown as ReviewerQueryClient;
  } catch {
    return null;
  }
}

async function fetchPublicProfileRow(
  client: ReviewerQueryClient,
  slug: string
): Promise<{
  row: Record<string, unknown> | null;
  missingSchema: boolean;
}> {
  try {
    const query = client.from('reviewer_profiles') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string | boolean
        ) => {
          eq: (
            col2: string,
            val2: string | boolean
          ) => {
            limit: (n: number) => Promise<QueryResult<Record<string, unknown>>>;
          };
        };
      };
    };
    const rawRes = await query
      .select(REVIEWER_PROFILE_PUBLIC_SELECT)
      .eq('slug', slug)
      .eq('is_public', true)
      .limit(1);

    const envelope = validateReviewerPostgrestEnvelope(rawRes, {
      expectData: 'array',
    });
    if (!envelope.ok) {
      if (
        !isOutageEnvelopeFailure(envelope) &&
        isMissingReviewerSchemaError(envelope.error, envelope.status)
      ) {
        return { row: null, missingSchema: true };
      }
      throw toRuntimeRateDataUnavailableError(
        'Reviewer profile lookup unavailable during ISR render',
        envelope.error
      );
    }
    const data = envelope.data;
    if (data.length === 0 || !isPlainRecord(data[0])) {
      return { row: null, missingSchema: false };
    }
    return { row: data[0], missingSchema: false };
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (isMissingReviewerSchemaError(err)) {
      return { row: null, missingSchema: true };
    }
    throw new RateDataUnavailableError(
      'Reviewer profile lookup threw during ISR render',
      err instanceof Error ? err : null
    );
  }
}

async function fetchExpertSourceBySlug(
  client: ReviewerQueryClient,
  slug: string
): Promise<Record<string, unknown> | null> {
  try {
    const query = client.from('expert_sources') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string | boolean
        ) => {
          eq: (
            col2: string,
            val2: string | boolean
          ) => {
            limit: (n: number) => Promise<QueryResult<Record<string, unknown>>>;
          };
        };
      };
    };
    const rawRes = await query
      .select(EXPERT_SOURCE_PUBLIC_SELECT)
      .eq('slug', slug)
      .eq('is_active', true)
      .limit(1);
    const envelope = validateReviewerPostgrestEnvelope(rawRes, {
      expectData: 'array',
    });
    if (!envelope.ok) {
      if (
        !isOutageEnvelopeFailure(envelope) &&
        isMissingReviewerSchemaError(envelope.error, envelope.status)
      ) {
        return null;
      }
      throw toRuntimeRateDataUnavailableError(
        'Expert source lookup unavailable during ISR render',
        envelope.error
      );
    }
    const data = envelope.data;
    if (data.length === 0 || !isPlainRecord(data[0])) {
      return null;
    }
    return data[0];
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (isMissingReviewerSchemaError(err)) {
      return null;
    }
    throw new RateDataUnavailableError(
      'Expert source lookup threw during ISR render',
      err instanceof Error ? err : null
    );
  }
}

async function fetchExpertSourceById(
  client: ReviewerQueryClient,
  sourceId: string
): Promise<Record<string, unknown> | null> {
  try {
    const query = client.from('expert_sources') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string | boolean
        ) => {
          limit: (n: number) => Promise<QueryResult<Record<string, unknown>>>;
        };
      };
    };
    const rawRes = await query
      .select(EXPERT_SOURCE_PUBLIC_SELECT)
      .eq('id', sourceId)
      .limit(1);
    const envelope = validateReviewerPostgrestEnvelope(rawRes, {
      expectData: 'array',
    });
    if (!envelope.ok) {
      if (
        !isOutageEnvelopeFailure(envelope) &&
        isMissingReviewerSchemaError(envelope.error, envelope.status)
      ) {
        return null;
      }
      throw toRuntimeRateDataUnavailableError(
        'Expert source by-id lookup unavailable during ISR render',
        envelope.error
      );
    }
    const data = envelope.data;
    if (data.length === 0 || !isPlainRecord(data[0])) {
      return null;
    }
    return data[0];
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (isMissingReviewerSchemaError(err)) {
      return null;
    }
    throw new RateDataUnavailableError(
      'Expert source by-id lookup threw during ISR render',
      err instanceof Error ? err : null
    );
  }
}

async function fetchExpertCitationsForSource(
  client: ReviewerQueryClient,
  sourceId: string,
  sourceDomain: string,
  categorySlugMapOverride?: ReadonlyMap<string, string>,
  isAutomatedSource = false
): Promise<{
  readonly items: readonly ReviewerExpertScoreItem[];
  readonly totalCount: number;
}> {
  try {
    const query = client.from('expert_citations') as {
      select: (
        cols: string,
        opts?: { count?: 'exact' | 'planned' | 'estimated' }
      ) => {
        eq: (
          col: string,
          val: string
        ) => {
          eq: (
            col2: string,
            val2: string
          ) => {
            order: (
              col3: string,
              opts: { ascending: boolean }
            ) => {
              limit: (
                n: number
              ) => Promise<QueryResult<Record<string, unknown>>>;
            };
          };
        };
      };
    };
    const rawRes = await query
      .select(
        'id, source_url, normalized_score_5, tested_variant_note, published_at, master_products(name, slug, category_id), items(name, slug, category_id)',
        { count: 'exact' }
      )
      .eq('source_id', sourceId)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(12);

    const envelope = validateReviewerPostgrestEnvelope(rawRes, {
      expectData: 'array',
    });
    if (!envelope.ok) {
      if (
        !isOutageEnvelopeFailure(envelope) &&
        isMissingReviewerSchemaError(envelope.error, envelope.status)
      ) {
        return { items: [], totalCount: 0 };
      }
      throw toRuntimeRateDataUnavailableError(
        'Expert citations lookup unavailable during ISR render',
        envelope.error
      );
    }
    const data = envelope.data;
    const count = envelope.count;

    let categorySlugMap: ReadonlyMap<string, string> =
      categorySlugMapOverride ?? new Map();
    if (!categorySlugMapOverride) {
      const needsCategoryLookup = data.some((row) => {
        if (!isPlainRecord(row)) return false;
        const mp = ownProp(row, 'master_products');
        const it = ownProp(row, 'items');
        const mpCatId = isPlainRecord(mp)
          ? sanitizeText(ownProp(mp, 'category_id'), 80)
          : '';
        const itCatId = isPlainRecord(it)
          ? sanitizeText(ownProp(it, 'category_id'), 80)
          : '';
        return Boolean(mpCatId || itCatId);
      });
      if (needsCategoryLookup) {
        try {
          categorySlugMap = (await getCategorySlugMap()) ?? new Map();
        } catch {
          categorySlugMap = new Map();
        }
      }
    }

    const items: ReviewerExpertScoreItem[] = [];
    for (let i = 0; i < data.length; i += 1) {
      const row = data[i];
      if (!isPlainRecord(row)) continue;
      const id = sanitizeText(ownProp(row, 'id'), 80);
      const rawScore5 = ownProp(row, 'normalized_score_5');
      const score5 =
        typeof rawScore5 === 'number' && Number.isFinite(rawScore5)
          ? Math.max(0, Math.min(5, rawScore5))
          : 0;
      if (!id || score5 <= 0) continue;

      const mpRaw = ownProp(row, 'master_products');
      const itemRaw = ownProp(row, 'items');
      const mp = isPlainRecord(mpRaw) ? mpRaw : null;
      const itemTarget = isPlainRecord(itemRaw) ? itemRaw : null;
      const target = mp ?? itemTarget;
      const targetName = sanitizeText(ownProp(target, 'name'), 160);
      const targetSlug = sanitizeText(ownProp(target, 'slug'), 120);
      const targetCategoryId = sanitizeText(ownProp(target, 'category_id'), 80);
      const targetCategory =
        sanitizeText(ownProp(target, 'category_slug'), 64) ||
        (targetCategoryId ? (categorySlugMap.get(targetCategoryId) ?? '') : '');
      const variantNote =
        sanitizeText(ownProp(row, 'tested_variant_note'), 140) || null;
      const targetTitle = targetName || variantNote || sourceDomain;
      const targetHref =
        targetCategory && targetSlug
          ? `/${targetCategory}/${targetSlug}`
          : null;

      items.push({
        id,
        targetTitle,
        targetHref,
        sourceUrl: isAutomatedSource
          ? AUTOMATED_BENCHMARK_METHODOLOGY_URL
          : sanitizeHttpsUrl(ownProp(row, 'source_url')),
        sourceDomain,
        score10: Math.round(score5 * 2 * 10) / 10,
        testedVariantNote: variantNote,
        publishedAt: sanitizeText(ownProp(row, 'published_at'), 40) || null,
      });
    }

    const totalCount =
      typeof count === 'number' &&
      Number.isFinite(count) &&
      count >= items.length
        ? Math.floor(count)
        : items.length;

    return { items, totalCount };
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (isMissingReviewerSchemaError(err)) {
      return { items: [], totalCount: 0 };
    }
    throw new RateDataUnavailableError(
      'Expert citations lookup threw during ISR render',
      err instanceof Error ? err : null
    );
  }
}

async function fetchProfileAchievements(
  client: ReviewerQueryClient,
  profileId: string
): Promise<readonly ReviewerAchievementItem[]> {
  try {
    const unlockedQuery = client.from('profile_achievements') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string
        ) => {
          limit: (n: number) => Promise<QueryResult<Record<string, unknown>>>;
        };
      };
    };
    const defsQuery = client.from('achievement_definitions') as {
      select: (cols: string) => {
        eq: (
          col: string,
          val: boolean
        ) => {
          limit: (n: number) => Promise<QueryResult<Record<string, unknown>>>;
        };
      };
    };

    const [rawUnlockedRes, rawDefsRes] = await Promise.all([
      unlockedQuery
        .select('achievement_code, unlocked_at')
        .eq('profile_id', profileId)
        .limit(50),
      defsQuery
        .select('code, title_en, title_vi, icon, xp_reward')
        .eq('is_active', true)
        .limit(50),
    ]);

    const unlockedEnvelope = validateReviewerPostgrestEnvelope(rawUnlockedRes, {
      expectData: 'array',
    });
    const defsEnvelope = validateReviewerPostgrestEnvelope(rawDefsRes, {
      expectData: 'array',
    });

    if (!unlockedEnvelope.ok || !defsEnvelope.ok) {
      const unlockedMissingSchema =
        !unlockedEnvelope.ok &&
        !isOutageEnvelopeFailure(unlockedEnvelope) &&
        isMissingReviewerSchemaError(
          unlockedEnvelope.error,
          unlockedEnvelope.status
        );
      const defsMissingSchema =
        !defsEnvelope.ok &&
        !isOutageEnvelopeFailure(defsEnvelope) &&
        isMissingReviewerSchemaError(defsEnvelope.error, defsEnvelope.status);

      if (!unlockedEnvelope.ok && !unlockedMissingSchema) {
        throw toRuntimeRateDataUnavailableError(
          'Reviewer achievements lookup unavailable during ISR render',
          unlockedEnvelope.error
        );
      }
      if (!defsEnvelope.ok && !defsMissingSchema) {
        throw toRuntimeRateDataUnavailableError(
          'Reviewer achievements lookup unavailable during ISR render',
          defsEnvelope.error
        );
      }
      return [];
    }

    const unlockedMap = new Map<string, string | null>();
    for (let i = 0; i < unlockedEnvelope.data.length; i += 1) {
      const u = unlockedEnvelope.data[i];
      if (!isPlainRecord(u)) continue;
      const code = sanitizeText(ownProp(u, 'achievement_code'), 64);
      if (!code) continue;
      unlockedMap.set(
        code,
        sanitizeText(ownProp(u, 'unlocked_at'), 40) || null
      );
    }

    const items: ReviewerAchievementItem[] = [];
    for (let i = 0; i < defsEnvelope.data.length; i += 1) {
      const def = defsEnvelope.data[i];
      if (!isPlainRecord(def)) continue;
      const code = sanitizeText(ownProp(def, 'code'), 64);
      const title =
        sanitizeText(ownProp(def, 'title_en'), 80) ||
        sanitizeText(ownProp(def, 'title_vi'), 80) ||
        sanitizeText(ownProp(def, 'title'), 80);
      if (!code || !title) continue;
      const unlocked = unlockedMap.has(code);
      items.push({
        code,
        title,
        icon: sanitizeText(ownProp(def, 'icon'), 32) || '★',
        xpBonus: toNonNegativeInt(
          ownProp(def, 'xp_reward') ?? ownProp(def, 'xp_bonus'),
          0
        ),
        unlocked,
        unlockedAt: unlockedMap.get(code) ?? null,
        unlockHint: sanitizeText(ownProp(def, 'unlock_hint'), 60) || null,
      });
    }
    return items;
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    if (isMissingReviewerSchemaError(err)) {
      return [];
    }
    throw new RateDataUnavailableError(
      'Reviewer achievements lookup threw during ISR render',
      err instanceof Error ? err : null
    );
  }
}

function buildExpertSourceMeta(
  row: Record<string, unknown>,
  citationCount: number
): ReviewerExpertSourceMeta | null {
  const id = sanitizeText(ownProp(row, 'id'), 80);
  const slug = sanitizeText(ownProp(row, 'slug'), 80);
  const name = sanitizeText(ownProp(row, 'name'), 120);
  const domain = sanitizeText(ownProp(row, 'domain'), 120);
  if (!id || !slug || !name) return null;

  const rawKind = ownProp(row, 'source_kind');
  const sourceKind: ExpertSourceKind =
    typeof rawKind === 'string' &&
    VALID_SOURCE_KINDS.has(rawKind as ExpertSourceKind)
      ? (rawKind as ExpertSourceKind)
      : 'lab_benchmark';

  const labWeightMultiplier =
    sourceKind === 'lab_benchmark'
      ? 1.2
      : sourceKind === 'editorial_publication'
        ? 1.1
        : 1.0;

  return {
    id,
    slug,
    name,
    domain: domain || `${slug}.com`,
    sourceKind,
    citationCount,
    labWeightMultiplier,
    categoryCount:
      citationCount > 0 ? Math.min(6, Math.max(1, citationCount)) : 1,
  };
}

export async function getPublicReviewerProfile(
  slug: string,
  deps?: {
    client?: ReviewerQueryClient | null;
    categorySlugMap?: ReadonlyMap<string, string>;
  }
): Promise<PublicReviewerProfile | null> {
  if (!isValidReviewerSlug(slug)) {
    return null;
  }

  const client =
    deps && 'client' in deps ? (deps.client ?? null) : getDefaultClient();
  if (!client) {
    return null;
  }

  const { row } = await fetchPublicProfileRow(client, slug);

  if (row) {
    const id = sanitizeText(ownProp(row, 'id'), 80);
    const rowSlug = sanitizeText(ownProp(row, 'slug'), 80) || slug;
    const displayName = sanitizeText(ownProp(row, 'display_name'), 120);
    if (!id || !displayName) return null;

    const rawKind = ownProp(row, 'profile_kind');
    const profileKind: ReviewerProfileKind =
      typeof rawKind === 'string' &&
      VALID_PROFILE_KINDS.has(rawKind as ReviewerProfileKind)
        ? (rawKind as ReviewerProfileKind)
        : 'rate_member';

    const trustXp = toNonNegativeInt(ownProp(row, 'trust_xp'), 0);
    const rankProgress = computeRankProgress(trustXp);
    const rawTier = ownProp(row, 'rank_tier');
    const rankTier: ReviewerRankTier =
      typeof rawTier === 'string' &&
      VALID_RANK_TIERS.has(rawTier as ReviewerRankTier)
        ? (rawTier as ReviewerRankTier)
        : rankProgress.tier;

    const level = toNonNegativeInt(ownProp(row, 'level'), rankProgress.level);
    const identityLevel = toNonNegativeInt(ownProp(row, 'identity_level'), 0);
    const expertSourceId = sanitizeText(ownProp(row, 'expert_source_id'), 80);

    const [achievements, expertSourceRow] = await Promise.all([
      profileKind === 'rate_member'
        ? fetchProfileAchievements(client, id)
        : Promise.resolve<readonly ReviewerAchievementItem[]>([]),
      expertSourceId
        ? fetchExpertSourceById(client, expertSourceId)
        : Promise.resolve(null),
    ]);

    let expertSource: ReviewerExpertSourceMeta | null = null;
    let recentExpertScores: readonly ReviewerExpertScoreItem[] = [];

    if (expertSourceRow) {
      const domain =
        sanitizeText(ownProp(expertSourceRow, 'domain'), 120) ||
        `${rowSlug}.com`;
      const isAutomated = isAutomatedBenchmarkSource({
        slug: sanitizeText(ownProp(expertSourceRow, 'slug'), 80) || rowSlug,
        domain,
        sourceKind: sanitizeText(ownProp(expertSourceRow, 'source_kind'), 40),
      });
      const citations = await fetchExpertCitationsForSource(
        client,
        sanitizeText(ownProp(expertSourceRow, 'id'), 80) || expertSourceId,
        domain,
        deps?.categorySlugMap,
        isAutomated
      );
      expertSource = buildExpertSourceMeta(
        expertSourceRow,
        citations.totalCount
      );
      recentExpertScores = citations.items;
    }

    return {
      id,
      slug: rowSlug,
      displayName,
      avatarUrl: sanitizeHttpsUrl(ownProp(row, 'avatar_url')),
      bio: sanitizeText(ownProp(row, 'bio'), 240) || null,
      profileKind,
      identityLevel,
      identityLevelKey: identityLevelKey(identityLevel),
      trustXp,
      level: level > 0 ? level : rankProgress.level,
      rankTier,
      rankProgress,
      reviewWeightVerified: resolveReviewWeight(rankTier, true),
      reviewWeightStandard: resolveReviewWeight(rankTier, false),
      createdAt:
        sanitizeText(ownProp(row, 'created_at'), 40) ||
        new Date(0).toISOString(),
      memberStats: {
        realReviews: 0,
        verifiedOrders: 0,
        helpfulVotes: 0,
        extensionPrices: 0,
      },
      xpBreakdown: {
        verifiedReviews: 0,
        extensionPrices: 0,
        helpfulVotes: 0,
        spamReports: 0,
      },
      achievements,
      recentReviews: [],
      expertSource,
      recentExpertScores,
    };
  }

  // Graceful fallback: render existing active `rate.expert_sources` (e.g. `rtings`)
  // as unclaimed `external_expert` profiles even before `reviewer_profiles` is migrated.
  const sourceRow = await fetchExpertSourceBySlug(client, slug);
  if (!sourceRow) {
    return null;
  }

  const sourceId = sanitizeText(ownProp(sourceRow, 'id'), 80);
  const sourceSlug = sanitizeText(ownProp(sourceRow, 'slug'), 80) || slug;
  const sourceName = sanitizeText(ownProp(sourceRow, 'name'), 120);
  const sourceDomain =
    sanitizeText(ownProp(sourceRow, 'domain'), 120) || `${sourceSlug}.com`;
  if (!sourceId || !sourceName) {
    return null;
  }

  const isAutomatedFallback = isAutomatedBenchmarkSource({
    slug: sourceSlug,
    domain: sourceDomain,
    sourceKind: sanitizeText(ownProp(sourceRow, 'source_kind'), 40),
  });
  const citations = await fetchExpertCitationsForSource(
    client,
    sourceId,
    sourceDomain,
    deps?.categorySlugMap,
    isAutomatedFallback
  );
  const expertSource = buildExpertSourceMeta(sourceRow, citations.totalCount);
  const rankProgress = computeRankProgress(0);

  return {
    id: sourceId,
    slug: sourceSlug,
    displayName: sourceName,
    avatarUrl: null,
    bio: null,
    profileKind: 'external_expert',
    identityLevel: 0,
    identityLevelKey: 'unverified',
    trustXp: 0,
    level: 1,
    rankTier: 'bronze',
    rankProgress,
    reviewWeightVerified: resolveReviewWeight('bronze', true),
    reviewWeightStandard: resolveReviewWeight('bronze', false),
    createdAt: new Date(0).toISOString(),
    memberStats: {
      realReviews: 0,
      verifiedOrders: 0,
      helpfulVotes: 0,
      extensionPrices: 0,
    },
    xpBreakdown: {
      verifiedReviews: 0,
      extensionPrices: 0,
      helpfulVotes: 0,
      spamReports: 0,
    },
    achievements: [],
    recentReviews: [],
    expertSource,
    recentExpertScores: citations.items,
  };
}

function normalizeEmail(raw: unknown): string | null {
  const cleaned = sanitizeText(raw, 254).toLowerCase();
  if (!cleaned || !EMAIL_RE.test(cleaned)) return null;
  return cleaned;
}

function normalizeDomain(raw: unknown): string | null {
  const cleaned = sanitizeText(raw, 253)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!cleaned || !DOMAIN_RE.test(cleaned)) return null;
  return cleaned;
}

function domainMatchesSource(candidate: string, sourceDomain: string): boolean {
  const cleanSource = sourceDomain.toLowerCase().replace(/^www\./, '');
  const cleanCandidate = candidate.toLowerCase().replace(/^www\./, '');
  return (
    cleanCandidate === cleanSource || cleanCandidate.endsWith(`.${cleanSource}`)
  );
}

const TRANSIENT_EXPERT_CLAIM_INSERT_CODES: ReadonlySet<string> = new Set([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
  '53300',
  '53400',
]);

function isNonOutagePermissionDenied(
  errCode: string,
  rawStatus: unknown
): boolean {
  return errCode === '42501' && !isOutageHttpStatus(rawStatus);
}

function isExpertClaimInsertOutageFailure(
  envelope: ReviewerPostgrestEnvelopeFailure,
  errCode: string,
  errStatus: number | null,
  errStatusInvalid: boolean
): boolean {
  if (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    errStatusInvalid ||
    !isReadableErrorObject(envelope.error)
  ) {
    return true;
  }
  if (envelope.status !== null) {
    if (
      envelope.status === 0 ||
      envelope.status < 200 ||
      envelope.status === 204 ||
      envelope.status === 205 ||
      (envelope.status >= 300 && envelope.status < 400) ||
      envelope.status === 429 ||
      envelope.status >= 501
    ) {
      return true;
    }
  }
  if (errStatus !== null) {
    if (
      errStatus === 0 ||
      errStatus < 200 ||
      errStatus === 204 ||
      errStatus === 205 ||
      (errStatus >= 300 && errStatus < 400) ||
      errStatus === 429 ||
      errStatus >= 501
    ) {
      return true;
    }
  }
  if (envelope.status === 500 || errStatus === 500) {
    return !errCode || TRANSIENT_EXPERT_CLAIM_INSERT_CODES.has(errCode);
  }
  return TRANSIENT_EXPERT_CLAIM_INSERT_CODES.has(errCode);
}

export async function initiateExpertClaim(
  caller: Pick<AuthenticatedRateRequest, 'userId'> & {
    readonly rateClient?: unknown;
  },
  slug: string,
  input: unknown,
  deps?: {
    publicClient?: ReviewerQueryClient | null;
    adminClient?: ReviewerQueryClient | null;
    flagEnabled?: boolean;
  }
): Promise<InitiateExpertClaimResult> {
  if (!isValidReviewerSlug(slug)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SLUG',
      error: 'Invalid reviewer profile slug',
    };
  }

  if (!isPlainRecord(input)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BODY',
      error: 'Request body must be a JSON object',
    };
  }

  const rawMethod = ownProp(input, 'method');
  if (rawMethod !== 'email_domain' && rawMethod !== 'dns_txt') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_METHOD',
      error: 'Verification method must be email_domain or dns_txt',
    };
  }
  const method: ExpertClaimMethod = rawMethod;

  const contactEmail =
    method === 'email_domain'
      ? normalizeEmail(ownProp(input, 'contactEmail'))
      : null;
  const domain =
    method === 'dns_txt' ? normalizeDomain(ownProp(input, 'domain')) : null;
  const note = sanitizeText(ownProp(input, 'note'), 300) || null;

  if (method === 'email_domain' && !contactEmail) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EMAIL',
      error: 'A valid official domain email address is required',
    };
  }

  if (method === 'dns_txt' && !domain) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DOMAIN',
      error: 'A valid domain name is required for DNS TXT verification',
    };
  }

  let profile: PublicReviewerProfile | null;
  try {
    profile = await getPublicReviewerProfile(
      slug,
      deps && 'publicClient' in deps ? { client: deps.publicClient } : undefined
    );
  } catch (err) {
    if (isRateDataUnavailableError(err)) {
      log.warn('expert claim profile lookup temporarily unavailable', {
        slug,
        error: serializeError(err),
      });
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        error:
          'Expert claim service is temporarily unavailable. Please try again shortly.',
      };
    }
    throw err;
  }
  if (!profile) {
    return {
      ok: false,
      status: 404,
      code: 'PROFILE_NOT_FOUND',
      error: 'Expert profile not found',
    };
  }

  if (profile.profileKind === 'rate_member') {
    return {
      ok: false,
      status: 400,
      code: 'NOT_EXPERT_PROFILE',
      error: 'Only external expert profiles can be claimed',
    };
  }

  if (
    isAutomatedBenchmarkSource({
      slug: profile.expertSource?.slug ?? profile.slug,
      domain: profile.expertSource?.domain,
      sourceKind: profile.expertSource?.sourceKind,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'NOT_EXPERT_PROFILE',
      error: 'First-party automated benchmark sources cannot be claimed',
    };
  }

  if (profile.profileKind === 'verified_expert') {
    return {
      ok: false,
      status: 409,
      code: 'ALREADY_CLAIMED',
      error: 'This expert profile has already been claimed',
    };
  }

  const expectedDomain = profile.expertSource?.domain ?? null;
  const verificationTarget =
    method === 'email_domain' ? contactEmail! : domain!;

  if (expectedDomain) {
    const candidateDomain =
      method === 'email_domain' ? (contactEmail!.split('@')[1] ?? '') : domain!;
    if (!domainMatchesSource(candidateDomain, expectedDomain)) {
      return {
        ok: false,
        status: 400,
        code: 'DOMAIN_MISMATCH',
        error: `Verification target must match ${expectedDomain}`,
      };
    }
  }

  const txtRecordHint =
    method === 'dns_txt' ? `rate-expert-verify=${slug}` : undefined;

  const flagEnabled =
    typeof deps?.flagEnabled === 'boolean'
      ? deps.flagEnabled
      : reviewerProfilesTestOverrides &&
          typeof reviewerProfilesTestOverrides.claimEnabled === 'boolean'
        ? reviewerProfilesTestOverrides.claimEnabled
        : process.env.RATE_EXPERT_CLAIM_ENABLED === '1';

  if (!flagEnabled) {
    return {
      ok: false,
      status: 503,
      code: 'CLAIM_SCHEMA_PENDING',
      error: 'Expert claim service is rolling out and will be live shortly',
    };
  }

  const adminClient =
    deps && 'adminClient' in deps
      ? (deps.adminClient ?? null)
      : getReviewerProfilesAdminClient();

  if (!adminClient) {
    return {
      ok: false,
      status: 503,
      code: 'CLAIM_SCHEMA_PENDING',
      error: 'Expert claim service is rolling out and will be live shortly',
    };
  }

  try {
    const insertQuery = adminClient.from('expert_claim_requests') as {
      insert: (payload: Record<string, unknown>) => {
        select: (cols: string) => {
          single: () => Promise<{
            data: Record<string, unknown> | null;
            error: unknown;
            status?: number | null;
          }>;
        };
      };
    };

    const rawInsertRes = await insertQuery
      .insert({
        claimant_user_id: caller.userId,
        profile_slug: slug,
        expert_source_id: profile.expertSource?.id ?? null,
        method,
        verification_target: verificationTarget,
        note,
        status: 'pending',
      })
      .select('id, created_at')
      .single();

    const insertEnvelope = validateReviewerPostgrestEnvelope(rawInsertRes, {
      expectData: 'object',
    });

    if (!insertEnvelope.ok) {
      const codeProp = safeReadErrorPropResult(insertEnvelope.error, 'code');
      const errCode =
        codeProp.ok && typeof codeProp.value === 'string'
          ? codeProp.value.trim().toUpperCase()
          : '';
      const errStatusProp = safeReadErrorPropResult(
        insertEnvelope.error,
        'status'
      );
      const parsedErrStatus = errStatusProp.ok
        ? parseErrorHttpStatus(errStatusProp.value)
        : { ok: false, status: null };
      const errStatusInvalid = !errStatusProp.ok || !parsedErrStatus.ok;
      if (
        !isOutageEnvelopeFailure(insertEnvelope) &&
        (isMissingReviewerSchemaError(
          insertEnvelope.error,
          insertEnvelope.status
        ) ||
          (!errStatusInvalid &&
            isNonOutagePermissionDenied(
              errCode,
              parsedErrStatus.status ?? insertEnvelope.status
            )))
      ) {
        expertClaimCapabilityCache = {
          enabled: false,
          expiresAt: Date.now() + EXPERT_CLAIM_CAPABILITY_CACHE_TTL_MS,
        };
        return {
          ok: false,
          status: 503,
          code: 'CLAIM_SCHEMA_PENDING',
          error: 'Expert claim service is rolling out and will be live shortly',
        };
      }
      if (
        isExpertClaimInsertOutageFailure(
          insertEnvelope,
          errCode,
          parsedErrStatus.status,
          errStatusInvalid
        )
      ) {
        log.warn('expert claim insert temporarily unavailable', {
          slug,
          status: insertEnvelope.status,
          malformed: insertEnvelope.malformed,
          error: serializeError(insertEnvelope.error),
        });
        return {
          ok: false,
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          error:
            'Expert claim service is temporarily unavailable. Please try again shortly.',
        };
      }
      log.warn('expert claim insert failed', {
        slug,
        status: insertEnvelope.status,
        code: errCode || undefined,
        error: serializeError(insertEnvelope.error),
      });
      return {
        ok: false,
        status: 500,
        code: 'CLAIM_INSERT_FAILED',
        error: 'Unable to submit expert claim request',
      };
    }

    const idProp = safeReadOwnEnvelopeProp(insertEnvelope.data, 'id');
    const createdAtProp = safeReadOwnEnvelopeProp(
      insertEnvelope.data,
      'created_at'
    );
    if (!idProp.ok || !createdAtProp.ok) {
      log.warn('expert claim insert returned unreadable row properties', {
        slug,
        status: insertEnvelope.status,
      });
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        error:
          'Expert claim service is temporarily unavailable. Please try again shortly.',
      };
    }
    const claimId = sanitizeText(idProp.value, 80);
    if (!claimId) {
      log.warn('expert claim insert returned row without valid id', {
        slug,
        status: insertEnvelope.status,
      });
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        error:
          'Expert claim service is temporarily unavailable. Please try again shortly.',
      };
    }
    const createdAt =
      sanitizeText(createdAtProp.value, 40) || new Date().toISOString();

    return {
      ok: true,
      status: 200,
      code: 'CLAIM_SUBMITTED',
      claim: {
        id: claimId,
        slug,
        method,
        status: 'pending',
        verificationTarget,
        ...(txtRecordHint ? { txtRecordHint } : {}),
        createdAt,
      },
    };
  } catch (err) {
    const codeProp = safeReadErrorPropResult(err, 'code');
    const errCode =
      codeProp.ok && typeof codeProp.value === 'string'
        ? codeProp.value.trim().toUpperCase()
        : '';
    const statusProp = safeReadErrorPropResult(err, 'status');
    const errStatusInvalidOrOutage =
      !statusProp.ok || isOutageHttpStatus(statusProp.value);
    if (
      !errStatusInvalidOrOutage &&
      (isMissingReviewerSchemaError(err) ||
        isNonOutagePermissionDenied(errCode, statusProp.value))
    ) {
      return {
        ok: false,
        status: 503,
        code: 'CLAIM_SCHEMA_PENDING',
        error: 'Expert claim service is rolling out and will be live shortly',
      };
    }
    log.warn('expert claim insert threw unexpectedly', {
      slug,
      error: serializeError(err),
    });
    return {
      ok: false,
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      error:
        'Expert claim service is temporarily unavailable. Please try again shortly.',
    };
  }
}
