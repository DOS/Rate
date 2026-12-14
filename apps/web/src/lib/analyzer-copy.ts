/**
 * The review analyzer (apps/importer/src/shopee/ai-review-analyzer.ts) stores
 * Vietnamese prose in the database: review flag reasons, the default analysis
 * summary and a default pro; the community review RPCs write two more reasons. The templated ones are recognised here so the UI
 * can show them in the active locale (DOS/Rate#647). Anything else, such as
 * free text written by the LLM pass, is returned as Vietnamese text so the UI
 * can mark its language instead of passing it off as a translation.
 * The Vietnamese messages may word a template more plainly than the stored
 * text (no "seeding", DOS/Rate#656); the patterns below match the stored text.
 */
import { scopeLlmReviewSummary } from '@repo/shared-data/rules';
import { isVietnamese } from './content-lang';

export type AnalyzerCopyKey =
  | 'reasonAuthentic'
  | 'reasonSabotage'
  | 'reasonBombing'
  | 'reasonDuplicateSeeding'
  | 'reasonCopiedSeeding'
  | 'reasonRatingOnly'
  | 'reasonCoinSpam'
  | 'reasonShippingOnly'
  | 'reasonContradiction'
  | 'reasonCommunityDownvoted'
  | 'reasonCommunityPending'
  | 'reasonCommunityAccepted'
  | 'reasonCommunityCoinSpam'
  | 'reasonCommunityAdLink'
  | 'reasonCommunityCompetitor'
  | 'reasonCommunityTooShort'
  | 'reasonCommunityCoinSpamExcluded'
  | 'reasonCommunityAdLinkExcluded'
  | 'reasonCommunityCompetitorExcluded'
  | 'reasonCommunityTooShortExcluded'
  | 'summaryDefault'
  | 'summaryNoAuthentic'
  | 'proPositiveFeedback';

export type AnalyzerCopy =
  | { key: AnalyzerCopyKey; values: Record<string, string | number> }
  | { text: string; lang?: 'vi' };

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHOLE_NUMBER_RE = /^\d+$/;
const PLACEHOLDER_GLOBAL_RE = /\{(\w+)\}/g;

// Each pattern mirrors one string the analyzer writes; named groups become
// message values. Keep in sync with ai-review-analyzer.ts.
const TEMPLATES: ReadonlyArray<readonly [RegExp, AnalyzerCopyKey]> = [
  [/^Đánh giá chi tiết, hợp lệ từ người dùng thực tế\.$/u, 'reasonAuthentic'],
  [
    /^Phát hiện dấu hiệu đối thủ cạnh tranh không lành mạnh \/ điều hướng sang nơi bán khác\.$/u,
    'reasonSabotage',
  ],
  [
    /^Đánh giá khi chưa sử dụng sản phẩm\/dịch vụ \(hủy đơn hoặc hiệu ứng đám đông\)\.$/u,
    'reasonBombing',
  ],
  [
    /^Nội dung văn mẫu seeding trùng lặp giữa (?<count>\d+) tài khoản khác nhau\.$/u,
    'reasonDuplicateSeeding',
  ],
  [
    /^Nội dung sao chép \/ xào nấu văn mẫu seeding giữa các tài khoản \(tương đồng cấu trúc (?<pct>\d+)%\)\.$/u,
    'reasonCopiedSeeding',
  ],
  [
    /^Chỉ chấm sao, không có nội dung: vẫn tính vào điểm nhưng với trọng số thấp \(25% một đánh giá có nội dung\)\.$/u,
    'reasonRatingOnly',
  ],
  [
    /^Bình luận mang tính chất nhận xu \/ chưa trải nghiệm thực tế \(được bỏ qua khỏi điểm tổng, không phạt shop\)\.$/u,
    'reasonCoinSpam',
  ],
  [
    /^Đánh giá chỉ nhận xét về giao hàng\/đóng gói \(chuyển về điểm nhà bán, không tính vào điểm sản phẩm\)\.$/u,
    'reasonShippingOnly',
  ],
  [
    /^Số sao mâu thuẫn với nội dung nhận xét \(nghi vấn chấm nhầm sao hoặc châm biếm, giảm trọng số tin cậy\)\.$/u,
    'reasonContradiction',
  ],
  [
    /^Đánh giá bị cộng đồng Vote Down \/ Báo cáo nhiều nên giảm trọng số về 0\.$/u,
    'reasonCommunityDownvoted',
  ],
  // Written since DOS/Rate#1225: the summary speaks for one listing's latest
  // batch, not the product.
  [
    /^Lần phân tích gần nhất \(một nơi bán\) đã xét (?<total>\d+) đánh giá: giữ lại (?<kept>\d+) đánh giá thực chất và loại bỏ (?<removed>\d+) đánh giá rác, nhận xu, ảo hoặc bom hàng\.$/u,
    'summaryDefault',
  ],
  [
    /^Lần phân tích gần nhất \(một nơi bán\) chưa thấy đánh giá thực chất sau khi lọc (?<removed>\d+) bình luận rác\/nhận xu\.$/u,
    'summaryNoAuthentic',
  ],
  // Rows stored before DOS/Rate#1225, read the same way.
  [
    /^Đã phân tích (?<total>\d+) đánh giá: giữ lại (?<kept>\d+) đánh giá thực chất \(điểm (?:JReviews|Rate) có trọng số: (?<rating>\d+(?:\.\d+)?)\/5★\) và loại bỏ (?<removed>\d+) đánh giá rác\/nhận xu\/seeding\/bom hàng khỏi điểm tổng\.$/u,
    'summaryDefault',
  ],
  [
    /^Chưa có đánh giá thực chất sau khi lọc (?<removed>\d+) bình luận rác\/nhận xu\.$/u,
    'summaryNoAuthentic',
  ],
  // Written by the community review RPCs in supabase/migrations.
  [
    /^Đánh giá cộng đồng đang chờ phân tích, chưa được tính vào điểm trung bình\.$/u,
    'reasonCommunityPending',
  ],
  [
    /^Đánh giá đa tiêu chí từ cộng đồng Rate\.vn đạt chuẩn độ dài và chi tiết kỹ thuật\.$/u,
    'reasonCommunityAccepted',
  ],
  [
    /^Phát hiện cụm từ bình luận cày xu mẫu, tự động loại khỏi điểm trung bình (?:JReviews|Rate)\.$/u,
    'reasonCommunityCoinSpam',
  ],
  [
    /^Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng nghi vấn Seeding\.$/u,
    'reasonCommunityAdLink',
  ],
  [
    /^Nghi vấn bình luận điều hướng sang đối thủ cạnh tranh thiếu bằng chứng trải nghiệm sản phẩm\.$/u,
    'reasonCommunityCompetitor',
  ],
  [
    /^Nội dung quá ngắn, chưa đủ thông tin kiểm chứng trải nghiệm thực tế\.$/u,
    'reasonCommunityTooShort',
  ],
  [
    /^Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình\.$/u,
    'reasonCommunityCoinSpamExcluded',
  ],
  [
    /^Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình\.$/u,
    'reasonCommunityAdLinkExcluded',
  ],
  [
    /^Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình\.$/u,
    'reasonCommunityCompetitorExcluded',
  ],
  [
    /^Nội dung quá ngắn để kiểm chứng trải nghiệm, loại khỏi điểm trung bình\.$/u,
    'reasonCommunityTooShortExcluded',
  ],
  [/^Nhận phản hồi tích cực từ người dùng thực tế$/u, 'proPositiveFeedback'],
];

const MAX_ANALYZER_COPY_LEN = 4_000;

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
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
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeAnalyzerInput(text: string): string {
  const bounded =
    text.length > MAX_ANALYZER_COPY_LEN
      ? text.slice(0, MAX_ANALYZER_COPY_LEN)
      : text;
  return sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(WHITESPACE_GLOBAL_RE, ' ')
    .trim();
}

export function analyzerCopy(text: string): AnalyzerCopy {
  if (typeof text !== 'string') return { text: '' };
  const safeText = sanitizeAnalyzerInput(text);
  const normalized = safeText.normalize('NFC');
  for (let i = 0; i < TEMPLATES.length; i += 1) {
    const entry = TEMPLATES[i]!;
    const pattern = entry[0];
    const key = entry[1];
    const match = pattern.exec(normalized);
    if (match) {
      // Whole numbers go to the messages as numbers, so a plural message
      // picks its form ("1 recenze", "5 recenzí"; DOS/Rate#1370).
      const values: Record<string, string | number> = {};
      const groups = match.groups;
      if (groups !== null && typeof groups === 'object') {
        const names = Object.keys(groups);
        for (let j = 0; j < names.length; j += 1) {
          const name = names[j]!;
          if (UNSAFE_KEYS.has(name) || !Object.hasOwn(groups, name)) continue;
          const rawValue = groups[name];
          if (typeof rawValue !== 'string') continue;
          if (WHOLE_NUMBER_RE.test(rawValue)) {
            const parsed = Number(rawValue);
            setOwnProperty(
              values,
              name,
              Number.isSafeInteger(parsed)
                ? normalizeZero(parsed)
                : sanitizeLoneSurrogates(rawValue)
            );
          } else {
            setOwnProperty(values, name, sanitizeLoneSurrogates(rawValue));
          }
        }
      }
      return { key, values };
    }
  }
  // Only text that is actually Vietnamese is marked as such.
  return isVietnamese(normalized)
    ? { text: safeText, lang: 'vi' }
    : { text: safeText };
}

export const ANALYZER_COPY_KEYS: readonly AnalyzerCopyKey[] = Object.freeze([
  ...new Set(TEMPLATES.map(([, key]) => key)),
]);

/**
 * True when `text` is empty/whitespace or matches a count-only heuristic
 * summary template (`summaryDefault` / `summaryNoAuthentic`, both current and
 * legacy formats) rather than a genuine LLM-written summary (DOS/Rate#3866).
 */
export function isBoilerplateReviewSummary(
  text: string | null | undefined
): boolean {
  if (typeof text !== 'string') return true;
  const copy = analyzerCopy(text);
  if ('key' in copy) {
    return copy.key === 'summaryDefault' || copy.key === 'summaryNoAuthentic';
  }
  return copy.text.length === 0;
}

/**
 * True when `text` is empty/whitespace or matches the generic fallback pro
 * (`proPositiveFeedback`: "Nhận phản hồi tích cực từ người dùng thực tế")
 * rather than a concrete product strength (DOS/Rate#3866).
 */
export function isGenericFallbackPro(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return true;
  const copy = analyzerCopy(text);
  if ('key' in copy) {
    return copy.key === 'proPositiveFeedback';
  }
  return copy.text.length === 0;
}

// The Vietnamese wording of the review summary, as in vi.json analyzerCopy.
const VI_SUMMARY: ReadonlyMap<AnalyzerCopyKey, string> = new Map<
  AnalyzerCopyKey,
  string
>([
  [
    'summaryDefault',
    'Lần phân tích gần nhất (một nơi bán) đã xét {total} đánh giá: giữ lại {kept} đánh giá thực chất và loại bỏ {removed} đánh giá rác, nhận xu, ảo hoặc bom hàng.',
  ],
  [
    'summaryNoAuthentic',
    'Lần phân tích gần nhất (một nơi bán) chưa thấy đánh giá thực chất sau khi lọc {removed} bình luận rác/nhận xu.',
  ],
]);

/**
 * The stored review summary as surfaces without a locale (API v1, the
 * extension) print it. A templated summary, old rows included, is reworded
 * to say it covers one listing's latest batch and loses the batch's
 * weighted score, which is not the product's (DOS/Rate#1225). Free text
 * from the LLM pass, old rows included, gets the same one-listing scope
 * prefix, and is not shown (null) when it quotes a score or count
 * (DOS/Rate#1244).
 */
export function listingReviewSummary(
  text: string | null | undefined
): string | null {
  if (typeof text !== 'string') return null;
  const bounded =
    text.length > MAX_ANALYZER_COPY_LEN
      ? text.slice(0, MAX_ANALYZER_COPY_LEN)
      : text;
  const cleanInput = sanitizeLoneSurrogates(bounded);
  if (!cleanInput.trim()) return null;
  const copy = analyzerCopy(cleanInput);
  const template = 'key' in copy ? VI_SUMMARY.get(copy.key) : undefined;
  if (!template || !('key' in copy)) {
    const scoped = scopeLlmReviewSummary(cleanInput);
    return typeof scoped === 'string' ? sanitizeLoneSurrogates(scoped) : null;
  }
  return template.replace(PLACEHOLDER_GLOBAL_RE, (_, name: string) => {
    if (UNSAFE_KEYS.has(name) || !Object.hasOwn(copy.values, name)) return '';
    const val = copy.values[name];
    if (typeof val === 'number') {
      return Number.isFinite(val) ? String(normalizeZero(val)) : '';
    }
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : '';
  });
}
