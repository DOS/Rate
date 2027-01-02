import { localizeBankTenorLabel } from './bank-savings-locale';
import {
  isPlainOrDelegatedRecord,
  readSafeOwnProp,
  sanitizeLoneSurrogates,
} from './client-guards';
import { toFormatLocale } from './locale-format';

// A deposit has no "from" price: its lowest rate is the no-term one, which
// says nothing about the bank (DOS/Rate#7223). Every surface that shows one
// rate for a savings Item shows the rate of this term, or of the term nearest
// to it, and prints the term.

export const BANK_SAVINGS_CATEGORY_SLUG = 'bank-savings';
export const SAVINGS_REFERENCE_TERM_MONTHS = 12;

const MAX_TERM_MONTHS = 120;
const MAX_LABEL_LEN = 64;
const WHITESPACE_RE = /\s+/g;
const NO_TERM_RE = /^(?:không kỳ hạn|khong[ -]ky[ -]han|no term)$/iu;
// "12 tháng", "7 ngày" and the variant keys "12-thang", "7-ngay".
const TERM_RE =
  /^(\d{1,3})[ -]?(tháng|thang|months?|tuần|tuan|weeks?|ngày|ngay|days?|năm|nam|years?)$/iu;
// A term at the end of a stored Item name ("VIB Tiết kiệm VND 7 ngày").
const NAME_TERM_RE =
  /\s(không\s{1,3}kỳ\s{1,3}hạn|(?:(?:trên|dưới)\s{1,3}(?:\d{1,3}\s{1,3}đến\s{1,3}dưới\s{1,3})?)?\d{1,3}(?:-\d{1,3})?\s{1,3}(?:tháng|tuần|ngày|năm))$/iu;

function cleanLabel(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_LABEL_LEN) return '';
  return sanitizeLoneSurrogates(value).trim().replace(WHITESPACE_RE, ' ');
}

function termFromLabel(value: unknown): number | null {
  const label = cleanLabel(value);
  if (!label) return null;
  if (NO_TERM_RE.test(label)) return 0;
  const match = TERM_RE.exec(label);
  if (!match?.[1] || !match[2]) return null;
  const count = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (/^(?:th|mo)/u.test(unit)) return count;
  if (/^(?:tu|we)/u.test(unit)) return (count * 7) / 30;
  if (/^(?:ng|da)/u.test(unit)) return count / 30;
  return count * 12;
}

function customFieldGroups(row: unknown): unknown[] {
  return [
    readSafeOwnProp(readSafeOwnProp(row, 'specifications'), 'custom_fields'),
    readSafeOwnProp(readSafeOwnProp(row, 'metadata'), 'custom_fields'),
  ];
}

/** True for a product row stored under the bank-savings category. */
export function isBankSavingsRow(row: unknown): boolean {
  if (!isPlainOrDelegatedRecord(row)) return false;
  return [
    readSafeOwnProp(row, 'metadata'),
    readSafeOwnProp(row, 'specifications'),
  ].some(
    (group) =>
      readSafeOwnProp(group, 'category_slug') === BANK_SAVINGS_CATEGORY_SLUG
  );
}

/**
 * The deposit term of a savings row (or of an Item variant row, which has only
 * its name and key) in months: 0 for no term, a fraction for days and weeks,
 * `null` when it is not stated as one term.
 */
export function savingsTermMonths(row: unknown): number | null {
  const groups = customFieldGroups(row);
  const months = [
    ...groups.flatMap((g) => [
      readSafeOwnProp(g, 'tenor_months'),
      readSafeOwnProp(g, 'term_months'),
    ]),
    readSafeOwnProp(readSafeOwnProp(row, 'metadata'), 'term_months'),
  ];
  for (const value of months) {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_TERM_MONTHS
    ) {
      return value;
    }
  }
  for (const label of [
    ...groups.map((g) => readSafeOwnProp(g, 'tenor_label')),
    readSafeOwnProp(row, 'variant_name'),
    readSafeOwnProp(row, 'variant_key'),
  ]) {
    const term = termFromLabel(label);
    if (term !== null) return term;
  }
  return null;
}

/**
 * True when `candidate` stands for the Item better than `current`: nearer to
 * the 12-month term, the longer one on a tie, an unstated term last.
 */
export function isCloserSavingsTerm(
  candidate: number | null,
  current: number | null
): boolean {
  if (candidate === null) return false;
  if (current === null) return true;
  const a = Math.abs(candidate - SAVINGS_REFERENCE_TERM_MONTHS);
  const b = Math.abs(current - SAVINGS_REFERENCE_TERM_MONTHS);
  return a < b || (a === b && candidate > current);
}

/** The priced row whose term stands for the Item, or `null` with no price. */
export function pickSavingsReferenceRow<T>(
  rows: readonly T[],
  priceOf: (row: T) => unknown = (row) => readSafeOwnProp(row, 'min_price'),
  termOf: (row: T) => number | null = savingsTermMonths
): T | null {
  let best: { row: T; term: number | null } | null = null;
  for (const row of rows) {
    const price = Number(priceOf(row));
    if (!Number.isFinite(price) || price <= 0) continue;
    const term = termOf(row);
    if (!best || isCloserSavingsTerm(term, best.term)) best = { row, term };
  }
  return best ? best.row : null;
}

/** The row's term in the page language (`12 tháng`, `12 months`), or ''. */
export function savingsTermLabel(row: unknown, locale?: string | null): string {
  const labels = [
    ...customFieldGroups(row).map((g) => readSafeOwnProp(g, 'tenor_label')),
    readSafeOwnProp(row, 'variant_name'),
  ];
  for (const raw of labels) {
    const label = cleanLabel(raw);
    if (label) return localizeBankTenorLabel(label, locale) ?? label;
  }
  const months = savingsTermMonths(row);
  if (months === null || !Number.isInteger(months) || months < 1) return '';
  if (toFormatLocale(locale) === 'vi') return `${months} tháng`;
  return `${months} ${months === 1 ? 'month' : 'months'}`;
}

/** `4,8%/năm` as `4,8%/năm · 12 tháng` on a savings row; others unchanged. */
export function withSavingsTerm(
  rateText: string,
  row: unknown,
  locale?: string | null
): string {
  const term = isBankSavingsRow(row) ? savingsTermLabel(row, locale) : '';
  return term ? `${rateText} · ${term}` : rateText;
}

/**
 * The Item's name without a term that is not the shown row's: some Items are
 * named after one of their terms (`VIB Tiết kiệm VND 7 ngày`), which would
 * contradict the 12-month rate beside it.
 */
export function savingsItemName(itemName: string, row: unknown): string {
  const match = NAME_TERM_RE.exec(itemName);
  if (!match?.[1]) return itemName;
  const shown = savingsTermLabel(row, 'vi').toLowerCase();
  if (!shown || cleanLabel(match[1]).toLowerCase() === shown) return itemName;
  return itemName.slice(0, match.index).trim() || itemName;
}
