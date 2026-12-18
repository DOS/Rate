import { toFormatLocale, type FormatLocale } from './locale-format';

// Bank savings data stores its tenor labels, channel and product line in
// Vietnamese (`Không kỳ hạn`, `12 tháng`, `Tiết kiệm tại quầy`), and some names
// carry them too (`BIDV Tiết kiệm VND 12 tháng`). On en pages these
// read in English from the one formatter here, used by the cards,
// the Item page, the versus pages and the titles and meta; the stored data is
// not changed, and vi shows it as stored (DOS/Rate#2635).

type Unit = 'month' | 'week' | 'day' | 'year';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHITESPACE_RE = /\s+/g;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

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

const MAX_FRACTION_2_OPTS: Intl.NumberFormatOptions = (() => {
  const opts = Object.create(null) as Intl.NumberFormatOptions;
  setOwnProperty(opts, 'maximumFractionDigits', 2);
  return opts;
})();

const UNIT_FORMS: ReadonlyMap<Unit, readonly [string, string]> = new Map([
  ['month', ['month', 'months'] as const],
  ['week', ['week', 'weeks'] as const],
  ['day', ['day', 'days'] as const],
  ['year', ['year', 'years'] as const],
]);

const UNIT_BY_WORD: ReadonlyMap<string, Unit> = new Map([
  ['tháng', 'month'],
  ['thang', 'month'],
  ['month', 'month'],
  ['months', 'month'],
  ['tuần', 'week'],
  ['tuan', 'week'],
  ['week', 'week'],
  ['weeks', 'week'],
  ['ngày', 'day'],
  ['ngay', 'day'],
  ['day', 'day'],
  ['days', 'day'],
  ['năm', 'year'],
  ['nam', 'year'],
  ['year', 'year'],
  ['years', 'year'],
]);

const NO_TERM_EN = 'No term';
const UNDER_EN = 'Under';

// "12 tháng", "1-3 tuần", "7 ngày", "12 months": a count or a range, a unit.
// Counts are bounded and the pieces are linear, so no backtracking blow-up.
const COUNT = String.raw`\d{1,3}(?:[.,]\d{1,2})?`;
const UNIT_WORDS =
  'tháng|thang|tuần|tuan|ngày|ngay|năm|nam|months?|weeks?|days?|years?';
const TENOR_RE = new RegExp(
  String.raw`^(${COUNT})(?:\s{0,3}-\s{0,3}(${COUNT}))?\s{0,3}(${UNIT_WORDS})$`,
  'iu'
);
const UNDER_RE = new RegExp(
  String.raw`^(?:dưới|duoi|under)\s{1,3}(${COUNT})\s{0,3}(${UNIT_WORDS})$`,
  'iu'
);
const NO_TERM_RE =
  /^(?:không\s{1,3}kỳ\s{1,3}hạn|khong\s{1,3}ky\s{1,3}han|non-?\s?term|no\s{1,3}term)$/iu;

function countText(raw: string): string {
  const n = Number(raw.replace(',', '.'));
  if (!Number.isFinite(n)) return raw;
  const safeN = normalizeZero(n);
  return safeN.toLocaleString('en-US', MAX_FRACTION_2_OPTS);
}

function unitText(unit: Unit, count: number): string {
  const forms = UNIT_FORMS.get(unit);
  if (!forms) return '';
  const safeCount = normalizeZero(count);
  return safeCount === 1 ? forms[0] : forms[1];
}

function countUnit(
  start: string,
  end: string | undefined,
  word: string,
  sep = ' '
): string | null {
  const unit = UNIT_BY_WORD.get(word.toLowerCase());
  if (!unit) return null;
  const last = Number((end ?? start).replace(',', '.'));
  if (!Number.isFinite(last)) return null;
  const num =
    end === undefined
      ? countText(start)
      : `${countText(start)}-${countText(end)}`;
  return `${num}${sep}${unitText(unit, last)}`;
}

function pageLocale(locale?: string | null): 'en' | null {
  const loc: FormatLocale = toFormatLocale(locale);
  return loc === 'vi' ? null : loc;
}

/**
 * A whole tenor label in the page language: `Không kỳ hạn` as `No term`,
 * `12 tháng` as `12 months`, `1-3 tuần` as `1-3 weeks`, `Dưới 1 tháng` as
 * `Under 1 month`. `null` for vi (stored text stays) and for any label that is
 * not a tenor.
 */
export function localizeBankTenorLabel(
  label: string,
  locale?: string | null
): string | null {
  if (typeof label !== 'string') return null;
  const loc = pageLocale(locale);
  if (!loc) return null;
  const text = sanitizeLoneSurrogates(label).trim().replace(WHITESPACE_RE, ' ');
  if (!text || text.length > 64) return null;
  if (NO_TERM_RE.test(text)) return NO_TERM_EN;
  const under = UNDER_RE.exec(text);
  if (under?.[1] && under[2]) {
    const body = countUnit(under[1], undefined, under[2]);
    if (!body) return null;
    return `${UNDER_EN} ${body}`;
  }
  const tenor = TENOR_RE.exec(text);
  if (tenor?.[1] && tenor[3]) {
    return countUnit(tenor[1], tenor[2], tenor[3]);
  }
  return null;
}

// Phrases inside names and the product line, longest first. A bare `Tiết kiệm`
// before a product's own name (`Tiết kiệm An Sinh`) is not one: that name stays
// as stored. A phrase ends at a
// letter boundary, so a longer word is never cut.
const PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}tại\s{1,3}quầy(?![\p{L}\d])/giu,
    'Over-the-counter savings',
  ],
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}(?:trực\s{1,3}tuyến|online)(?![\p{L}\d])/giu,
    'Online savings',
  ],
  [/(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}VND(?![\p{L}\d])/giu, 'VND Savings'],
  [/(?<![\p{L}\d])tiết\s{1,3}kiệm(?=\s{0,3}(?:$|\d|\())/giu, 'Savings'],
  [/(?<![\p{L}\d])tại\s{1,3}quầy(?![\p{L}\d])/giu, 'Over-the-counter'],
  [/(?<![\p{L}\d])trực\s{1,3}tuyến(?![\p{L}\d])/giu, 'Online'],
  [/(?<![\p{L}\d])không\s{1,3}kỳ\s{1,3}hạn(?![\p{L}\d])/giu, NO_TERM_EN],
];

const INLINE_TENOR_RE = new RegExp(
  String.raw`(?<![\p{L}\d.,])(${COUNT})(?:\s{0,3}-\s{0,3}(${COUNT}))?\s{0,3}(tháng|tuần|ngày|năm)(?![\p{L}\d])`,
  'giu'
);

// A Vietnamese letter: a word the phrases above do not cover, such as a
// product's own name (`Tiết kiệm Phát Lộc`), keeps the whole text as stored
// instead of half translated.
const VI_LETTER_RE =
  /[àảãạăằắẳẵặâầấẩẫậèẻẽẹêềếểễệìỉĩịòỏõọôồốổỗộơờớởỡợùủũụưừứửữựỳỷỹỵđ]/iu;

/**
 * Vietnamese bank-savings words inside a name or the product line in the page
 * language: `BIDV Tiết kiệm VND 12 tháng` as `BIDV VND Savings 12 months`.
 * Text with none of them, text a phrase leaves partly Vietnamese, and every vi
 * text, is returned as it was.
 */
export function localizeBankSavingsText(
  text: string,
  locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  const loc = pageLocale(locale);
  if (!loc || !clean) return clean;
  let out = clean.normalize('NFC');
  for (let i = 0; i < PHRASES.length; i += 1) {
    const [pattern, enText] = PHRASES[i]!;
    out = out.replace(pattern, enText);
  }
  out = out.replace(
    INLINE_TENOR_RE,
    (whole: string, start: string, end: string | undefined, word: string) =>
      countUnit(start, end, word, ' ') ?? whole
  );
  return VI_LETTER_RE.test(out) ? clean : out;
}
