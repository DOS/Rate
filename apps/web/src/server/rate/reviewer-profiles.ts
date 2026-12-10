import { getRateClient } from '@/lib/rate-api';
import {
  EXPERT_CITATIONS_MISSING_SCHEMA_CODES,
  type ExpertSourceKind,
} from '@/lib/expert-citations';
import type { AuthenticatedRateRequest } from './request-auth';

export type ReviewerProfileKind =
  'rate_member' | 'external_expert' | 'verified_expert';

export type ReviewerRankTier =
  'bronze' | 'silver' | 'gold' | 'platinum' | 'diamond';

export type ReviewerIdentityLevelKey =
  'unverified' | 'email' | 'phone' | 'vneid';

export type ExpertClaimMethod = 'email_domain' | 'dns_txt';

export interface RankProgress {
  readonly tier: ReviewerRankTier;
  readonly nextTier: ReviewerRankTier | null;
  readonly level: number;
  readonly nextLevel: number | null;
  readonly trustXp: number;
  readonly currentThreshold: number;
  readonly nextThreshold: number | null;
  readonly xpToNext: number;
  readonly percentage: number;
}

export interface ReviewerAchievementItem {
  readonly code: string;
  readonly title: string;
  readonly icon: string;
  readonly xpBonus: number;
  readonly unlocked: boolean;
  readonly unlockedAt: string | null;
  readonly unlockHint: string | null;
}

export interface ReviewerMemberReviewItem {
  readonly id: string;
  readonly targetTitle: string;
  readonly targetHref: string | null;
  readonly rating5: number;
  readonly body: string;
  readonly pros: readonly string[];
  readonly cons: readonly string[];
  readonly verifiedPurchase: boolean;
  readonly verifiedLabel: string | null;
  readonly weightMultiplier: number;
  readonly helpfulCount: number;
  readonly superUpvoteCount: number;
  readonly createdAt: string;
}

export interface ReviewerExpertScoreItem {
  readonly id: string;
  readonly targetTitle: string;
  readonly targetHref: string | null;
  readonly sourceUrl: string | null;
  readonly sourceDomain: string | null;
  /** Stored 0-10 score passed strictly to <ExpertStarRating /> (never printed as /10). */
  readonly score10: number;
  readonly testedVariantNote: string | null;
  readonly publishedAt: string | null;
}

export interface ReviewerExpertSourceMeta {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly domain: string;
  readonly sourceKind: ExpertSourceKind;
  readonly citationCount: number;
  readonly labWeightMultiplier: number;
  readonly categoryCount: number;
}

export interface ReviewerMemberStats {
  readonly realReviews: number;
  readonly verifiedOrders: number;
  readonly helpfulVotes: number;
  readonly extensionPrices: number;
}

export interface ReviewerXpBreakdown {
  readonly verifiedReviews: number;
  readonly extensionPrices: number;
  readonly helpfulVotes: number;
  readonly spamReports: number;
}

export interface PublicReviewerProfile {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly bio: string | null;
  readonly profileKind: ReviewerProfileKind;
  readonly identityLevel: number;
  readonly identityLevelKey: ReviewerIdentityLevelKey;
  readonly trustXp: number;
  readonly level: number;
  readonly rankTier: ReviewerRankTier;
  readonly rankProgress: RankProgress;
  readonly reviewWeightVerified: number;
  readonly reviewWeightStandard: number;
  readonly createdAt: string;
  readonly memberStats: ReviewerMemberStats;
  readonly xpBreakdown: ReviewerXpBreakdown;
  readonly achievements: readonly ReviewerAchievementItem[];
  readonly recentReviews: readonly ReviewerMemberReviewItem[];
  readonly expertSource: ReviewerExpertSourceMeta | null;
  readonly recentExpertScores: readonly ReviewerExpertScoreItem[];
}

export interface InitiateExpertClaimResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly error?: string;
  readonly claim?: {
    readonly id: string;
    readonly slug: string;
    readonly method: ExpertClaimMethod;
    readonly status: 'pending';
    readonly verificationTarget: string;
    readonly txtRecordHint?: string;
    readonly createdAt: string;
  };
}

/**
 * Explicit public-only column projection for `rate.reviewer_profiles`.
 * STRICT PRIVACY: NEVER select `user_id` or join `rate.reviewer_profile_bindings`.
 */
export const REVIEWER_PROFILE_PUBLIC_SELECT =
  'id, slug, display_name, avatar_url, bio, profile_kind, identity_level, expert_source_id, trust_xp, level, rank_tier, created_at';

export const EXPERT_SOURCE_PUBLIC_SELECT =
  'id, slug, name, domain, source_kind, is_active';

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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
    UNSAFE_KEYS.has(slug)
  ) {
    return false;
  }
  return REVIEWER_SLUG_RE.test(slug);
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

export function isMissingReviewerSchemaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (EXPERT_CITATIONS_MISSING_SCHEMA_CODES.has(code)) {
    return true;
  }
  const status = typeof record.status === 'number' ? record.status : null;
  if (status === 404) return true;
  const message =
    typeof record.message === 'string' ? record.message.toLowerCase() : '';
  return (
    message.includes('does not exist') ||
    message.includes('could not find the table') ||
    message.includes('schema cache')
  );
}

interface QueryResult<T> {
  readonly data: readonly T[] | null;
  readonly error: unknown;
}

interface ReviewerQueryClient {
  from: (table: string) => unknown;
}

function getDefaultClient(): ReviewerQueryClient | null {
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
    const { data, error } = await query
      .select(REVIEWER_PROFILE_PUBLIC_SELECT)
      .eq('slug', slug)
      .eq('is_public', true)
      .limit(1);

    if (error) {
      return {
        row: null,
        missingSchema: isMissingReviewerSchemaError(error),
      };
    }
    if (!Array.isArray(data) || data.length === 0 || !isPlainRecord(data[0])) {
      return { row: null, missingSchema: false };
    }
    return { row: data[0], missingSchema: false };
  } catch (err) {
    return { row: null, missingSchema: isMissingReviewerSchemaError(err) };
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
    const { data, error } = await query
      .select(EXPERT_SOURCE_PUBLIC_SELECT)
      .eq('slug', slug)
      .eq('is_active', true)
      .limit(1);
    if (
      error ||
      !Array.isArray(data) ||
      data.length === 0 ||
      !isPlainRecord(data[0])
    ) {
      return null;
    }
    return data[0];
  } catch {
    return null;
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
    const { data, error } = await query
      .select(EXPERT_SOURCE_PUBLIC_SELECT)
      .eq('id', sourceId)
      .limit(1);
    if (
      error ||
      !Array.isArray(data) ||
      data.length === 0 ||
      !isPlainRecord(data[0])
    ) {
      return null;
    }
    return data[0];
  } catch {
    return null;
  }
}

async function fetchExpertCitationsForSource(
  client: ReviewerQueryClient,
  sourceId: string,
  sourceDomain: string
): Promise<{
  readonly items: readonly ReviewerExpertScoreItem[];
  readonly totalCount: number;
}> {
  try {
    const query = client.from('expert_citations') as {
      select: (cols: string) => {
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
    const { data, error } = await query
      .select(
        'id, source_url, normalized_score_5, tested_variant_note, published_at, master_products(name, slug, category_slug)'
      )
      .eq('source_id', sourceId)
      .eq('status', 'active')
      .order('published_at', { ascending: false })
      .limit(12);

    if (error || !Array.isArray(data)) {
      return { items: [], totalCount: 0 };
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
      const mp = isPlainRecord(mpRaw) ? mpRaw : null;
      const mpName = sanitizeText(ownProp(mp, 'name'), 160);
      const mpSlug = sanitizeText(ownProp(mp, 'slug'), 120);
      const mpCategory = sanitizeText(ownProp(mp, 'category_slug'), 64);
      const variantNote =
        sanitizeText(ownProp(row, 'tested_variant_note'), 140) || null;
      const targetTitle = mpName || variantNote || sourceDomain;
      const targetHref =
        mpCategory && mpSlug ? `/${mpCategory}/${mpSlug}` : null;

      items.push({
        id,
        targetTitle,
        targetHref,
        sourceUrl: sanitizeHttpsUrl(ownProp(row, 'source_url')),
        sourceDomain,
        score10: Math.round(score5 * 2 * 10) / 10,
        testedVariantNote: variantNote,
        publishedAt: sanitizeText(ownProp(row, 'published_at'), 40) || null,
      });
    }

    return { items, totalCount: items.length };
  } catch {
    return { items: [], totalCount: 0 };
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

    const [unlockedRes, defsRes] = await Promise.all([
      unlockedQuery
        .select('achievement_code, unlocked_at')
        .eq('profile_id', profileId)
        .limit(50),
      defsQuery
        .select('code, title, icon, xp_bonus, unlock_hint')
        .eq('is_active', true)
        .limit(50),
    ]);

    if (unlockedRes.error || defsRes.error || !Array.isArray(defsRes.data)) {
      return [];
    }

    const unlockedMap = new Map<string, string | null>();
    if (Array.isArray(unlockedRes.data)) {
      for (let i = 0; i < unlockedRes.data.length; i += 1) {
        const u = unlockedRes.data[i];
        if (!isPlainRecord(u)) continue;
        const code = sanitizeText(ownProp(u, 'achievement_code'), 64);
        if (!code) continue;
        unlockedMap.set(
          code,
          sanitizeText(ownProp(u, 'unlocked_at'), 40) || null
        );
      }
    }

    const items: ReviewerAchievementItem[] = [];
    for (let i = 0; i < defsRes.data.length; i += 1) {
      const def = defsRes.data[i];
      if (!isPlainRecord(def)) continue;
      const code = sanitizeText(ownProp(def, 'code'), 64);
      const title = sanitizeText(ownProp(def, 'title'), 80);
      if (!code || !title) continue;
      const unlocked = unlockedMap.has(code);
      items.push({
        code,
        title,
        icon: sanitizeText(ownProp(def, 'icon'), 8) || '★',
        xpBonus: toNonNegativeInt(ownProp(def, 'xp_bonus'), 0),
        unlocked,
        unlockedAt: unlockedMap.get(code) ?? null,
        unlockHint: sanitizeText(ownProp(def, 'unlock_hint'), 60) || null,
      });
    }
    return items;
  } catch {
    return [];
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
  deps?: { client?: ReviewerQueryClient | null }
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
      const citations = await fetchExpertCitationsForSource(
        client,
        sanitizeText(ownProp(expertSourceRow, 'id'), 80) || expertSourceId,
        domain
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

  const citations = await fetchExpertCitationsForSource(
    client,
    sourceId,
    sourceDomain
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

export async function initiateExpertClaim(
  caller: Pick<AuthenticatedRateRequest, 'userId' | 'rateClient'>,
  slug: string,
  input: unknown,
  deps?: { publicClient?: ReviewerQueryClient | null }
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

  const profile = await getPublicReviewerProfile(
    slug,
    deps ? { client: deps.publicClient } : undefined
  );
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

  try {
    const rateClient = caller.rateClient as unknown as ReviewerQueryClient;
    const insertQuery = rateClient.from('expert_claim_requests') as {
      insert: (payload: Record<string, unknown>) => {
        select: (cols: string) => {
          single: () => Promise<{
            data: Record<string, unknown> | null;
            error: unknown;
          }>;
        };
      };
    };

    const { data, error } = await insertQuery
      .insert({
        profile_slug: slug,
        expert_source_id: profile.expertSource?.id ?? null,
        method,
        verification_target: verificationTarget,
        note,
        status: 'pending',
      })
      .select('id, created_at')
      .single();

    if (error) {
      if (isMissingReviewerSchemaError(error)) {
        return {
          ok: false,
          status: 503,
          code: 'CLAIM_SCHEMA_PENDING',
          error: 'Expert claim service is rolling out and will be live shortly',
        };
      }
      return {
        ok: false,
        status: 500,
        code: 'CLAIM_INSERT_FAILED',
        error: 'Unable to submit expert claim request',
      };
    }

    const claimId = sanitizeText(ownProp(data, 'id'), 80) || `claim-${slug}`;
    const createdAt =
      sanitizeText(ownProp(data, 'created_at'), 40) || new Date().toISOString();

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
    if (isMissingReviewerSchemaError(err)) {
      return {
        ok: false,
        status: 503,
        code: 'CLAIM_SCHEMA_PENDING',
        error: 'Expert claim service is rolling out and will be live shortly',
      };
    }
    return {
      ok: false,
      status: 503,
      code: 'CLAIM_SCHEMA_PENDING',
      error: 'Expert claim service is rolling out and will be live shortly',
    };
  }
}
