import { toFormatLocale, type FormatLocale } from './locale-format';

// Bank savings data stores its tenor labels, channel and product line in
// Vietnamese (`Không kỳ hạn`, `12 tháng`, `Tiết kiệm tại quầy`), and some names
// carry them too (`BIDV Tiết kiệm VND 12 tháng`). On en and cs pages these
// read in the page language from the one formatter here, used by the cards,
// the Item page, the versus pages and the titles and meta; the stored data is
// not changed, and vi shows it as stored (DOS/Rate#2635).

type Unit = 'month' | 'week' | 'day' | 'year';

const UNIT_FORMS: Readonly<
  Record<Unit, { en: [string, string]; cs: [string, string, string] }>
> = {
  month: { en: ['month', 'months'], cs: ['měsíc', 'měsíce', 'měsíců'] },
  week: { en: ['week', 'weeks'], cs: ['týden', 'týdny', 'týdnů'] },
  day: { en: ['day', 'days'], cs: ['den', 'dny', 'dní'] },
  year: { en: ['year', 'years'], cs: ['rok', 'roky', 'let'] },
};

const UNIT_BY_WORD: Readonly<Record<string, Unit>> = {
  tháng: 'month',
  thang: 'month',
  month: 'month',
  months: 'month',
  tuần: 'week',
  tuan: 'week',
  week: 'week',
  weeks: 'week',
  ngày: 'day',
  ngay: 'day',
  day: 'day',
  days: 'day',
  năm: 'year',
  nam: 'year',
  year: 'year',
  years: 'year',
};

const NO_TERM: Readonly<Record<'en' | 'cs', string>> = {
  en: 'No term',
  cs: 'Bez výpovědní lhůty',
};

const UNDER: Readonly<Record<'en' | 'cs', string>> = {
  en: 'Under',
  cs: 'Méně než',
};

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

function countText(raw: string, loc: 'en' | 'cs'): string {
  const n = Number(raw.replace(',', '.'));
  if (!Number.isFinite(n)) return raw;
  return n.toLocaleString(loc === 'en' ? 'en-US' : 'cs-CZ', {
    maximumFractionDigits: 2,
  });
}

function unitText(unit: Unit, count: number, loc: 'en' | 'cs'): string {
  const forms = UNIT_FORMS[unit];
  if (loc === 'en') return count === 1 ? forms.en[0] : forms.en[1];
  if (count === 1) return forms.cs[0];
  if (Number.isInteger(count) && count >= 2 && count <= 4) return forms.cs[1];
  return forms.cs[2];
}

function countUnit(
  start: string,
  end: string | undefined,
  word: string,
  loc: 'en' | 'cs',
  sep: string = loc === 'cs' ? '\u00a0' : ' '
): string | null {
  const unit = UNIT_BY_WORD[word.toLowerCase()];
  if (!unit) return null;
  const last = Number((end ?? start).replace(',', '.'));
  if (!Number.isFinite(last)) return null;
  const num =
    end === undefined
      ? countText(start, loc)
      : `${countText(start, loc)}-${countText(end, loc)}`;
  return `${num}${sep}${unitText(unit, last, loc)}`;
}

function pageLocale(locale?: string | null): 'en' | 'cs' | null {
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
  const loc = pageLocale(locale);
  if (!loc) return null;
  const text = label.trim().replace(/\s+/g, ' ');
  if (!text || text.length > 64) return null;
  if (NO_TERM_RE.test(text)) return NO_TERM[loc];
  const under = UNDER_RE.exec(text);
  if (under?.[1] && under[2]) {
    const body = countUnit(under[1], undefined, under[2], loc);
    return body ? `${UNDER[loc]} ${body}` : null;
  }
  const tenor = TENOR_RE.exec(text);
  if (tenor?.[1] && tenor[3])
    return countUnit(tenor[1], tenor[2], tenor[3], loc);
  return null;
}

// Phrases inside names and the product line, longest first. A bare `Tiết kiệm`
// before a product's own name (`Tiết kiệm An Sinh`) is not one: that name stays
// as stored. A phrase ends at a
// letter boundary, so a longer word is never cut.
const PHRASES: ReadonlyArray<
  readonly [RegExp, Readonly<Record<'en' | 'cs', string>>]
> = [
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}tại\s{1,3}quầy(?![\p{L}\d])/giu,
    { en: 'Over-the-counter savings', cs: 'Spoření na pobočce' },
  ],
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}(?:trực\s{1,3}tuyến|online)(?![\p{L}\d])/giu,
    { en: 'Online savings', cs: 'Online spoření' },
  ],
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm\s{1,3}VND(?![\p{L}\d])/giu,
    { en: 'VND Savings', cs: 'Spoření VND' },
  ],
  [
    /(?<![\p{L}\d])tiết\s{1,3}kiệm(?=\s{0,3}(?:$|\d|\())/giu,
    { en: 'Savings', cs: 'Spoření' },
  ],
  [
    /(?<![\p{L}\d])tại\s{1,3}quầy(?![\p{L}\d])/giu,
    { en: 'Over-the-counter', cs: 'Na pobočce' },
  ],
  [
    /(?<![\p{L}\d])trực\s{1,3}tuyến(?![\p{L}\d])/giu,
    { en: 'Online', cs: 'Online' },
  ],
  [/(?<![\p{L}\d])không\s{1,3}kỳ\s{1,3}hạn(?![\p{L}\d])/giu, NO_TERM],
];

const INLINE_TENOR_RE = new RegExp(
  String.raw`(?<![\p{L}\d.,])(${COUNT})(?:\s{0,3}-\s{0,3}(${COUNT}))?\s{0,3}(tháng|tuần|ngày|năm)(?![\p{L}\d])`,
  'giu'
);

// A Vietnamese letter: a word the phrases above do not cover, such as a
// product's own name (`Tiết kiệm Phát Lộc`), keeps the whole text as stored
// instead of half translated. The letters Czech shares (á é í ó ú ý) are left
// out, so a Czech phrase does not count as Vietnamese.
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
  const loc = pageLocale(locale);
  if (!loc || !text) return text;
  let out = text.normalize('NFC');
  for (const [pattern, map] of PHRASES) out = out.replace(pattern, map[loc]);
  out = out.replace(
    INLINE_TENOR_RE,
    (whole: string, start: string, end: string | undefined, word: string) =>
      countUnit(start, end, word, loc, ' ') ?? whole
  );
  return VI_LETTER_RE.test(out) ? text : out;
}
