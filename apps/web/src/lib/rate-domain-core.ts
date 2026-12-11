/**
 * Client-safe pure domain code shared by rate-api.ts (server) and client
 * components: scoring, routing, image resolution and URL parsing. It must
 * not import rate-api or any Supabase client, so client bundles stay free of
 * them (DOS/Rate#756).
 */
import type { MasterProduct } from '@repo/shared-data';
import type { ReviewValueTier } from '@repo/shared-data/rules';
import {
  REVIEW_PLATFORM_LABEL_RE,
  REVIEW_PRODUCT_ASPECT_RE,
  reviewDepth,
  type ReviewDepth,
} from '@repo/shared-data/rules';
import { listingCurrencyForCategory } from './listing-price-currency';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const MAX_SAFE_REVIEW_COUNT = Math.floor(Number.MAX_SAFE_INTEGER / 4);
const MAX_TRUST_REVIEW_POINTS = 256;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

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

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (UNSAFE_KEYS.has(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_RE, '')
    : value;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

function safeMapGet(map: unknown, key: string): unknown {
  if (!map || typeof map !== 'object' || !key) return undefined;
  try {
    const getFn = (map as ReadonlyMap<string, unknown>).get;
    if (typeof getFn !== 'function') return undefined;
    return getFn.call(map, key);
  } catch {
    return undefined;
  }
}

/** A finite number from a number or a numeric string, else NaN. */
export function parseFiniteNumericSpec(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return NaN;
    const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return NaN;
    }
    const num = Number(cleaned.replace(',', '.'));
    return Number.isFinite(num) ? normalizeZero(num) : NaN;
  }
  return NaN;
}

export function normalizeCompareFiveStarRating(
  raw: number | string | null | undefined
): number {
  const num = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return 0;
  }
  const scaled = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (scaled <= 0 || scaled > 5) return 0;
  return normalizeZero(Number(scaled.toFixed(2)));
}

/**
 * The stored Bayesian rating (`rating_score`, DOS/Rate#1545), out of 5 and
 * unrounded: it is stored at 3 decimals so a page rounds once, to 1. Zero
 * when there is none.
 */
export function resolveStoredRatingScore(
  p: Partial<Pick<MasterProduct, 'rating_score'>> | null | undefined
): number {
  if (!isPlainRecord(p)) return 0;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'rating_score'));
  return Number.isFinite(num) && num > 0 && num <= 5 ? normalizeZero(num) : 0;
}

/**
 * The one rating every page shows (design #1531 D3): the stored Bayesian
 * `rating_score`. A product without one falls back to the weighted user
 * rating, then the marketplace average, as before the column existed.
 */
export function resolveCompareEffectiveUserRating(
  p: Pick<MasterProduct, 'user_rating_weighted' | 'average_rating'> &
    Partial<
      Pick<
        MasterProduct,
        'rating_score' | 'total_reviews' | 'authentic_review_count'
      >
    >
): number {
  if (!isPlainRecord(p)) return 0;
  const stored = resolveStoredRatingScore(p);
  if (stored > 0) return stored;
  const weighted = normalizeCompareFiveStarRating(
    safeOwnProp(p, 'user_rating_weighted') as number | string | null | undefined
  );
  if (weighted > 0) return weighted;
  return resolveMarketplaceAverageRating5(p);
}

/**
 * The marketplace star average, out of 5, only when reviews stand behind it.
 * A listing can carry a star with a rating count of 0; the roll-up then
 * stores `average_rating` 5.00 with `total_reviews` 0 and a page would show a
 * star with no review under it (DOS/Rate#2872). A row that does not carry a
 * positive `total_reviews` has no proven review, so it has no star: every
 * surface passes the count along with the average.
 */
export function resolveMarketplaceAverageRating5(
  p: Pick<MasterProduct, 'average_rating'> &
    Partial<Pick<MasterProduct, 'total_reviews' | 'authentic_review_count'>>
): number {
  if (!isPlainRecord(p)) return 0;
  const count = parseFiniteNumericSpec(safeOwnProp(p, 'total_reviews'));
  if (!Number.isFinite(count) || count <= 0) return 0;
  // A row whose every review was filtered out (authentic count stored as 0)
  // keeps only the marketplace's own unfiltered average, which is not a Rate
  // rating: no star (DOS/Rate#3518). A row without the count is unchanged.
  const authentic = parseFiniteNumericSpec(
    safeOwnProp(p, 'authentic_review_count')
  );
  if (Number.isFinite(authentic) && authentic <= 0) return 0;
  return normalizeCompareFiveStarRating(
    safeOwnProp(p, 'average_rating') as number | string | null | undefined
  );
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

export const REVIEW_IMAGES_MAX = 6;

export const PLACE_PHOTO_STORAGE_BUCKET = 'place-photos';

export interface PlacePhotoItem {
  readonly id: string;
  readonly place_id: string;
  readonly uploader_display_name: string;
  readonly source: 'review' | 'owner';
  readonly review_id: string | null;
  readonly url: string;
  readonly thumb_url: string;
  readonly width: number;
  readonly height: number;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly is_primary: boolean;
  readonly created_at: string;
  readonly is_own?: boolean;
  readonly moderation_reason?: string | null;
}

export interface PlacePhotosSummary {
  readonly ownPhotoCount: number;
  readonly photos: readonly PlacePhotoItem[];
}

const SAFE_PLACE_PHOTO_STORAGE_PATH_RE =
  /^[a-z0-9_-]{1,128}(?:\/[a-z0-9._-]{1,128})+$/i;

/**
 * Hosts allowed to serve review and place photos (#1964, #3576). A host matches
 * when it equals an entry or is a subdomain of it. Includes Shopee/Tiki CDN
 * hosts plus the Rate shared Supabase storage hosts (prod & beta).
 */
export const REVIEW_IMAGE_HOST_ALLOWLIST: readonly string[] = [
  'susercontent.com',
  'cf.shopee.vn',
  'tikicdn.com',
  'gulptwduchsjcsbndmua.supabase.co',
  'oyajkbadsykigtfrpdpg.supabase.co',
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
    if (host === allowed || host.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Builds the canonical public Supabase Storage URL for a `place-photos` object
 * path (`<place_id>/<photo_id>.webp` or `<place_id>/<photo_id>_thumb.webp`).
 * Returns `null` if the path or storage host is invalid or not allowlisted.
 */
export function buildPlacePhotoPublicUrl(
  storagePath: string,
  supabaseBaseUrl?: string
): string | null {
  if (
    typeof storagePath !== 'string' ||
    !storagePath ||
    storagePath.length > 512 ||
    HAS_LONE_SURROGATE_RE.test(storagePath) ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(storagePath) ||
    storagePath.includes('..') ||
    !SAFE_PLACE_PHOTO_STORAGE_PATH_RE.test(storagePath)
  ) {
    return null;
  }

  const rawBase =
    (typeof supabaseBaseUrl === 'string' && supabaseBaseUrl.trim()) ||
    (typeof process !== 'undefined' &&
      (process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
        process.env.SUPABASE_URL?.trim())) ||
    '';

  if (!rawBase || rawBase.length > 512 || HAS_LONE_SURROGATE_RE.test(rawBase)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  const isProd =
    typeof process !== 'undefined' && process.env.NODE_ENV === 'production';
  const isLocalOrTestHost =
    !isProd &&
    (hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.supabase.test'));

  if (
    parsed.protocol !== 'https:' &&
    !(isLocalOrTestHost && parsed.protocol === 'http:')
  ) {
    return null;
  }

  if (!isAllowedReviewImageHost(hostname) && !isLocalOrTestHost) {
    return null;
  }

  return `${parsed.origin}/storage/v1/object/public/${PLACE_PHOTO_STORAGE_BUCKET}/${storagePath}`;
}

export interface ReviewItem {
  id: string;
  author_name: string;
  rating_star: number;
  rating_exact?: number | null;
  comment: string;
  variation: string | null;
  created_at: string;
  edited_at?: string | null;
  seller_reply?: string | null;
  seller_reply_at?: string | null;
  origin?: 'crawl' | 'community' | null;
  reviewer_type: 'user' | 'expert';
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
  const rawVerdictText = isPlainRecord(reviewText)
    ? safeOwnProp(reviewText, 'verdict')
    : undefined;
  const safeVerdictText =
    typeof rawVerdictText === 'string'
      ? sanitizeLoneSurrogates(rawVerdictText)
      : undefined;
  let safePoints: unknown[] | undefined;
  if (isPlainRecord(reviewText)) {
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
            setOwnProperty(cleanPt, 'body', sanitizeLoneSurrogates(bodyVal));
          }
          if (typeof textVal === 'string') {
            setOwnProperty(cleanPt, 'text', sanitizeLoneSurrogates(textVal));
          }
          if (typeof kindVal === 'string') {
            setOwnProperty(cleanPt, 'kind', sanitizeLoneSurrogates(kindVal));
          }
          if (typeof methodVal === 'string') {
            setOwnProperty(
              cleanPt,
              'method',
              sanitizeLoneSurrogates(methodVal)
            );
          }
          if (typeof criterionKeyVal === 'string' || criterionKeyVal === null) {
            setOwnProperty(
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

export type BayesianConfidenceTier =
  'high' | 'medium' | 'low' | 'insufficient_data';

export interface BayesianRatingSummary {
  bayesianRating: number;
  rawWeightedMean: number;
  effectiveWeightSum: number;
  confidenceRatio: number;
  confidenceTier: BayesianConfidenceTier;
  tierLabelVi: string;
}

export const BAYESIAN_PRIOR_K = 3;

export const BAYESIAN_PRIOR_MEAN = 4.2;

/**
 * Review Trust Model P1 (Docs/Platform/review-trust-model.html):
 * S_bayesian = (k * mu + sum(w_i * r_i)) / (k + sum(w_i)), c = sum(w_i) / (sum(w_i) + k)
 * Prior k = 3, mu = 4.2.
 */
export function computeBayesianRatingSummary(
  reviews: ReadonlyArray<{
    rating_star: number;
    helpfulness_weight: number;
    include_in_rating: boolean;
  }>,
  fallbackWeightedRating = 0
): BayesianRatingSummary {
  let effectiveWeightSum = 0;
  let weightedStarSum = 0;

  forEachDenseArrayItem(reviews, (r) => {
    if (!isPlainRecord(r) || !safeOwnProp(r, 'include_in_rating')) {
      return;
    }
    const rawWeightVal = safeOwnProp(r, 'helpfulness_weight');
    const rawW = typeof rawWeightVal === 'number' ? rawWeightVal : Number.NaN;
    const rawStarVal = safeOwnProp(r, 'rating_star');
    const star = typeof rawStarVal === 'number' ? rawStarVal : Number.NaN;
    if (
      Number.isFinite(rawW) &&
      rawW > 0 &&
      Number.isFinite(star) &&
      star >= 1 &&
      star <= 5
    ) {
      const w = Math.min(3.0, rawW);
      effectiveWeightSum += w;
      weightedStarSum += w * star;
    }
  });

  effectiveWeightSum = normalizeZero(
    Math.round(effectiveWeightSum * 100) / 100
  );

  if (effectiveWeightSum <= 0) {
    const safeFallback =
      typeof fallbackWeightedRating === 'number' &&
      Number.isFinite(fallbackWeightedRating) &&
      fallbackWeightedRating > 0 &&
      fallbackWeightedRating <= 5
        ? normalizeZero(Math.round(fallbackWeightedRating * 100) / 100)
        : 0;
    return {
      bayesianRating: safeFallback,
      rawWeightedMean: safeFallback,
      effectiveWeightSum: 0,
      confidenceRatio: 0,
      confidenceTier: 'insufficient_data',
      tierLabelVi: 'Chưa đủ mẫu kiểm chứng',
    };
  }

  const rawWeightedMean = normalizeZero(
    Math.round((weightedStarSum / effectiveWeightSum) * 100) / 100
  );
  const bayesianRating = normalizeZero(
    Math.round(
      ((BAYESIAN_PRIOR_K * BAYESIAN_PRIOR_MEAN + weightedStarSum) /
        (BAYESIAN_PRIOR_K + effectiveWeightSum)) *
        100
    ) / 100
  );
  const confidenceRatio = normalizeZero(
    Math.round(
      (effectiveWeightSum / (effectiveWeightSum + BAYESIAN_PRIOR_K)) * 100
    ) / 100
  );

  let confidenceTier: BayesianConfidenceTier = 'insufficient_data';
  let tierLabelVi = 'Ít mẫu kiểm chứng, điểm đã được điều chỉnh';
  if (effectiveWeightSum >= 12) {
    confidenceTier = 'high';
    tierLabelVi = 'Độ tin cậy cao';
  } else if (effectiveWeightSum >= 4) {
    confidenceTier = 'medium';
    tierLabelVi = 'Độ tin cậy trung bình';
  } else if (effectiveWeightSum >= 1.5) {
    confidenceTier = 'low';
    tierLabelVi = 'Độ tin cậy thấp';
  }

  return {
    bayesianRating,
    rawWeightedMean,
    effectiveWeightSum,
    confidenceRatio,
    confidenceTier,
    tierLabelVi,
  };
}

export const MAX_VALID_VND_PRICE = 1_000_000_000;

export interface MerchantRiskBreakdown {
  total_reviews: number;
  authentic_count: number;
  coin_spam_count: number;
  seeding_fake_count: number;
  sabotage_or_bombing_count: number;
  suspicious_ratio_pct: number;
}

export interface MerchantSummary {
  id: string;
  platform: string;
  platform_shop_id: string;
  name: string;
  slug: string | null;
  url: string | null;
  is_official: boolean;
  rating_star: number | null;
  follower_count: number;
  location: string | null;
  dosafe_risk_score: number;
  /**
   * False when no DOSafe score is known: no metadata score and the column's default 0
   * (#1099). Internal: public payloads turn it into a null `dosafe_risk_score`
   * (`withPublicReviewRisk`, DOS/Rate#1465).
   */
  dosafe_risk_known?: boolean;
  review_risk_score: number;
  /**
   * Combined risk and trust from the signals that are known: the DOSafe score
   * and the analysed reviews. Null when neither is known: a store with no data
   * is not "high trust 100/100" (DOS/Rate#1484).
   */
  risk_score: number | null;
  trust_score: number | null;
  product_count: number;
  min_price: number | null;
  max_price: number | null;
  review_risk_breakdown: MerchantRiskBreakdown;
  updated_at: string | null;
}

export interface RawMerchantSafeRow {
  id: string;
  platform: string;
  platform_shop_id: string;
  name: string;
  slug?: string | null;
  url?: string | null;
  is_official?: boolean | null;
  rating_star?: number | string | null;
  follower_count?: number | string | null;
  location?: string | null;
  risk_score?: number | string | null;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: MerchantRiskBreakdown | null;
  metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export function getCategoryRouteHref(slug: string): string {
  const safeSlug = truncateUtf16Safe(
    safeString(slug).replace(CONTROL_CHARS_RE, '').trim().toLowerCase(),
    128
  );
  if (!safeSlug) {
    return '/smartphones';
  }
  if (isCanonicalCategorySlug(safeSlug)) {
    return `/${safeSlug}`;
  }
  return `/smartphones?category=${encodeURIComponent(safeSlug)}`;
}

export const KNOWN_LOCAL_DEVICE_IMAGES = new Set<string>([
  'apple-airpods-pro-2-usb-c',
  'apple-airpods-pro-3-usb-c',
  'apple-ipad-pro-m4-11-inch-256gb',
  'apple-ipad-pro-m5-11-inch-256gb',
  'apple-iphone-15-128gb',
  'apple-iphone-16-128gb',
  'apple-iphone-16-plus-256gb',
  'apple-iphone-16-pro-256gb',
  'apple-iphone-16-pro-max-256gb',
  'apple-iphone-18-pro-256gb',
  'apple-iphone-18-pro-max-256gb',
  'apple-macbook-air-m3-13-inch-256gb',
  'apple-macbook-air-m4-13-inch-256gb',
  'apple-macbook-pro-m4-pro-14-inch-512gb',
  'apple-watch-series-10-42mm-gps-64gb',
  'apple-watch-series-11-46mm-gps-64gb',
  'apple-watch-ultra-2-64gb',
  'apple-watch-ultra-3-49mm-64gb',
  'asus-zenbook-s-14-1tb',
  'garmin-forerunner-265-8gb',
  'lenovo-thinkpad-x1-carbon-gen-12-512gb',
  'oppo-find-x8-256gb',
  'oppo-find-x9-pro-512gb',
  'samsung-galaxy-a55-256gb',
  'samsung-galaxy-buds3-pro',
  'samsung-galaxy-s24-ultra-256gb',
  'samsung-galaxy-s26-ultra-256gb',
  'samsung-galaxy-tab-s10-ultra-5g-256gb',
  'samsung-galaxy-watch-ultra-32gb',
  'sony-wf-1000xm5',
  'sony-wf-1000xm6',
  'xiaomi-14-ultra-512gb',
  'xiaomi-17-pro-max-512gb',
  'xiaomi-18-pro-max-512gb',
  'xiaomi-pad-6s-pro-256gb',
  'xiaomi-pad-7-pro-256gb',
]);

const SITE_RELATIVE_IMAGE_PATH_RE = /^\/(?!\/)\S+$/;
const ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE =
  /^(?:https?:)?\/\/[^\s/?#]+(?:[/?#]\S*)?$/i;

/**
 * Whether a stored image entry can be used as an `src`: an absolute
 * http(s) URL, a protocol-relative URL or a site path. Crawled rows can hold
 * other strings, such as "[object Object]" from a stringified image object
 * (DOS/Rate#810).
 */
export function isImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(trimmed)
  ) {
    return false;
  }
  if (SITE_RELATIVE_IMAGE_PATH_RE.test(trimmed)) {
    return !trimmed.includes('..') && !trimmed.includes('\\');
  }
  if (!ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(
      trimmed.startsWith('//') ? `https:${trimmed}` : trimmed
    );
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return false;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The usable images of a stored `images` list, trimmed, in order. */
export function usableImageUrls(
  images: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      appendItem(out, item.trim());
    }
  });
  return out;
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

/** The first usable image of a stored `images` list, or null. */
export function firstImageUrl(
  images: readonly unknown[] | null | undefined
): string | null {
  let found: string | null = null;
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      found = item.trim();
      return false;
    }
  });
  return found;
}

/** A product's thumbnail if usable, else its first usable stored image. */
export function productImageUrl(product: {
  readonly thumbnail?: string | null;
  readonly images?: readonly unknown[] | null;
}): string | null {
  if (!isPlainRecord(product)) {
    return null;
  }
  const thumbnail = safeOwnProp(product, 'thumbnail');
  if (isImageUrl(thumbnail)) {
    return thumbnail.trim();
  }
  return firstImageUrl(
    safeOwnProp(product, 'images') as readonly unknown[] | null | undefined
  );
}

const FPTSHOP_THUMBOR_PATH_RE =
  /^\/unsafe\/(?:-?\d*x-?\d*\/)?(?:filters:[^/]*\/)?(.+)$/;
const FPTSHOP_THUMBOR_OPTION_RE =
  /^(?:(?:adaptive-|full-)?fit-in|smart|trim(?::[^/]*)?|meta|left|right|center|top|middle|bottom|-?\d*x-?\d*|\d+x\d+:\d+x\d+|filters:[^/]*)(?:\/|$)/;
const CELLPHONES_MEDIA_PATH_RE = /^\/(?:\d+x\d*\/|x\/)?(media\/(?!\/).+)$/;
const THUMBOR_FILTERS_SEGMENT_RE = /\/filters:([^/]*)\//;
const THUMBOR_SAFE_FILTER_RE = /^(?:format|quality)\(/i;

/**
 * A store CDN image at about the width it is shown (DOS/Rate#1328). The two
 * CDNs Rate hotlinks resize by URL: FPT Shop's thumbor (`/unsafe/{w}x0/`,
 * WebP via a filter) and CellphoneS (`/{w}x/`). Their originals are
 * 600-800 px PNGs of up to 700 KB, shown in 52 px thumbnails. Any other URL is
 * returned unchanged. `width` is in image pixels (allow for the device pixel
 * ratio), rounded and kept within 32-1024.
 */
export function sizedStoreImageUrl(
  url: string | null | undefined,
  width: number
): string | null {
  if (typeof url !== 'string') return null;
  if (!url) return '';
  const cleanUrl = sanitizeLoneSurrogates(url);
  if (!cleanUrl) return '';
  const safeWidth =
    typeof width === 'number' && Number.isFinite(width) ? width : 0;
  const w = Math.min(1024, Math.max(32, Math.round(safeWidth)));
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return cleanUrl;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.port !== '' && parsed.port !== '443')
  ) {
    return cleanUrl;
  }
  if (parsed.hostname === 'cdn2.fptshop.com.vn') {
    // Only the plain form `/unsafe/[WxH/][filters:.../]image` is rewritten.
    // Other Thumbor options (fit-in, smart, trim, crop, align, meta) would be
    // read as part of the image path, so those URLs are left as they are.
    const m = FPTSHOP_THUMBOR_PATH_RE.exec(parsed.pathname);
    if (!m?.[1]) return cleanUrl;
    if (FPTSHOP_THUMBOR_OPTION_RE.test(m[1])) {
      return cleanUrl;
    }
    parsed.pathname = `/unsafe/${w}x0/filters:format(webp)/${m[1]}`;
    return parsed.toString();
  }
  if (parsed.hostname === 'cdn2.cellphones.com.vn') {
    // `/x/media/catalog/product/<f>` is the full-size path the CDN serves since it moved the files
    // (DOS/Rate#3163); `/x/media//<f>` (the og:image spelling) is dead and is never sized.
    const m = CELLPHONES_MEDIA_PATH_RE.exec(parsed.pathname);
    if (!m) return cleanUrl;
    parsed.pathname = `/${w}x/${m[1]}`;
    return parsed.toString();
  }
  return cleanUrl;
}

/**
 * The widths a store CDN image's `srcSet` names, as the device renditions.
 * CellphoneS never enlarges: a 600 px original asked for at 800 comes back at
 * 600, which an `800w` entry would draw at 3/4 of its size, so its list stops
 * at 600, the size of its usual originals. FPT Shop's thumbor enlarges.
 */
const STORE_IMAGE_SRCSET_WIDTHS = [200, 400, 600, 800] as const;
const CELLPHONES_SRCSET_WIDTHS = [200, 400, 600] as const;

/**
 * A `srcSet` of a store CDN image at the widths a product hero takes, resized
 * by the CDN itself as `sizedStoreImageUrl` does. React's preload hint for the
 * hero, which a prefetch of the page applies too, then fetches one of these
 * rather than the 600-800 px original (DOS/Rate#1417). Null for a URL the CDN
 * cannot resize.
 */
export function storeImageSrcSet(
  url: string | null | undefined
): string | null {
  if (typeof url !== 'string' || !url || HAS_LONE_SURROGATE_RE.test(url)) {
    return null;
  }
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      (parsed.port !== '' && parsed.port !== '443')
    ) {
      return null;
    }
    host = parsed.hostname;
    path = parsed.pathname;
  } catch {
    return null;
  }
  // A thumbor filter other than format or quality (rotate, crop, fill...)
  // changes the picture, and the resize drops it: keep such a URL whole.
  const filters = THUMBOR_FILTERS_SEGMENT_RE.exec(path)?.[1];
  if (filters) {
    const filterParts = filters.split(':');
    for (let i = 0; i < filterParts.length; i += 1) {
      if (!THUMBOR_SAFE_FILTER_RE.test(filterParts[i]!)) {
        return null;
      }
    }
  }
  const widths =
    host === 'cdn2.cellphones.com.vn'
      ? CELLPHONES_SRCSET_WIDTHS
      : STORE_IMAGE_SRCSET_WIDTHS;
  const entries: string[] = [];
  let changed = false;
  for (let i = 0; i < widths.length; i += 1) {
    const w = widths[i]!;
    const sizedUrl: string = sizedStoreImageUrl(url, w) ?? url;
    if (sizedUrl !== url) changed = true;
    appendItem(entries, `${sizedUrl} ${w}w`);
  }
  // A URL the CDN cannot resize comes back unchanged at every width; one
  // already at one of these widths ("/200x/") changes at the others.
  if (!changed) return null;
  return entries.join(', ');
}

export function resolveProductImageUrl(
  slugOrProduct?:
    | string
    | {
        slug?: string | null;
        thumbnail?: string | null;
        images?: string[] | null;
        [key: string]: unknown;
      }
    | null,
  fallbackUrl?: string | null
): string | null {
  const safeFallback = isImageUrl(fallbackUrl) ? fallbackUrl.trim() : null;
  if (isPlainRecord(slugOrProduct)) {
    const slug = safeString(safeOwnProp(slugOrProduct, 'slug'))
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (slug && KNOWN_LOCAL_DEVICE_IMAGES.has(slug)) {
      return `/img/devices/${slug}.jpg`;
    }
    // Stored thumbnails and listing images can be junk such as
    // "[object Object]" (DOS/Rate#810).
    const thumb = safeOwnProp(slugOrProduct, 'thumbnail');
    if (isImageUrl(thumb)) return thumb.trim();
    return (
      firstImageUrl(
        safeOwnProp(slugOrProduct, 'images') as
          readonly unknown[] | null | undefined
      ) || safeFallback
    );
  }
  const cleanStringSlug = safeString(slugOrProduct)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  if (cleanStringSlug && KNOWN_LOCAL_DEVICE_IMAGES.has(cleanStringSlug)) {
    return `/img/devices/${cleanStringSlug}.jpg`;
  }
  return safeFallback;
}

export type CanonicalCategorySlug =
  | 'smartphones'
  | 'tablets'
  | 'laptops'
  | 'smartwatches'
  | 'earbuds'
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers'
  | 'bank-savings'
  | 'internet-telecom'
  | 'supplements'
  | 'cosmetics'
  | 'mother-baby'
  | 'restaurants'
  | 'cafes'
  | 'hotels'
  | 'homestays'
  | 'dental-clinics'
  | 'gyms-fitness'
  | 'spas-aesthetics'
  | 'english-centers'
  | 'credit-cards'
  | 'monitors'
  | 'cameras'
  | 'vps-hosting'
  | 'real-estate-projects'
  | 'real-estate-developers'
  | 'real-estate-contractors'
  | 'property-management'
  | 'chains'
  | 'banks'
  | 'bank-branches'
  | 'hosting-providers'
  | 'telecom-providers'
  | 'hospitals-clinics'
  | 'schools';

export const CORE_TECH_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
] as const;

export const WAVE_E1_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
] as const;

export const WAVE_E2_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-savings', 'internet-telecom'] as const;

export const WAVE_E3_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'supplements',
  'cosmetics',
  'mother-baby',
] as const;

export const WAVE_E4_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
] as const;

/** Wave E5 local place categories (DOS/Rate#1937, #1968). */
export const WAVE_E5_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
] as const;

/** Wave E5 Phase 2 service categories (DOS/Rate#1968). */
export const WAVE_E5_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['credit-cards'] as const;

/** Wave E6 hardware product categories (DOS/Rate#1976). */
export const WAVE_E6_PRODUCT_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['monitors', 'cameras'] as const;

/** Wave E6 service categories (DOS/Rate#1976). */
export const WAVE_E6_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['vps-hosting'] as const;

/** Real Estate place categories (`entity_type = 'place'`, DOS/Rate#2082). */
export const REAL_ESTATE_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['real-estate-projects'] as const;

/** Real Estate organization categories (`entity_type = 'organization'`, DOS/Rate#2082). */
export const REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  [
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
  ] as const;

/** Multi-branch chain brand organization category (`entity_type = 'organization'`, DOS/Rate#2104). */
export const CHAIN_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['chains'] as const;

/** Financial institution organization category (`entity_type = 'organization'`, DOS/Rate#2157). */
export const BANK_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['banks'] as const;

/** Bank branch & transaction office Place category (`entity_type = 'place'`, DOS/Rate#2276). */
export const BANK_BRANCH_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-branches'] as const;

/** Hospitals & Clinics Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hospitals-clinics'] as const;

/** Schools Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const SCHOOL_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'schools',
] as const;

/** Hosting & Cloud provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hosting-providers'] as const;

/** Telecom & ISP provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['telecom-providers'] as const;

export const ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
] as const;

export const REAL_ESTATE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
] as const;

export const ALL_CANONICAL_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...CORE_TECH_CATEGORY_SLUGS,
  ...WAVE_E1_CATEGORY_SLUGS,
  ...WAVE_E2_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E3_CATEGORY_SLUGS,
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  ...WAVE_E6_SERVICE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
] as const;

const CANONICAL_CATEGORY_SLUG_SET = new Set<string>(
  ALL_CANONICAL_CATEGORY_SLUGS
);
const CORE_TECH_CATEGORY_SLUG_SET = new Set<string>(CORE_TECH_CATEGORY_SLUGS);
const WAVE_E1_CATEGORY_SLUG_SET = new Set<string>(WAVE_E1_CATEGORY_SLUGS);
const WAVE_E2_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E2_SERVICE_CATEGORY_SLUGS
);
const WAVE_E3_CATEGORY_SLUG_SET = new Set<string>(WAVE_E3_CATEGORY_SLUGS);
const WAVE_E4_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E4_PLACE_CATEGORY_SLUGS
);
const WAVE_E5_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_PLACE_CATEGORY_SLUGS
);
const WAVE_E5_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_SERVICE_CATEGORY_SLUGS
);
const WAVE_E6_PRODUCT_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_PRODUCT_CATEGORY_SLUGS
);
const WAVE_E6_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_SERVICE_CATEGORY_SLUGS
);
const REAL_ESTATE_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_PLACE_CATEGORY_SLUGS
);
const BANK_BRANCH_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  BANK_BRANCH_PLACE_CATEGORY_SLUGS
);
const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS
);
const SCHOOL_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  SCHOOL_PLACE_CATEGORY_SLUGS
);
const ORGANIZATION_CATEGORY_SLUG_SET = new Set<string>(
  ORGANIZATION_CATEGORY_SLUGS
);
const REAL_ESTATE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_CATEGORY_SLUGS
);

export function isCanonicalCategorySlug(
  value: unknown
): value is CanonicalCategorySlug {
  return typeof value === 'string' && CANONICAL_CATEGORY_SLUG_SET.has(value);
}

export function isCoreTechCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && CORE_TECH_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE1CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E1_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE2ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E2_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE3CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E3_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE4PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E4_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE6ProductCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_PRODUCT_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE6ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

/** Wave E2, Wave E5, and Wave E6 services: masters with `entity_type = 'service'`. */
export function isServiceCategorySlug(value: unknown): boolean {
  return (
    isWaveE2ServiceCategorySlug(value) ||
    isWaveE5ServiceCategorySlug(value) ||
    isWaveE6ServiceCategorySlug(value)
  );
}

/** Wave E4, Wave E5, Real Estate project, and bank branch places: masters with `entity_type = 'place'`. */
export function isPlaceCategorySlug(value: unknown): boolean {
  return (
    isWaveE4PlaceCategorySlug(value) ||
    isWaveE5PlaceCategorySlug(value) ||
    isRealEstatePlaceCategorySlug(value) ||
    isBankBranchPlaceCategorySlug(value) ||
    isHospitalClinicPlaceCategorySlug(value) ||
    isSchoolPlaceCategorySlug(value)
  );
}

export function isBankBranchPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && BANK_BRANCH_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isHospitalClinicPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isSchoolPlaceCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && SCHOOL_PLACE_CATEGORY_SLUG_SET.has(value);
}

export function isRealEstatePlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && REAL_ESTATE_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

/** Organizations (`entity_type = 'organization'`, DOS/Rate#2082). */
export function isOrganizationCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && ORGANIZATION_CATEGORY_SLUG_SET.has(value);
}

/**
 * Non-retail `place` and `organization` entities/categories do not carry
 * retail e-commerce offers, price history, or deal radar pricing.
 */
export function isNonRetailCategoryOrEntity(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  return (
    entityType === 'place' ||
    entityType === 'organization' ||
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug)
  );
}

export function isRealEstateCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && REAL_ESTATE_CATEGORY_SLUG_SET.has(value);
}

/**
 * Keep the 5 core tech categories, any populated Wave E1/E2 category, or the
 * explicitly opened category visible while hiding unseeded Wave E1/E2 tabs/cards.
 */
export function isCategoryVisibleInDirectory(
  slug: string,
  productCount: number,
  activeSlug?: string | null
): boolean {
  if (
    typeof productCount === 'number' &&
    Number.isFinite(productCount) &&
    productCount > 0
  ) {
    return true;
  }
  if (
    typeof slug === 'string' &&
    typeof activeSlug === 'string' &&
    activeSlug.length > 0 &&
    slug === activeSlug
  ) {
    return true;
  }
  return isCoreTechCategorySlug(slug);
}

export function resolveListingPriceCurrency(options: {
  currency?: string | null;
  categorySlug?: string | null;
  metadata?: unknown;
  master?: {
    slug?: string | null;
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: unknown;
    specifications?: unknown;
  } | null;
  offers?: ReadonlyArray<
    { currency?: string | null } | null | undefined
  > | null;
}): 'VND' | 'PCT' {
  if (!isPlainRecord(options)) {
    return listingCurrencyForCategory(null);
  }
  const ownCurrency = safeString(safeOwnProp(options, 'currency')).trim();
  if (ownCurrency) {
    return ownCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  let offerCurrency: 'VND' | 'PCT' | null = null;
  forEachDenseArrayItem(safeOwnProp(options, 'offers'), (offer) => {
    if (!isPlainRecord(offer)) return;
    const cur = safeString(safeOwnProp(offer, 'currency')).trim();
    if (cur) {
      offerCurrency = cur.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
      return false;
    }
  });
  if (offerCurrency) {
    return offerCurrency;
  }
  const rawOwnMeta = safeOwnProp(options, 'metadata');
  const ownMeta = isPlainRecord(rawOwnMeta) ? rawOwnMeta : null;
  const rawMaster = safeOwnProp(options, 'master');
  const safeMaster = isPlainRecord(rawMaster) ? rawMaster : null;
  const rawMasterMeta = safeOwnProp(safeMaster, 'metadata');
  const masterMeta = isPlainRecord(rawMasterMeta) ? rawMasterMeta : null;
  const ownMetaCurrency = safeOwnProp(ownMeta, 'currency');
  const masterMetaCurrency = safeOwnProp(masterMeta, 'currency');
  const metaCurrency = ownMetaCurrency ?? masterMetaCurrency;
  const cleanMetaCurrency = safeString(metaCurrency).trim();
  if (cleanMetaCurrency) {
    return cleanMetaCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  const rawCategorySlug = safeOwnProp(options, 'categorySlug');
  const cleanCategorySlug = safeString(rawCategorySlug).trim();
  const rawMasterSpecs = safeOwnProp(safeMaster, 'specifications');
  const masterSpecs = isPlainRecord(rawMasterSpecs) ? rawMasterSpecs : null;
  const resolvedCategorySlug =
    cleanCategorySlug ||
    (safeMaster
      ? getMasterProductCategorySlug({
          slug: safeString(safeOwnProp(safeMaster, 'slug')),
          name: safeString(safeOwnProp(safeMaster, 'name')) || null,
          model: safeString(safeOwnProp(safeMaster, 'model')) || null,
          category_id:
            safeString(safeOwnProp(safeMaster, 'category_id')) || null,
          metadata: masterMeta,
          specifications: masterSpecs,
        })
      : null);
  return listingCurrencyForCategory(resolvedCategorySlug);
}

const WAVE_E6_MONITOR_BUILT_IN_CAMERA_ALLOW_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])|(?<![\p{L}\d])(?:apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|ultragear|thinkvision|zenscreen|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)[\s-]{0,2}monitors?)(?![\p{L}\d])/iu;
const WAVE_E6_MONITOR_NON_BUILT_IN_CAMERA_RE =
  /(?<![\p{L}\d])camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao|360)(?![\p{L}\d])/iu;
const WAVE_E6_MONITOR_CABLE_RE =
  /(?<![\p{L}\d])(?:cáp|cap)[\s-]{0,2}(?:hdmi|displayport|vga)(?![\p{L}\d])/giu;
const WAVE_E6_INCLUDED_CABLE_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:có|co|kèm(?:[\s-]{1,2}theo)?|kem(?:[\s-]{1,2}theo)?|tặng|tang|hỗ[\s-]{0,2}trợ|ho[\s-]{0,2}tro|cổng|cong|gồm|gom|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi)[\s-]{1,2}$/iu;
const WAVE_E6_LAPTOP_WORD_RE = /(?<![\p{L}\d])laptop(?![\p{L}\d])/giu;
const WAVE_E6_PORTABLE_MONITOR_CUE_RE =
  /(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:di[\s-]{0,2}động|rời)|man[\s-]{0,2}hinh[\s-]{0,2}(?:di[\s-]{0,2}dong|roi)|portable[\s-]{0,2}monitors?|zenscreen|gram[\s-]{0,2}\+view)(?![\p{L}\d])/iu;
const WAVE_E6_PORTABLE_MONITOR_FOR_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:cho|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho|for|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi|tương[\s-]{0,2}thích|tuong[\s-]{0,2}thich)[\s-]{1,2}(?:(?:pc|mac|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai)[\s/,&-]{1,3}){0,2}$/iu;

const WAVE_E6_CAMERA_BODY_NOUN_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera[\s-]{0,2}hành[\s-]{0,2}động|camera[\s-]{0,2}hanh[\s-]{0,2}dong|action[\s-]{0,2}cam(?:era)?|máy[\s-]{0,2}quay|may[\s-]{0,2}quay|mirrorless|dslr|gopro[\s-]{0,2}(?:hero|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d|pocket[\s-]{0,2}\d)|insta360[\s-]{0,2}(?:x\d|ace|go[\s-]{0,2}\d|one))(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_BODY_LINE_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_LENS_WORD_RE =
  /(?<![\p{L}\d])(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens)(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_NON_LENS_ACCESSORY_RE =
  /(?<![\p{L}\d])(?:đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|chân[\s-]{0,2}máy(?:[\s-]{0,2}ảnh)?|chan[\s-]{0,2}may(?:[\s-]{0,2}anh)?|tripods?|monopods?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|túi[\s-]{0,2}đựng|tui[\s-]{0,2}dung|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}rời|pin[\s-]{0,2}roi|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am)(?![\p{L}\d])/iu;
const WAVE_E6_BARE_FOCAL_LENGTH_RE =
  /(?<![\p{L}\d])(?:(?:xf|xc|gf|fe|rf-?s?|ef-?[sm]?|dx|fx|dg|dc|e|z)[\s-]{0,2})?(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2}\d{1,3}|\d{1,3}(?:[.,]\d)?)[\s-]{0,2}mm(?![\p{L}\d])/iu;
const WAVE_E6_BARE_LENS_APERTURE_OR_MOUNT_RE =
  /(?<![\p{L}\d])(?:(?:f[\s/:-]{0,2}\d(?:[.,]\d{1,2})?|fujinon|nikkor|sigma|tamron|viltrox|samyang|tokina|laowa|ttartisan|7artisans|zeiss|voigtlander|sirui|meike)(?![\p{L}\d])|(?:sony[\s-]{0,2}(?:fe|e)|canon[\s-]{0,2}(?:rf-?s?|ef-?[sm]?)|nikon[\s-]{0,2}(?:z|nikkor|af-?[sp])|fujifilm[\s-]{0,2}(?:xf|xc|gf))(?:(?![\p{L}\d])|(?=\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm(?![\p{L}\d]))))/iu;
const WAVE_E6_CAMERA_LEADING_PROMO_BRACKET_RE =
  /^\s{0,4}(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}/u;
const WAVE_E6_CAMERA_LEADING_RETAIL_PREFIX_RE =
  /^(?:(?:hàng|hang)[\s-]{1,2}(?:chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|mới|moi|công[\s-]{1,2}ty|cong[\s-]{1,2}ty)|chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|combo|bộ|bo|full[\s-]{0,2}box|new|mới|moi)(?![\p{L}\d])[\s:!|/-]{0,4}/iu;

function stripWebCameraLeadingRetailPrefix(text: string): string {
  let rest = text.trimStart();
  for (let i = 0; i < 4; i++) {
    const before = rest;
    rest = rest.replace(WAVE_E6_CAMERA_LEADING_PROMO_BRACKET_RE, '');
    rest = rest
      .replace(WAVE_E6_CAMERA_LEADING_RETAIL_PREFIX_RE, '')
      .trimStart();
    if (rest === before) break;
  }
  return rest;
}

const WAVE_E6_CAMERA_WORD_RE = /(?<![\p{L}\d])camera(?![\p{L}\d])/iu;

function hasWebNonMonitorCameraMention(text: string): boolean {
  if (!WAVE_E6_CAMERA_WORD_RE.test(text)) return false;
  if (WAVE_E6_MONITOR_NON_BUILT_IN_CAMERA_RE.test(text)) return true;
  return !WAVE_E6_MONITOR_BUILT_IN_CAMERA_ALLOW_RE.test(text);
}

function hasWebStandaloneMonitorCable(text: string): boolean {
  WAVE_E6_MONITOR_CABLE_RE.lastIndex = 0;
  try {
    let match: RegExpExecArray | null;
    while ((match = WAVE_E6_MONITOR_CABLE_RE.exec(text)) !== null) {
      const prefix = text.slice(Math.max(0, match.index - 24), match.index);
      if (!WAVE_E6_INCLUDED_CABLE_PREFIX_RE.test(prefix)) {
        return true;
      }
    }
    return false;
  } finally {
    WAVE_E6_MONITOR_CABLE_RE.lastIndex = 0;
  }
}

function hasWebUnqualifiedLaptopToken(text: string): boolean {
  WAVE_E6_LAPTOP_WORD_RE.lastIndex = 0;
  try {
    let match = WAVE_E6_LAPTOP_WORD_RE.exec(text);
    if (!match) return false;
    if (!WAVE_E6_PORTABLE_MONITOR_CUE_RE.test(text)) return true;
    while (match !== null) {
      const prefix = text.slice(Math.max(0, match.index - 32), match.index);
      if (!WAVE_E6_PORTABLE_MONITOR_FOR_PREFIX_RE.test(prefix)) {
        return true;
      }
      match = WAVE_E6_LAPTOP_WORD_RE.exec(text);
    }
    return false;
  } finally {
    WAVE_E6_LAPTOP_WORD_RE.lastIndex = 0;
  }
}

function hasWebNonMonitorLaptopMention(
  nameText: string,
  modelText: string,
  slugText: string
): boolean {
  const titleText = `${nameText} ${modelText}`.trim();
  if (titleText) {
    if (hasWebUnqualifiedLaptopToken(titleText)) return true;
    if (WAVE_E6_PORTABLE_MONITOR_CUE_RE.test(titleText)) return false;
  }
  return hasWebUnqualifiedLaptopToken(slugText);
}

function isWebBareStandaloneLens(
  text: string,
  opensWithCameraBody: boolean
): boolean {
  return (
    !opensWithCameraBody &&
    WAVE_E6_BARE_FOCAL_LENGTH_RE.test(text) &&
    WAVE_E6_BARE_LENS_APERTURE_OR_MOUNT_RE.test(text)
  );
}

function normalizeCanonicalCategoryHint(
  hint: unknown
): CanonicalCategorySlug | null {
  if (typeof hint !== 'string') return null;
  const cleaned = truncateUtf16Safe(
    sanitizeLoneSurrogates(hint)
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase(),
    64
  );
  return isCanonicalCategorySlug(cleaned) ? cleaned : null;
}

export function getMasterProductCategorySlug(
  rawProduct: Pick<MasterProduct, 'slug'> & {
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?:
      { category_slug?: string | null } | Record<string, unknown> | null;
  },
  categorySlugById?: ReadonlyMap<string, string>
): CanonicalCategorySlug {
  const product = isPlainRecord(rawProduct) ? rawProduct : null;
  const rawCategoryId = safeOwnProp(product, 'category_id');
  const catSlugFromMap =
    typeof rawCategoryId === 'string' && rawCategoryId.length > 0
      ? safeMapGet(categorySlugById, rawCategoryId)
      : undefined;
  const rawMeta = safeOwnProp(product, 'metadata');
  const catSlugFromMeta = safeOwnProp(rawMeta, 'category_slug');
  const rawSpecs = safeOwnProp(product, 'specifications');
  const catSlugFromSpecs = safeOwnProp(rawSpecs, 'category_slug');
  // Each hint trimmed and lower-cased, and the first canonical one wins, so
  // links, the sitemap and the category-path redirect agree (DOS/Rate#1366).
  const resolvedCat =
    normalizeCanonicalCategoryHint(catSlugFromMap) ??
    normalizeCanonicalCategoryHint(catSlugFromMeta) ??
    normalizeCanonicalCategoryHint(catSlugFromSpecs);

  if (resolvedCat) {
    return resolvedCat;
  }

  const nameText = safeString(safeOwnProp(product, 'name'))
    .normalize('NFC')
    .toLowerCase();
  const modelText = safeString(safeOwnProp(product, 'model'))
    .normalize('NFC')
    .toLowerCase();
  const slugText = safeString(safeOwnProp(product, 'slug'))
    .normalize('NFC')
    .toLowerCase();
  const haystack = `${nameText} ${modelText} ${slugText}`;
  const isNonCreditCardItem =
    /(?<![\p{L}\d])(?:thẻ\s*(?:quà\s*tặng|nhớ|sim|cào|điện\s*thoại|nạp|game|garena|zing|học|tên|nhân\s*viên|từ|thang\s*máy|giữ\s*xe|bảo\s*hành|thành\s*viên|hội\s*viên|tập|bài|đồ\s*chơi)|the\s*(?:qua\s*tang|nho|sim|cao|dien\s*thoai|nap|game|hoc|ten|nhan\s*vien|tu|bao\s*hanh|thanh\s*vien|hoi\s*vien|tap|bai)|gift\s*cards?|memory\s*cards?|micro\s*sd|sd(?:xc|hc)?\s*cards?|tf\s*cards?|cfexpress|sim\s*cards?|card\s*readers?|đầu\s*đọc\s*thẻ|dau\s*doc\s*the|ví\s*(?:đựng\s*thẻ|da|nam|nữ|card)|vi\s*(?:dung\s*the|da|nam|nu|card)|(?:bao|hộp|túi|ngăn|kẹp|dây\s*đeo)\s*(?:đựng\s*|bảo\s*vệ\s*|da\s*đựng\s*)?thẻ|(?:bao|hop|tui|kep|day\s*deo)\s*(?:dung\s*|bao\s*ve\s*)?the|ốp\s*lưng|op\s*lung|bóp|bop|miếng\s*dán|mieng\s*dan|sticker|skin\s*dán|máy\s*quẹt\s*thẻ|may\s*quet\s*the|card\s*holders?|rfid\s*(?:wallet|sleeve|blocker|holder)|chống\s*rfid|flash\s*cards?|bộ\s*thẻ|bo\s*the|(?:trả\s*góp|tra\s*gop|thanh\s*toán|thanh\s*toan|giảm\s*giá|giam\s*gia)\s*(?:\d+%\s*)?(?:(?:qua|bằng|bang|với|voi)\s+)?(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung)|iphone|ipad|macbook|galaxy[\s-]*(?:s\d|z[\s-]*|a\d|m\d|tab|watch|buds)|điện[\s-]*thoại|laptop|máy[\s-]*tính|màn[\s-]*hình|man[\s-]*hinh|máy[\s-]*ảnh|may[\s-]*anh|camera|vps|hosting|tivi|tủ\s*lạnh|máy\s*giặt|điều\s*hòa|điều\s*hoà|máy\s*lạnh|máy\s*lọc\s*(?:không\s*)?khí|tai\s*nghe|airpods|apple\s*watch|smartwatch|đồng\s*hồ|smart\s*tv|oled\s*tv|qled\s*tv|xiaomi|redmi|poco|oppo|vivo|realme)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isNonCreditCardItem &&
    /(?<![\p{L}\d])(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung|credit\s*cards?|thẻ\s*(?:visa|mastercard|jcb|amex)\s*tín\s*dụng|mở\s*thẻ\s*(?:tín\s*dụng|visa|mastercard|jcb))(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'credit-cards';
  }
  if (
    /(?<![\p{L}\d])(?:gửi tiết kiệm|tiết kiệm trực tuyến|tiết kiệm online|lãi suất tiết kiệm|bank savings?|term deposit|vietcombank|acb)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'bank-savings';
  }
  if (
    /(?<![\p{L}\d])(?:gói cước internet|cáp quang|lắp mạng|home net|internet giga|vnpt|fpt telecom|fpttelecom)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'internet-telecom';
  }
  const isNonVpsHostingItem =
    /(?<![\p{L}\d])(?:chứng[\s-]{0,2}khoán|chung[\s-]{0,2}khoan|cổ[\s-]{0,2}phiếu|co[\s-]{0,2}phieu|securities|smartone|smartpro|tài[\s-]{0,2}khoản[\s-]{0,2}giao[\s-]{0,2}dịch|tai[\s-]{0,2}khoan[\s-]{0,2}giao[\s-]{0,2}dich|nha[\s-]{0,2}khoa|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|homestay|nhà[\s-]{0,2}hàng|nha[\s-]{0,2}hang|quán[\s-]{0,2}cà[\s-]{0,2}phê|quan[\s-]{0,2}ca[\s-]{0,2}phe|spa|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|tivi|smart[\s-]{0,2}tv|màn[\s-]{0,2}hình|man[\s-]{0,2}hinh|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera|tai[\s-]{0,2}nghe|airpods|smartwatch|đồng[\s-]{0,2}hồ|tủ[\s-]{0,2}lạnh|máy[\s-]{0,2}giặt|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|máy[\s-]{0,2}lạnh|máy[\s-]{0,2}lọc|router|switch|cáp[\s-]{0,2}mạng|ổ[\s-]{0,2}cứng[\s-]{0,2}di[\s-]{0,2}động|box[\s-]{0,2}ssd|ốp[\s-]{0,2}lưng|túi[\s-]{0,2}đựng|sách|khóa[\s-]{0,2}học|khoa[\s-]{0,2}hoc)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isNonVpsHostingItem &&
    /(?<![\p{L}\d])(?:cloud[\s-]{0,2}vps|vps[\s-]{0,2}(?:hosting|kvm|nvme|ssd|cloud|giá[\s-]{0,2}rẻ|gia[\s-]{0,2}re|việt[\s-]{0,2}nam|viet[\s-]{0,2}nam|vn|pro|tier|plan|gói|goi|vm\d{1,3}|linux|windows|cao[\s-]{0,2}cấp|cao[\s-]{0,2}cap|chuyên[\s-]{0,2}nghiệp|chuyen[\s-]{0,2}nghiep|starter|basic|standard|business|enterprise|gpu|storage|nhanhoa|nh[aâ]n[\s-]{0,2}h[oò]a|pavietnam|p\.?[\s-]{0,2}a\.?[\s-]{0,2}vi[eệ]t[\s-]{0,2}nam|hostvn|bkns|longvan|long[\s-]{0,2}v[aâ]n|vinahost|\d{1,3}(?:[\s-]{0,2}(?:vcpu|core|gb))?)|thuê[\s-]{0,2}vps|thue[\s-]{0,2}vps|gói[\s-]{0,2}vps|goi[\s-]{0,2}vps|máy[\s-]{0,2}chủ[\s-]{0,2}ảo|may[\s-]{0,2}chu[\s-]{0,2}ao|cloud[\s-]{0,2}server|thuê[\s-]{0,2}máy[\s-]{0,2}chủ|thue[\s-]{0,2}may[\s-]{0,2}chu|dedicated[\s-]{0,2}server|(?:web|wordpress|ssd|nvme|cloud|business|reseller|linux|windows|seo|email)[\s-]{0,2}hosting|thuê[\s-]{0,2}hosting|thue[\s-]{0,2}hosting|gói[\s-]{0,2}hosting|goi[\s-]{0,2}hosting|chỗ[\s-]{0,2}đặt[\s-]{0,2}máy[\s-]{0,2}chủ|cho[\s-]{0,2}dat[\s-]{0,2}may[\s-]{0,2}chu|colocation)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'vps-hosting';
  }
  if (
    /(?<![\p{L}\d])(?:máy lọc không khí|air purifier|lọc không khí)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'air-purifiers';
  }
  if (
    /(?<![\p{L}\d])(?:máy giặt|washing machine|washer)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'washing-machines';
  }
  if (
    /(?<![\p{L}\d])(?:tủ lạnh|refrigerator|fridge)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'refrigerators';
  }
  if (
    /(?<![\p{L}\d])(?:điều hòa|điều hoà|máy lạnh|air conditioner)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'air-conditioners';
  }
  if (
    (/(?<![\p{L}\d])tivi(?![\p{L}\d])/iu.test(haystack) ||
      /(?<![\p{L}\d])(?:smart|google|android|qled|oled|mini led)\s*tv(?![\p{L}\d])/iu.test(
        haystack
      )) &&
    !/(?<![\p{L}\d])(?:apple tv|tv box)(?![\p{L}\d])/iu.test(haystack)
  ) {
    return 'tvs';
  }
  if (
    /apple watch|galaxy watch|garmin|coros|suunto|fitbit|xiaomi watch|redmi watch|huawei watch|watch gt|watch fit|watch d|amazfit|miband|smart band|smartwatch|đồng hồ thông minh/i.test(
      haystack
    )
  ) {
    return 'smartwatches';
  }
  if (
    /\b(?:airpods|galaxy\s*buds|redmi[\s-]{0,2}buds|wf-1000xm|wh-1000xm|linkbuds|quietcomfort|momentum[\s-]{0,2}true[\s-]{0,2}wireless|tour[\s-]{0,2}pro|live[\s-]{0,2}(?:beam|pro|buds)|tune[\s-]{0,2}(?:beam|buds|flex)|wave[\s-]{0,2}(?:beam|buds|flex)|liberty \d|space a40|soundcore|sound\s{0,2}peats|bowie[\s-]{0,2}(?:m|e|wm|ma|ez)\d|freebuds|nothing ear|pixel[\s-]{0,2}buds|beats[\s-]{0,2}(?:fit|studio[\s-]{0,2}buds|solo[\s-]{0,2}buds)|powerbeats|enco[\s-]{0,2}(?:air|buds|free|w\d|x\d)|neobuds|openrun|openfit|openswim|earbuds|tai nghe)/i.test(
      haystack
    )
  ) {
    return 'earbuds';
  }
  if (
    /ipad|galaxy tab|xiaomi pad|matepad|redmi pad|tab s\d|tab a\d|tab p\d|tab m\d|oneplus pad|oppo pad|vivo pad|honor pad|surface pro|tablet|máy tính bảng/i.test(
      haystack
    )
  ) {
    return 'tablets';
  }
  // Wave E6 monitors run after appliances/watches/earbuds/tablets and before laptops so
  // monitor lines (TUF Gaming VG, ROG Strix XG, Legion R27, HP OMEN 27q) are not shadowed.
  // All repetitions are strictly bounded to prevent polynomial ReDoS (CodeQL).
  const isNonMonitorItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|may[\s-]{0,2}tinh[\s-]{0,2}(?:xach[\s-]{0,2}tay|bang)|ultrabook|tablet|rog[\s-]{0,2}(?:zephyrus|flow|strix(?![\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?xg))|tuf[\s-]{0,2}(?:gaming[\s-]{0,2}(?:a\d{2}|f\d{2}|dash)|dash[\s-]{0,2}f\d{2})|legion[\s-]{0,2}(?:[579]i?|pro|slim|go|s\d{1,2}i?|[ry][79]\d{3}[a-z]?)|predator[\s-]{0,2}(?:helios|triton)|nitro[\s-]{0,2}(?:5|16|17|v(?![a-z])(?:[\s-]{0,2}\d{1,2})?)|xps[\s-]{0,2}\d{2}|(?<!rog[\s-])swift[\s-]{0,2}(?:go|edge|x[\s-]{0,2}1[46]|(?:1|3|5|7|14|16)(?![\p{L}\d]|"|''))|proart[\s-]{0,2}(?:p\d{2}|px\d{2}|pz\d{2}|studiobook)|omen[\s-]{0,2}1[4-7][a-z]?|zenbook|vivo[\s-]{0,2}book|thinkpad|ideapad|inspiron|latitude|vostro|pavilion|envy|elitebook|probook|victus|katana|cyborg|stealth|raider|razer[\s-]{0,2}blade|lg[\s-]{0,2}gram(?![\s-]{0,2}\+view)|surface[\s-]{0,2}(?:laptop|pro|book|go)|ryzen[\s-]{0,2}ai|core[\s-]{0,2}i[3579]|core[\s-]{0,2}ultra|geforce[\s-]{0,2}rtx|rtx[\s-]{0,2}\d{4}|máy[\s-]{0,2}lọc[\s-]{0,2}(?:không[\s-]{0,2})?khí|may[\s-]{0,2}loc[\s-]{0,2}(?:khong[\s-]{0,2})?khi|air[\s-]{0,2}purifier|máy[\s-]{0,2}giặt|may[\s-]{0,2}giat|tủ[\s-]{0,2}lạnh|tu[\s-]{0,2}lanh|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|dieu[\s-]{0,2}hoa|máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|tivi|smart[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|bravia|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|xiaomi[\s-]{0,2}1\d[a-z]?(?![\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|''|″))|redmi|poco|oneplus|pixel[\s-]{0,2}\d|honor[\s-]{0,2}magic|oppo|vivo(?![\s-]{0,2}(?:view|display))|realme|matepad|xiaomi[\s-]{0,2}pad|redmi[\s-]{0,2}pad|garmin|apple[\s-]{0,2}watch|galaxy[\s-]{0,2}watch|amazfit|jbl[\s-]{0,2}tour|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|earbuds?|sạc[\s-]{0,2}dự[\s-]{0,2}phòng|sac[\s-]{0,2}du[\s-]{0,2}phong|pin[\s-]{0,2}dự[\s-]{0,2}phòng|pin[\s-]{0,2}du[\s-]{0,2}phong|power[\s-]{0,2}bank|màn[\s-]{0,2}hình[\s-]{0,2}android|man[\s-]{0,2}hinh[\s-]{0,2}android|dvd[\s-]{0,2}android|carplay|zestech|gotech|oledpro|bravigo|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|android[\s-]{0,2}box|thay[\s-]{0,2}màn[\s-]{0,2}hình|thay[\s-]{0,2}man[\s-]{0,2}hinh|màn[\s-]{0,2}hình[\s-]{0,2}(?:thay[\s-]{0,2}thế|thay[\s-]{0,2}the|zin|bóc[\s-]{0,2}máy|boc[\s-]{0,2}may|linh[\s-]{0,2}kiện|linh[\s-]{0,2}kien|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|man[\s-]{0,2}hinh[\s-]{0,2}(?:thay[\s-]{0,2}the|zin|boc[\s-]{0,2}may|linh[\s-]{0,2}kien|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|ép[\s-]{0,2}kính|ep[\s-]{0,2}kinh|giá[\s-]{0,2}treo|gia[\s-]{0,2}treo|tay[\s-]{0,2}(?:đỡ|do|nâng|nang)|arm[\s-]{0,2}màn[\s-]{0,2}hình|arm[\s-]{0,2}man[\s-]{0,2}hinh|chân[\s-]{0,2}đế[\s-]{0,2}rời|chan[\s-]{0,2}de[\s-]{0,2}roi|dán[\s-]{0,2}màn[\s-]{0,2}hình|dan[\s-]{0,2}man[\s-]{0,2}hinh|kính[\s-]{0,2}cường[\s-]{0,2}lực|kinh[\s-]{0,2}cuong[\s-]{0,2}luc|miếng[\s-]{0,2}dán|mieng[\s-]{0,2}dan|tấm[\s-]{0,2}bảo[\s-]{0,2}vệ|tam[\s-]{0,2}bao[\s-]{0,2}ve|đèn[\s-]{0,2}treo[\s-]{0,2}màn[\s-]{0,2}hình|den[\s-]{0,2}treo[\s-]{0,2}man[\s-]{0,2}hinh|monitor[\s-]{0,2}(?:arm|mount|stand|light[\s-]{0,2}bar|riser|hood|protector|cable)|screen[\s-]{0,2}protectors?|baby[\s-]{0,2}monitor|blood[\s-]{0,2}pressure[\s-]{0,2}monitor|heart[\s-]{0,2}rate[\s-]{0,2}monitor|máy[\s-]{0,2}đo[\s-]{0,2}huyết[\s-]{0,2}áp|may[\s-]{0,2}do[\s-]{0,2}huyet[\s-]{0,2}ap)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    hasWebNonMonitorCameraMention(haystack) ||
    hasWebStandaloneMonitorCable(haystack) ||
    hasWebNonMonitorLaptopMention(nameText, modelText, slugText);
  if (
    !isNonMonitorItem &&
    (/(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|đồ[\s-]{0,2}họa|đồ[\s-]{0,2}hoạ|chuyên[\s-]{0,2}đồ[\s-]{0,2}họa|văn[\s-]{0,2}phòng|rời|di[\s-]{0,2}động|chơi[\s-]{0,2}game|ultrawide|tương[\s-]{0,2}tác)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|do[\s-]{0,2}hoa|chuyen[\s-]{0,2}do[\s-]{0,2}hoa|van[\s-]{0,2}phong|roi|di[\s-]{0,2}dong|choi[\s-]{0,2}game|ultrawide|tuong[\s-]{0,2}tac)|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)[\s-]{0,2}monitors?|apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|zenscreen|odyssey[\s-]{0,2}(?:g\d[a-z0-9-]{0,12}|neo|oled|ark)|proart(?:[\s-]{0,2}display|[\s-]{0,2}pa(?:2[2-9]|3[0-9])[a-z0-9-]{1,13})|tuf[\s-]{0,2}gaming[\s-]{0,2}vg\d[a-z0-9-]{0,12}|rog[\s-]{0,2}(?:strix|swift)[\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?(?:xg|pg)\d[a-z0-9-]{0,12}|ultragear|benq[\s-]{0,2}(?:mobiuz|(?:pd|sw|gw|ex)\d[a-z0-9-]{0,12}|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12})|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12}|viewsonic[\s-]{0,2}(?:vx|vg|va|vp|xg|omni)\d[a-z0-9-]{0,12}|aoc[\s-]{0,2}(?:(?:24g|27g|q27g|cu34|c24g|c27g|ag|24b|27b)[a-z0-9-]{0,12}|agon)|msi[\s-]{0,2}(?:optix|modern[\s-]{0,2}md\d[a-z0-9-]{0,12}|pro[\s-]{0,2}mp\d[a-z0-9-]{0,12}|g(?:2[4-9]|3[0-9])\d{0,2}[a-z][a-z0-9-]{0,12}|(?:mpg|mag)[\s-]{0,2}(?:(?:2[4-9]|3[0-9]|4[0-9])\d[a-z0-9-]{0,12}|artymis|qd[\s-]{0,2}oled|qr[a-z0-9-]{0,10}|cq[a-z0-9-]{0,10}|curv[a-z0-9-]{0,10}))|gigabyte[\s-]{0,2}(?:m27|m28|m32|g24|g27|g32|gs27|gs32|fo\d|fi\d|aorus[\s-]{0,2}(?:fo|fi|fv|co))[a-z0-9-]{0,12}|dell[\s-]{0,2}(?:ultrasharp|u|p|s|e|g|se|aw)(?:19|2[0-9]|3[0-9]|4[0-9])\d{2}[a-z0-9-]{0,12}|alienware[\s-]{0,2}aw\d{4}[a-z0-9-]{0,12}|lg[\s-]{0,2}(?:(?:2[2-9]|3[0-8])(?:up|uk|ul|un|uq)[a-z0-9-]{0,12}|(?:2[2-9]|3[0-9]|4[0-9])(?:gp|gn|gr|gs|gq|gl|gx|mr|mp|mn|ba|bp|bq|wq|wn|wp|sr|bn)[a-z0-9-]{0,12}|dualup|ergo)|philips[\s-]{0,2}(?:evnia|(?:2[2-9]|3[0-9]|4[0-9])[a-z]\d[a-z0-9-]{0,12})|hkc[\s-]{0,2}(?:mg|mb|ant|gs|g\d)[a-z0-9-]{0,12}|ktc[\s-]{0,2}(?:h|m|g)\d{2}[a-z0-9-]{0,12}|acer[\s-]{0,2}(?:nitro[\s-]{0,2}(?:vg|xv|kg|ed|qg|xf)|predator[\s-]{0,2}(?:xb|x(?:2[4-9]|3[0-9]|4[0-9])|cg)|(?:ka|ek|sa)\d{3})[a-z0-9-]{0,12}|lenovo[\s-]{0,2}(?:thinkvision|legion[\s-]{0,2}(?:r|y|g)(?:2[4-9]|3[0-9]|4[0-9])[a-z][a-z0-9-]{0,12})|hp[\s-]{0,2}(?:omen[\s-]{0,2}(?:2[4-9]|3[0-9])[a-z][a-z0-9-]{0,12}|(?:e|m|z)(?:2[2-9]|3[0-9])[a-z0-9-]{0,10})|xiaomi[\s-]{0,2}(?:mi[\s-]{0,2})?(?:desktop[\s-]{0,2}monitor|gaming[\s-]{0,2}monitor|curved[\s-]{0,2}gaming[\s-]{0,2}monitor|(?:g24|g27|a24|a27|p27)[a-z0-9-]{0,12}))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'monitors';
  }
  if (
    /macbook|thinkpad|zenbook|vivobook|inspiron|xps|latitude|legion|ideapad|lenovo\s+yoga|yoga\s+(?:slim|pro|book|duet|c?\d)|loq|rog|tuf|omen|victus|pavilion|spectre|envy|elitebook|probook|zbook|swift|aspire|predator|nitro|prestige|stealth|raider|katana|cyborg|modern \d|matebook|gram|surface laptop|ultrabook|laptop|máy tính xách tay/i.test(
      haystack
    )
  ) {
    return 'laptops';
  }
  const compatTargetMatch =
    /(?<![\p{L}\d])(?:cho|for|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho)[\s-]{1,2}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|sony|canon|nikon|fujifilm|gopro|dji|insta360)(?![\p{L}\d])/iu.exec(
      haystack
    );
  const hasCameraAccessoryCompat =
    compatTargetMatch !== null &&
    /(?<![\p{L}\d])(?:lens|ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|tripods?|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|túi|tui|ba[\s-]{0,2}lô|balo|filters?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|pin|sạc|sac|hoods?|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|micro|mic)(?![\p{L}\d])/iu.test(
      haystack.slice(0, compatTargetMatch.index)
    );
  const cameraOpenerText = stripWebCameraLeadingRetailPrefix(haystack);
  const opensWithCameraNoun =
    WAVE_E6_CAMERA_BODY_NOUN_OPENER_RE.test(cameraOpenerText);
  const opensWithCameraBody =
    opensWithCameraNoun ||
    WAVE_E6_CAMERA_BODY_LINE_OPENER_RE.test(cameraOpenerText);
  const isNonCameraItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|redmi|poco|oppo|vivo|realme|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|tivi|bravia|qd[\s-]{0,2}oled|smart[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|(?:4[0-9]|5[0-9]|6[0-9]|7[0-9]|8[0-9]|9[0-9])[\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|'')|màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|cong)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|cong)|camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|xe[\s-]{0,2}máy|xe[\s-]{0,2}may|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|cửa|chuông[\s-]{0,2}cửa|360[\s-]{0,2}(?:wifi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|ezviz|imou|tapo|xiaomi|yoosee))|dash[\s-]{0,2}cam|dashcam|cctv|security[\s-]{0,2}camera|ip[\s-]{0,2}camera|ezviz|imou|tapo[\s-]{0,2}c\d|yoosee|hikvision|dahua|kbvision|webcam|web[\s-]{0,2}cam|flycam|drone|mavic|đồ[\s-]{0,2}chơi|do[\s-]{0,2}choi|trẻ[\s-]{0,2}em|tre[\s-]{0,2}em|cho[\s-]{0,2}bé|cho[\s-]{0,2}be)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    hasCameraAccessoryCompat ||
    /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|tripods?|monopods?|gimbals?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}(?:rời|roi|sạc|sac|dự[\s-]{0,2}phòng|du[\s-]{0,2}phong|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh)|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am|nắp[\s-]{0,2}(?:ống[\s-]{0,2}kính|lens|body)|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|cage|ốp|miếng[\s-]{0,2}dán|dây[\s-]{0,2}đeo)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    (!opensWithCameraNoun &&
      WAVE_E6_CAMERA_NON_LENS_ACCESSORY_RE.test(haystack)) ||
    (!opensWithCameraBody &&
      (WAVE_E6_CAMERA_LENS_WORD_RE.test(haystack) ||
        isWebBareStandaloneLens(haystack, opensWithCameraBody)));
  if (
    !isNonCameraItem &&
    /(?<![\p{L}\d])(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|action[\s-]{0,2}cam(?:era)?|camera[\s-]{0,2}(?:hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao)|máy[\s-]{0,2}quay[\s-]{0,2}(?:phim|vlog|cầm[\s-]{0,2}tay|hành[\s-]{0,2}động|360)|gopro[\s-]{0,2}(?:hero(?:[\s-]{0,2}(?:\d[a-z0-9-]{0,8}|max|mini|black))?|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d[a-z0-9-]{0,8}|pocket[\s-]{0,2}\d[a-z0-9-]{0,8})|insta360[\s-]{0,2}(?:x\d[a-z0-9-]{0,8}|ace|go[\s-]{0,2}\d[a-z0-9-]{0,8}|one[\s-]{0,2}(?:rs|r|x))|sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cameras';
  }
  if (
    /(?<![\p{L}\d])(?:mỹ phẩm|kem chống nắng|sữa rửa mặt|nước tẩy trang|kem dưỡng|son môi|tinh chất|serum|toner|retinol|niacinamide|miếng dán (?:mụn|lột mụn|trắng răng)|cosmetics?|skincare(?![\s-]*(?:spa|clinic|salon)(?![\p{L}\d]))|la roche-posay|bioderma|cerave)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cosmetics';
  }
  if (
    /(?<![\p{L}\d])(?:thực phẩm chức năng|tpcn|viên uống|collagen|omega[\s-]?3|vitamin[\s-]?[a-z0-9]+|glucosamine|men vi sinh|bổ sung dinh dưỡng|whey\s*protein|creatine|supplements?|blackmores|doppelherz)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'supplements';
  }
  if (
    /(?<![\p{L}\d])(?:mẹ và bé|mẹ & bé|mother[- ]?baby|tã dán|tã quần|bỉm|sữa bột|sữa công thức|bình sữa|xe đẩy em bé|xe đẩy trẻ em|huggies|pampers|merries|moony|enfamil|similac|aptamil)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'mother-baby';
  }
  if (
    /(?<![\p{L}\d])(?:homestays?|home stay|farmstay|villa nghỉ dưỡng|bungalow|căn hộ nghỉ dưỡng)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'homestays';
  }
  if (
    /(?<![\p{L}\d])(?:khách sạn|khu nghỉ dưỡng|hotels?|resorts?|intercontinental|marriott|hilton|sheraton|melia|vinpearl|novotel|pullman)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'hotels';
  }
  if (
    /(?<![\p{L}\d])(?:quán cà phê|tiệm cà phê|tiệm trà|trà sữa|coffee shop|coffee house|highlands coffee|phúc long|starbucks|katinat|cộng cà phê|cong caphe|cafes?|café|espresso bar|roastery)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cafes';
  }
  if (
    /(?<![\p{L}\d])(?:nhà hàng|quán ăn|quán nhậu|restaurants?|bistro|buffet|lẩu|nướng bbq|quán phở|bún chả|cơm tấm|haidilao|manwah|gogi house|kichi kichi|pizza 4p)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'restaurants';
  }
  // Wave E5 places run after Wave E3 retail checks and reject retail product nouns
  // (e.g. gym bags/mats/gloves/shakers/supplements, oral-care devices/consumables,
  // exercise machines, spa skincare/beauty devices, English textbooks/flashcards/pens/toys)
  // while keeping Vietnamese district names like Tan Binh / Binh Thanh unblocked
  // (DOS/Rate#1937, DOS/Rate#1943, DOS/Rate#1968).
  const hasRetailEssentialOil =
    /(?<![\p{L}\d])(?:tinh\s*dầu|tinh\s*dau)(?![\p{L}\d])/iu.test(haystack) &&
    (/(?<![\p{L}\d])(?:chai|lọ|(?:\d+\s*)?(?:ml|lít|lit)|máy\s*xông|may\s*xong|đèn\s*xông|den\s*xong)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      !/(?<![\p{L}\d])(?:spa|massage|mát\s*xa|thẩm\s*mỹ|tham\s*my|clinic)(?![\p{L}\d])/iu.test(
        haystack
      ));
  const isWaveE5RetailProduct =
    hasRetailEssentialOil ||
    /(?<![\p{L}\d])(?:túi|thảm|găng|bình\s*(?:lắc|nước|giữ\s*nhiệt|thể\s*thao|uống|xịt|đựng|tập)|shaker|dây|whey|creatine|protein|bcaa|bàn\s*chải|máy\s*tăm|tăm\s*nước|miếng\s*dán|kem|gel|nước\s*súc\s*miệng|chỉ\s*nha\s*khoa|tăm\s*chỉ|sáp\s*(?:nha\s*khoa|wax)|xịt\s*(?:thơm\s*miệng|khoáng)|xit\s*khoang|bột\s*(?:tẩy\s*trắng|trắng\s*răng|đánh\s*răng|protein|whey)|máng\s*(?:tẩy\s*trắng|chống\s*nghiến)|tạ\s*(?:tay|đơn|đòn|ấm|bánh|chân|tập)|đai\s*(?:lưng|tập|kháng\s*lực|quấn)|khăn\s*(?:tập|gym|lau)|(?:quần|áo|giày)\s*(?:tập|gym|yoga|thể\s*thao)|bóng\s*(?:tập|yoga)|gạch\s*yoga|xà\s*đơn|máy\s*(?:chạy\s*bộ|tập|massage|mát\s*xa|triệt\s*lông|rửa\s*mặt|xông\s*(?:mặt|hơi)|hút\s*mụn|nâng\s*cơ|đẩy\s*tinh\s*chất|làm\s*đẹp|chăm\s*sóc\s*da|cạo\s*râu|sấy\s*tóc|uốn\s*tóc|phiên\s*dịch|học\s*tiếng\s*anh|đọc\s*sách|nghe\s*tiếng\s*anh)|may\s*(?:chay\s*bo|tap|massage|mat\s*xa|triet\s*long|rua\s*mat|xong\s*(?:mat|hoi)|hut\s*mun|nang\s*co|lam\s*dep|phien\s*dich|hoc\s*tieng\s*anh)|giàn\s*(?:tạ|tập)|(?<!khong\s)(?<!thoi\s)(?<!không\s)(?<!thời\s)gian\s*(?:ta|tap)|xe\s*đạp\s*tập|xe\s*dap\s*tap|ghế\s*(?:tập|đẩy\s*tạ|massage)|ghe\s*(?:tap|day\s*ta|massage)|giường\s*(?:spa|massage|gội)|giuong\s*(?:spa|massage|goi)|serum|lotion|toner|essence|ampoule|dầu\s*(?:massage|gội|xả|dưỡng)|dau\s*(?:massage|goi|xa|duong)|mặt\s*nạ|mat\s*na|sữa\s*(?:dưỡng|tắm|rửa\s*mặt)|sua\s*(?:duong|tam|rua\s*mat)|tẩy\s*tế\s*bào\s*chết|tay\s*te\s*bao\s*chet|nước\s*hoa|nuoc\s*hoa|(?:kem|bột|bot|sữa|sua|set|hũ|hu|tuýp|tuyp|chai)\s*(?:ủ\s*trắng|u\s*trang)|tắm\s*trắng\s*(?:tại\s*nhà|body)|đèn\s*(?:led\s*spa|chiếu\s*sinh\s*học|xông\s*tinh\s*dầu)|bồn\s*(?:ngâm\s*chân|tắm\s*spa)|(?:cây|thanh)\s*lăn|miếng\s*lột|wax\s*lông|bộ\s*dụng\s*cụ\s*(?:nặn\s*mụn|spa|làm\s*đẹp)|nến\s*thơm|muối\s*tắm|đá\s*massage|facial\s*(?:steamer|device|roller|brush|mask)|(?:eye|sheet|face)\s*mask|massage\s*(?:gun|chair|oil|machine)|epilator|ipl\s*device|sách|sach|(?:sách|sach|bộ|bo|cuốn|cuon|tập|tap|combo)\s*(?:giáo\s*trình|giao\s*trinh)|^\s*(?:giáo\s*trình|giao\s*trinh)|tài\s*liệu\s*(?:luyện\s*thi|ôn\s*thi|học|tiếng\s*anh|ielts|toeic)|tai\s*lieu\s*(?:luyen\s*thi|on\s*thi|hoc|tieng\s*anh|ielts|toeic)|từ\s*điển|tu\s*dien|flash\s*cards?|thẻ\s*(?:học|từ\s*vựng|flashcard)|the\s*(?:hoc|tu\s*vung)|bút\s*(?:chấm\s*đọc|thông\s*minh|dịch|scan|từ\s*điển)|but\s*(?:cham\s*doc|thong\s*minh|dich|scan)|bảng\s*(?:chữ\s*cái|học\s*tiếng\s*anh)|đồ\s*chơi|do\s*choi|truyện\s*(?:song\s*ngữ|tiếng\s*anh|tranh)|truyen\s*(?:song\s*ngu|tieng\s*anh)|vở\s*(?:tập\s*viết|bài\s*tập|ghi\s*chép)|vo\s*(?:tap\s*viet|bai\s*tap)|bộ\s*(?:sách|đề\s*thi|thẻ\s*học|tài\s*liệu)|bo\s*(?:sach|de\s*thi|the\s*hoc)|textbooks?|workbooks?|dictionar(?:y|ies)|(?:talking|speaking)\s*pen|learning\s*toys?|toothbrush|flosser|mouthwash|toothpaste|gym\s*bag|yoga\s*mat)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:phòng\s*khám\s*(?:nha|răng)|trung\s*tâm\s*nha\s*khoa|bệnh\s*viện\s*răng\s*hàm\s*mặt|hệ\s*thống\s*nha\s*khoa|he\s*thong\s*nha\s*khoa|nha\s*khoa\s*(?:quốc\s*tế|thẩm\s*mỹ)|dental\s*(?:clinic|center|centre|hospital))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*nha\s*khoa(?![\p{L}\d])/iu.test(haystack))
  ) {
    return 'dental-clinics';
  }
  if (
    !isWaveE5RetailProduct &&
    /(?<![\p{L}\d])(?:phòng\s*(?:tập\s*)?(?:gym|thể\s*hình|fitness)|trung\s*tâm\s*(?:thể\s*hình|fitness|gym)|(?:fitness|gym)\s*(?:center|centre|club)|california\s*fitness|citi\s*gym|elite\s*fitness|get\s*fit\s*gym|the\s*new\s*gym|swequity)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'gyms-fitness';
  }
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:thẩm\s*mỹ\s*viện|tham\s*my\s*vien|viện\s*thẩm\s*mỹ|vien\s*tham\s*my|bệnh\s*viện\s*thẩm\s*mỹ|benh\s*vien\s*tham\s*my|trung\s*tâm\s*thẩm\s*mỹ|trung\s*tam\s*tham\s*my|hệ\s*thống\s*(?:thẩm\s*mỹ|spa)|he\s*thong\s*(?:tham\s*my|spa)|phòng\s*khám\s*(?:da\s*liễu\s*thẩm\s*mỹ|thẩm\s*mỹ)|tmv\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|spa\s*(?:chăm\s*sóc\s*da|làm\s*đẹp|trị\s*mụn|massage|thư\s*giãn|dưỡng\s*sinh|thẩm\s*mỹ|clinic)|(?:beauty|aesthetic|skincare|day)[\s-]*(?:spa|clinic|salon)|thu\s*c[uú]c\s*(?:clinic|spa|thẩm\s*mỹ)|thẩm\s*mỹ\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|ng[oọ]c\s*dung\s*(?:clinic|spa|beauty)|seoul\s*center|g[aà]\s*spa|hasaki\s*clinic(?:\s*(?:&|and|và)\s*spa)?|hasaki\s*spa|shynh\s*house|menard\s*(?:facial\s*salon|spa|beauty)|(?:(?:thẩm\s*mỹ|tham\s*my|viện|vien|spa|clinic)\s*mailisa|mailisa\s*(?:thẩm\s*mỹ|tham\s*my|spa|clinic|viện|vien))|kangnam\s*(?:clinic|spa|hospital|thẩm\s*mỹ))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*(?:spa|thẩm\s*mỹ\s*viện|viện\s*thẩm\s*mỹ)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'spas-aesthetics';
  }
  const isNonEnglishLanguageCenter =
    /(?<![\p{L}\d])(?:tiếng\s*(?:nhật|hàn|trung|pháp|đức|nga)|tieng\s*(?:nhat|han|trung|phap|duc|nga)|nhật\s*ngữ|nhat\s*ngu|hàn\s*ngữ|han\s*ngu|hoa\s*ngữ|hoa\s*ngu|jlpt|topik|hsk|tin\s*học|tin\s*hoc|japanese|korean|chinese|french|german)(?![\p{L}\d])/iu.test(
      haystack
    ) &&
    !/(?<![\p{L}\d])(?:tiếng\s*anh|tieng\s*anh|anh\s*ngữ|anh\s*ngu|anh\s*văn|anh\s*van|english|ielts|toeic|toefl)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isWaveE5RetailProduct &&
    !isNonEnglishLanguageCenter &&
    (/(?<![\p{L}\d])(?:trung\s*tâm\s*(?:tiếng\s*anh|anh\s*ngữ|luyện\s*thi\s*(?:ielts|toeic))|trung\s*tam\s*(?:tieng\s*anh|anh\s*ngu|luyen\s*thi\s*(?:ielts|toeic))|hệ\s*thống\s*(?:anh\s*ngữ|tiếng\s*anh)|he\s*thong\s*(?:anh\s*ngu|tieng\s*anh)|học\s*viện\s*(?:anh\s*ngữ|tiếng\s*anh|ielts)|anh\s*ngữ\s*(?:quốc\s*tế|hội\s*việt\s*mỹ|ila|vus|yola|zim|acet|ames|ms\.?\s*hoa|apollo|apax)|anh\s*văn\s*hội\s*việt\s*mỹ|english\s*(?:center|centre|academy|school|institute)|vus|apollo\s*english|british\s*council|wall\s*street\s*english|yola|ielts\s*fighter|dol\s*english|zim\s*(?:academy|english|ielts)|apax\s*(?:english|leaders?)|language\s*link|ames\s*english|(?:anh\s*ngữ|anh\s*ngu)\s*ms\.?\s*hoa|ms\.?\s*hoa\s*(?:toeic|giao\s*tiếp|giao\s*tiep|junior|english|ielts)|ila\s*(?:vietnam|việt\s*nam|english|anh\s*ngữ)|acet\s*(?:vietnam|việt\s*nam|english|ielts|anh\s*ngữ))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*(?:anh\s*ngữ|ila|acet)(?![\p{L}\d])/iu.test(haystack) ||
      /^\s*zim\s*(?:academy|english|ielts|quận|q\.?\s*\d|tp\.?\s*hcm|hà\s*nội|ha\s*noi|đà\s*nẵng|da\s*nang|cơ\s*sở|chi\s*nhánh)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'english-centers';
  }
  return 'smartphones';
}

/** Trims leading and trailing `/` characters in linear time without regex backtracking. */
function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Trims trailing `-` and `_` characters in linear time without regex backtracking. */
function trimTrailingSlugSeparators(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 45 && code !== 95) break;
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

const VALID_MASTER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const RESERVED_SLUG_LITERAL_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;
const FOREIGN_CATEGORY_HREF_RE = /^\/[a-z-]+\/[^/]+$/;

/**
 * Resolve the canonical product detail route (`/smartphones/[slug]`, `/tablets/[slug]`, `/laptops/[slug]`, `/smartwatches/[slug]`, or `/earbuds/[slug]`)
 * for a MasterProduct across all 5 categories.
 */
export function getMasterProductHref(
  product: Pick<MasterProduct, 'slug'> & {
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?:
      { category_slug?: string | null } | Record<string, unknown> | null;
  },
  categorySlugById?: ReadonlyMap<string, string>
): string {
  const safeProduct = isPlainRecord(product) ? product : null;
  const catSlug = getMasterProductCategorySlug(
    (safeProduct ?? { slug: '' }) as Parameters<
      typeof getMasterProductCategorySlug
    >[0],
    categorySlugById
  );
  const rawSlug = truncateUtf16Safe(
    trimOuterSlashes(
      safeString(safeOwnProp(safeProduct, 'slug'))
        .replace(CONTROL_CHARS_RE, '')
        .trim()
    ),
    256
  );
  const safeSlug =
    VALID_MASTER_SLUG_RE.test(rawSlug) &&
    !rawSlug.endsWith('.') &&
    !rawSlug.includes('..') &&
    !RESERVED_SLUG_LITERAL_RE.test(rawSlug)
      ? rawSlug
      : '';
  return safeSlug
    ? `/${catSlug}/${encodeURIComponent(safeSlug)}`
    : `/${catSlug}`;
}

/**
 * A product's `metadata` or `specifications` reduced to its category hint,
 * trimmed, lower-case and canonical only (null otherwise), the way
 * `getMasterProductCategorySlug` reads hints (DOS/Rate#1366).
 */
export const categorySlugOnly = (
  value: Record<string, unknown> | null | undefined
): { category_slug: string } | null => {
  if (!isPlainRecord(value)) return null;
  const slug = normalizeCanonicalCategoryHint(
    safeOwnProp(value, 'category_slug')
  );
  return slug ? { category_slug: slug } : null;
};

/**
 * The product's own URL when it is asked for under another category's path
 * (`/laptops/<phone>`), else null. Built with `getMasterProductHref`, the way
 * the site links products and lists them in the sitemap, so a redirect lands
 * on the listed URL (DOS/Rate#1366). Null too when no product URL can be
 * built: the page then renders as asked.
 */
export function foreignCategoryProductHref(
  product: Parameters<typeof getMasterProductHref>[0],
  categoryBasePath: string,
  categorySlugById: ReadonlyMap<string, string>
): string | null {
  const href = getMasterProductHref(product, categorySlugById);
  if (!FOREIGN_CATEGORY_HREF_RE.test(href)) return null;
  if (typeof categoryBasePath !== 'string') return href;
  const cleanBase = sanitizeLoneSurrogates(categoryBasePath);
  return href.startsWith(`${cleanBase}/`) ? null : href;
}

export interface MerchantListFilterParams {
  q?: string;
  platform?: string;
  officialOnly?: boolean;
  minTrust?: number;
  sort?: 'trust_desc' | 'products_desc' | 'seeding_asc' | 'followers_desc';
  limit?: number;
  /** Database-side filters, so a lookup reads only the merchants it needs. */
  ids?: readonly string[];
  platformShopIds?: readonly string[];
  /** Case-insensitive substring of the merchant name. */
  nameContains?: string;
}

function clampSafeReviewCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return normalizeZero(Math.min(MAX_SAFE_REVIEW_COUNT, Math.round(value)));
}

function clampRatioCount(totalReviews: number, ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0 || totalReviews <= 0) return 0;
  const clampedRatio = Math.min(1, ratio);
  return clampSafeReviewCount(totalReviews * clampedRatio);
}

function parseMerchantRiskBreakdownCandidate(
  raw: unknown
): MerchantRiskBreakdown | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rawTotal = safeOwnProp(raw, 'total_reviews');
  if (
    typeof rawTotal !== 'number' ||
    !Number.isFinite(rawTotal) ||
    rawTotal < 0
  ) {
    return null;
  }
  const totalReviews = clampSafeReviewCount(rawTotal);
  const rawSeedingCount = safeOwnProp(raw, 'seeding_fake_count');
  const rawSeedingRatio = safeOwnProp(raw, 'seeding_ratio');
  const seedingFakeCount =
    typeof rawSeedingCount === 'number' && Number.isFinite(rawSeedingCount)
      ? clampSafeReviewCount(rawSeedingCount)
      : typeof rawSeedingRatio === 'number' && Number.isFinite(rawSeedingRatio)
        ? clampRatioCount(totalReviews, rawSeedingRatio)
        : 0;
  const rawCoinCount = safeOwnProp(raw, 'coin_spam_count');
  const rawCoinRatio = safeOwnProp(raw, 'coin_spam_ratio');
  const coinSpamCount =
    typeof rawCoinCount === 'number' && Number.isFinite(rawCoinCount)
      ? clampSafeReviewCount(rawCoinCount)
      : typeof rawCoinRatio === 'number' && Number.isFinite(rawCoinRatio)
        ? clampRatioCount(totalReviews, rawCoinRatio)
        : 0;
  const rawSabotageCount = safeOwnProp(raw, 'sabotage_or_bombing_count');
  const rawSabotageRatio = safeOwnProp(raw, 'sabotage_ratio');
  const sabotageOrBombingCount =
    typeof rawSabotageCount === 'number' && Number.isFinite(rawSabotageCount)
      ? clampSafeReviewCount(rawSabotageCount)
      : typeof rawSabotageRatio === 'number' &&
          Number.isFinite(rawSabotageRatio)
        ? clampRatioCount(totalReviews, rawSabotageRatio)
        : 0;
  const rawAuthenticCount = safeOwnProp(raw, 'authentic_count');
  const authenticCount =
    typeof rawAuthenticCount === 'number' && Number.isFinite(rawAuthenticCount)
      ? clampSafeReviewCount(rawAuthenticCount)
      : clampSafeReviewCount(
          totalReviews -
            seedingFakeCount -
            coinSpamCount -
            sabotageOrBombingCount
        );
  const flaggedTotal =
    coinSpamCount + seedingFakeCount + sabotageOrBombingCount;
  const rawSuspiciousRatioPct = safeOwnProp(raw, 'suspicious_ratio_pct');
  const suspiciousRatioPct =
    typeof rawSuspiciousRatioPct === 'number' &&
    Number.isFinite(rawSuspiciousRatioPct)
      ? normalizeZero(
          Math.max(
            0,
            Math.min(100, Math.round(rawSuspiciousRatioPct * 10) / 10)
          )
        )
      : totalReviews > 0
        ? normalizeZero(
            Math.max(
              0,
              Math.min(
                100,
                Math.round((flaggedTotal / totalReviews) * 1000) / 10
              )
            )
          )
        : 0;

  return {
    total_reviews: totalReviews,
    authentic_count: authenticCount,
    coin_spam_count: coinSpamCount,
    seeding_fake_count: seedingFakeCount,
    sabotage_or_bombing_count: sabotageOrBombingCount,
    suspicious_ratio_pct: suspiciousRatioPct,
  };
}

export function extractPersistedBreakdown(
  m: Pick<RawMerchantSafeRow, 'review_risk_breakdown' | 'metadata'>
): MerchantRiskBreakdown | null {
  if (!isPlainRecord(m)) {
    return null;
  }
  const fromTopLevel = parseMerchantRiskBreakdownCandidate(
    safeOwnProp(m, 'review_risk_breakdown')
  );
  if (fromTopLevel) {
    return fromTopLevel;
  }
  const meta = safeOwnProp(m, 'metadata');
  if (isPlainRecord(meta)) {
    const fromMetaBreakdown = parseMerchantRiskBreakdownCandidate(
      safeOwnProp(meta, 'review_risk_breakdown')
    );
    if (fromMetaBreakdown) {
      return fromMetaBreakdown;
    }
  }
  return null;
}

function safeFiniteNumberOr(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : fallback;
}

/**
 * Pure post-query filter, sort, and limit helper for tracked merchants (#347).
 * Ensures `?q=`, `?min_trust=`, and `?sort=` evaluate across the full candidate set
 * before slicing to `limit`, rather than truncating in SQL before filtering/sorting.
 */
export function filterAndSortMerchants(
  merchants: MerchantSummary[],
  params?: MerchantListFilterParams
): MerchantSummary[] {
  let results: MerchantSummary[] = [];
  forEachDenseArrayItem(merchants, (m) => {
    if (isPlainRecord(m)) {
      appendItem(results, m as unknown as MerchantSummary);
    }
  });
  const safeParams = isPlainRecord(params) ? params : null;

  const rawQ = safeOwnProp(safeParams, 'q');
  const cleanQ = truncateUtf16Safe(
    safeString(rawQ).replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim(),
    200
  ).toLowerCase();

  if (cleanQ) {
    const filtered: MerchantSummary[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const m = results[i]!;
      const name = safeString(safeOwnProp(m, 'name'))
        .replace(CONTROL_CHARS_RE, ' ')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      const shopId = safeString(safeOwnProp(m, 'platform_shop_id'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      const platform = safeString(safeOwnProp(m, 'platform'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      const slug = safeString(safeOwnProp(m, 'slug'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      if (
        name.includes(cleanQ) ||
        shopId.includes(cleanQ) ||
        platform.includes(cleanQ) ||
        (Boolean(slug) && slug.includes(cleanQ))
      ) {
        appendItem(filtered, m);
      }
    }
    results = filtered;
  }

  const rawMinTrust = safeOwnProp(safeParams, 'minTrust');
  if (typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)) {
    const safeMinTrust = Math.max(0, Math.min(100, rawMinTrust));
    // Any threshold, 0 included, needs a real score (DOS/Rate#1484).
    const filtered: MerchantSummary[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const m = results[i]!;
      const trustScore = safeOwnProp(m, 'trust_score');
      if (
        typeof trustScore === 'number' &&
        Number.isFinite(trustScore) &&
        trustScore >= safeMinTrust
      ) {
        appendItem(filtered, m);
      }
    }
    results = filtered;
  }

  const sort = safeOwnProp(safeParams, 'sort');
  if (
    sort === 'trust_desc' ||
    sort === 'products_desc' ||
    sort === 'seeding_asc' ||
    sort === 'followers_desc'
  ) {
    // A store with no trust score sorts after every scored one (DOS/Rate#1484).
    const trustOf = (m: MerchantSummary): number =>
      safeFiniteNumberOr(safeOwnProp(m, 'trust_score'), -1);
    results.sort((a, b) => {
      switch (sort) {
        case 'trust_desc':
          return (
            trustOf(b) - trustOf(a) ||
            safeFiniteNumberOr(safeOwnProp(b, 'product_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'product_count'))
          );
        case 'products_desc':
          return (
            safeFiniteNumberOr(safeOwnProp(b, 'product_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'product_count')) ||
            trustOf(b) - trustOf(a)
          );
        case 'seeding_asc':
          // Measured scores first: no reviews is not the lowest risk
          // (DOS/Rate#1249).
          return (
            Number(
              !hasReviewRiskEvidence(
                safeOwnProp(a, 'review_risk_breakdown') as
                  { total_reviews?: unknown } | null | undefined
              )
            ) -
              Number(
                !hasReviewRiskEvidence(
                  safeOwnProp(b, 'review_risk_breakdown') as
                    { total_reviews?: unknown } | null | undefined
                )
              ) ||
            safeFiniteNumberOr(safeOwnProp(a, 'review_risk_score'), 100) -
              safeFiniteNumberOr(safeOwnProp(b, 'review_risk_score'), 100) ||
            trustOf(b) - trustOf(a)
          );
        case 'followers_desc':
          return (
            safeFiniteNumberOr(safeOwnProp(b, 'follower_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'follower_count')) ||
            trustOf(b) - trustOf(a)
          );
        default:
          return 0;
      }
    });
  }

  const rawLimit = safeOwnProp(safeParams, 'limit');
  if (
    typeof rawLimit === 'number' &&
    Number.isFinite(rawLimit) &&
    rawLimit >= 1
  ) {
    results = results.slice(0, Math.min(Math.floor(rawLimit), 5000));
  }

  return results;
}

const POSTGREST_FILTER_DISALLOWED_RE = /[^a-zA-Z0-9_-]/g;

/**
 * Sanitize user-supplied identifier before interpolating into a PostgREST `.or()` filter
 * so commas, parentheses, dots, or spaces cannot inject arbitrary PostgREST operators.
 */
export function sanitizePostgrestFilterToken(raw: string): string {
  if (typeof raw !== 'string') return '';
  return sanitizeLoneSurrogates(raw)
    .replace(POSTGREST_FILTER_DISALLOWED_RE, '')
    .slice(0, 128);
}

export interface ParsedEcommerceUrl {
  isUrl: boolean;
  platform:
    | 'shopee'
    | 'lazada'
    | 'tiki'
    | 'tiktok'
    | 'cellphones'
    | 'tgdd'
    | 'fptshop'
    | 'hoangha'
    | 'didongviet'
    | 'phongvu'
    | 'dienmayxanh'
    | 'topzone'
    | 'gearvn'
    | 'nguyenkim'
    | 'shopdunk'
    | 'hacom'
    | 'clickbuy'
    | 'viettelstore'
    | 'pico'
    | 'mediamart'
    | 'memoryzone'
    | 'anphatpc'
    | 'rate'
    | null;
  platformShopId: string | null;
  platformItemId: string | null;
  internalSlug: string | null;
}

function isDomainOrSubdomain(host: string, domain: string): boolean {
  if (
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return false;
  }
  return host === domain || host.endsWith(`.${domain}`);
}

const KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX =
  /(?:^|\/\/|\.)(?:shopee\.vn|lazada\.vn|tiki\.vn|tiktok\.com|cellphones\.com\.vn|thegioididong\.com|dienmayxanh\.com|topzone\.vn|fptshop\.com\.vn|hoanghamobile\.com|didongviet\.vn|phongvu\.vn|gearvn\.com|nguyenkim\.com|shopdunk\.com|hacom\.vn|clickbuy\.com\.vn|viettelstore\.vn|pico\.vn|mediamart\.vn|memoryzone\.com\.vn|anphatpc\.com\.vn|rate\.vn)(?:\/|$)/i;

const RETAIL_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'tin-tuc',
  'tin-khuyen-mai',
  'cong-nghe',
  'sforum',
  'dchannel',
  'hoi-dap',
  'huong-dan',
  'khuyen-mai',
  'hot-deal',
  'tra-gop',
  'thu-cu-doi-moi',
  'bao-hanh',
  'tra-bao-hanh',
  'tra-cuu-bao-hanh',
  'chinh-sach',
  'lien-he',
  'gioi-thieu',
  've-chung-toi',
  'tuyen-dung',
  'so-sanh',
  'so-sanh-san-pham',
  'compare',
  'cua-hang',
  'showroom',
  'sieu-thi',
  'he-thong-cua-hang',
  'he-thong-sieu-thi',
  'he-thong-showroom',
  'he-thong-trung-tam',
  'trung-tam-bao-hanh',
  'catalogsearch',
  'tim-kiem',
  'ket-qua-tim-kiem',
  'tim',
  'search',
  'filter',
  'cart',
  'gio-hang',
  'checkout',
  'thanh-toan',
  'account',
  'tai-khoan',
  'taikhoan',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'logout',
  'dang-xuat',
  'auth',
  'captcha',
  'challenge',
  'blog',
  'blogs',
  'news',
  'event',
  'su-kien',
  'landing',
  'collection',
  'collections',
  'pages',
  'page',
  'policies',
  'tag',
  'tags',
  'brand',
  'thuong-hieu',
  'buildpc',
  'xay-dung-cau-hinh',
  'sua-chua',
  'dich-vu',
  'may-cu',
  'hang-cu',
  'may-cu-gia-re',
  'likenew',
  'like-new',
  'outlet',
  'xa-kho',
  'ajax',
  'api',
  'media',
  'static',
  'assets',
  'cdn-cgi',
  'c',
  'danh-muc',
]);

const RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX =
  /^(?:chinh-sach-|quy-che-|huong-dan-|dieu-khoan-|gioi-thieu(?:-|$)|ve-chung-toi(?:-|$)|tin-khuyen-mai(?:-|$)|tin-tuc-|khuyen-mai-|sua-chua(?:-|$)|dich-vu(?:-|$)|tra-bao-hanh(?:-|$)|tra-cuu-bao-hanh(?:-|$)|he-thong-(?:cua-hang|sieu-thi|showroom|trung-tam)(?:-|$)|ket-qua-tim-kiem$|so-sanh(?:-san-pham)?$|buildpc$|xay-dung-cau-hinh$)/i;

const RETAIL_AUTH_SEGMENT_REGEX =
  /^(?:login|register|account|tai-khoan|taikhoan|dang-nhap|dang-ky|logout|dang-xuat|auth|captcha|challenge)$/i;

const RETAIL_STATIC_ASSET_EXT_REGEX =
  /\.(?:js|mjs|cjs|json|css|xml|txt|pdf|zip|rar|7z|png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|eot|map|mp[34]|webm|aspx|ashx|axd|php)$/i;

const ANPHAT_DESK_PHONE_SLUG_REGEX =
  /^(?:dien-thoai-(?:huu-tuyen|ip|ban|de-ban|khong-day|keo-dai|hoi-nghi)|tong-dai-ip)(?:-|$)/i;

// A path ending in a bare brand lists that brand's products, as in
// cellphones.com.vn/mobile/apple.html or fptshop.com.vn/dien-thoai/samsung;
// no product slug is a brand alone (DOS/Rate#1246). Keep these rules in
// sync with extractIdsFromUrl in apps/extension/src/extractors/ecommerce-detector.ts.
const RETAIL_BRAND_LISTING_SLUGS = new Set([
  'apple',
  'samsung',
  'xiaomi',
  'redmi',
  'poco',
  'oppo',
  'vivo',
  'realme',
  'oneplus',
  'honor',
  'huawei',
  'nokia',
  'motorola',
  'sony',
  'google',
  'asus',
  'acer',
  'lenovo',
  'dell',
  'hp',
  'msi',
  'lg',
  'tecno',
  'infinix',
  'itel',
  'nubia',
  'zte',
  'masstel',
  'benco',
  'garmin',
  'amazfit',
  'jbl',
  'marshall',
  'anker',
  'baseus',
  'ugreen',
  'logitech',
  'razer',
  'corsair',
  'hyperx',
  'steelseries',
  'bose',
  'sennheiser',
  'gigabyte',
  'tcl',
  'mac',
]);

// "iphone-16-series" lists a series; a case or screen protector for it
// ("op-lung-iphone-16-series") is a product.
const ACCESSORY_SLUG_PREFIX =
  /^(?:op|bao|cuong-luc|kinh|mieng-dan|dan|sac|cu-sac|cap|day|tui|vo|ban-phim|chuot)-/;
const isSeriesListingSlug = (slug: string) =>
  /-series$/.test(slug) && !ACCESSORY_SLUG_PREFIX.test(slug);

const RETAIL_CATEGORY_ROOT_SLUGS = new Set([
  'dtdd',
  'mtb',
  'dien-thoai',
  'dien-thoai-di-dong',
  'dien-thoai-thong-minh',
  'mobile',
  'smartphones',
  'laptop',
  'laptops',
  'laptop-gaming',
  'laptop-gaming-do-hoa',
  'laptop-van-phong',
  'laptop-tablet-mobile',
  'may-tinh-xach-tay',
  'may-tinh-xach-tay-laptop',
  'may-tinh-bang',
  'may-tinh-bang-tablet',
  'tablet',
  'tablets',
  'dong-ho',
  'dong-ho-thong-minh',
  'smartwatch',
  'smartwatches',
  'tai-nghe',
  'tai-nghe-bluetooth',
  'tai-nghe-nhet-tai',
  'tai-nghe-chup-tai',
  'tai-nghe-gaming',
  'am-thanh',
  'thiet-bi-am-thanh',
  'loa',
  'earbuds',
  'phu-kien',
  'phu-kien-di-dong',
  'linh-kien',
  'linh-kien-may-tinh',
  'man-hinh',
  'man-hinh-may-tinh',
  'pc',
  'pc-gaming',
  'pc-van-phong-do-hoa',
  'may-tinh-de-ban',
  'gaming-gear',
  'tivi',
  'tu-lanh',
  'may-giat',
  'may-lanh',
  'gia-dung',
  'dien-gia-dung',
  'dien-may',
  'sim-so',
  'san-pham',
  'products',
  'product',
  'apple',
  'apple-iphone',
  'apple-ipad',
  'apple-watch',
  'iphone',
  'ipad',
  'macbook',
  'watch',
  'airpods',
]);

const MEDIAMART_ALLOWED_CATEGORY_PREFIXES = new Set([
  'smartphones',
  'dien-thoai',
  'dien-thoai-di-dong',
  'laptop',
  'may-tinh-xach-tay',
  'macbook',
  'may-tinh-bang',
  'tablet',
  'ipad',
  'smartwatch',
  'dong-ho-thong-minh',
  'tai-nghe',
  'san-pham',
  'products',
]);

const HACOM_CATEGORY_BRAND_SLUG_REGEX =
  /^(?:laptop-(?:asus(?:-(?:vivobook|zenbook|tuf|rog|expertbook|proart))?|dell(?:-(?:inspiron|vostro|xps|latitude|alienware|precision))?|acer(?:-(?:aspire|nitro|swift|predator|travelmate))?|lenovo(?:-(?:thinkpad|thinkbook|ideapad|legion|loq|yoga))?|hp(?:-(?:pavilion|victus|omen|envy|probook|elitebook|omnibook))?|msi(?:-(?:modern|katana|cyborg|prestige|stealth|raider|thin|sword))?|apple(?:-(?:macbook|macbook-air|macbook-pro))?|lg(?:-gram)?|gigabyte(?:-(?:aorus|aero|gaming))?)|may-tinh-nguyen-bo-theo-hang|may-tinh-mini-da-dung)$/i;

const CLICKBUY_NON_PRODUCT_SLUG_REGEX =
  /^(?:dien-thoai-(?:iphone|samsung|xiaomi|oppo|vivo|realme|nokia|honor|asus|tcl|google|sony|tecno|infinix|masstel|itel)|(?:iphone|samsung|dien-thoai|ipad|macbook|apple-watch)-cu|thay-pin|ep-kinh|google-pixel|trang)$/i;

const VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS = new Set([
  'dien-thoai',
  'may-tinh-bang',
  'tablet',
  'laptop',
  'may-tinh-xach-tay',
  'dong-ho-thong-minh',
  'dong-ho',
  'apple-watch',
  'smartwatch',
  'tai-nghe',
  'am-thanh',
  'loa',
  'phu-kien',
  'man-hinh',
  'pc',
  'tivi',
  'san-pham',
  'products',
]);

const VIETTELSTORE_NON_PRODUCT_PREFIXES = new Set([
  'tra-gop',
  'so-sanh',
  'so-sanh-san-pham',
  'tin-tuc',
  'chuyen-muc-tin',
  'landing',
  'khuyen-mai',
  'site',
  'he-thong-sieu-thi',
  'sieu-thi',
  'ho-tro',
  'tuyen-dung',
  'account',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'auth',
  'captcha',
  'challenge',
  'cart',
  'gio-hang',
  'dtdd',
  'mtb',
  'tim-kiem',
  'ket-qua-tim-kiem',
]);

const VIETTELSTORE_CATEGORY_SLUG_REGEX =
  /^(?:dtdd(?:-|$)|mtb(?:-|$)|laptop-(?:apple|asus|acer|dell|hp|lenovo|msi|lg)$|phu-kien-o-to$|bao-da-op-lung$|tam-dan$)/i;

const ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'template',
  'templates',
  'includes',
  'user',
  'order',
  'don-hang',
  'rss',
  'sitemap',
  'robots.txt',
]);

const ANPHAT_INFO_SUFFIX_REGEX =
  /(?:^|-)(?:he-thong-showroom|tin-khuyen-mai|tin-tuc|khuyen-mai|bao-hanh|chinh-sach|huong-dan|lien-he|tuyen-dung|gioi-thieu|pc-an-phat)$/i;

const ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX =
  /(?:^|[-/_])(?:laptop|may-tinh-xach-tay|macbook|ipad|may-tinh-bang|tablet|galaxy-tab|redmi-pad|xiaomi-pad|matepad|lenovo-tab|apple-watch|galaxy-watch|dong-ho|smartwatch|garmin|amazfit|tai-nghe|airpods|earbuds|galaxy-buds|redmi-buds|headphone|headset)(?:[-/_]|$)/i;

const ANPHAT_SMARTPHONE_SLUG_REGEX =
  /(?:^(?:dien-thoai|iphone|smartphone)(?:-|_|$)|(?:^|[-/_])(?:iphone-\d+|galaxy-(?:s\d+|z-(?:fold|flip)|a\d+|m\d+)|redmi-(?:note|\d+)|poco-[xfmc]\d+|oppo-(?:reno|find)|vivo-[vxyt]\d+|realme-(?:c\d+|gt|\d+)|xiaomi-\d+|google-pixel-\d+)(?:[-/_]|$))/i;

function isExcludedAnPhatPhoneSlug(slugLower: string): boolean {
  if (ANPHAT_DESK_PHONE_SLUG_REGEX.test(slugLower)) return true;
  if (/^(?:dien-thoai|iphone|smartphone)(?:-|_|$)/i.test(slugLower)) {
    return true;
  }
  return (
    ANPHAT_SMARTPHONE_SLUG_REGEX.test(slugLower) &&
    !ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX.test(slugLower)
  );
}

function sha1Hex10(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp =
        ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0')
  ).slice(0, 10);
}

const ANPHAT_NON_SLUG_CHAR_RE = /[^a-z0-9-]/g;

/**
 * Encodes an An Phat Computer URL slug/path into canonical `ap-<slug>` format
 * (`<= 128` chars, matching `AnPhatScraper.sanitizeAnPhatItemId` in `DOS/Rate-Services`).
 */
export function sanitizeAnPhatItemId(rawKey: string): string {
  if (typeof rawKey !== 'string') return '';
  const cleaned = trimOuterSlashes(sanitizeLoneSurrogates(rawKey).trim());
  if (!cleaned) return '';
  const normalized = cleaned
    .toLowerCase()
    .replace(ANPHAT_NON_SLUG_CHAR_RE, (ch) => {
      const hex = ch.codePointAt(0)?.toString(16).padStart(2, '0') ?? '00';
      return `_${hex}`;
    });
  if (!normalized) return '';
  const maxSlugLen = 125;
  if (normalized.length <= maxSlugLen) {
    return `ap-${normalized}`;
  }
  const digest = sha1Hex10(normalized);
  const keepLen = Math.max(1, maxSlugLen - digest.length - 1);
  let trimmed = trimTrailingSlugSeparators(normalized.slice(0, keepLen));
  if (!trimmed) trimmed = normalized.slice(0, keepLen);
  return `ap-${trimmed}-${digest}`;
}

function extractValidRetailItemSlug(
  retailPlatform: NonNullable<ParsedEcommerceUrl['platform']>,
  segments: readonly string[]
): string | null {
  if (segments.length === 0) return null;

  for (const seg of segments) {
    const strippedSeg = seg
      .toLowerCase()
      .replace(/\.(?:html|htm|aspx|ashx|axd|php)$/i, '');
    if (
      RETAIL_AUTH_SEGMENT_REGEX.test(strippedSeg) ||
      RETAIL_AUTH_SEGMENT_REGEX.test(seg)
    ) {
      return null;
    }
  }

  const firstRawLower = segments[0]!.toLowerCase();
  const firstSegLower = firstRawLower.replace(/\.html?$/i, '');
  const lastRaw = segments[segments.length - 1]!;
  if (RETAIL_STATIC_ASSET_EXT_REGEX.test(lastRaw)) {
    return null;
  }
  if (
    (retailPlatform === 'nguyenkim' || retailPlatform === 'pico') &&
    /\.(?:c|b)$/i.test(lastRaw)
  ) {
    return null;
  }

  const isCollectionProductPath =
    segments.length === 4 &&
    firstSegLower === 'collections' &&
    segments[2]!.toLowerCase() === 'products';

  if (retailPlatform === 'gearvn') {
    if (
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'memoryzone') {
    if (
      segments.length !== 1 &&
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'mediamart') {
    if (
      segments.length !== 2 ||
      !MEDIAMART_ALLOWED_CATEGORY_PREFIXES.has(firstSegLower)
    ) {
      return null;
    }
  } else if (
    retailPlatform === 'tgdd' ||
    retailPlatform === 'dienmayxanh' ||
    retailPlatform === 'topzone'
  ) {
    if (segments.length < 2) return null;
  } else if (retailPlatform === 'cellphones') {
    // CellphoneS product pages sit at the root (DOS/Rate#1246).
    if (segments.length > 1) return null;
  } else if (
    retailPlatform === 'nguyenkim' ||
    retailPlatform === 'shopdunk' ||
    retailPlatform === 'hacom' ||
    retailPlatform === 'clickbuy' ||
    retailPlatform === 'pico'
  ) {
    if (
      segments.length !== 1 &&
      !(
        segments.length === 2 &&
        (firstSegLower === 'products' || firstSegLower === 'san-pham')
      )
    ) {
      return null;
    }
  } else if (retailPlatform === 'viettelstore') {
    if (segments.length > 2) return null;
    if (segments.length === 2) {
      if (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(firstSegLower)) return null;
      const leafLower = lastRaw.toLowerCase().replace(/\.html?$/i, '');
      const hasPid = /(?:^|-)pid[1-9]\d{1,14}$/i.test(leafLower);
      if (
        !VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS.has(firstSegLower) &&
        !hasPid
      ) {
        return null;
      }
    }
  } else if (retailPlatform === 'anphatpc') {
    const hasHtmlExt = /\.html?$/i.test(lastRaw);
    const isDirectRoutePrefix =
      segments.length === 2 &&
      (firstSegLower === 'products' || firstSegLower === 'san-pham');
    if (!hasHtmlExt && !isDirectRoutePrefix) return null;
    if (
      firstRawLower.startsWith('ajax') ||
      firstRawLower.endsWith('.php') ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstRawLower) ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower) ||
      RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
    ) {
      return null;
    }
    if (segments.some((s) => /_dm\d+$/i.test(s.replace(/\.html?$/i, '')))) {
      return null;
    }
    if (segments.length > 1 && !isDirectRoutePrefix) {
      const lastClean = lastRaw.replace(/\.html?$/i, '');
      if (!lastClean) return null;
      const keyParts: string[] = [];
      for (let i = 0; i < segments.length - 1; i += 1) {
        appendItem(keyParts, segments[i]!);
      }
      appendItem(keyParts, lastClean);
      const rawKey = keyParts.join('/');
      const rawKeyLower = rawKey.toLowerCase();
      if (
        rawKey.length < 3 ||
        rawKey.length > 512 ||
        rawKeyLower.includes('..') ||
        isExcludedAnPhatPhoneSlug(rawKeyLower) ||
        RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(rawKeyLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastClean.toLowerCase())
      ) {
        return null;
      }
      return sanitizeAnPhatItemId(rawKey) || null;
    }
  }

  if (
    !isCollectionProductPath &&
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
  ) {
    return null;
  }

  const lastSeg = lastRaw.replace(/\.html?$/i, '') || null;
  const lastSegLower = (lastSeg || '').toLowerCase();
  const vtsHasPid =
    retailPlatform === 'viettelstore' &&
    /(?:^|-)pid[1-9]\d{1,14}$/i.test(lastSegLower);
  if (
    !lastSeg ||
    lastSeg.length < 2 ||
    lastSeg.length > 256 ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(lastSegLower) ||
    lastSegLower.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|default|index|home|trang-chu|404|page-not-found|error)$/i.test(
      lastSegLower
    ) ||
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(lastSegLower) ||
    RETAIL_CATEGORY_ROOT_SLUGS.has(lastSegLower) ||
    RETAIL_BRAND_LISTING_SLUGS.has(lastSegLower) ||
    RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
    isSeriesListingSlug(lastSegLower) ||
    (retailPlatform === 'hacom' &&
      HACOM_CATEGORY_BRAND_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'clickbuy' &&
      CLICKBUY_NON_PRODUCT_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'viettelstore' &&
      !vtsHasPid &&
      (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(lastSegLower) ||
        VIETTELSTORE_CATEGORY_SLUG_REGEX.test(lastSegLower))) ||
    (retailPlatform === 'anphatpc' &&
      (isExcludedAnPhatPhoneSlug(lastSegLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastSegLower)))
  ) {
    return null;
  }

  if (retailPlatform === 'anphatpc' && lastSeg.length > 120) {
    return sanitizeAnPhatItemId(lastSeg) || null;
  }

  return lastSeg.length <= 120 ? lastSeg : null;
}

const HTTP_PROTOCOL_RE = /^https?:\/\//i;
const POSITIVE_NUMERIC_ID_RE = /^[1-9]\d*$/;
const RATE_INTERNAL_SLUG_RE = new RegExp(
  `\\/(?:${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-z0-9-]+)`,
  'i'
);
const VALID_RATE_INTERNAL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_RATE_INTERNAL_SLUG_RE =
  /^(?:0+|null|undefined|nan|infinity|true|false)$/i;

function toPositiveNumericId(
  val: string | undefined,
  minLen = 1,
  maxLen = 24
): string | null {
  if (!val || val.length < minLen || val.length > maxLen) return null;
  return POSITIVE_NUMERIC_ID_RE.test(val) ? val : null;
}

export function parseEcommerceUrlOrQuery(raw: string): ParsedEcommerceUrl {
  const trimmed = truncateUtf16Safe(
    safeString(raw).replace(CONTROL_CHARS_RE, '').trim(),
    2048
  );
  const hasHttpProtocol = HTTP_PROTOCOL_RE.test(trimmed);
  const hasKnownDomainToken = KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX.test(trimmed);
  const isUrl = hasHttpProtocol || hasKnownDomainToken;

  let parsedHost: string | null = null;
  let parsedPathname = trimmed;
  if (hasHttpProtocol || hasKnownDomainToken) {
    try {
      const parsed = new URL(
        hasHttpProtocol ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`
      );
      const candidateHost = parsed.hostname.toLowerCase();
      const isLoopback =
        candidateHost === 'localhost' || candidateHost === '127.0.0.1';
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        Boolean(parsed.username || parsed.password) ||
        !candidateHost ||
        candidateHost.startsWith('.') ||
        candidateHost.endsWith('.') ||
        candidateHost.includes('..') ||
        (!isLoopback &&
          parsed.port !== '' &&
          parsed.port !== '80' &&
          parsed.port !== '443')
      ) {
        return {
          isUrl: false,
          platform: null,
          platformShopId: null,
          platformItemId: null,
          internalSlug: null,
        };
      }
      parsedHost = candidateHost;
      parsedPathname = parsed.pathname;
    } catch {
      parsedHost = null;
    }
  }

  // If a full HTTP/HTTPS URL was supplied, verify host against known domains first
  if (parsedHost) {
    if (isDomainOrSubdomain(parsedHost, 'shopee.vn')) {
      const itemMatch =
        parsedPathname.match(/(?:a-)?i\.(\d+)\.(\d+)/i) ||
        parsedPathname.match(/\/(?:product|opaanlp)\/(\d+)\/(\d+)/i);
      if (itemMatch) {
        const shopId = toPositiveNumericId(itemMatch[1]);
        const itemId = toPositiveNumericId(itemMatch[2]);
        return {
          isUrl: true,
          platform: 'shopee',
          platformShopId: shopId && itemId ? shopId : null,
          platformItemId: shopId && itemId ? itemId : null,
          internalSlug: null,
        };
      }
      const shopMatch = parsedPathname.match(/\/shop\/(\d+)/i);
      if (shopMatch) {
        return {
          isUrl: true,
          platform: 'shopee',
          platformShopId: toPositiveNumericId(shopMatch[1]),
          platformItemId: null,
          internalSlug: null,
        };
      }
      return {
        isUrl: true,
        platform: 'shopee',
        platformShopId: null,
        platformItemId: null,
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'lazada.vn')) {
      const lazadaMatch = parsedPathname.match(/-i(\d+)(?:-s(\d+))?\.html/i);
      const itemId = toPositiveNumericId(lazadaMatch?.[1]);
      const skuId = toPositiveNumericId(lazadaMatch?.[2]);
      return {
        isUrl: true,
        platform: 'lazada',
        platformShopId: itemId ? skuId : null,
        platformItemId: itemId,
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'tiki.vn')) {
      const tikiMatch = parsedPathname.match(/-p(\d+)\.html/i);
      return {
        isUrl: true,
        platform: 'tiki',
        platformShopId: null,
        platformItemId: toPositiveNumericId(tikiMatch?.[1]),
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'tiktok.com')) {
      if (/\/video\/\d+/i.test(parsedPathname)) {
        return {
          isUrl: true,
          platform: 'tiktok',
          platformShopId: null,
          platformItemId: null,
          internalSlug: null,
        };
      }
      const prodMatch =
        parsedPathname.match(/\/product\/(\d+)/i) ||
        parsedPathname.match(/\/view\/product\/(\d+)/i) ||
        // TikTok Shop's newer product pages (DOS/Rate#1245).
        parsedPathname.match(/\/shop\/(?:[a-z]{2}\/)?pdp\/[^/]+\/(\d+)/i);
      const shopMatch = parsedPathname.match(/\/@([a-zA-Z0-9_.-]{1,64})/);
      const rawShopHandle = shopMatch?.[1] || null;
      const safeShopHandle =
        rawShopHandle &&
        /[a-zA-Z0-9]/.test(rawShopHandle) &&
        !rawShopHandle.startsWith('.') &&
        !rawShopHandle.endsWith('.') &&
        !rawShopHandle.includes('..')
          ? rawShopHandle
          : null;
      return {
        isUrl: true,
        platform: 'tiktok',
        platformShopId: safeShopHandle,
        platformItemId: toPositiveNumericId(prodMatch?.[1], 6, 24),
        internalSlug: null,
      };
    }

    const retailPlatform: ParsedEcommerceUrl['platform'] = isDomainOrSubdomain(
      parsedHost,
      'cellphones.com.vn'
    )
      ? 'cellphones'
      : isDomainOrSubdomain(parsedHost, 'thegioididong.com')
        ? 'tgdd'
        : isDomainOrSubdomain(parsedHost, 'dienmayxanh.com')
          ? 'dienmayxanh'
          : isDomainOrSubdomain(parsedHost, 'topzone.vn')
            ? 'topzone'
            : isDomainOrSubdomain(parsedHost, 'fptshop.com.vn')
              ? 'fptshop'
              : isDomainOrSubdomain(parsedHost, 'hoanghamobile.com')
                ? 'hoangha'
                : isDomainOrSubdomain(parsedHost, 'didongviet.vn')
                  ? 'didongviet'
                  : isDomainOrSubdomain(parsedHost, 'phongvu.vn')
                    ? 'phongvu'
                    : isDomainOrSubdomain(parsedHost, 'gearvn.com')
                      ? 'gearvn'
                      : isDomainOrSubdomain(parsedHost, 'nguyenkim.com')
                        ? 'nguyenkim'
                        : isDomainOrSubdomain(parsedHost, 'shopdunk.com')
                          ? 'shopdunk'
                          : isDomainOrSubdomain(parsedHost, 'hacom.vn')
                            ? 'hacom'
                            : isDomainOrSubdomain(parsedHost, 'clickbuy.com.vn')
                              ? 'clickbuy'
                              : isDomainOrSubdomain(
                                    parsedHost,
                                    'viettelstore.vn'
                                  )
                                ? 'viettelstore'
                                : isDomainOrSubdomain(parsedHost, 'pico.vn')
                                  ? 'pico'
                                  : isDomainOrSubdomain(
                                        parsedHost,
                                        'mediamart.vn'
                                      )
                                    ? 'mediamart'
                                    : isDomainOrSubdomain(
                                          parsedHost,
                                          'memoryzone.com.vn'
                                        )
                                      ? 'memoryzone'
                                      : isDomainOrSubdomain(
                                            parsedHost,
                                            'anphatpc.com.vn'
                                          )
                                        ? 'anphatpc'
                                        : null;

    if (retailPlatform) {
      const segments = parsedPathname
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      const validItemSlug = extractValidRetailItemSlug(
        retailPlatform,
        segments
      );
      return {
        isUrl: true,
        platform: retailPlatform,
        platformShopId: null,
        platformItemId: validItemSlug,
        internalSlug: null,
      };
    }

    if (
      isDomainOrSubdomain(parsedHost, 'rate.vn') ||
      parsedHost === 'localhost' ||
      parsedHost === '127.0.0.1'
    ) {
      const rateSlugMatch = parsedPathname.match(RATE_INTERNAL_SLUG_RE);
      if (rateSlugMatch) {
        const candidateSlug = (rateSlugMatch[1] || '').toLowerCase();
        const validSlug =
          VALID_RATE_INTERNAL_SLUG_RE.test(candidateSlug) &&
          !RESERVED_RATE_INTERNAL_SLUG_RE.test(candidateSlug)
            ? rateSlugMatch[1]!
            : null;
        if (validSlug) {
          return {
            isUrl: true,
            platform: 'rate',
            platformShopId: null,
            platformItemId: null,
            internalSlug: validSlug,
          };
        }
      }
    }

    // Full URL to an unknown/unrelated domain (e.g., https://google.com/search?q=shopee.vn or https://shopee.vn.evil.com/...)
    return {
      isUrl: true,
      platform: null,
      platformShopId: null,
      platformItemId: null,
      internalSlug: null,
    };
  }

  // Fallback for relative paths / raw product tokens without hostname
  const shopeeItemMatch =
    trimmed.match(/(?:a-)?i\.(\d+)\.(\d+)/i) ||
    trimmed.match(/\/(?:product|opaanlp)\/(\d+)\/(\d+)/i);
  if (shopeeItemMatch) {
    const shopId = toPositiveNumericId(shopeeItemMatch[1]);
    const itemId = toPositiveNumericId(shopeeItemMatch[2]);
    if (shopId && itemId) {
      return {
        isUrl: true,
        platform: 'shopee',
        platformShopId: shopId,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  const lazadaMatch = trimmed.match(/-i(\d+)(?:-s(\d+))?\.html/i);
  if (lazadaMatch) {
    const itemId = toPositiveNumericId(lazadaMatch[1]);
    const skuId = toPositiveNumericId(lazadaMatch[2]);
    if (itemId) {
      return {
        isUrl: true,
        platform: 'lazada',
        platformShopId: skuId,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  const tikiMatch = trimmed.match(/-p(\d+)\.html/i);
  if (tikiMatch) {
    const itemId = toPositiveNumericId(tikiMatch[1]);
    if (itemId) {
      return {
        isUrl: true,
        platform: 'tiki',
        platformShopId: null,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  // Rate.vn internal relative URL across all canonical categories
  const rateSlugMatch = trimmed.match(RATE_INTERNAL_SLUG_RE);
  if (rateSlugMatch) {
    const candidateSlug = (rateSlugMatch[1] || '').toLowerCase();
    const validSlug =
      VALID_RATE_INTERNAL_SLUG_RE.test(candidateSlug) &&
      !RESERVED_RATE_INTERNAL_SLUG_RE.test(candidateSlug)
        ? rateSlugMatch[1]!
        : null;
    if (validSlug) {
      return {
        isUrl: true,
        platform: 'rate',
        platformShopId: null,
        platformItemId: null,
        internalSlug: validSlug,
      };
    }
  }

  return {
    isUrl,
    platform: null,
    platformShopId: null,
    platformItemId: null,
    internalSlug: null,
  };
}

const ECOMMERCE_SLUG_NOISE_PHRASES_REGEX =
  /(?<=^|[\s,.|-])(?:điện thoại di động|dien thoai di dong|điện thoại|dien thoai|di động|di dong|smartphone|máy tính bảng|may tinh bang|tablet|máy tính xách tay|may tinh xach tay|laptop|đồng hồ thông minh|dong ho thong minh|smartwatch|tai nghe bluetooth true wireless|tai nghe bluetooth không dây|tai nghe bluetooth khong day|tai nghe chụp tai chống ồn|tai nghe chup tai chong on|tai nghe bluetooth|tai nghe không dây|tai nghe khong day|tai nghe true wireless|tai nghe nhét tai|tai nghe nhet tai|tai nghe(?!\s+(?:có dây|co day))|earbuds|chính hãng vn\/a|chinh hang vn a|chinh hang vna|chính hãng|chinh hang|vn\/a|vn a|vna|fullbox|mới 100%|moi 100%|moi 100|nguyên seal|nguyen seal|trả góp 0%|tra gop 0%|trả góp|tra gop|bảo hành \d+ tháng|bao hanh \d+ thang|bảo hành chính hãng|bao hanh chinh hang|freeship|hoả tốc|hỏa tốc|hoa toc|giá rẻ|gia re|nhập khẩu|nhap khau|quốc tế|quoc te)(?=$|[\s,.|-])/giu;

const ECOMMERCE_NOISE_DELIMITER_CHAR_RE = /^[\s,.|-]$/u;

/**
 * Strips delimited e-commerce noise phrases and any contiguous run of leading
 * delimiters (`[\s,.|-]+`) in linear time so multi-delimiter boundaries behave
 * identically without a polynomial prefix quantifier.
 */
function stripDelimitedNoisePhrases(text: string): string {
  ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.lastIndex = 0;
  try {
    let out = '';
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.exec(text)) !== null) {
      let prefixEnd = match.index;
      while (
        prefixEnd > cursor &&
        ECOMMERCE_NOISE_DELIMITER_CHAR_RE.test(text[prefixEnd - 1]!)
      ) {
        prefixEnd--;
      }
      out += `${text.slice(cursor, prefixEnd)} `;
      cursor = match.index + match[0].length;
    }
    if (cursor === 0) return text;
    return out + text.slice(cursor);
  } finally {
    ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.lastIndex = 0;
  }
}

export function stripEcommerceNoiseTokens(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  const withoutBrackets = sanitizeLoneSurrogates(rawText)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\[[^[\]]*\]/g, ' ')
    .replace(/\([^()]*\)/g, ' ');
  return stripDelimitedNoisePhrases(withoutBrackets)
    .replace(/\s+/g, ' ')
    .trim();
}

const ECOMMERCE_LEADING_CATEGORY_PREFIX_RE = new RegExp(
  `^\\/(?:products?|san-pham|dien-thoai|dien-thoai-di-dong|dtdd|may-tinh-bang|may-tinh-xach-tay|laptop|dong-ho-thong-minh|tai-nghe|${ALL_CANONICAL_CATEGORY_SLUGS.join('|')}|apple|iphone|ipad|macbook|watch|airpods)\\/`,
  'i'
);

/**
 * Extract a clean, human-readable product search keyword from an e-commerce product URL
 * across all 22 supported platforms (Shopee, Lazada, Tiki, TikTok Shop, CellphoneS,
 * TGDD, Điện Máy Xanh, TopZone, FPT Shop, Hoàng Hà, Di Động Việt, Phong Vũ,
 * GearVN, Nguyễn Kim, ShopDunk, HACOM, Clickbuy, Viettel Store, Pico, MediaMart,
 * MemoryZone, An Phát Computer).
 */
export function extractProductKeywordFromUrl(rawUrl?: string | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = sanitizeLoneSurrogates(rawUrl)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!trimmed || trimmed.length > 2048) return '';
  const hasHttpProtocol = HTTP_PROTOCOL_RE.test(trimmed);
  const hasKnownDomainToken = KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX.test(trimmed);
  if (!hasHttpProtocol && !hasKnownDomainToken) return '';

  try {
    const parsed = new URL(
      hasHttpProtocol ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`
    );
    const parsedHostLower = parsed.hostname.toLowerCase();
    const isLoopback =
      parsedHostLower === 'localhost' || parsedHostLower === '127.0.0.1';
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      Boolean(parsed.username || parsed.password) ||
      !parsedHostLower ||
      parsedHostLower.startsWith('.') ||
      parsedHostLower.endsWith('.') ||
      parsedHostLower.includes('..') ||
      (!isLoopback &&
        parsed.port !== '' &&
        parsed.port !== '80' &&
        parsed.port !== '443')
    ) {
      return '';
    }
    let decodedPathname = parsed.pathname;
    try {
      decodedPathname = sanitizeLoneSurrogates(
        decodeURIComponent(parsed.pathname)
      );
    } catch {
      decodedPathname = sanitizeLoneSurrogates(parsed.pathname);
    }

    const rawSegments = decodedPathname
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    const firstSegLower = (rawSegments[0] || '')
      .replace(/\.html?$/i, '')
      .toLowerCase();
    const isCollectionProductPath =
      rawSegments.length === 4 &&
      firstSegLower === 'collections' &&
      rawSegments[2]?.toLowerCase() === 'products';
    const rawLeaf = rawSegments[rawSegments.length - 1] || '';
    const vtsLeafLower = rawLeaf.toLowerCase().replace(/\.html?$/i, '');
    const vtsLeafHasPid = /(?:^|-)pid[1-9]\d{1,14}$/i.test(vtsLeafLower);
    if (
      (!isCollectionProductPath &&
        RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)) ||
      firstSegLower === 'shop' ||
      firstSegLower === 'opaanlp' ||
      firstSegLower === 'video' ||
      (isDomainOrSubdomain(parsedHostLower, 'mediamart.vn') &&
        (rawSegments.length !== 2 ||
          !MEDIAMART_ALLOWED_CATEGORY_PREFIXES.has(firstSegLower))) ||
      (isDomainOrSubdomain(parsedHostLower, 'viettelstore.vn') &&
        (rawSegments.length > 2 ||
          (rawSegments.length === 2 &&
            (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(firstSegLower) ||
              (!VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS.has(firstSegLower) &&
                !vtsLeafHasPid))) ||
          (!vtsLeafHasPid &&
            (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(vtsLeafLower) ||
              VIETTELSTORE_CATEGORY_SLUG_REGEX.test(vtsLeafLower))))) ||
      (isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
        (ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower) ||
          rawSegments.some((s) => /_dm\d+(?:\.html?)?$/i.test(s))))
    ) {
      return '';
    }
    if (
      RETAIL_STATIC_ASSET_EXT_REGEX.test(rawLeaf) ||
      /\.(?:c|b)$/i.test(rawLeaf) ||
      /_dm\d+(?:\.html?)?$/i.test(rawLeaf)
    ) {
      return '';
    }

    // Multi-segment An Phat Computer URLs embed `/` inside Apple part numbers
    // (e.g. `/apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za/a.html`);
    // flatten the full path before extracting keywords so the trailing `/a`
    // is never treated as a 1-character product slug.
    const effectivePath =
      isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
      rawSegments.length > 1 &&
      firstSegLower !== 'products' &&
      firstSegLower !== 'san-pham' &&
      /\.html?$/i.test(rawLeaf)
        ? `/${rawSegments.join('-').replace(/\.html?$/i, '')}`
        : decodedPathname;

    const cleanedPath = effectivePath
      .replace(/(?:\/a-i|-i|\/i)\.\d+\.\d+\/?$/i, '')
      .replace(/\/(?:product|opaanlp)\/\d+\/\d+\/?$/i, '')
      .replace(/\/(?:view\/)?product\/\d+\/?$/i, '')
      .replace(/(?:\/|-)i\d+(?:-s\d+)?\.html?$/i, '')
      .replace(/(?:\/|-)p\d+\.html?$/i, '')
      .replace(/--s\d+(?:\.html?)?$/i, '')
      .replace(/(?:_id|-pid)\d+(?:\.html?)?$/i, '')
      .replace(/\.html?$/i, '')
      .replace(/^\/collections\/[^/]+\/products\//i, '/')
      .replace(ECOMMERCE_LEADING_CATEGORY_PREFIX_RE, '/');
    const segments = cleanedPath.split('/').filter(Boolean);
    const rawLastSeg = segments[segments.length - 1] || '';
    const lastSeg = rawLastSeg.replace(/^\d{3,8}-(?=.*[a-z])/i, '');
    const lastSegLower = lastSeg.toLowerCase();
    if (
      !lastSeg ||
      lastSeg.length < 2 ||
      /^\d+$/.test(lastSeg) ||
      /^(?:a-)?i\.\d+\.\d+$/i.test(lastSeg) ||
      lastSeg.startsWith('@') ||
      RETAIL_CATEGORY_ROOT_SLUGS.has(lastSegLower) ||
      RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(lastSegLower) ||
      RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
      HACOM_CATEGORY_BRAND_SLUG_REGEX.test(lastSegLower) ||
      CLICKBUY_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
      ANPHAT_DESK_PHONE_SLUG_REGEX.test(lastSegLower) ||
      (isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
        isExcludedAnPhatPhoneSlug(lastSegLower)) ||
      /^(?:search|tim-kiem|result|product|products|view)$/.test(lastSegLower)
    ) {
      return '';
    }

    const spaceSeparated = lastSeg
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const stripped = stripEcommerceNoiseTokens(spaceSeparated);
    return stripped || spaceSeparated;
  } catch {
    return '';
  }
}

/**
 * The merchant risk split Rate Services writes (RS#708, DOS/Rate#1268): the
 * `review_risk_score` column is the combined risk, and the breakdown (which
 * metadata mirrors) carries `combined_risk_score` and the review-only
 * `review_risk_score`, measured over `total_reviews` (0 when none). A source
 * counts as the split only with numeric `combined_risk_score`,
 * `review_risk_score` and `total_reviews`: older metadata already carried a combined score next to a
 * review score, and keeps today's reading, as does an older breakdown. The
 * combined score is never below the column (`column`), should they drift.
 */
function sanitizeRiskScoreInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? normalizeZero(Math.max(0, Math.min(100, Math.round(raw))))
    : null;
}

export function storedRiskSplit(
  breakdown: unknown,
  metadata?: unknown,
  column?: unknown
): { combined: number; reviewOnly: number | null } | null {
  // The column breakdown, then the one nested in metadata, then metadata's
  // top level, as extractPersistedBreakdown reads them.
  const meta = isPlainRecord(metadata) ? metadata : null;
  const metaBreakdown = safeOwnProp(meta, 'review_risk_breakdown');
  const candidates = [
    isPlainRecord(breakdown) ? breakdown : null,
    isPlainRecord(metaBreakdown) ? metaBreakdown : null,
    meta,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const source = candidates[i];
    if (!source) continue;
    const combined = sanitizeRiskScoreInt(
      safeOwnProp(source, 'combined_risk_score')
    );
    const total = safeOwnProp(source, 'total_reviews');
    if (combined == null) continue;
    if (typeof total !== 'number' || !Number.isFinite(total)) continue;
    const reviewOnlyScore = sanitizeRiskScoreInt(
      safeOwnProp(source, 'review_risk_score')
    );
    if (reviewOnlyScore == null) continue;
    return {
      combined: normalizeZero(
        Math.max(combined, sanitizeRiskScoreInt(column) ?? 0)
      ),
      reviewOnly: total > 0 ? reviewOnlyScore : null,
    };
  }
  return null;
}

/**
 * Whether a merchant's review risk score may be shown as a measurement. A
 * breakdown that counts no analysed review (0, or a malformed count) means
 * the score is only a platform baseline: it is shown as "not enough data",
 * and is neither a low-risk filter match nor sorted as the lowest risk
 * (DOS/Rate#1249). A missing breakdown or count says nothing either way, so
 * a stored score stays (an offer's seller often carries no breakdown).
 */
export function hasReviewRiskEvidence(
  breakdown: { total_reviews?: unknown } | null | undefined
): boolean {
  if (!isPlainRecord(breakdown)) return true;
  const rawTotal = safeOwnProp(breakdown, 'total_reviews');
  if (rawTotal == null) return true;
  const total = parseFiniteNumericSpec(rawTotal);
  return Number.isFinite(total) && total > 0;
}

/**
 * A store's combined risk and trust (DOS/Rate#1484). A store with no DOSafe
 * score, no review evidence and no stored combined score has no score at all
 * (null), never risk 0 and "high trust 100/100". A stored combined score
 * alone (RS#708) is a signal too.
 *
 * With at least one signal the score is as before: the higher of the known
 * risks, where the review side keeps its platform baseline when no review was
 * analysed (#1249) and a stored combined score (the importer's split, RS#708)
 * stays a floor. An unknown DOSafe score adds nothing (its column default is
 * 0), so it never lowers the risk either. `baseRisk` is the merchants.risk_score
 * column, the DOSafe score's legacy home.
 */
export function merchantRiskFromSignals(signals: {
  dosafeKnown: boolean;
  dosafeRisk: number;
  baseRisk: number;
  reviewKnown: boolean;
  reviewRisk: number;
  storedCombined: number | null;
}): { risk_score: number | null; trust_score: number | null } {
  if (!isPlainRecord(signals)) {
    return { risk_score: null, trust_score: null };
  }
  const dosafeKnown = Boolean(safeOwnProp(signals, 'dosafeKnown'));
  const reviewKnown = Boolean(safeOwnProp(signals, 'reviewKnown'));
  const rawStoredCombined = safeOwnProp(signals, 'storedCombined');
  const storedCombined =
    typeof rawStoredCombined === 'number' && Number.isFinite(rawStoredCombined)
      ? normalizeZero(rawStoredCombined)
      : null;
  if (!dosafeKnown && !reviewKnown && storedCombined == null) {
    return { risk_score: null, trust_score: null };
  }
  let risk = 0;
  const reviewRisk = safeOwnProp(signals, 'reviewRisk');
  if (typeof reviewRisk === 'number' && Number.isFinite(reviewRisk)) {
    risk = Math.max(risk, reviewRisk);
  }
  if (storedCombined !== null) {
    risk = Math.max(risk, storedCombined);
  }
  if (dosafeKnown) {
    const dosafeRisk = safeOwnProp(signals, 'dosafeRisk');
    const baseRisk = safeOwnProp(signals, 'baseRisk');
    if (typeof dosafeRisk === 'number' && Number.isFinite(dosafeRisk)) {
      risk = Math.max(risk, dosafeRisk);
    }
    if (typeof baseRisk === 'number' && Number.isFinite(baseRisk)) {
      risk = Math.max(risk, baseRisk);
    }
  }
  const clampedRisk = normalizeZero(Math.min(100, Math.max(0, risk)));
  return {
    risk_score: clampedRisk,
    trust_score: normalizeZero(Math.max(0, 100 - clampedRisk)),
  };
}

/**
 * The DOSafe risk score a merchant card may show, or null when none is known:
 * a public payload's null, or a server-side summary flagged unknown (the
 * column's default 0). The same seller then reads alike before and after a
 * client fetch, and never as 0, the lowest risk (DOS/Rate#1465).
 */
export function knownDosafeRiskScore(merchant: {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (safeOwnProp(merchant, 'dosafe_risk_known') === false) return null;
  const raw = safeOwnProp(merchant, 'dosafe_risk_score');
  if (raw == null || raw === '') return null;
  const score = parseFiniteNumericSpec(raw);
  return Number.isFinite(score)
    ? normalizeZero(Math.min(100, Math.max(0, score)))
    : null;
}

/**
 * The review risk score a public payload carries: null when the store has no
 * analysed review to score (DOS/Rate#1258), else the score clamped to 0-100.
 */
export function reviewRiskScoreOrNull(merchant: {
  review_risk_score?: number | string | null;
  review_risk_breakdown?: { total_reviews?: unknown } | null;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (
    !hasReviewRiskEvidence(
      safeOwnProp(merchant, 'review_risk_breakdown') as
        { total_reviews?: unknown } | null | undefined
    )
  ) {
    return null;
  }
  const raw = safeOwnProp(merchant, 'review_risk_score');
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  const score = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(score)) return null;
  return normalizeZero(Math.max(0, Math.min(100, Math.round(score))));
}
