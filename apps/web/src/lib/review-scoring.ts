/**
 * Client-safe pure review scoring, trust assessment, star counting, anomaly
 * detection, and review photo sanitization slice.
 *
 * Extracted from `rate-domain-core.ts` so JReviews client/SSR review modules
 * never pull merchant/URL-parsing helpers from `rate-domain-core.ts` or
 * `rate-domain.ts` (DOS/Rate#4027). It must never import `rate-api`,
 * `rate-domain`, `rate-domain-core`, or any Supabase client.
 */
import type { ReviewValueTier } from '@repo/shared-data/rules';
import {
  REVIEW_PLATFORM_LABEL_RE,
  REVIEW_PRODUCT_ASPECT_RE,
  reviewDepth,
  type ReviewDepth,
} from '@repo/shared-data/rules';
import { REVIEW_IMAGES_MAX, parseFiniteNumericSpec } from './rate-domain-shell';
import { roundScore } from './rating-display';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setSafeOwnProperty,
} from './client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const MAX_SAFE_REVIEW_COUNT = Math.floor(Number.MAX_SAFE_INTEGER / 4);
const MAX_TRUST_REVIEW_POINTS = 256;

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseArrayItem(
  value: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(value)) return;
  let length: number;
  try {
    length = value.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(value, key)) continue;
      item = value[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

export type ReviewFlagCategory =
  | 'authentic'
  | 'low_value_coin_spam'
  | 'seeding_fake'
  | 'competitor_sabotage'
  | 'review_bombing';

export type ReviewAuthenticityAxis =
  'genuine' | 'doubtful' | 'fabricated' | 'sabotage' | 'bombing' | 'copied';

export type ReviewIndependenceAxis =
  | 'organic'
  | 'affiliate'
  | 'incentivized'
  | 'sponsored_balanced'
  | 'sponsored_promo'
  | 'undisclosed_paid'
  | 'conflict_of_interest';

/** Axis C, classified by `reviewDepth` in `@repo/shared-data/rules`. */
export type ReviewDepthAxis = ReviewDepth;

export interface ReviewWeightBreakdown {
  gate: 0 | 1;
  gateReason?: string;
  authenticity: number;
  independence: number;
  depth: number;
  reviewer: number;
  context: number;
  community: number;
  base_weight: number;
  weight: number;
  /** Which `explanationVi` case applies, so the UI can localize it. */
  explanationKind: ReviewWeightExplanationKind;
  explanationVi: string;
}

export type ReviewWeightExplanationKind =
  | 'shipping_only'
  | 'filler'
  | 'sabotage'
  | 'bombing'
  | 'seeding'
  | 'stars_only'
  | 'platform_label'
  | 'low_effort'
  | 'formula';

export interface ReviewTrustAssessment {
  authenticity: ReviewAuthenticityAxis;
  independence: ReviewIndependenceAxis;
  depth: ReviewDepthAxis;
  routesTo: 'product' | 'merchant';
  sponsorshipBadgeVi: string | null;
  breakdown: ReviewWeightBreakdown;
  wilsonScore: number;
}

export const REVIEW_REPORT_REASONS = [
  'spam',
  'fake',
  'offensive',
  'off_topic',
  'other',
] as const;

export type ReviewReportReason = (typeof REVIEW_REPORT_REASONS)[number];

export type ReviewStarTier = 1 | 2 | 3 | 4 | 5;

export interface ReviewStarCounts {
  1: number;
  2: number;
  3: number;
  4: number;
  5: number;
  total: number;
}

export function computeReviewStarCounts(
  reviews: ReadonlyArray<Pick<ReviewItem, 'rating_star'>>
): ReviewStarCounts {
  const counts: ReviewStarCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, total: 0 };
  forEachDenseArrayItem(reviews, (r) => {
    if (!isPlainRecord(r)) return;
    const raw = parseFiniteNumericSpec(safeOwnProp(r, 'rating_star'));
    if (!Number.isFinite(raw)) return;
    const rounded = Math.round(raw);
    if (rounded >= 1 && rounded <= 5) {
      const star = rounded as ReviewStarTier;
      counts[star] += 1;
      counts.total += 1;
    }
  });
  return counts;
}

function readSafeStarCount(record: unknown, key: string): number {
  const raw = safeOwnProp(record, key);
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return normalizeZero(
    Math.max(-MAX_SAFE_REVIEW_COUNT, Math.min(MAX_SAFE_REVIEW_COUNT, raw))
  );
}

function safeSumStarCount(baseVal: number, deltaVal: number): number {
  const sum = baseVal + deltaVal;
  if (!Number.isFinite(sum) || sum <= 0) return 0;
  return normalizeZero(Math.min(MAX_SAFE_REVIEW_COUNT, sum));
}

export function addReviewStarCounts(
  base: ReviewStarCounts,
  delta: ReviewStarCounts
): ReviewStarCounts {
  return {
    1: safeSumStarCount(
      readSafeStarCount(base, '1'),
      readSafeStarCount(delta, '1')
    ),
    2: safeSumStarCount(
      readSafeStarCount(base, '2'),
      readSafeStarCount(delta, '2')
    ),
    3: safeSumStarCount(
      readSafeStarCount(base, '3'),
      readSafeStarCount(delta, '3')
    ),
    4: safeSumStarCount(
      readSafeStarCount(base, '4'),
      readSafeStarCount(delta, '4')
    ),
    5: safeSumStarCount(
      readSafeStarCount(base, '5'),
      readSafeStarCount(delta, '5')
    ),
    total: safeSumStarCount(
      readSafeStarCount(base, 'total'),
      readSafeStarCount(delta, 'total')
    ),
  };
}

/**
 * Hosts allowed to serve review and place photos (#1964, #3576, #6683).
 * Marketplace and Supabase hosts match exact or subdomain; `cdn.rate.vn`
 * matches strictly as an exact host (no arbitrary subdomains).
 */
const EXACT_ONLY_REVIEW_IMAGE_HOSTS: ReadonlySet<string> = new Set([
  'cdn.rate.vn',
]);

export const REVIEW_IMAGE_HOST_ALLOWLIST: readonly string[] = [
  'susercontent.com',
  'cf.shopee.vn',
  'tikicdn.com',
  'gulptwduchsjcsbndmua.supabase.co',
  'oyajkbadsykigtfrpdpg.supabase.co',
  'cdn.rate.vn',
];

/** True when `host` (lowercase hostname) is an allowlisted review-photo host. */
export function isAllowedReviewImageHost(host: string): boolean {
  if (
    typeof host !== 'string' ||
    !host ||
    host.length > 255 ||
    HAS_LONE_SURROGATE_RE.test(host) ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(host) ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return false;
  }
  for (let i = 0; i < REVIEW_IMAGE_HOST_ALLOWLIST.length; i += 1) {
    const allowed = REVIEW_IMAGE_HOST_ALLOWLIST[i]!;
    if (host === allowed) {
      return true;
    }
    if (
      !EXACT_ONLY_REVIEW_IMAGE_HOSTS.has(allowed) &&
      host.endsWith(`.${allowed}`)
    ) {
      return true;
    }
  }
  return false;
}

export interface ReviewItem {
  id: string;
  author_name: string;
  rating_star: number;
  rating_exact?: number | null;
  comment: string;
  variation: string | null;
  created_at: string;
  platform_created_at?: string | null;
  edited_at?: string | null;
  seller_reply?: string | null;
  seller_reply_at?: string | null;
  origin?: 'crawl' | 'community' | null;
  reviewer_type: 'user' | 'expert';
  is_verified_buyer?: boolean | null;
  upvotes: number;
  downvotes: number;
  report_count: number;
  helpfulness_weight: number;
  include_in_rating: boolean;
  criteria_ratings: Record<string, number>;
  criteria_version?: number | null;
  verdict: 'authentic' | 'suspicious' | 'fake' | 'unanalyzed' | null;
  fake_probability: number | null;
  flag_category: ReviewFlagCategory;
  reason: string | null;
  signals: Record<string, unknown> | null;
  images?: string[];
  trust_assessment?: ReviewTrustAssessment;
  /** The public quality tier (DOS/Rate#1547, D7); null when unscored. */
  value_tier?: ReviewValueTier | null;
  /** Writer-authored v2 verdict and pros/cons used to prefill edit forms. */
  writer_verdict?: string | null;
  writer_pros?: string[];
  writer_cons?: string[];
  writer_criterion_points?: Record<string, { pros: string[]; cons: string[] }>;
}

/**
 * Resolves a stored expert rating (0-5, 0-10, or 0-100 scale) to the 5-star
 * scale rounded to 2 decimal places, matching `resolveCompareExpertRating5`
 * without pulling `rate-domain.ts` into review bundles (DOS/Rate#4027).
 */
export function resolveReviewExpertRating5(
  p: { expert_rating?: number | string | null } | null | undefined
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeZero(roundScore(scaled5, 2))
    : null;
}

export function toSafeNonNegativeVoteCount(
  raw: unknown,
  max = 1_000_000
): number {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max)
      ? Math.max(0, Math.floor(max))
      : 1_000_000;
  if (safeMax <= 0) return 0;
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  let num = Number.NaN;
  if (typeof raw === 'number') {
    num = raw;
  } else {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return 0;
    const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !RADIX_PREFIX_RE.test(cleaned)
    ) {
      num = Number(cleaned);
    }
  }
  if (!Number.isFinite(num) || num <= 0) return 0;
  return normalizeZero(Math.min(safeMax, Math.floor(num)));
}

/**
 * Computes the 95% Wilson score confidence interval lower bound for ranking "Most Helpful" reviews
 * over weighted upvotes and downvotes (Section 9 of `Docs/Platform/review-trust-model.html`).
 * Prevents a review with 1 upvote / 0 downvotes from outranking a review with 50 upvotes / 2 downvotes.
 */
export function computeWilsonLowerBound(
  helpfulWeight: number,
  unhelpfulWeight: number,
  z = 1.96
): number {
  const pos =
    typeof helpfulWeight === 'number' &&
    Number.isFinite(helpfulWeight) &&
    helpfulWeight > 0
      ? Math.min(10_000_000, helpfulWeight)
      : 0;
  const neg =
    typeof unhelpfulWeight === 'number' &&
    Number.isFinite(unhelpfulWeight) &&
    unhelpfulWeight > 0
      ? Math.min(10_000_000, unhelpfulWeight)
      : 0;
  const n = pos + neg;
  if (n <= 0) return 0;
  const safeZ =
    typeof z === 'number' && Number.isFinite(z) && z > 0
      ? Math.min(10, z)
      : 1.96;
  const pHat = pos / n;
  const z2 = safeZ * safeZ;
  const radicand = Math.max(0, (pHat * (1 - pHat) + z2 / (4 * n)) / n);
  const numerator = pHat + z2 / (2 * n) - safeZ * Math.sqrt(radicand);
  const denominator = 1 + z2 / n;
  return normalizeZero(
    Number(Math.max(0, Math.min(1, numerator / denominator)).toFixed(4))
  );
}

const WEB_SHIPPING_ASPECT_RE =
  /(?:giao\s*hàng|ship(?:per)?|vận\s*chuyển|đóng\s*gói|bọc\s*hàng|hộp\s*móp|giao\s*nhanh|giao\s*chậm|tư\s*vấn|chăm\s*sóc\s*khách)/i;

// Any mention of the product or of using it, based on the product words in
// apps/importer/src/shopee/ai-review-analyzer.ts (isShippingOnlyComment) plus
// Shopee's structured product fields. Matched as whole words so "hư" in "như"
// or "pin" in "shopping" do not count. Words that also describe delivery
// count only outside a delivery phrase ("sản phẩm" but not "sản phẩm được
// đóng gói", "đẹp" but not "đóng gói rất đẹp"); see PRODUCT_MENTION_RE in
// the importer, which must stay identical (its tests compare the two). Only used
// to decide that a review is about shipping alone; depth still uses the
// stricter REVIEW_PRODUCT_ASPECT_RE.
const WEB_PRODUCT_MENTION_RE =
  /(?<![\p{L}\p{N}])(?:máy|điện\s*thoại|tai\s*nghe|pin|màn(?:\s*hình)?|camera|loa|mic|chất\s*âm|chống\s*ồn|cảm\s*ứng|hiệu\s*năng|cấu\s*hình|chip|ram|rom|sạc|dùng|xài|sử\s*dụng|trải\s*nghiệm|mượt|lag|giật|nóng|ấm|lỗi|hỏng|hư|bền|xịn|chính\s*hãng|nguyên\s*seal|bảo\s*hành|vân\s*tay|wifi|5g|bluetooth|nhiệt\s*độ|tần\s*số|sản\s*phẩm(?!\s+(?:(?:đã\s+)?được\s+|đã\s+)?(?:đóng\s*gói|giao\s*(?:hàng|nhanh|chậm|trễ|lâu|đến|tới)|vận\s*chuyển|bọc|ship))|chất\s*lượng(?!\s+(?:đóng\s*gói|giao|vận\s*chuyển|phục\s*vụ|dịch\s*vụ))|(?<!(?:giao|gói|đóng|nhận|gửi|ship)\s+)hàng(?:\s+\p{L}+){0,2}?\s+(?:đẹp|tốt|xịn|chuẩn|ok|ổn|kém|tệ|lỗi|tuyệt|ngon|hài\s*lòng|ưng)|(?<!(?:gói|hộp|bọc|bì)(?:\s+\p{L}+)?\s*)đẹp|mô\s*tả|(?:y|giống|đúng)\s*hình|tính\s*năng\s*nổi\s*bật)(?![\p{L}\p{N}])/iu;

const WEB_SPONSORED_RE =
  /(?:được\s*tài\s*trợ|nhận\s*sản\s*phẩm\s*từ\s*hãng|bài\s*viết\s*tài\s*trợ|quảng\s*cáo|sponsored|gifted\s*by|partner(?:ed)?\s*with)/i;

const WEB_AFFILIATE_RE =
  /(?:link\s*mua|link\s*bio|tiếp\s*thị\s*liên\s*kết|affiliate|hoa\s*hồng|s\.shopee\.vn|shope\.ee|vt\.tiktok\.com)/i;

const WEB_INCENTIVIZED_RE =
  /(?:đánh\s*giá\s*5\s*sao\s*nhận\s*quà|nhận\s*voucher|hoàn\s*tiền\s*khi\s*đánh\s*giá|thẻ\s*cào\s*trong\s*hộp)/i;

const WEB_LONG_TERM_RE =
  /(?:sau\s*\d+\s*(?:tháng|năm|tuần)|dùng\s*(?:được\s*)?\d+\s*(?:tháng|năm)|cập\s*nhật\s*sau)/i;

const TRAILING_REVIEW_PUNCTUATION_RE = /(?<![\s.!,])[\s.!,]+$/u;
const WEB_DOUBTFUL_FIVE_STAR_RE =
  /(?:tệ\s*quá|hàng\s*giả|lừa\s*đảo|đừng\s*mua|phí\s*tiền|dở\s*tệ|hỏng\s*ngay)/i;
const WEB_SPONSORED_CRITICISM_RE =
  /(?:nhưng|tuy\s*nhiên|nhược\s*điểm|điểm\s*trừ|hơi\s*tiếc)/i;

/**
 * Strips trailing whitespace and punctuation (`.`, `!`, `,`) from a review
 * comment in linear time without regex backtracking.
 */
export function stripTrailingReviewPunctuation(comment: string): string {
  if (typeof comment !== 'string') return '';
  return sanitizeLoneSurrogates(comment)
    .replace(TRAILING_REVIEW_PUNCTUATION_RE, '')
    .trim();
}

/**
 * Evaluates a `ReviewItem` on the 6 independent axes of Review Trust Model v2
 * (`Docs/Platform/review-trust-model.html` Sections 3, 5, 9, 15).
 */
export function evaluateReviewTrustAssessment(
  rawReview: Pick<
    ReviewItem,
    | 'rating_star'
    | 'comment'
    | 'reviewer_type'
    | 'upvotes'
    | 'downvotes'
    | 'report_count'
    | 'flag_category'
    | 'verdict'
    | 'include_in_rating'
    | 'signals'
  > &
    Partial<
      Pick<
        ReviewItem,
        | 'writer_verdict'
        | 'writer_pros'
        | 'writer_cons'
        | 'writer_criterion_points'
      >
    >,
  /**
   * The rest of a form v2 review's text, which axis C reads with the
   * comment: its verdict line and its writer's pros and cons
   * (`rate.review_points`, DOS/Rate#1583).
   */
  reviewText?: { verdict?: unknown; points?: readonly unknown[] | null }
): ReviewTrustAssessment {
  const review = isPlainRecord(rawReview) ? rawReview : null;
  const comment = safeString(safeOwnProp(review, 'comment'))
    .normalize('NFC')
    .trim();
  const cleanText = stripTrailingReviewPunctuation(comment);
  const hasShipping = WEB_SHIPPING_ASPECT_RE.test(comment);
  const hasProduct = REVIEW_PRODUCT_ASPECT_RE.test(comment);
  const shippingOnly =
    hasShipping &&
    !hasProduct &&
    !WEB_PRODUCT_MENTION_RE.test(comment) &&
    cleanText.length > 0;

  const flagCategory = safeOwnProp(review, 'flag_category');
  const verdict = safeOwnProp(review, 'verdict');
  const reviewerType = safeOwnProp(review, 'reviewer_type');
  const ratingStarNum = parseFiniteNumericSpec(
    safeOwnProp(review, 'rating_star')
  );

  // 1. Axis A: Authenticity
  let authenticity: ReviewAuthenticityAxis = 'genuine';
  // Sabotage and bombing also carry verdict 'fake'; their category wins.
  if (flagCategory === 'competitor_sabotage') {
    authenticity = 'sabotage';
  } else if (flagCategory === 'review_bombing') {
    authenticity = 'bombing';
  } else if (flagCategory === 'seeding_fake' || verdict === 'fake') {
    authenticity = 'fabricated';
  } else if (
    Number.isFinite(ratingStarNum) &&
    ratingStarNum >= 5 &&
    WEB_DOUBTFUL_FIVE_STAR_RE.test(comment)
  ) {
    authenticity = 'doubtful';
  }

  // 2. Axis B: Independence & Sponsorship disclosure
  let independence: ReviewIndependenceAxis = 'organic';
  let sponsorshipBadgeVi: string | null = null;
  if (WEB_SPONSORED_RE.test(comment)) {
    const hasCriticism = WEB_SPONSORED_CRITICISM_RE.test(comment);
    if (hasCriticism) {
      independence = 'sponsored_balanced';
      sponsorshipBadgeVi = 'Có tài trợ';
    } else {
      independence = 'sponsored_promo';
      sponsorshipBadgeVi = 'Quảng cáo';
    }
  } else if (WEB_INCENTIVIZED_RE.test(comment)) {
    independence = 'incentivized';
    sponsorshipBadgeVi = 'Đổi quà / Nhận ưu đãi';
  } else if (WEB_AFFILIATE_RE.test(comment)) {
    independence = 'affiliate';
    sponsorshipBadgeVi = 'Tiếp thị liên kết';
  }

  // 3. Axis C: Depth, shared with the review value score (DOS/Rate#1581).
  // When `reviewText` is omitted (e.g. client-side derivation after stripping
  // `trust_assessment` from SSR props, DOS/Rate#4633), fall back to the
  // review's `writer_verdict` and `writer_*` point fields so Form v2 reviews
  // compute the exact same depth and weight breakdown on server and client.
  const rawVerdictText =
    isPlainRecord(reviewText) &&
    safeOwnProp(reviewText, 'verdict') !== undefined
      ? safeOwnProp(reviewText, 'verdict')
      : safeOwnProp(review, 'writer_verdict');
  const safeVerdictText =
    typeof rawVerdictText === 'string'
      ? sanitizeLoneSurrogates(rawVerdictText)
      : undefined;
  let safePoints: unknown[] | undefined;
  const hasExplicitPoints =
    isPlainRecord(reviewText) &&
    safeOwnProp(reviewText, 'points') !== undefined;
  if (hasExplicitPoints) {
    const rawPoints = safeOwnProp(reviewText, 'points');
    if (safeIsArray(rawPoints)) {
      const collected: unknown[] = [];
      forEachDenseArrayItem(rawPoints, (pt) => {
        if (collected.length >= MAX_TRUST_REVIEW_POINTS) return false;
        if (typeof pt === 'string') {
          appendItem(collected, sanitizeLoneSurrogates(pt));
        } else if (isPlainRecord(pt)) {
          const cleanPt: Record<string, unknown> = {};
          const bodyVal = safeOwnProp(pt, 'body');
          const textVal = safeOwnProp(pt, 'text');
          const kindVal = safeOwnProp(pt, 'kind');
          const methodVal = safeOwnProp(pt, 'method');
          const criterionKeyVal = safeOwnProp(pt, 'criterion_key');
          if (typeof bodyVal === 'string') {
            setSafeOwnProperty(
              cleanPt,
              'body',
              sanitizeLoneSurrogates(bodyVal)
            );
          }
          if (typeof textVal === 'string') {
            setSafeOwnProperty(
              cleanPt,
              'text',
              sanitizeLoneSurrogates(textVal)
            );
          }
          if (typeof kindVal === 'string') {
            setSafeOwnProperty(
              cleanPt,
              'kind',
              sanitizeLoneSurrogates(kindVal)
            );
          }
          if (typeof methodVal === 'string') {
            setSafeOwnProperty(
              cleanPt,
              'method',
              sanitizeLoneSurrogates(methodVal)
            );
          }
          if (typeof criterionKeyVal === 'string' || criterionKeyVal === null) {
            setSafeOwnProperty(
              cleanPt,
              'criterion_key',
              typeof criterionKeyVal === 'string'
                ? sanitizeLoneSurrogates(criterionKeyVal)
                : null
            );
          }
          appendItem(collected, cleanPt);
        }
      });
      safePoints = collected;
    }
  } else if (review) {
    const collected: string[] = [];
    const collectWriterList = (rawList: unknown) => {
      if (
        !safeIsArray(rawList) ||
        collected.length >= MAX_TRUST_REVIEW_POINTS
      ) {
        return;
      }
      forEachDenseArrayItem(rawList, (pt) => {
        if (collected.length >= MAX_TRUST_REVIEW_POINTS) return false;
        if (typeof pt === 'string') {
          appendItem(collected, sanitizeLoneSurrogates(pt));
        }
      });
    };
    collectWriterList(safeOwnProp(review, 'writer_pros'));
    collectWriterList(safeOwnProp(review, 'writer_cons'));
    const rawCritPoints = safeOwnProp(review, 'writer_criterion_points');
    if (isPlainRecord(rawCritPoints)) {
      let critKeys: string[] = [];
      try {
        critKeys = Object.keys(rawCritPoints);
      } catch {
        critKeys = [];
      }
      for (let i = 0; i < critKeys.length; i += 1) {
        if (collected.length >= MAX_TRUST_REVIEW_POINTS) break;
        const entry = safeOwnProp(rawCritPoints, critKeys[i]!);
        if (!isPlainRecord(entry)) continue;
        collectWriterList(safeOwnProp(entry, 'pros'));
        collectWriterList(safeOwnProp(entry, 'cons'));
      }
    }
    if (collected.length > 0) {
      safePoints = collected;
    }
  }
  const depth: ReviewDepthAxis = reviewDepth({
    comment,
    verdict: safeVerdictText,
    points: safePoints,
    reviewerType: typeof reviewerType === 'string' ? reviewerType : undefined,
    flagCategory: typeof flagCategory === 'string' ? flagCategory : undefined,
  });

  const A =
    authenticity === 'genuine' ? 1.0 : authenticity === 'doubtful' ? 0.5 : 0;
  const B =
    independence === 'organic'
      ? 1.0
      : independence === 'affiliate'
        ? 0.7
        : independence === 'incentivized' ||
            independence === 'sponsored_balanced'
          ? 0.5
          : independence === 'sponsored_promo'
            ? 0.1
            : 0;
  let C =
    depth === 'stars_only' || depth === 'platform_label'
      ? 0.25
      : depth === 'filler'
        ? 0
        : depth === 'low_effort'
          ? 0.5
          : depth === 'specific_short'
            ? 0.8
            : depth === 'detailed'
              ? 1.0
              : 1.2;
  if (
    (depth === 'specific_short' ||
      depth === 'detailed' ||
      depth === 'expert_depth') &&
    WEB_LONG_TERM_RE.test(comment)
  ) {
    C = Math.min(1.5, Number((C + 0.2).toFixed(2)));
  }

  // 4. Axis D: Reviewer credibility
  const D = reviewerType === 'expert' ? 1.3 : 1.0;

  // 5. Axis E: Context & routing
  const routesTo: 'product' | 'merchant' = shippingOnly
    ? 'merchant'
    : 'product';
  const E = shippingOnly ? 0 : 1.0;

  // 6. Axis F: Community signal
  const upvotes = toSafeNonNegativeVoteCount(safeOwnProp(review, 'upvotes'));
  const downvotes = toSafeNonNegativeVoteCount(
    safeOwnProp(review, 'downvotes')
  );
  const reports = toSafeNonNegativeVoteCount(
    safeOwnProp(review, 'report_count')
  );
  const netPos = Math.max(0, upvotes - downvotes);
  const netNeg = Math.max(0, downvotes - upvotes);
  const rawF = 1 + 0.45 * Math.log(1 + netPos) - 0.3 * netNeg - 0.35 * reports;
  const F = normalizeZero(
    Number(Math.max(0.1, Math.min(2.0, rawF)).toFixed(2))
  );

  const includeInRating = Boolean(safeOwnProp(review, 'include_in_rating'));
  let gate: 0 | 1 = 1;
  let gateReason: string | undefined;
  if (!includeInRating || A === 0 || B === 0 || C === 0 || E === 0) {
    gate = 0;
    if (E === 0) {
      gateReason = 'shipping_only_routed_to_merchant';
    } else if (A === 0) {
      gateReason = `authenticity:${authenticity}`;
    } else if (C === 0) {
      gateReason = 'depth:filler';
    } else if (B === 0) {
      gateReason = `independence:${independence}`;
    } else {
      gateReason = 'excluded_from_rating';
    }
  }

  const baseWeight =
    gate === 0 ? 0 : normalizeZero(Number((A * B * C * D * E).toFixed(4)));
  const weight =
    gate === 0
      ? 0
      : normalizeZero(
          Number(Math.max(0, Math.min(3.0, baseWeight * F)).toFixed(2))
        );

  let explanationKind: ReviewWeightExplanationKind;
  let explanationVi: string;
  if (shippingOnly) {
    explanationKind = 'shipping_only';
    explanationVi =
      'Trọng số 0.00x cho sản phẩm: chỉ nhận xét giao hàng/đóng gói (chuyển sang điểm người bán)';
  } else if (gate === 0) {
    if (depth === 'filler') {
      explanationKind = 'filler';
      explanationVi =
        'Trọng số 0.00x: bình luận cày xu / không mô tả trải nghiệm sản phẩm';
    } else if (authenticity === 'sabotage') {
      explanationKind = 'sabotage';
      explanationVi = 'Trọng số 0.00x: nghi vấn đối thủ dìm hàng thiếu căn cứ';
    } else if (authenticity === 'bombing') {
      explanationKind = 'bombing';
      explanationVi = 'Trọng số 0.00x: đánh giá bất thường / bom đơn';
    } else {
      explanationKind = 'seeding';
      explanationVi =
        'Trọng số 0.00x: nghi là đánh giá ảo hoặc văn mẫu trùng lặp';
    }
  } else if (depth === 'stars_only') {
    explanationKind = 'stars_only';
    explanationVi = `Trọng số ${weight.toFixed(2)}x: chỉ chấm sao, không có nội dung (C=0.25)`;
  } else if (depth === 'platform_label') {
    explanationKind = 'platform_label';
    explanationVi = `Trọng số ${weight.toFixed(2)}x: nhãn mặc định theo số sao của sàn (C=0.25)`;
  } else if (depth === 'low_effort') {
    explanationKind = 'low_effort';
    explanationVi = `Trọng số ${weight.toFixed(2)}x: nhận xét ngắn, ít chi tiết kỹ thuật (C=0.50)`;
  } else {
    explanationKind = 'formula';
    explanationVi = `A=${A} · B=${B} · C=${C} · D=${D} · E=${E} · F=${F} -> ${weight.toFixed(2)}x`;
  }

  return {
    authenticity,
    independence,
    depth,
    routesTo,
    sponsorshipBadgeVi,
    breakdown: {
      gate,
      ...(gateReason ? { gateReason } : {}),
      authenticity: A,
      independence: B,
      depth: C,
      reviewer: D,
      context: E,
      community: F,
      base_weight: baseWeight,
      weight,
      explanationKind,
      explanationVi,
    },
    wilsonScore: computeWilsonLowerBound(upvotes, downvotes),
  };
}

export type CombinedDualScoreBlendMode =
  | 'blended'
  | 'separate_low_confidence'
  | 'user_only'
  | 'expert_only'
  | 'insufficient_data';

export interface CombinedDualScoreResult {
  overall: number;
  isBlended: boolean;
  /** Which `blendFormulaNoteVi` case applies, so the UI can localize it. */
  blendMode: CombinedDualScoreBlendMode;
  blendFormulaNoteVi: string;
}

/**
 * Section 7 of `Docs/Platform/review-trust-model.html`:
 * "Điểm người dùng và điểm chuyên gia tách riêng, như JReviews.
 * Điểm tổng (40% chuyên gia, 60% người dùng) chỉ hiện khi có cả hai
 * và độ tin cậy của điểm người dùng từ mức trung bình trở lên (c >= 0.6)."
 */
export function computeCombinedDualScore(params: {
  userScore: number | null;
  expertScore: number | null;
  userConfidence: number;
  fallbackAverage?: number;
}): CombinedDualScoreResult {
  const safeParams = isPlainRecord(params) ? params : null;
  const userScore = safeOwnProp(safeParams, 'userScore');
  const expertScore = safeOwnProp(safeParams, 'expertScore');
  const userConfidence = safeOwnProp(safeParams, 'userConfidence');
  const fallbackAverage = safeOwnProp(safeParams, 'fallbackAverage');
  const safeUser =
    typeof userScore === 'number' &&
    Number.isFinite(userScore) &&
    userScore > 0 &&
    userScore <= 10
      ? normalizeZero(userScore)
      : null;
  const safeExpert =
    typeof expertScore === 'number' &&
    Number.isFinite(expertScore) &&
    expertScore > 0 &&
    expertScore <= 10
      ? normalizeZero(expertScore)
      : null;
  const safeConfidence =
    typeof userConfidence === 'number' && Number.isFinite(userConfidence)
      ? normalizeZero(Math.max(0, Math.min(1, userConfidence)))
      : 0;
  const safeFallback =
    typeof fallbackAverage === 'number' &&
    Number.isFinite(fallbackAverage) &&
    fallbackAverage > 0 &&
    fallbackAverage <= 10
      ? normalizeZero(fallbackAverage)
      : 0;

  if (safeUser !== null && safeExpert !== null && safeConfidence >= 0.6) {
    return {
      overall: normalizeZero(
        Number((safeUser * 0.6 + safeExpert * 0.4).toFixed(2))
      ),
      isBlended: true,
      blendMode: 'blended',
      blendFormulaNoteVi: '60% người dùng · 40% chuyên gia',
    };
  }

  if (safeUser !== null && safeExpert !== null && safeConfidence < 0.6) {
    return {
      overall: normalizeZero(Number(safeExpert.toFixed(2))),
      isBlended: false,
      blendMode: 'separate_low_confidence',
      blendFormulaNoteVi: 'Hiển thị riêng (gộp 60/40 khi đủ dữ liệu)',
    };
  }

  if (safeUser !== null) {
    return {
      overall: normalizeZero(Number(safeUser.toFixed(2))),
      isBlended: false,
      blendMode: 'user_only',
      blendFormulaNoteVi: '100% điểm người dùng',
    };
  }

  if (safeExpert !== null) {
    return {
      overall: normalizeZero(Number(safeExpert.toFixed(2))),
      isBlended: false,
      blendMode: 'expert_only',
      blendFormulaNoteVi: '100% điểm chuyên gia',
    };
  }

  return {
    overall: normalizeZero(Number(safeFallback.toFixed(2))),
    isBlended: false,
    blendMode: 'insufficient_data',
    blendFormulaNoteVi: 'Chưa đủ dữ liệu',
  };
}

export interface StarDistributionAnomalySummary {
  isAnomalous: boolean;
  fiveStarRatioPct: number;
  lowEffortOrSeedingRatioPct: number;
  warningLabelVi: string | null;
}

/**
 * Section 4 (#24) & Section 7 of `Docs/Platform/review-trust-model.html`:
 * Detects abnormal 5-star clustering at listing/product level (e.g. >= 90% 5-star reviews
 * with zero <=3 star reviews and >= 60% stars-only/low-effort/seeding reviews across >= 5 reviews).
 */
export function detectStarDistributionAnomaly(
  reviews: ReadonlyArray<
    Pick<ReviewItem, 'rating_star' | 'comment' | 'flag_category'>
  >
): StarDistributionAnomalySummary {
  let ratedCount = 0;
  let fiveStarCount = 0;
  let criticalStarCount = 0;
  let shallowOrFlaggedFiveStar = 0;

  forEachDenseArrayItem(reviews, (r) => {
    if (!isPlainRecord(r)) return;
    const rawStarVal = safeOwnProp(r, 'rating_star');
    if (typeof rawStarVal === 'boolean') return;
    const rawStar = parseFiniteNumericSpec(rawStarVal);
    if (!Number.isFinite(rawStar)) return;
    const star = Math.round(rawStar);
    if (star < 1 || star > 5) return;
    ratedCount += 1;
    const text = safeString(safeOwnProp(r, 'comment')).trim();
    if (star === 5) {
      fiveStarCount += 1;
      if (
        text.length < 25 ||
        REVIEW_PLATFORM_LABEL_RE.test(text) ||
        safeOwnProp(r, 'flag_category') !== 'authentic'
      ) {
        shallowOrFlaggedFiveStar += 1;
      }
    } else if (star <= 3) {
      criticalStarCount += 1;
    }
  });

  if (ratedCount < 5) {
    return {
      isAnomalous: false,
      fiveStarRatioPct: 0,
      lowEffortOrSeedingRatioPct: 0,
      warningLabelVi: null,
    };
  }

  const fiveStarRatioPct = normalizeZero(
    Math.round((fiveStarCount / ratedCount) * 100)
  );
  const lowEffortOrSeedingRatioPct =
    fiveStarCount > 0
      ? normalizeZero(
          Math.round((shallowOrFlaggedFiveStar / fiveStarCount) * 100)
        )
      : 0;

  const isAnomalous =
    fiveStarRatioPct >= 90 &&
    criticalStarCount === 0 &&
    lowEffortOrSeedingRatioPct >= 60;

  return {
    isAnomalous,
    fiveStarRatioPct,
    lowEffortOrSeedingRatioPct,
    warningLabelVi: isAnomalous
      ? `Cảnh báo phân bố sao bất thường: ${fiveStarRatioPct}% đánh giá là 5 sao tuyệt đối (${lowEffortOrSeedingRatioPct}% chỉ chấm sao hoặc thiếu chi tiết trải nghiệm)`
      : null,
  };
}

/**
 * Canonical JReviews review weight formula matching SQL `rate.compute_review_weight`:
 * - Ignored categories (coin_spam, seeding_fake, sabotage, bombing) or fake verdict -> 0.00
 * - Suspicious verdict base = 0.25, otherwise 1.00
 * - Net votes > 0: base + ln(1 + net) * 0.45
 * - Net votes < 0: base - |net| * 0.30
 * - Reports penalty: - reports * 0.35
 * - Clamped to [0.00, 3.00]
 */
export function computeJReviewsWeight(params: {
  upvotes: number;
  downvotes: number;
  reports: number;
  flagCategory: ReviewFlagCategory;
  verdict?: string | null;
  includeInRating?: boolean;
}): number {
  if (!isPlainRecord(params)) {
    return 0;
  }
  const upvotes = safeOwnProp(params, 'upvotes');
  const downvotes = safeOwnProp(params, 'downvotes');
  const reports = safeOwnProp(params, 'reports');
  const flagCategory = safeOwnProp(params, 'flagCategory');
  const rawVerdict = safeOwnProp(params, 'verdict');
  const verdict = rawVerdict === undefined ? 'authentic' : rawVerdict;
  const rawInclude = safeOwnProp(params, 'includeInRating');
  const includeInRating = rawInclude === undefined ? true : Boolean(rawInclude);

  if (
    !includeInRating ||
    flagCategory === 'low_value_coin_spam' ||
    flagCategory === 'seeding_fake' ||
    flagCategory === 'competitor_sabotage' ||
    flagCategory === 'review_bombing' ||
    verdict === 'fake'
  ) {
    return 0;
  }

  const safeUpvotes = toSafeNonNegativeVoteCount(upvotes);
  const safeDownvotes = toSafeNonNegativeVoteCount(downvotes);
  const safeReports = toSafeNonNegativeVoteCount(reports);
  const base = verdict === 'suspicious' ? 0.25 : 1.0;
  const net = safeUpvotes - safeDownvotes;
  let weight = base;

  if (net > 0) {
    weight = base + Math.log(1 + net) * 0.45;
  } else if (net < 0) {
    weight = base - Math.abs(net) * 0.3;
  }

  weight -= safeReports * 0.35;
  return normalizeZero(
    Math.round(Math.max(0, Math.min(3.0, weight)) * 100) / 100
  );
}

/**
 * Sanitizes stored marketplace/community review photo URLs for public rendering:
 * HTTPS only, parsed with `URL`, no embedded credentials or non-standard ports,
 * host in `REVIEW_IMAGE_HOST_ALLOWLIST` (others are dropped), deduplicated by normalized href, capped at `REVIEW_IMAGES_MAX` (6).
 */
export function sanitizeReviewImages(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  forEachDenseArrayItem(raw, (entry) => {
    if (scanned >= 100 || out.length >= REVIEW_IMAGES_MAX) {
      return false;
    }
    scanned += 1;
    if (typeof entry !== 'string' || HAS_LONE_SURROGATE_RE.test(entry)) {
      return;
    }
    const trimmed = entry.trim();
    if (
      !trimmed ||
      trimmed.length > 2048 ||
      HAS_WHITESPACE_OR_CONTROL_RE.test(trimmed) ||
      trimmed.slice(0, 8).toLowerCase() !== 'https://'
    ) {
      return;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') return;
      if (parsed.username !== '' || parsed.password !== '') return;
      if (parsed.port !== '' && parsed.port !== '443') return;
      const host = parsed.hostname.toLowerCase();
      if (
        !host ||
        host.startsWith('.') ||
        host.endsWith('.') ||
        host.includes('..')
      ) {
        return;
      }
      if (!isAllowedReviewImageHost(host)) return;
      if (seen.has(parsed.href)) return;
      seen.add(parsed.href);
      appendItem(out, parsed.href);
    } catch {
      // Drop unparseable URLs
    }
  });
  return out;
}
