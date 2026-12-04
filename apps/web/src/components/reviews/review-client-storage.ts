import type { ReviewValueTier } from '@repo/shared-data/rules';
import type {
  ReviewAuthenticityAxis,
  ReviewDepthAxis,
  ReviewFlagCategory,
  ReviewIndependenceAxis,
  ReviewItem,
  ReviewTrustAssessment,
  ReviewWeightBreakdown,
} from '@/lib/rate-domain';

type ReviewWeightExplanationKind = ReviewWeightBreakdown['explanationKind'];

export type StoredVoteChoice = 'up' | 'down' | 'report';

export const MAX_STORED_VOTES = 500;
export const DEFAULT_MAX_STORED_LOCAL_REVIEWS = 20;

const VALID_VOTE_CHOICES = new Set<StoredVoteChoice>(['up', 'down', 'report']);

const VALID_FLAG_CATEGORIES = new Set<ReviewFlagCategory>([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

const VALID_VERDICTS = new Set<NonNullable<ReviewItem['verdict']>>([
  'authentic',
  'suspicious',
  'fake',
  'unanalyzed',
]);

const VALID_VALUE_TIERS = new Set<ReviewValueTier>([
  'basic',
  'complete',
  'excellent',
]);

const VALID_AUTHENTICITY_AXES = new Set<ReviewAuthenticityAxis>([
  'genuine',
  'doubtful',
  'fabricated',
  'sabotage',
  'bombing',
  'copied',
]);

const VALID_INDEPENDENCE_AXES = new Set<ReviewIndependenceAxis>([
  'organic',
  'affiliate',
  'incentivized',
  'sponsored_balanced',
  'sponsored_promo',
  'undisclosed_paid',
  'conflict_of_interest',
]);

const VALID_DEPTH_AXES = new Set<ReviewDepthAxis>([
  'stars_only',
  'platform_label',
  'filler',
  'low_effort',
  'specific_short',
  'detailed',
  'expert_depth',
]);

const VALID_WEIGHT_EXPLANATION_KINDS = new Set<ReviewWeightExplanationKind>([
  'shipping_only',
  'filler',
  'sabotage',
  'bombing',
  'seeding',
  'stars_only',
  'platform_label',
  'low_effort',
  'formula',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns true when `key` is a non-empty string that cannot collide with
 * `Object.prototype` properties (`__proto__`, `constructor`, `prototype`).
 */
export function isSafeRecordKey(key: string): boolean {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key !== '__proto__' &&
    key !== 'constructor' &&
    key !== 'prototype'
  );
}

/**
 * Looks up an own property on `record` without traversing the prototype chain.
 */
export function getOwnRecordValue<V>(
  record: Readonly<Record<string, V>>,
  key: string
): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Shallow-copies `record` without `key` when `key` is an own property, or
 * returns `record` unchanged if not present as an own property.
 */
export function deleteOwnRecordKey<V>(
  record: Record<string, V>,
  key: string
): Record<string, V> {
  if (!Object.hasOwn(record, key)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function sanitizeSafeRecord(
  raw: Record<string, unknown>
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeRecordKey(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function sanitizeCriteriaRatings(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeRecordKey(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      clean[key] = value;
    }
  }
  return clean;
}

function sanitizeWriterCriterionPoints(
  raw: unknown
): Record<string, { pros: string[]; cons: string[] }> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const clean: Record<string, { pros: string[]; cons: string[] }> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!isSafeRecordKey(key) || !isPlainRecord(entry)) continue;
    const pros = Array.isArray(entry.pros)
      ? entry.pros.filter((p): p is string => typeof p === 'string')
      : [];
    const cons = Array.isArray(entry.cons)
      ? entry.cons.filter((c): c is string => typeof c === 'string')
      : [];
    clean[key] = { pros, cons };
  }
  return clean;
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sanitizeTrustAssessment(
  raw: unknown
): ReviewTrustAssessment | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (
    typeof raw.authenticity !== 'string' ||
    !VALID_AUTHENTICITY_AXES.has(raw.authenticity as ReviewAuthenticityAxis)
  ) {
    return undefined;
  }
  if (
    typeof raw.independence !== 'string' ||
    !VALID_INDEPENDENCE_AXES.has(raw.independence as ReviewIndependenceAxis)
  ) {
    return undefined;
  }
  if (
    typeof raw.depth !== 'string' ||
    !VALID_DEPTH_AXES.has(raw.depth as ReviewDepthAxis)
  ) {
    return undefined;
  }
  if (raw.routesTo !== 'product' && raw.routesTo !== 'merchant') {
    return undefined;
  }
  if (
    raw.sponsorshipBadgeVi !== null &&
    typeof raw.sponsorshipBadgeVi !== 'string'
  ) {
    return undefined;
  }
  if (!isFiniteNum(raw.wilsonScore)) {
    return undefined;
  }
  const rawBreakdown = raw.breakdown;
  if (!isPlainRecord(rawBreakdown)) return undefined;
  if (rawBreakdown.gate !== 0 && rawBreakdown.gate !== 1) {
    return undefined;
  }
  if (
    rawBreakdown.gateReason !== undefined &&
    typeof rawBreakdown.gateReason !== 'string'
  ) {
    return undefined;
  }
  if (
    !isFiniteNum(rawBreakdown.authenticity) ||
    !isFiniteNum(rawBreakdown.independence) ||
    !isFiniteNum(rawBreakdown.depth) ||
    !isFiniteNum(rawBreakdown.reviewer) ||
    !isFiniteNum(rawBreakdown.context) ||
    !isFiniteNum(rawBreakdown.community) ||
    !isFiniteNum(rawBreakdown.base_weight) ||
    !isFiniteNum(rawBreakdown.weight)
  ) {
    return undefined;
  }
  if (
    typeof rawBreakdown.explanationKind !== 'string' ||
    !VALID_WEIGHT_EXPLANATION_KINDS.has(
      rawBreakdown.explanationKind as ReviewWeightExplanationKind
    )
  ) {
    return undefined;
  }
  if (typeof rawBreakdown.explanationVi !== 'string') {
    return undefined;
  }

  const breakdown: ReviewWeightBreakdown = {
    gate: rawBreakdown.gate,
    ...(rawBreakdown.gateReason !== undefined
      ? { gateReason: rawBreakdown.gateReason }
      : {}),
    authenticity: rawBreakdown.authenticity,
    independence: rawBreakdown.independence,
    depth: rawBreakdown.depth,
    reviewer: rawBreakdown.reviewer,
    context: rawBreakdown.context,
    community: rawBreakdown.community,
    base_weight: rawBreakdown.base_weight,
    weight: rawBreakdown.weight,
    explanationKind:
      rawBreakdown.explanationKind as ReviewWeightExplanationKind,
    explanationVi: rawBreakdown.explanationVi,
  };

  return {
    authenticity: raw.authenticity as ReviewAuthenticityAxis,
    independence: raw.independence as ReviewIndependenceAxis,
    depth: raw.depth as ReviewDepthAxis,
    routesTo: raw.routesTo,
    sponsorshipBadgeVi: raw.sponsorshipBadgeVi,
    breakdown,
    wilsonScore: raw.wilsonScore,
  };
}

function toSafeNonNegativeCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : 0;
}

function toSafeNonNegativeFloat(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function parseCachedReviewItem(raw: unknown): ReviewItem | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string') return null;
  const id = raw.id.trim();
  if (!isSafeRecordKey(id)) return null;
  if (typeof raw.author_name !== 'string') return null;
  if (typeof raw.comment !== 'string') return null;
  if (
    typeof raw.rating_star !== 'number' ||
    !Number.isFinite(raw.rating_star) ||
    raw.rating_star < 0 ||
    raw.rating_star > 5
  ) {
    return null;
  }

  const flagCategory =
    typeof raw.flag_category === 'string' &&
    VALID_FLAG_CATEGORIES.has(raw.flag_category as ReviewFlagCategory)
      ? (raw.flag_category as ReviewFlagCategory)
      : 'authentic';

  const verdict =
    raw.verdict === null
      ? null
      : typeof raw.verdict === 'string' &&
          VALID_VERDICTS.has(raw.verdict as NonNullable<ReviewItem['verdict']>)
        ? (raw.verdict as NonNullable<ReviewItem['verdict']>)
        : null;

  const item: ReviewItem = {
    id,
    author_name: raw.author_name,
    rating_star: raw.rating_star,
    comment: raw.comment,
    variation: typeof raw.variation === 'string' ? raw.variation : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    reviewer_type: raw.reviewer_type === 'expert' ? 'expert' : 'user',
    upvotes: toSafeNonNegativeCount(raw.upvotes),
    downvotes: toSafeNonNegativeCount(raw.downvotes),
    report_count: toSafeNonNegativeCount(raw.report_count),
    helpfulness_weight: toSafeNonNegativeFloat(raw.helpfulness_weight),
    include_in_rating:
      typeof raw.include_in_rating === 'boolean'
        ? raw.include_in_rating
        : false,
    criteria_ratings: sanitizeCriteriaRatings(raw.criteria_ratings),
    verdict,
    fake_probability:
      typeof raw.fake_probability === 'number' &&
      Number.isFinite(raw.fake_probability) &&
      raw.fake_probability >= 0 &&
      raw.fake_probability <= 1
        ? raw.fake_probability
        : null,
    flag_category: flagCategory,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    signals: isPlainRecord(raw.signals)
      ? sanitizeSafeRecord(raw.signals)
      : null,
  };

  if (
    (typeof raw.rating_exact === 'number' &&
      Number.isFinite(raw.rating_exact)) ||
    raw.rating_exact === null
  ) {
    item.rating_exact = raw.rating_exact;
  }
  if (typeof raw.edited_at === 'string' || raw.edited_at === null) {
    item.edited_at = raw.edited_at;
  }
  if (typeof raw.seller_reply === 'string' || raw.seller_reply === null) {
    item.seller_reply = raw.seller_reply;
  }
  if (typeof raw.seller_reply_at === 'string' || raw.seller_reply_at === null) {
    item.seller_reply_at = raw.seller_reply_at;
  }
  if (
    raw.origin === 'crawl' ||
    raw.origin === 'community' ||
    raw.origin === null
  ) {
    item.origin = raw.origin;
  }
  if (
    (typeof raw.criteria_version === 'number' &&
      Number.isFinite(raw.criteria_version)) ||
    raw.criteria_version === null
  ) {
    item.criteria_version = raw.criteria_version;
  }
  if (Array.isArray(raw.images)) {
    item.images = raw.images.filter(
      (img): img is string => typeof img === 'string'
    );
  }
  const trustAssessment = sanitizeTrustAssessment(raw.trust_assessment);
  if (trustAssessment !== undefined) {
    item.trust_assessment = trustAssessment;
  }
  if (
    raw.value_tier === null ||
    (typeof raw.value_tier === 'string' &&
      VALID_VALUE_TIERS.has(raw.value_tier as ReviewValueTier))
  ) {
    item.value_tier = raw.value_tier as ReviewValueTier | null;
  }
  if (typeof raw.writer_verdict === 'string' || raw.writer_verdict === null) {
    item.writer_verdict = raw.writer_verdict;
  }
  if (Array.isArray(raw.writer_pros)) {
    item.writer_pros = raw.writer_pros.filter(
      (p): p is string => typeof p === 'string'
    );
  }
  if (Array.isArray(raw.writer_cons)) {
    item.writer_cons = raw.writer_cons.filter(
      (c): c is string => typeof c === 'string'
    );
  }
  const writerCriterionPoints = sanitizeWriterCriterionPoints(
    raw.writer_criterion_points
  );
  if (writerCriterionPoints !== undefined) {
    item.writer_criterion_points = writerCriterionPoints;
  }

  return item;
}

/**
 * Safely parses `STORAGE_KEY` JSON from `localStorage`, filtering unsafe keys
 * and invalid vote values and capping the map at `MAX_STORED_VOTES`.
 */
export function parseStoredUserVotes(
  raw: string | null
): Record<string, StoredVoteChoice> {
  if (!raw || typeof raw !== 'string') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) return {};

  const votes: Record<string, StoredVoteChoice> = {};
  let count = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (!isSafeRecordKey(key)) continue;
    if (
      typeof value !== 'string' ||
      !VALID_VOTE_CHOICES.has(value as StoredVoteChoice)
    ) {
      continue;
    }
    votes[key] = value as StoredVoteChoice;
    count += 1;
    if (count >= MAX_STORED_VOTES) break;
  }
  return votes;
}

/**
 * Safely parses cached local community reviews from `localStorage`, validating
 * item shapes, deduplicating by `id`, and capping at `maxItems`.
 */
export function parseStoredLocalReviews(
  raw: string | null,
  maxItems = DEFAULT_MAX_STORED_LOCAL_REVIEWS
): ReviewItem[] {
  if (!raw || typeof raw !== 'string') return [];
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : 0;
  if (cap === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const items: ReviewItem[] = [];
  const seenIds = new Set<string>();
  for (const entry of parsed) {
    const item = parseCachedReviewItem(entry);
    if (!item || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    items.push(item);
    if (items.length >= cap) break;
  }
  return items;
}
