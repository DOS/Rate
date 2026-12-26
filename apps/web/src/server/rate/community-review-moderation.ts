import 'server-only';
import { isPlainRecord } from '@/lib/client-guards';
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
export const REJECTED_AUTHOR_PENDING_REASON =
  'Đánh giá đang chờ kiểm duyệt viên xem xét lại.';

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

const DEFAULT_COMMUNITY_AUTHOR_NAMES: ReadonlySet<string> = new Set([
  'người dùng rate',
  'rate user',
  'người dùng rate.vn',
  'rate.vn user',
]);

const AUTHOR_URL_OR_REDIRECT_RE =
  /(?:https?:\/\/|www\.|t\.me\/|zalo\.me\/|bit\.ly\/|tinyurl\.com\/|shopee\.ee\/|s\.shopee\.|fb\.com\/|facebook\.com\/|tiktok\.com\/|(?<![\p{L}\p{N}_])[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:com|vn|net|org|io|co|me|xyz|shop|store|site|info|link)(?![\p{L}\p{N}])(?:\/[^\s]*)?|inbox\s+zalo|li[eê]n\s+h[eệ]\s+zalo|nh[aắ]n\s+zalo|\btelegram\b|(?:^|[^\d])(?:\+?84|0)(?:3|5|7|8|9)(?:[\s.-]?\d){8}(?=$|[^\d]))/iu;

const URL_OR_REDIRECT_RE =
  /(?:https?:\/\/|www\.|t\.me\/|zalo\.me\/|bit\.ly\/|tinyurl\.com\/|shopee\.ee\/|s\.shopee\.|fb\.com\/|facebook\.com\/|tiktok\.com\/|(?<![\p{L}\p{N}_])[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:com|vn|net|org|io|xyz|site)(?![\p{L}\p{N}])(?:\/[^\s]*)?|(?<![\p{L}\p{N}_])[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:co|me|shop|store|info|link)\/[^\s]+|(?<![\p{L}\p{N}_])[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:co|me|shop|store|info|link)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}_])(?=(?:[\p{L}\p{N}-]*-))[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:co|me|shop|store|info|link)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}_])(?!(?:\d+(?:hz|mah|gb|tb|w|mm|cm|inch|k|g|p)|ip\d+)\.)(?=[\p{L}\p{N}-]*[0-9])[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.(?:me|shop|store|info|link)(?![\p{L}\p{N}])|inbox\s+zalo|li[eê]n\s+h[eệ]\s+zalo|nh[aắ]n\s+zalo|\btelegram\b|(?:^|[^\d])(?:\+?84|0)(?:3|5|7|8|9)(?:[\s.-]?\d){8}(?=$|[^\d]))/iu;

const REAL_ESTATE_BROKER_RE =
  /(?:c[aắ]t\s+l[oỗ]|gi[oỏ]\s+h[aà]ng\s+c[dđ]t|inbox\s+l[aấ]y\s+b[aả]ng\s+gi[aá]|h[oỗ]\s+tr[oợ]\s+vay\s+0%|booking\s+gi[uữ]\s+ch[oỗ]|chi[eế]t\s+kh[aấ]u\s+tr[uự]c\s+ti[eế]p)/i;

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
  if (typeof review.variation === 'string' && review.variation.trim()) {
    parts.push(review.variation.trim());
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

  const authorName =
    typeof input.review.author_name === 'string'
      ? input.review.author_name.normalize('NFC').trim()
      : '';
  const isDefaultAuthorName = DEFAULT_COMMUNITY_AUTHOR_NAMES.has(
    authorName.toLowerCase()
  );

  // 2. Deterministic content safety / spam / seeding checks (author_name is
  //    checked for URL/contact redirects and profanity, but excluded from
  //    empty-text and gibberish checks; platform default names are exempted
  //    from the bare-domain check).
  if (
    authorName &&
    !isDefaultAuthorName &&
    AUTHOR_URL_OR_REDIRECT_RE.test(authorName)
  ) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'seeding_fake',
      reason:
        'Phát hiện đường dẫn hoặc thông tin liên hệ ngoài luồng trong tên người gửi, chờ kiểm duyệt thủ công.',
      signals: ['author_url_or_redirect'],
      updateFlagRow: true,
    };
  }

  if (authorName && PROFANITY_RE.test(authorName)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: null,
      reason:
        'Phát hiện ngôn từ thiếu chuẩn mực trong tên người gửi, chờ kiểm duyệt thủ công.',
      signals: ['author_profanity'],
      updateFlagRow: true,
    };
  }

  const fullText = collectReviewText(input.review).normalize('NFC');
  if (!fullText) {
    return {
      decision: 'queue',
      verdict: 'unanalyzed',
      flagCategory: null,
      reason: 'Nội dung đánh giá trống, chờ kiểm duyệt thủ công.',
      signals: ['empty_text'],
      updateFlagRow: false,
    };
  }

  if (URL_OR_REDIRECT_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'seeding_fake',
      reason:
        'Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình.',
      signals: ['url_or_redirect'],
      updateFlagRow: true,
    };
  }

  if (REAL_ESTATE_BROKER_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'seeding_fake',
      reason:
        'Phát hiện nội dung môi giới hoặc quảng cáo ngoài luồng, loại khỏi điểm trung bình.',
      signals: ['broker_solicitation'],
      updateFlagRow: true,
    };
  }

  if (COIN_SPAM_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'low_value_coin_spam',
      reason:
        'Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình.',
      signals: ['coin_spam'],
      updateFlagRow: true,
    };
  }

  if (input.review.rating_star <= 2 && COMPETITOR_SABOTAGE_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: 'competitor_sabotage',
      reason: 'Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.',
      signals: ['competitor_sabotage'],
      updateFlagRow: true,
    };
  }

  if (PROFANITY_RE.test(fullText)) {
    return {
      decision: 'queue',
      verdict: 'suspicious',
      flagCategory: null,
      reason: 'Phát hiện ngôn từ thiếu chuẩn mực, chờ kiểm duyệt thủ công.',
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
        'Phát hiện nội dung lặp ký tự hoặc spam vô nghĩa, loại khỏi điểm trung bình.',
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

export type CommunityModerationPostgrestEnvelopeValidation<TData> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx?: boolean;
    };

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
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

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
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

function isTransientPostgrestErrorCode(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  try {
    const rawCode = (error as Record<string, unknown>).code;
    const code =
      typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    return code === 'PGRST002' || code === 'PGRST003';
  } catch {
    return false;
  }
}

function isSchemaOrMissingRpcEnvelopeError(error: unknown): boolean {
  try {
    if (
      isSchemaUnavailableError(error) ||
      isMissingRpcError(error as { code?: string })
    ) {
      return true;
    }
    if (!error || typeof error !== 'object') return false;
    const rawCode = (error as Record<string, unknown>).code;
    const code =
      typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    return code === '42883';
  } catch {
    return true;
  }
}

/**
 * Self-contained PostgREST envelope validator for community review moderation
 * queries and RPCs. Rejects non-plain envelopes and rows, throwing getters /
 * revoked proxies, sparse arrays, invalid HTTP statuses, transport-failure
 * `status: 0`, HTTP `1xx` (`< 200`), HTTP `204` empty-body responses, HTTP
 * `205` Reset Content, HTTP `3xx` (`300-399`), HTTP `429`, HTTP `5xx` (even
 * when `error` is null), error-less `4xx`, non-null `error`, and unexpected
 * `data` shapes.
 */
export function validateCommunityModerationPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: true }
): CommunityModerationPostgrestEnvelopeValidation<unknown[]>;
export function validateCommunityModerationPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: false }
): CommunityModerationPostgrestEnvelopeValidation<Record<
  string,
  unknown
> | null>;
export function validateCommunityModerationPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: 'rpc_row' }
): CommunityModerationPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown>
>;
export function validateCommunityModerationPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: boolean | 'rpc_row' }
): CommunityModerationPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
> {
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
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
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

  const parsedStatus = parseEnvelopeHttpStatus(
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

  // Reject HTTP 5xx before inspecting error codes so an upstream 5xx outage
  // cannot be misclassified as missing schema or empty queue.
  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject transport-failure `status: 0` (even when `error` is null) while
  // preserving non-schema network error payloads.
  if (status === 0) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 1xx informational statuses (100-199) so they never pass as
  // healthy 2xx or masquerade as missing-schema / missing-RPC errors.
  if (status !== null && status < 200) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 204 empty-body responses on all review moderation reads and
  // row-returning RPCs so empty gateway 204 responses never mask as empty
  // queues or stale 409 conflicts.
  if (status === 204) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 205 (Reset Content) so empty-body proxy responses fail closed
  // instead of masquerading as healthy moderation state.
  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 3xx redirect/not-modified statuses (300-399) so proxy
  // redirects or cached 304 responses never pass as healthy data or trigger
  // schema_unavailable fallbacks.
  if (status !== null && status >= 300 && status < 400) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 429 rate-limit outages before schema-unavailable checks.
  if (status === 429) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingRpcEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    return {
      ok: false,
      error: rawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  // Reject error-less 4xx responses (e.g. gateway 403/404) so they never
  // masquerade as healthy empty queues or schema-unavailable responses.
  if (status !== null && status >= 400) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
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

  if (options.expectArray === true) {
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
      status,
    };
  }

  if (options.expectArray === 'rpc_row') {
    const rpcArrayCheck = safeCheckEnvelopeArray(dataProp.value);
    if (!rpcArrayCheck.ok) {
      return {
        ok: false,
        error: new Error(
          'Expected row array or object data in PostgREST RPC response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (rpcArrayCheck.isArray) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Expected row array or object data in PostgREST RPC response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: validatedRows.rows,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected row array or object data in PostgREST RPC response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      status,
    };
  }

  if (dataProp.value === null) {
    return {
      ok: true,
      data: null,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected object or null data in PostgREST response envelope.'
      ),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    status,
  };
}

function isModerationEnvelopeOutageFailure(
  envelope: Extract<
    CommunityModerationPostgrestEnvelopeValidation<unknown>,
    { readonly ok: false }
  >
): boolean {
  return (
    envelope.malformed ||
    Boolean(envelope.errorLessNon2xx) ||
    envelope.status === 0 ||
    envelope.status === 204 ||
    envelope.status === 205 ||
    envelope.status === 429 ||
    (envelope.status !== null &&
      (!Number.isFinite(envelope.status) ||
        envelope.status < 200 ||
        (envelope.status >= 300 && envelope.status < 400) ||
        envelope.status >= 500)) ||
    isTransientPostgrestErrorCode(envelope.error)
  );
}

export function isSchemaUnavailableModerationEnvelopeFailure(
  envelope: Extract<
    CommunityModerationPostgrestEnvelopeValidation<unknown>,
    { readonly ok: false }
  >,
  options?: { readonly includeMissingRpc?: boolean }
): boolean {
  if (isModerationEnvelopeOutageFailure(envelope)) {
    return false;
  }
  try {
    if (
      options?.includeMissingRpc &&
      isMissingRpcError(envelope.error as { code?: string })
    ) {
      return true;
    }
    return isSchemaUnavailableError(envelope.error);
  } catch {
    return false;
  }
}

export function communityModerationPostgrestFailureStatus(
  envelope: Extract<
    CommunityModerationPostgrestEnvelopeValidation<unknown>,
    { readonly ok: false }
  >
): 500 | 503 {
  if (isModerationEnvelopeOutageFailure(envelope)) {
    return 503;
  }
  return 500;
}

export function extractCommitVerdictRow(
  data: unknown
): CommitCommunityVerdictRow | null {
  const arrCheck = safeCheckEnvelopeArray(data);
  if (!arrCheck.ok) return null;

  let raw: unknown;
  if (arrCheck.isArray) {
    const validatedRows = validatePlainRecordArray(data);
    if (!validatedRows.ok || validatedRows.rows.length === 0) {
      return null;
    }
    raw = validatedRows.rows[0];
  } else {
    raw = data;
  }

  if (!isSafePlainRecord(raw)) return null;

  const appliedProp = safeReadOwnEnvelopeProp(raw, 'applied');
  const reviewIdProp = safeReadOwnEnvelopeProp(raw, 'review_id');
  const masterProductIdProp = safeReadOwnEnvelopeProp(raw, 'master_product_id');
  const itemIdProp = safeReadOwnEnvelopeProp(raw, 'item_id');
  const verdictProp = safeReadOwnEnvelopeProp(raw, 'verdict');
  const flagCategoryProp = safeReadOwnEnvelopeProp(raw, 'flag_category');
  const includeInRatingProp = safeReadOwnEnvelopeProp(raw, 'include_in_rating');
  const reasonProp = safeReadOwnEnvelopeProp(raw, 'reason');
  const weightProp = safeReadOwnEnvelopeProp(raw, 'helpfulness_weight');

  if (
    !appliedProp.ok ||
    !reviewIdProp.ok ||
    !masterProductIdProp.ok ||
    !itemIdProp.ok ||
    !verdictProp.ok ||
    !flagCategoryProp.ok ||
    !includeInRatingProp.ok ||
    !reasonProp.ok ||
    !weightProp.ok
  ) {
    return null;
  }

  if (
    typeof appliedProp.value !== 'boolean' ||
    typeof reviewIdProp.value !== 'string'
  ) {
    return null;
  }

  const rawWeight = weightProp.value;
  const weight =
    typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? rawWeight
      : typeof rawWeight === 'string' &&
          rawWeight.trim() !== '' &&
          Number.isFinite(Number(rawWeight))
        ? Number(rawWeight)
        : null;

  return {
    applied: appliedProp.value,
    review_id: reviewIdProp.value,
    master_product_id:
      typeof masterProductIdProp.value === 'string'
        ? masterProductIdProp.value
        : null,
    item_id: typeof itemIdProp.value === 'string' ? itemIdProp.value : null,
    verdict: typeof verdictProp.value === 'string' ? verdictProp.value : null,
    flag_category:
      typeof flagCategoryProp.value === 'string'
        ? flagCategoryProp.value
        : null,
    include_in_rating:
      typeof includeInRatingProp.value === 'boolean'
        ? includeInRatingProp.value
        : null,
    reason: typeof reasonProp.value === 'string' ? reasonProp.value : null,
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
  /**
   * When false (e.g. after editing an existing review), clean reviews remain
   * pending in `/admin/moderation` instead of auto-approving. This preserves
   * the requirement that edits return to pending and prevents bypassing a
   * moderator's rejection by re-saving.
   */
  readonly allowAutoApprove?: boolean;
}

export interface AutoModerateCommunityReviewDeps {
  readonly adminClient?: PlacePhotosAdminClient | null;
  readonly revalidate?: RevalidateTagFn;
  readonly retryDelayMs?: number;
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

async function loadStoredReviewSnapshot(
  adminClient: PlacePhotosAdminClient,
  reviewId: string,
  fallback: ReviewItem
): Promise<ReviewItem | null> {
  const rate = adminClient.schema('rate');
  const [rawReviewRes, rawPtsRes] = await Promise.all([
    rate
      .from('reviews')
      .select(
        'author_name, rating_star, rating_exact, comment, verdict, variation'
      )
      .eq('id', reviewId)
      .maybeSingle(),
    rate
      .from('review_points')
      .select('criterion_key, kind, body')
      .eq('review_id', reviewId)
      .eq('method', 'writer'),
  ]);

  const reviewEnvelope = validateCommunityModerationPostgrestEnvelope(
    rawReviewRes,
    { expectArray: false }
  );
  const ptsEnvelope = validateCommunityModerationPostgrestEnvelope(rawPtsRes, {
    expectArray: true,
  });

  if (!reviewEnvelope.ok || !ptsEnvelope.ok || !reviewEnvelope.data) {
    return null;
  }

  const storedReview = reviewEnvelope.data;
  const points = ptsEnvelope.data;

  const pros: string[] = [];
  const cons: string[] = [];
  const criterionPoints: Record<string, { pros: string[]; cons: string[] }> =
    {};
  if (Array.isArray(points)) {
    for (const row of points) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const rec = row as Record<string, unknown>;
      const body = typeof rec.body === 'string' ? rec.body.trim() : '';
      if (!body) continue;
      const kind = rec.kind === 'con' ? 'con' : 'pro';
      const key =
        typeof rec.criterion_key === 'string' && rec.criterion_key.trim()
          ? rec.criterion_key.trim()
          : null;
      if (!key) {
        if (kind === 'pro') pros.push(body);
        else cons.push(body);
      } else {
        const bucket = criterionPoints[key] ?? { pros: [], cons: [] };
        if (kind === 'pro') bucket.pros.push(body);
        else bucket.cons.push(body);
        criterionPoints[key] = bucket;
      }
    }
  }

  return {
    ...fallback,
    author_name:
      typeof storedReview.author_name === 'string'
        ? storedReview.author_name
        : fallback.author_name,
    rating_star:
      typeof storedReview.rating_star === 'number'
        ? storedReview.rating_star
        : fallback.rating_star,
    rating_exact:
      typeof storedReview.rating_exact === 'number'
        ? storedReview.rating_exact
        : fallback.rating_exact,
    comment:
      typeof storedReview.comment === 'string' ? storedReview.comment : '',
    writer_verdict:
      typeof storedReview.verdict === 'string' ? storedReview.verdict : null,
    variation:
      typeof storedReview.variation === 'string'
        ? storedReview.variation
        : null,
    writer_pros: pros.length > 0 ? pros : fallback.writer_pros,
    writer_cons: cons.length > 0 ? cons : fallback.writer_cons,
    writer_criterion_points:
      Object.keys(criterionPoints).length > 0
        ? criterionPoints
        : fallback.writer_criterion_points,
  };
}

const DEFAULT_REJECTION_LOOKUP_RETRY_DELAY_MS = 50;

function isMissingRejectionSchemaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  // PostgREST PGRST002/PGRST003 are transient 503 connectivity/schema-cache
  // failures, not a missing schema.
  if (isTransientPostgrestErrorCode(error)) {
    return false;
  }
  return isSchemaUnavailableError(error);
}

type ActiveModerationRejectionStatus =
  'active' | 'none' | 'schema_unavailable' | 'transient_error';

type RejectionLookupAttemptResult =
  | { readonly status: 'active' | 'none' | 'schema_unavailable' }
  | {
      readonly status: 'transient_error';
      readonly stage: 'master_products' | 'review_moderation_rejections';
      readonly error: unknown;
    };

async function checkActiveModerationRejection(
  adminClient: PlacePhotosAdminClient,
  reviewId: string,
  userId: string,
  masterProductId: string | null | undefined,
  itemId: string | null | undefined,
  retryDelayMs = DEFAULT_REJECTION_LOOKUP_RETRY_DELAY_MS
): Promise<ActiveModerationRejectionStatus> {
  const cleanUserId = userId.trim();
  const cleanMasterId =
    typeof masterProductId === 'string' ? masterProductId.trim() : '';
  let cleanItemId = typeof itemId === 'string' ? itemId.trim() : '';
  if (!cleanUserId || (!cleanMasterId && !cleanItemId)) {
    return 'transient_error';
  }

  let masterResolved = Boolean(cleanItemId) || !cleanMasterId;

  const runAttempt = async (): Promise<RejectionLookupAttemptResult> => {
    // Resolve parent item_id when the caller only has masterProductId (e.g. v1
    // submit_community_review) so sibling-master rejections under the same item
    // are always caught.
    if (!masterResolved && cleanMasterId) {
      try {
        const rawMasterRes = await adminClient
          .schema('rate')
          .from('master_products')
          .select('item_id')
          .eq('id', cleanMasterId)
          .maybeSingle();
        const masterEnvelope = validateCommunityModerationPostgrestEnvelope(
          rawMasterRes,
          { expectArray: false }
        );
        if (!masterEnvelope.ok) {
          if (isSchemaUnavailableModerationEnvelopeFailure(masterEnvelope)) {
            return { status: 'schema_unavailable' };
          }
          return {
            status: 'transient_error',
            stage: 'master_products',
            error: masterEnvelope.error,
          };
        }
        const masterRow = masterEnvelope.data;
        if (
          masterRow &&
          typeof masterRow.item_id === 'string' &&
          masterRow.item_id.trim()
        ) {
          cleanItemId = masterRow.item_id.trim();
        }
        masterResolved = true;
      } catch (error) {
        if (isMissingRejectionSchemaError(error)) {
          return { status: 'schema_unavailable' };
        }
        return {
          status: 'transient_error',
          stage: 'master_products',
          error,
        };
      }
    }

    const scopeFilters: string[] = [];
    if (cleanMasterId) {
      scopeFilters.push(`master_product_id.eq.${cleanMasterId}`);
    }
    if (cleanItemId) {
      scopeFilters.push(`item_id.eq.${cleanItemId}`);
    }

    try {
      const rawRejectionsRes = await adminClient
        .schema('rate')
        .from('review_moderation_rejections')
        .select('id')
        .in('author_key', [cleanUserId, `user:${cleanUserId}`])
        .is('cleared_at', null)
        .or(scopeFilters.join(','))
        .limit(1);
      const rejectionsEnvelope = validateCommunityModerationPostgrestEnvelope(
        rawRejectionsRes,
        { expectArray: true }
      );
      if (!rejectionsEnvelope.ok) {
        if (isSchemaUnavailableModerationEnvelopeFailure(rejectionsEnvelope)) {
          return { status: 'schema_unavailable' };
        }
        return {
          status: 'transient_error',
          stage: 'review_moderation_rejections',
          error: rejectionsEnvelope.error,
        };
      }
      return {
        status: rejectionsEnvelope.data.length > 0 ? 'active' : 'none',
      };
    } catch (error) {
      if (isMissingRejectionSchemaError(error)) {
        return { status: 'schema_unavailable' };
      }
      return {
        status: 'transient_error',
        stage: 'review_moderation_rejections',
        error,
      };
    }
  };

  const firstAttempt = await runAttempt();
  if (firstAttempt.status !== 'transient_error') {
    return firstAttempt.status;
  }

  log.warn(
    'transient error checking active moderation rejection; retrying once',
    {
      reviewId,
      stage: firstAttempt.stage,
      attempt: 1,
      error: serializeError(firstAttempt.error),
    }
  );

  if (retryDelayMs > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, retryDelayMs);
    });
  }

  const secondAttempt = await runAttempt();
  if (secondAttempt.status !== 'transient_error') {
    return secondAttempt.status;
  }

  log.error(
    'failed to check active moderation rejection after retry; failing closed on auto-approval',
    {
      reviewId,
      stage: secondAttempt.stage,
      attempts: 2,
      error: serializeError(secondAttempt.error),
    }
  );
  return 'transient_error';
}

async function hasRecentDeletedSubmission(
  adminClient: PlacePhotosAdminClient,
  userId: string
): Promise<boolean> {
  if (!userId.trim()) return true;
  try {
    const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const rawDeletedRes = await adminClient
      .schema('rate')
      .from('review_deleted_submissions')
      .select('review_id')
      .eq('author_user_id', userId)
      .gt('submitted_at', cutoffIso)
      .limit(1);
    const deletedEnvelope = validateCommunityModerationPostgrestEnvelope(
      rawDeletedRes,
      { expectArray: true }
    );
    if (!deletedEnvelope.ok) {
      log.warn(
        'failed to check review_deleted_submissions; queueing review for manual moderation',
        {
          status: deletedEnvelope.status,
          malformed: deletedEnvelope.malformed,
          error: serializeError(deletedEnvelope.error),
        }
      );
      return true;
    }
    return deletedEnvelope.data.length > 0;
  } catch (error) {
    log.warn(
      'unexpected error checking review_deleted_submissions; queueing review for manual moderation',
      { error: serializeError(error) }
    );
    return true;
  }
}

/**
 * Runs deterministic hybrid auto-moderation immediately after a community
 * review is submitted or edited. Reads `(generation, input_hash)` first, then
 * loads and evaluates the stored review + `review_points` snapshot so the
 * `(generation, input_hash)` CAS guard covers the exact content evaluated.
 * Fails open if `service_role` credentials or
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

  const allowAutoApprove = params.allowAutoApprove !== false;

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
    // 1. Read the current (generation, input_hash) BEFORE loading content so
    //    any concurrent edit bumps generation and causes the commit RPC to
    //    reject this evaluation as stale.
    const rawFlagRes = await adminClient
      .schema('rate')
      .from('review_flags')
      .select(
        'generation, input_hash, verdict, flag_category, include_in_rating, reason'
      )
      .eq('review_id', params.reviewId)
      .maybeSingle();

    const flagEnvelope = validateCommunityModerationPostgrestEnvelope(
      rawFlagRes,
      { expectArray: false }
    );

    if (!flagEnvelope.ok) {
      if (!isSchemaUnavailableModerationEnvelopeFailure(flagEnvelope)) {
        log.warn('failed to load review_flags for auto-moderation', {
          reviewId: params.reviewId,
          status: flagEnvelope.status,
          malformed: flagEnvelope.malformed,
          error: serializeError(flagEnvelope.error),
        });
      }
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    const flagRow = flagEnvelope.data;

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
        decision: 'queue',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    // 2. Load the stored review + writer review_points snapshot so preserved
    //    fields (e.g. omitted criterionPoints on PATCH) and variation are
    //    always evaluated before committing. If the snapshot cannot be read,
    //    fail-open by leaving the review pending rather than evaluating
    //    potentially stale request data against the live generation.
    const snapshot = await loadStoredReviewSnapshot(
      adminClient,
      params.reviewId,
      params.review
    );
    if (!snapshot) {
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }

    const evaluation = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: flagRow.verdict,
      dbFlagCategory:
        typeof flagRow.flag_category === 'string'
          ? flagRow.flag_category
          : params.dbFlagCategory,
      dbReason:
        typeof flagRow.reason === 'string' ? flagRow.reason : params.dbReason,
      review: snapshot,
    });

    const evaluatorFlagsSuspicious =
      evaluation.decision === 'queue' && evaluation.updateFlagRow;

    let commitVerdict: 'authentic' | 'suspicious';
    let commitFlagCategory: ReviewFlagCategory | null;
    let commitIncludeInRating: boolean;
    let commitReason: string | null;
    let commitProbability: number;
    let finalDecision: 'approve' | 'queue';

    if (evaluatorFlagsSuspicious) {
      commitVerdict = 'suspicious';
      commitFlagCategory = evaluation.flagCategory;
      commitIncludeInRating = false;
      commitReason = evaluation.reason;
      commitProbability = 0.75;
      finalDecision = 'queue';
    } else {
      // Check active rejection ledger BEFORE `!allowAutoApprove` and
      // `!evaluation.updateFlagRow` early returns so an author whose review
      // was rejected cannot make it publicly visible again as `unanalyzed`
      // by editing or deleting + resubmitting (DOS/Rate#4662).
      // Silent fail-open applies strictly to missing schema (`schema_unavailable`)
      // before DOS/DOS.Me#3242 deploys; transient DB/network errors are retried
      // once and logged at `error` level while still failing closed on
      // auto-approval (DOS/Rate#4668).
      const rejectionStatus = await checkActiveModerationRejection(
        adminClient,
        params.reviewId,
        params.userId,
        params.masterProductId,
        params.itemId,
        deps?.retryDelayMs
      );

      if (rejectionStatus === 'active') {
        commitVerdict = 'suspicious';
        commitFlagCategory = null;
        commitIncludeInRating = false;
        commitReason = REJECTED_AUTHOR_PENDING_REASON;
        commitProbability = 0.75;
        finalDecision = 'queue';
      } else {
        if (!evaluation.updateFlagRow) {
          return {
            decision: evaluation.decision,
            applied: false,
            revalidated: false,
            review: params.review,
          };
        }

        const isApprove = evaluation.decision === 'approve';
        if (isApprove && !allowAutoApprove) {
          return {
            decision: 'queue',
            applied: false,
            revalidated: false,
            review: params.review,
          };
        }

        // Prevent delete + resubmit within 24h from bypassing manual review,
        // and fail closed on auto-approval when rejection lookup failed or
        // schema is unavailable.
        if (
          isApprove &&
          (rejectionStatus === 'schema_unavailable' ||
            rejectionStatus === 'transient_error' ||
            (await hasRecentDeletedSubmission(adminClient, params.userId)))
        ) {
          return {
            decision: 'queue',
            applied: false,
            revalidated: false,
            review: params.review,
          };
        }

        commitVerdict = 'authentic';
        commitFlagCategory = null;
        commitIncludeInRating = true;
        commitReason = null;
        commitProbability = 0;
        finalDecision = 'approve';
      }
    }

    const rawRpcRes = await adminClient
      .schema('rate')
      .rpc('commit_community_review_verdict', {
        p_review_id: params.reviewId,
        p_generation: flagRow.generation,
        p_input_hash: flagRow.input_hash,
        p_verdict: commitVerdict,
        p_flag_category: commitFlagCategory as unknown as string,
        p_include_in_rating: commitIncludeInRating,
        p_reason: commitReason as unknown as string,
        p_probability: commitProbability,
        p_signals: {},
        p_detector: COMMUNITY_MODERATION_DETECTOR,
        p_detector_version: COMMUNITY_MODERATION_AUTO_VERSION,
      });

    const rpcEnvelope = validateCommunityModerationPostgrestEnvelope(
      rawRpcRes,
      { expectArray: 'rpc_row' }
    );

    if (!rpcEnvelope.ok) {
      if (
        isSchemaUnavailableModerationEnvelopeFailure(rpcEnvelope, {
          includeMissingRpc: true,
        })
      ) {
        log.warn(
          'commit_community_review_verdict RPC unavailable; leaving review pending',
          { reviewId: params.reviewId }
        );
      } else {
        log.warn(
          'commit_community_review_verdict failed; leaving review pending',
          {
            reviewId: params.reviewId,
            status: rpcEnvelope.status,
            malformed: rpcEnvelope.malformed,
            error: serializeError(rpcEnvelope.error),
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

    const committed = extractCommitVerdictRow(rpcEnvelope.data);
    if (!committed) {
      log.warn(
        'commit_community_review_verdict returned malformed payload; leaving review pending',
        { reviewId: params.reviewId }
      );
      return {
        decision: 'skipped',
        applied: false,
        revalidated: false,
        review: params.review,
      };
    }
    if (!committed.applied) {
      return {
        decision: finalDecision,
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
    if (commitIncludeInRating && (targetMasterId || targetItemId)) {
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
      decision: finalDecision,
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
