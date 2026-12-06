/**
 * The text a Rate review must carry (DOS/Rate#1542, design #1531, D5): a
 * verdict, at least one pro and at least one con. The web form, the review
 * API and the importer's checks share these rules, so a review rejected in
 * one place is rejected everywhere. Plain data and functions only.
 */

export const REVIEW_VERDICT_MIN = 20;
export const REVIEW_VERDICT_MAX = 300;
export const REVIEW_POINT_MIN = 5;
export const REVIEW_POINT_MAX = 150;
/** Pros and cons each: at least one, at most five. */
export const REVIEW_POINTS_MAX = 5;
/** Pros and cons of one criterion: at most three each, none required. */
export const REVIEW_CRITERION_POINTS_MAX = 3;

export interface ReviewText {
  verdict: string;
  pros: readonly string[];
  cons: readonly string[];
}

export type ReviewTextIssue =
  | { kind: 'verdict_length'; length: number }
  | { kind: 'points_count'; list: 'pros' | 'cons'; count: number }
  | { kind: 'point_length'; list: 'pros' | 'cons'; index: number }
  | { kind: 'no_content'; list: 'verdict' | 'pros' | 'cons'; index: number }
  | { kind: 'evasive_con'; index: number }
  | { kind: 'duplicate_point'; list: 'pros' | 'cons'; index: number }
  | { kind: 'pro_and_con'; index: number };

const EMPTY = '';
// Compatibility composition: fullwidth letters ("ＫＨÔＮＧ") fold to plain
// ones and Vietnamese letters stay whole.
const COMPOSED = 'NFKC';
// Canonical composition: the text as stored and measured.
const CANONICAL = 'NFC';
// Compatibility decomposition, so diacritics split off as marks.
const DECOMPOSED = 'NFKD';
// Invisible characters: format characters (zero-width, bidi marks, the tags
// of flag emoji), emoji variation selectors and the keycap mark. The DOS-Me
// review RPC strips the same set (DOS/Rate#1544).
const INVISIBLE = /[\p{Cf}︀-️⃣\u{E0100}-\u{E01EF}]+/gu;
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

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, EMPTY);
}

function asText(value: unknown): string {
  return typeof value === 'string' ? stripLoneSurrogates(value) : EMPTY;
}

/** Code points, as the database's char_length counts them. */
function codePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

/**
 * The form two lines are compared in: lower case, no invisible characters,
 * anything but letters, digits and spaces as a space, spaces collapsed.
 * Diacritics stay ("sạc" and "sắc" differ, design 5.1). Only for comparing
 * lines; what is stored and shown is storedPoint.
 */
export function comparablePoint(text: string): string {
  const composed = asText(text).normalize(COMPOSED);
  return composed
    .replace(INVISIBLE, EMPTY)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A line as stored: the writer's words, composed, without invisible
 * characters, trimmed. Lengths are counted on this form, so a stored line
 * always fits the table's length check.
 */
export function storedPoint(text: string): string {
  return asText(text).normalize(CANONICAL).replace(INVISIBLE, EMPTY).trim();
}

/** A compared line without diacritics, "đ" as "d": for spotting dodges. */
function plainPoint(text: string): string {
  const decomposed = comparablePoint(text).normalize(DECOMPOSED);
  return decomposed.replace(/\p{M}+/gu, EMPTY).replace(/đ/g, 'd');
}

/** Length in characters as the writer sees them (code points of storedPoint). */
function visibleLength(text: string): number {
  return codePoints(storedPoint(text));
}

/**
 * Whether a line has words in it: at least three letters or digits, and
 * not one character repeated ("aaaaa", "....", "🔥🔥🔥🔥🔥").
 */
export function hasContent(text: string): boolean {
  const letters = comparablePoint(text).match(/[\p{L}\p{N}]/gu) ?? [];
  return letters.length >= 3 && new Set(letters).size >= 2;
}

// Each word of a dodge as typed with its diacritics or without any ("không" or
// "khong"), but never with other ones: "hỏng" (broken), "gập", "lời" and "ồn"
// are real words, not "hông", "gặp", "lỗi" and "ổn" typed loosely.
const anyOf = (words: readonly string[]): string =>
  `(?:${[...new Set(words.flatMap((word) => [word, plainPoint(word)]))].join('|')})`;

// A con that dodges the question: "không có", "chưa thấy ạ", "mình không thấy
// gì để chê", "Không có nhược điểm nào cả", "chả có gì", "khum có", "không chê
// được gì", "chưa gặp vấn đề gì", "không có ý kiến", "mọi thứ đều ổn", "none",
// "10/10". A real con, however small ("giá hơi cao", "không có jack 3.5mm",
// "chưa có gì nổi bật", "hỏng luôn"), never matches: the whole line must be
// the dodge.
const EVASIVE_CON = new RegExp(
  [
    `^(?:${anyOf(['hiện tại', 'tạm thời', 'đến giờ', 'vẫn', 'thì', 'thực sự', 'thật sự', 'mình', 'em', 'tôi', 'tui', 'anh', 'chị', 'e', 'm'])} )*`,
    anyOf([
      'không',
      'ko',
      'k',
      'kh',
      'khum',
      'chưa',
      'chẳng',
      'chả',
      'hok',
      'hông',
      'hem',
    ]),
    `(?: ${anyOf(['có', 'thấy', 'gặp', 'phát hiện', 'phát hiện ra', 'chê được', 'chê'])})*`,
    `(?: ${anyOf(['gì', 'j', 'nhược điểm', 'điểm trừ', 'khuyết điểm', 'điểm yếu', 'vấn đề', 'lỗi', 'điểm', 'ý kiến'])})*`,
    `(?:(?: ${anyOf(['để', 'mà', 'đáng', 'phải', 'cần'])})? ${anyOf(['chê', 'phàn nàn', 'nói', 'kể'])})?`,
    `(?: ${anyOf(['cả', 'hết', 'nào', 'luôn', 'ạ', 'nhé', 'nha', 'nhen', 'đâu'])})*$`,
    `|^(?:${anyOf(['mọi thứ', 'tất cả', 'all'])} (?:${anyOf(['đều'])} )?${anyOf(['ổn', 'tốt', 'ok', 'good', 'fine'])}`,
    `|${anyOf(['kcj', 'no', 'none', 'nothing', 'nothing to complain', 'nothing to complain about', 'no con', 'no cons', 'no complaint', 'no complaints', 'everything is fine', 'n a', '0', 'ok', 'ổn', 'tốt', 'rất tốt', 'tuyệt vời', 'hoàn hảo', 'perfect', '10 10', '5 sao'])})$`,
  ].join('')
);

/**
 * The dodge pattern's source, matched against comparablePoint(line). The
 * DOS-Me review RPC (rate.submit_community_review_v2) carries the same
 * pattern; DOS/Rate's proposal test keeps the two equal.
 */
export const EVASIVE_CON_PATTERN: string = EVASIVE_CON.source;

/**
 * Whether a con line says only that there is no con. A dodge is short: a
 * line longer than a con may be is never one, which also keeps the check
 * linear on an oversized request.
 */
export function isEvasiveCon(text: string): boolean {
  const compared = comparablePoint(text);
  if (codePoints(compared) > REVIEW_POINT_MAX) return false;
  return !hasContent(text) || EVASIVE_CON.test(compared);
}

function checkList(
  list: 'pros' | 'cons',
  points: readonly string[],
  issues: ReviewTextIssue[]
): void {
  if (points.length < 1 || points.length > REVIEW_POINTS_MAX) {
    appendItem(issues, { kind: 'points_count', list, count: points.length });
  }
  const seen = new Set<string>();
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]!;
    const length = visibleLength(point);
    if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX) {
      appendItem(issues, { kind: 'point_length', list, index });
    } else if (list === 'pros' && !hasContent(point)) {
      appendItem(issues, { kind: 'no_content', list, index });
    }
    const compared = comparablePoint(point);
    if (compared && seen.has(compared)) {
      appendItem(issues, { kind: 'duplicate_point', list, index });
    }
    seen.add(compared);
  }
}

function asLines(value: unknown): string[] {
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
  const result: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let slot: unknown = EMPTY;
    try {
      if (!Object.hasOwn(value, key)) continue;
      slot = value[Number(key)];
    } catch {
      slot = EMPTY;
    }
    appendItem(result, asText(slot));
  }
  return result;
}

/**
 * What is wrong with a Rate review's text under D5 (design 4.2): verdict
 * length, the number and length of pros and cons, a line with no words, a
 * con that dodges, the same line twice in a list, and a line that is both a
 * pro and a con. Lengths count characters as the writer sees them, like
 * Postgres char_length. An empty result is a valid review; a malformed body
 * gives issues and never throws.
 */
export function validateReviewText(review: ReviewText): ReviewTextIssue[] {
  const issues: ReviewTextIssue[] = [];
  const verdict = asText(safeOwnValue(review, 'verdict'));
  const pros = asLines(safeOwnValue(review, 'pros'));
  const cons = asLines(safeOwnValue(review, 'cons'));
  const verdictLength = visibleLength(verdict);
  if (
    verdictLength < REVIEW_VERDICT_MIN ||
    verdictLength > REVIEW_VERDICT_MAX
  ) {
    appendItem(issues, { kind: 'verdict_length', length: verdictLength });
  } else if (!hasContent(verdict)) {
    appendItem(issues, { kind: 'no_content', list: 'verdict', index: 0 });
  }
  checkList('pros', pros, issues);
  checkList('cons', cons, issues);
  const proLines = new Set<string>();
  for (let i = 0; i < pros.length; i += 1) {
    proLines.add(comparablePoint(pros[i]!));
  }
  for (let index = 0; index < cons.length; index += 1) {
    const con = cons[index]!;
    if (isEvasiveCon(con)) {
      appendItem(issues, { kind: 'evasive_con', index });
    } else if (proLines.has(comparablePoint(con))) {
      appendItem(issues, { kind: 'pro_and_con', index });
    }
  }
  return issues;
}
