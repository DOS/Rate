import 'server-only';
import { createLogger, serializeError } from '@/lib/logger';
import {
  evaluateReviewTrustAssessment,
  type ReviewFlagCategory,
  type ReviewItem,
} from '@/lib/rate-domain-core';
import {
  getPlacePhotosAdminClient,
  isSchemaUnavailableError,
  type PlacePhotosAdminClient,
} from './place-photos';
import {
  isMissingRpcError,
  type AuthenticatedRateRequest,
} from './request-auth';
import {
  revalidateSubmittedReview,
  type RevalidateTagFn,
} from './review-revalidation';

const log = createLogger('server.community-review-moderation');

export const COMMUNITY_MODERATION_DETECTOR = 'rate-community-guard' as const;
export const COMMUNITY_MODERATION_AUTO_VERSION = 'v4-auto' as const;
export const COMMUNITY_MODERATION_ADMIN_VERSION = 'v4-admin' as const;

export const ALLOWED_COMMUNITY_FLAG_CATEGORIES: readonly ReviewFlagCategory[] =
  [
    'authentic',
    'low_value_coin_spam',
    'seeding_fake',
    'competitor_sabotage',
    'review_bombing',
  ];

export const REJECTION_FLAG_CATEGORIES: readonly Exclude<
  ReviewFlagCategory,
  'authentic'
>[] = [
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
];

const URL_OR_REDIRECT_RE =
  /(?:https?:\/\/|www\.|t\.me\/|zalo\.me\/|bit\.ly\/|tinyurl\.com\/|shopee\.ee\/|s\.shopee\.|fb\.com\/|facebook\.com\/|tiktok\.com\/|inbox\s+zalo|li[eê]n\s+h[eệ]\s+zalo|nh[aắ]n\s+zalo|\btelegram\b|(?:zalo|s[dđ]t|hotline)\s*[:.]?\s*0\d{8,10})/i;

const COIN_SPAM_RE =
  /(?:nh[aậ]n\s+xu|ki[eế]m\s+xu|l[aấ]y\s+xu|comment\s+l[aấ]y\s+xu|h[iì]nh\s+[aả]nh\s+ch[iỉ]\s+mang\s+t[ií]nh\s+ch[aấ]t|video\s+ch[iỉ]\s+mang\s+t[ií]nh\s+ch[aấ]t|ch[uư]a\s+d[uù]ng\s+nh[uư]ng\s+cho\s+5\s+sao)/i;

const COMPETITOR_SABOTAGE_RE =
  /(?:shop\s+l[uừ]a\s+[dđ][aả]o\s+sang\s+shop|mua\s+b[eê]n\s+shop\s+kh[aá]c\s+t[oố]t\s+h[oơ]n|[dđ][uừ]ng\s+mua\s+shop\s+n[aà]y\s+qua\s+shop)/i;

const PROFANITY_RE =
  /(?:^|[^\p{L}\p{N}_])(?:dmm|dkm|dcm|vcl|vkl|clmm|cmm|fuck|fucker|motherfucker|bitch|asshole|cunt)(?=$|[^\p{L}\p{N}_])/iu;

const REPEATED_CHAR_RE = /(.)\1{7,}/u;
const REPEATED_WORD_RE = /\b(\p{L}{2,})(?:\s+\1){4,}\b/iu;

export interface CommunityAutoModerationDecision {
  readonly decision: 'approve' | 'queue';
  readonly verdict: 'authentic' | 'suspicious' | 'unanalyzed';
  readonly flagCategory: ReviewFlagCategory | null;
  readonly reason: string | null;
  readonly signals: readonly string[];
  readonly updateFlagRow: boolean;
}

export interface EvaluateCommunityReviewInput {
  readonly dbFlagVerdict?: string | null;
  readonly dbFlagCategory?: string | null;
  readonly dbReason?: string | null;
  readonly review: ReviewItem;
}

function collectReviewText(review: ReviewItem): string {
  const parts: string[] = [];
  if (typeof review.comment === 'string' && review.comment.trim()) {
    parts.push(review.comment.trim());
  }
  if (
    typeof review.writer_verdict === 'string' &&
    review.writer_verdict.trim()
  ) {
    parts.push(review.writer_verdict.trim());
  }
  if (Array.isArray(review.writer_pros)) {
    for (const line of review.writer_pros) {
      if (typeof line === 'string' && line.trim()) parts.push(line.trim());
    }
  }
  if (Array.isArray(review.writer_cons)) {
    for (const line of review.writer_cons) {
      if (typeof line === 'string' && line.trim()) parts.push(line.trim());
    }
  }
  if (
    review.writer_criterion_points &&
    typeof review.writer_criterion_points === 'object'
  ) {
    for (const entry of Object.values(review.writer_criterion_points)) {
      if (!entry || typeof entry !== 'object') continue;
      if (Array.isArray(entry.pros)) {
        for (const line of entry.pros) {
          if (typeof line === 'string' && line.trim()) parts.push(line.trim());
        }
      }
      if (Array.isArray(entry.cons)) {
        for (const line of entry.cons) {
          if (typeof line === 'string' && line.trim()) parts.push(line.trim());
        }
      }
    }
  }
  return parts.join('\n').trim();
}

function isLowEntropyGibberish(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 15) return false;
  if (REPEATED_CHAR_RE.test(compact)) return true;
  if (REPEATED_WORD_RE.test(text)) return true;
  const uniqueChars = new Set(compact.toLowerCase());
  return uniqueChars.size < 4;
}

/**
 * Deterministic hybrid moderation check for a newly submitted or edited
 * community review. Clean reviews pass automatically; suspicious, flagged, or
 * uncertain reviews remain queued (`include_in_rating = false`) for human
 * review in `/admin/moderation`.
 */
export function evaluateCommunityReviewAutoModeration(
  input: EvaluateCommunityReviewInput
): CommunityAutoModerationDecision {
  const dbVerdict =
    typeof input.dbFlagVerdict === 'string'
      ? input.dbFlagVerdict.trim().toLowerCase()
      : 'unanalyzed';
  const dbCategory =
    typeof input.dbFlagCategory === 'string' && input.dbFlagCategory.trim()
      ? (input.dbFlagCategory.trim() as ReviewFlagCategory)
      : null;
  const dbReason =
    typeof input.dbReason === 'string' && input.dbReason.trim()
      ? input.dbReason.trim()
      : null;

  // 1. Respect any flag already raised by the database community guard.
  if (dbVerdict !== 'unanalyzed') {
    return {
      decision: 'queue',
      verdict: dbVerdict === 'suspicious' ? 'suspicious' : 'unanalyzed',
      flagCategory: dbCategory,
      reason: dbReason,
      signals: ['db_guard_flagged'],
      updateFlagRow: false,
    };
  }
  if (dbCategory !== null && dbCategory !== 'authentic') {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: dbCategory,
      reason: dbReason,
      signals: ['db_guard_category'],
      updateFlagRow: false,
    };
  }

  const fullText = collectReviewText(input.review);
  if (!fullText) {
    return {
      decision: 'queue',
      verdict: 'unanalyzed',
      flagCategory: null,
      reason: 'Queued for manual review: empty review text.',
      signals: ['empty_text'],
      updateFlagRow: false,
    };
  }

  // 2. Deterministic content safety / spam / seeding checks.
  if (URL_OR_REDIRECT_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'seeding_fake',
      reason:
        'Detected external URL or off-platform contact redirect; queued for manual review.',
      signals: ['url_or_redirect'],
      updateFlagRow: true,
    };
  }

  if (COIN_SPAM_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'low_value_coin_spam',
      reason:
        'Detected coin-farming or boilerplate spam phrase; queued for manual review.',
      signals: ['coin_spam'],
      updateFlagRow: true,
    };
  }

  if (input.review.rating_star <= 2 && COMPETITOR_SABOTAGE_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'competitor_sabotage',
      reason:
        'Detected competitor redirect pattern on low-star review; queued for manual review.',
      signals: ['competitor_sabotage'],
      updateFlagRow: true,
    };
  }

  if (PROFANITY_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: null,
      reason: 'Detected abusive or profane language; queued for manual review.',
      signals: ['profanity'],
      updateFlagRow: true,
    };
  }

  if (isLowEntropyGibberish(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'low_value_coin_spam',
      reason:
        'Detected repetitive or low-entropy text; queued for manual review.',
      signals: ['gibberish'],
      updateFlagRow: true,
    };
  }

  // 3. Deterministic trust assessment gate (reuses core 6-axis review scoring).
  const candidateForTrust: ReviewItem = {
    ...input.review,
    verdict: 'authentic',
    flag_category: 'authentic',
    include_in_rating: true,
    helpfulness_weight: 1,
  };
  const trust = evaluateReviewTrustAssessment(candidateForTrust, {
    verdict: input.review.writer_verdict ?? null,
    points: [
      ...(input.review.writer_pros ?? []),
      ...(input.review.writer_cons ?? []),
    ],
  });

  if (trust.breakdown.gate === 0 || trust.breakdown.weight <= 0) {
    return {
      decision: 'queue',
      verdict: 'unanalyzed',
      flagCategory: null,
      reason: null,
      signals: [
        `trust_gate_blocked:${trust.breakdown.gateReason ?? 'low_weight'}`,
      ],
      updateFlagRow: false,
    };
  }

  return {
    decision: 'approve',
    verdict: 'authentic',
    flagCategory: null,
    reason: null,
    signals: [],
    updateFlagRow: true,
  };
}

export interface CommitCommunityVerdictRow {
  readonly applied: boolean;
  readonly review_id: string;
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly verdict: string | null;
  readonly flag_category: string | null;
  readonly include_in_rating: boolean | null;
  readonly reason: string | null;
  readonly helpfulness_weight: number | null;
}

export function extractCommitVerdictRow(
  data: unknown
): CommitCommunityVerdictRow | null {
  const raw = Array.isArray(data) ? data[0] : data;
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.applied !== 'boolean' || typeof rec.review_id !== 'string') {
    return null;
  }
  const rawWeight = rec.helpfulness_weight;
  const weight =
    typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? rawWeight
      : typeof rawWeight === 'string' && Number.isFinite(Number(rawWeight))
        ? Number(rawWeight)
        : null;
  return {
    applied: rec.applied,
    review_id: rec.review_id,
    master_product_id:
      typeof rec.master_product_id === 'string' ? rec.master_product_id : null,
    item_id: typeof rec.item_id === 'string' ? rec.item_id : null,
    verdict: typeof rec.verdict === 'string' ? rec.verdict : null,
    flag_category:
      typeof rec.flag_category === 'string' ? rec.flag_category : null,
    include_in_rating:
      typeof rec.include_in_rating === 'boolean' ? rec.include_in_rating : null,
    reason: typeof rec.reason === 'string' ? rec.reason : null,
    helpfulness_weight: weight,
  };
}

export interface AutoModerateCommunityReviewParams {
  readonly reviewId: string;
  readonly review: ReviewItem;
  readonly userId: string;
  readonly masterProductId?: string | null;
  readonly itemId?: string | null;
  readonly dbFlagVerdict?: string | null;
  readonly dbFlagCategory?: string | null;
  readonly dbReason?: string | null;
  readonly rateClient?: AuthenticatedRateRequest['rateClient'] | null;
}

export interface AutoModerateCommunityReviewDeps {
  readonly adminClient?: PlacePhotosAdminClient | null;
  readonly revalidate?: RevalidateTagFn;
}

export interface AutoModerateCommunityReviewResult {
  readonly decision: 'approve' | 'queue' | 'skipped';
  readonly applied: boolean;
  readonly revalidated: boolean;
  readonly review: ReviewItem;
}

function applyCommittedVerdictToReviewItem(
  review: ReviewItem,
  committed: CommitCommunityVerdictRow
): ReviewItem {
  const verdict =
    committed.verdict === 'authentic' ||
    committed.verdict === 'suspicious' ||
    committed.verdict === 'fake' ||
    committed.verdict === 'unanalyzed'
      ? committed.verdict
      : review.verdict;
  const includeInRating = committed.include_in_rating === true;
  const flagCategory: ReviewFlagCategory =
    committed.flag_category &&
    ALLOWED_COMMUNITY_FLAG_CATEGORIES.includes(
      committed.flag_category as ReviewFlagCategory
    )
      ? (committed.flag_category as ReviewFlagCategory)
      : 'authentic';
  const weight = includeInRating
    ? committed.helpfulness_weight !== null && committed.helpfulness_weight > 0
      ? committed.helpfulness_weight
      : 1
    : 0;

  const updated: ReviewItem = {
    ...review,
    verdict,
    flag_category: flagCategory,
    include_in_rating: includeInRating,
    reason: committed.reason,
    helpfulness_weight: weight,
  };
  updated.trust_assessment = evaluateReviewTrustAssessment(updated, {
    verdict: updated.writer_verdict ?? null,
    points: [...(updated.writer_pros ?? []), ...(updated.writer_cons ?? [])],
  });
  return updated;
}

/**
 * Runs deterministic hybrid auto-moderation immediately after a community
 * review is submitted or edited. Fails open if `service_role` credentials or
 * `rate.commit_community_review_verdict` are unavailable so review writes
 * never break and reviews safely stay pending for manual moderation.
 */
export async function autoModerateCommunityReview(
  params: AutoModerateCommunityReviewParams,
  deps?: AutoModerateCommunityReviewDeps
): Promise<AutoModerateCommunityReviewResult> {
  // Only auto-moderate reviews that are currently pending (`unanalyzed` and
  // excluded from rating). Already-included or already-decided reviews skip
  // service-role moderation entirely.
  if (
    params.review.include_in_rating === true ||
    params.review.verdict !== 'unanalyzed'
  ) {
    return {
      decision: 'skipped',
      applied: false,
      revalidated: false,
      review: params.review,
    };
  }

  const evaluation = evaluateCommunityReviewAutoModeration({
    dbFlagVerdict: params.dbFlagVerdict,
    dbFlagCategory: params.dbFlagCategory,
    dbReason: params.dbReason,
    review: params.review,
  });

  if (!evaluation.updateFlagRow) {
    return {
      decision: evaluation.decision,
      applied: false,
      revalidated: false,
      review: params.review,
    };
  }

  const adminClient =
    deps && 'adminClient' in deps
      ? (deps.adminClient ?? null)
      : getPlacePhotosAdminClient();
  if (!adminClient) {
    return {
      decision: 'skipped',
      applied: false,
      revalidated: false,
      review: params.review,
    };
  }

  try {
    const { data: flagRow, error: flagError } = await adminClient
      .schema('rate')
      .from('review_flags')
      .select('generation, input_hash, verdict, include_in_rating')
      .eq('review_id', params.reviewId)
      .maybeSingle();

    if (flagError) {
      if (!isSchemaUnavailableError(flagError)) {
        log.warn('failed to load review_flags for auto-moderation', {
          reviewId: params.reviewId,
          error: serializeError(flagError),
        });
      }
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    if (
      !flagRow ||
      typeof flagRow.generation !== 'number' ||
      typeof flagRow.input_hash !== 'string' ||
      !flagRow.input_hash.trim()
    ) {
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    if (
      flagRow.verdict !== 'unanalyzed' ||
      flagRow.include_in_rating === true
    ) {
      return {
        decision: evaluation.decision,
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    const isApprove = evaluation.decision === 'approve';
    const { data: rpcData, error: rpcError } = await adminClient
      .schema('rate')
      .rpc('commit_community_review_verdict', {
        p_review_id: params.reviewId,
        p_generation: flagRow.generation,
        p_input_hash: flagRow.input_hash,
        p_verdict: isApprove ? 'authentic' : evaluation.verdict,
        p_flag_category: (isApprove
          ? null
          : evaluation.flagCategory) as unknown as string,
        p_include_in_rating: isApprove,
        p_reason: (isApprove ? null : evaluation.reason) as unknown as string,
        p_probability: isApprove ? 0 : 0.75,
        p_signals: {},
        p_detector: COMMUNITY_MODERATION_DETECTOR,
        p_detector_version: COMMUNITY_MODERATION_AUTO_VERSION,
      });

    if (rpcError) {
      if (isMissingRpcError(rpcError) || isSchemaUnavailableError(rpcError)) {
        log.warn(
          'commit_community_review_verdict RPC unavailable; leaving review pending',
          { reviewId: params.reviewId }
        );
      } else {
        log.warn(
          'commit_community_review_verdict failed; leaving review pending',
          {
            reviewId: params.reviewId,
            error: serializeError(rpcError),
          }
        );
      }
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    const committed = extractCommitVerdictRow(rpcData);
    if (!committed || !committed.applied) {
      return {
        decision: evaluation.decision,
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    const updatedReview = applyCommittedVerdictToReviewItem(
      params.review,
      committed
    );

    let revalidated = false;
    const targetMasterId =
      committed.master_product_id ?? params.masterProductId ?? null;
    const targetItemId = committed.item_id ?? params.itemId ?? null;
    if (isApprove && (targetMasterId || targetItemId)) {
      await revalidateSubmittedReview(
        params.rateClient ??
          (adminClient.schema(
            'rate'
          ) as unknown as AuthenticatedRateRequest['rateClient']),
        params.userId,
        targetMasterId,
        deps?.revalidate,
        targetItemId
      );
      revalidated = true;
    }

    return {
      decision: evaluation.decision,
      applied: true,
      revalidated,
      review: updatedReview,
    };
  } catch (error) {
    log.warn('unexpected auto-moderation failure; leaving review pending', {
      reviewId: params.reviewId,
      error: serializeError(error),
    });
    return {
      decision: 'skipped',
      applied: false,
      revalidated: false,
      review: params.review,
    };
  }
}
