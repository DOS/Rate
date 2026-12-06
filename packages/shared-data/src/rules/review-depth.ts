/**
 * Axis C of the review trust model (`Docs/Platform/review-trust-model.html`):
 * how deep a review's text goes, from no text to expert depth
 * (DOS/Rate#1581). It feeds the web's trust weight and the review value
 * score's specificity and completeness gate (`review-value.ts`), so the web,
 * the importer and the scoring job classify a review the same way.
 *
 * The text is the whole review: the comment, the verdict and the writer's
 * pros and cons, whole-review and per-criterion. A form v2 review often has no
 * comment, and read alone it would count as stars only.
 *
 * Padding does not count toward the length thresholds: a clause said again
 * and a word or phrase repeated three times or more in a row are left out of
 * the length, so "pin ok" repeated to 240 characters stays low effort
 * (design #1531, 6.4). A text without repeats is measured exactly as before.
 */

/** Axis C's levels, from no text to expert depth. */
export type ReviewDepth =
  | 'stars_only'
  | 'platform_label'
  | 'filler'
  | 'low_effort'
  | 'specific_short'
  | 'detailed'
  | 'expert_depth';

/** A product aspect a review can talk about; depth needs one. */
export const REVIEW_PRODUCT_ASPECT_RE =
  /(?:\bpin\b|sạc|mah|màn(?:\s*hình)?|tần\s*số\s*quét|nit|hiển\s*thị|cam(?:era)?(?!\s*kết)|chụp|quay\s*video|zoom|loa|mic|chất\s*âm|chống\s*ồn|bass|treble|hiệu\s*năng|chip|mượt|lag|giật|nóng|nhiệt\s*độ|fps|game|thiết\s*kế|cầm\s*nắm|vân\s*tay|face\s*id|wifi|5g|bluetooth|phím|bàn\s*phím|touchpad)/i;

/** A measurement or a benchmark: expert depth on its own. */
export const REVIEW_TECH_MEASURE_RE =
  /(?:\b\d+\s*(?:mah|wh|w|hz|nit|nits|fps|gb|tb|mp|mm|gram|g|db|ms|°c|độ\s*c)\b|geekbench|antutu|3dmark|cinebench|pcmag|gsmarena|phonearena)/i;

// Pieces of REVIEW_BATTERY_MEASURE_RE. A number never starts inside another
// number, so a long run of digits is scanned once. Every gap stays inside one
// clause: it stops at punctuation and at a delivery or waiting word.
const NOT_WORD_BEFORE = String.raw`(?<![\p{L}\p{N}])`;
const NOT_WORD_AFTER = String.raw`(?![\p{L}\p{N}])`;
const NUMBER = String.raw`(?<![\p{N}.,])\d+(?:[.,]\d+)?(?:\s*[-–~]\s*\d+(?:[.,]\d+)?)?`;
const HOURS = String.raw`\s*(?:tiếng|giờ|h|hrs?|hours?)(?!\p{L})`;
const CLAUSE_GAP = String.raw`(?:(?!giao|ship|chờ|đợi|nhận|đặt|mua|mở)[^,;.!?\n]){0,25}?`;
const SCREEN_ON = String.raw`(?:sot|on[\s-]*screen|onscreen|screen[\s-]*on(?:\s*time)?)`;
const BATTERY_PATTERNS = [
  // "pin dùng được 7 tiếng", "pin trâu sot 9h"; not a spare battery, a
  // torch, a watch cell or a coin cell.
  String.raw`(?<!(?:đèn|kim)\s)${NOT_WORD_BEFORE}pin${NOT_WORD_AFTER}(?!\s*(?:dự\s*phòng|con\s*thỏ|cài|tiểu|cúc|aaa?${NOT_WORD_AFTER}))${CLAUSE_GAP}${NUMBER}${HOURS}`,
  // "SOT 8 giờ", "screen-on time: 9 hours", "onscreen ~7h".
  String.raw`${NOT_WORD_BEFORE}${SCREEN_ON}\s*(?::\s*)?(?:(?:~|khoảng|tầm|được|là)\s*)?${NUMBER}${HOURS}`,
  // "6h on screen", "7 tiếng bật màn".
  String.raw`${NUMBER}${HOURS}[\s-]*(?:${SCREEN_ON}|bật\s*màn|sáng\s*màn)${NOT_WORD_AFTER}`,
  // "dùng liên tục 6-7 tiếng", "xem phim được 10 tiếng".
  String.raw`${NOT_WORD_BEFORE}(?:dùng|xài|chơi\s*game|xem\s*phim|xem\s*video|lướt\s*web)\s*(?:liên\s*tục|được)\s*(?:(?:khoảng|tầm|~)\s*)?${NUMBER}${HOURS}`,
  // "bật màn 7 tiếng còn 30%", "chơi game 5 tiếng tụt 40%".
  String.raw`${NUMBER}${HOURS}[^,;.!?\n]{0,15}?(?:còn|tụt|hết|xuống|mất)\s*\d+\s*%`,
  // "sạc từ 20% lên 100% mất 45 phút", "sạc 0-100% 50p".
  String.raw`${NOT_WORD_BEFORE}sạc\s*(?:đầy\s*)?(?:từ\s*)?\d+\s*(?:%\s*)?(?:lên|đến|tới|-|\u2013)\s*\d+\s*%[^,;.!?\n]{0,12}?${NUMBER}\s*(?:phút|p|tiếng|giờ|h)(?!\p{L})`,
  // "đo thực tế 1200 nit", "test thực tế pin trụ 9 tiếng": with a number.
  String.raw`${NOT_WORD_BEFORE}(?:đo|test)\s*thực\s*tế[^,;.!?\n]{0,40}?\d`,
];
const BATTERY_SOURCE = BATTERY_PATTERNS.join(String.raw`|`);
const BATTERY_FLAGS = String.raw`iu`;

/**
 * A measured battery report (DOS/Rate#1583): screen-on time or use in hours
 * tied to the battery, the screen or continuous use, the charge left after
 * some hours, a charge timed between two percentages, or a figure said to be
 * measured ("đo thực tế"). Hours alone are not one: "giao hàng 2 tiếng" is
 * about delivery, and "pin dự phòng" is an accessory. It counts as expert
 * depth once the text, padding left out, is at least `specificShort` long.
 */
export const REVIEW_BATTERY_MEASURE_RE = new RegExp(
  BATTERY_SOURCE,
  BATTERY_FLAGS
);

/** A marketplace's canned satisfaction label, the whole text. */
export const REVIEW_PLATFORM_LABEL_RE =
  /^(?:cực\s*k[ìỳ]\s*hài\s*lòng|rất\s*hài\s*lòng|hài\s*lòng|bình\s*thường|không\s*hài\s*lòng|rất\s*không\s*hài\s*lòng|tuyệt\s*vời|tốt|khá|tệ|rất\s*tệ)$/iu;

/** Length thresholds, in characters, for a text that names the product. */
export const REVIEW_DEPTH_LENGTH = Object.freeze({
  specificShort: 30,
  detailed: 90,
  expert: 240,
} as const);

/** A run of the same word or phrase this long or longer is padding. */
const PADDING_RUN = 3;
/** Parts of the review's text, one per line. */
const PART_SEPARATOR = '\n';
/** The longest phrase, in words, that a padding run repeats. */
const PADDING_PHRASE_WORDS = 4;

export interface ReviewDepthInput {
  comment?: unknown;
  /** The review's own verdict line (form v2), not the analyzer's verdict. */
  verdict?: unknown;
  /**
   * The writer's pros and cons, whole-review and per-criterion. A line
   * extracted by AI from a marketplace comment (`method: 'ai'`) is that
   * comment again and is left out.
   */
  points?: readonly unknown[];
  reviewerType?: unknown;
  /** `rate.reviews.flag_category`: 'low_value_coin_spam' is filler. */
  flagCategory?: unknown;
}

// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB/UTF-8).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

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

function safeOwnValue(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function denseOwnElements(value: unknown): unknown[] {
  if (!safeIsArray(value)) return [];
  let length: number;
  try {
    length = value.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const result: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      appendItem(result, value[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return result;
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

// The rules import check reads a quote after `export` as a module path, so
// the exported functions start with these helpers.
function asInput(input: unknown): Record<string, unknown> {
  return isPlainRecord(input) ? input : {};
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function text(value: unknown): string {
  return typeof value === 'string'
    ? stripLoneSurrogates(value).normalize('NFC').trim()
    : '';
}

function pointText(point: unknown): string {
  if (typeof point === 'string') return text(point);
  if (!isPlainRecord(point)) return '';
  if (safeOwnValue(point, 'method') === 'ai') return '';
  return text(safeOwnValue(point, 'body'));
}

/** The review's whole text, one part per line, in a fixed order. */
export function reviewDepthText(input: ReviewDepthInput): string {
  return reviewParts(asInput(input)).join(PART_SEPARATOR);
}

function reviewParts(safe: Record<string, unknown>): string[] {
  const parts: string[] = [];
  const comment = text(safeOwnValue(safe, 'comment'));
  if (comment.length > 0) appendItem(parts, comment);
  const verdict = text(safeOwnValue(safe, 'verdict'));
  if (verdict.length > 0) appendItem(parts, verdict);
  for (const point of denseOwnElements(safeOwnValue(safe, 'points'))) {
    const line = pointText(point);
    if (line.length > 0) appendItem(parts, line);
  }
  return parts;
}

const words = (clause: string): string[] =>
  clause.toLocaleLowerCase('vi').split(/\s+/u).filter(Boolean);

/**
 * Characters of `text` that are padding: a clause said again (compared in
 * lower case, by its words), and the extra copies in a run of the same word
 * or phrase repeated PADDING_RUN times or more. A repeated clause counts
 * with its punctuation, a repeated word or phrase with one space.
 */
export function reviewPaddingLength(textValue: string): number {
  if (!isText(textValue) || textValue.length === 0) return 0;
  const cleaned = stripLoneSurrogates(textValue);
  if (cleaned.length === 0) return 0;
  let padding = 0;
  const seen = new Set<string>();
  // Each clause with the punctuation and spaces after it.
  for (const [whole, clause = ''] of cleaned.matchAll(
    /([^.!?;,\n]*)([.!?;,\n]+\s*|$)/gu
  )) {
    const tokens = words(clause);
    if (tokens.length === 0) continue;
    const key = tokens.join(' ');
    if (seen.has(key)) {
      padding += whole.length;
      continue;
    }
    seen.add(key);
    // A run of one phrase, repeated back to back: its copies past the first
    // are padding.
    let i = 0;
    while (i < tokens.length) {
      let best = { size: 0, copies: 1 };
      for (let size = 1; size <= PADDING_PHRASE_WORDS; size++) {
        let copies = 1;
        while (
          i + (copies + 1) * size <= tokens.length &&
          tokens.slice(i + copies * size, i + (copies + 1) * size).join(' ') ===
            tokens.slice(i, i + size).join(' ')
        ) {
          copies++;
        }
        if (copies >= PADDING_RUN && copies * size > best.copies * best.size) {
          best = { size, copies };
        }
      }
      if (best.size > 0) {
        const phrase = tokens.slice(i, i + best.size).join(' ');
        padding += (best.copies - 1) * (phrase.length + 1);
        i += best.copies * best.size;
      } else {
        i++;
      }
    }
  }
  return padding;
}

/**
 * Axis C for a review's whole text. For a comment alone, with no repeats,
 * this is the web's classification before DOS/Rate#1581.
 */
export function reviewDepth(input: ReviewDepthInput): ReviewDepth {
  const safe = asInput(input);
  const parts = reviewParts(safe);
  const cleanText = parts
    .join(PART_SEPARATOR)
    .replace(/(?<![\s.!,])[\s.!,]+$/u, '')
    .trim();
  if (cleanText.length === 0) return 'stars_only';
  if (REVIEW_PLATFORM_LABEL_RE.test(cleanText)) return 'platform_label';
  if (safeOwnValue(safe, 'flagCategory') === 'low_value_coin_spam') {
    return 'filler';
  }
  // Each part is matched alone: a number ending one part and a unit starting
  // the next ("Đặt 2" and "gọn nhẹ") are not a measurement.
  const hasProduct = parts.some((part) => REVIEW_PRODUCT_ASPECT_RE.test(part));
  const length = Math.max(0, cleanText.length - reviewPaddingLength(cleanText));
  if (
    safeOwnValue(safe, 'reviewerType') === 'expert' ||
    parts.some((part) => REVIEW_TECH_MEASURE_RE.test(part)) ||
    (length >= REVIEW_DEPTH_LENGTH.specificShort &&
      parts.some((part) => REVIEW_BATTERY_MEASURE_RE.test(part))) ||
    (length >= REVIEW_DEPTH_LENGTH.expert && hasProduct)
  ) {
    return 'expert_depth';
  }
  if (length >= REVIEW_DEPTH_LENGTH.detailed && hasProduct) return 'detailed';
  if (hasProduct && length >= REVIEW_DEPTH_LENGTH.specificShort) {
    return 'specific_short';
  }
  return 'low_effort';
}
