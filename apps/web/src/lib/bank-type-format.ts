import { BANK_TYPE_CODES, type BankTypeCode } from '@repo/shared-data/rules';
import { toFormatLocale, type FormatLocale } from './locale-format';

const BANK_TYPE_SET: ReadonlySet<string> = new Set(BANK_TYPE_CODES);
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const BANK_TYPE_LABELS: ReadonlyMap<
  BankTypeCode,
  ReadonlyMap<FormatLocale, string>
> = new Map<BankTypeCode, ReadonlyMap<FormatLocale, string>>([
  [
    'state_owned',
    new Map<FormatLocale, string>([
      ['vi', 'Ngân hàng TM Nhà nước (Big4)'],
      ['en', 'State-owned commercial bank (Big4)'],
      ['cs', 'Státní komerční banka (Big4)'],
    ]),
  ],
  [
    'joint_stock',
    new Map<FormatLocale, string>([
      ['vi', 'Ngân hàng TMCP'],
      ['en', 'Joint-stock commercial bank'],
      ['cs', 'Akciová komerční banka'],
    ]),
  ],
  [
    'foreign',
    new Map<FormatLocale, string>([
      ['vi', 'Ngân hàng 100% vốn nước ngoài'],
      ['en', 'Wholly foreign-owned bank'],
      ['cs', 'Zahraniční banka'],
    ]),
  ],
  [
    'digital_bank',
    new Map<FormatLocale, string>([
      ['vi', 'Ngân hàng số'],
      ['en', 'Digital bank'],
      ['cs', 'Digitální banka'],
    ]),
  ],
]);

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

const MAX_TOKEN_RAW_LEN = 128;
const MAX_LOCALE_INPUT_LEN = 128;

function safeFormatLocale(locale: unknown): FormatLocale {
  if (typeof locale !== 'string') return toFormatLocale(undefined);
  const bounded =
    locale.length > MAX_LOCALE_INPUT_LEN
      ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
      : locale;
  return toFormatLocale(sanitizeLoneSurrogates(bounded));
}

/**
 * Validates and normalizes a `bank_type` filter token against the canonical
 * 4-value taxonomy (`state_owned | joint_stock | foreign | digital_bank`).
 */
export function sanitizeBankType(raw: unknown): BankTypeCode | null {
  if (typeof raw !== 'string' || raw.length > MAX_TOKEN_RAW_LEN) return null;
  if (CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return null;
  return BANK_TYPE_SET.has(cleaned) ? (cleaned as BankTypeCode) : null;
}

/**
 * Localized display label for a canonical `bank_type` code.
 */
export function formatBankTypeLabel(
  bankType: unknown,
  locale?: string | null
): string | null {
  const clean = sanitizeBankType(bankType);
  if (!clean) return null;
  return BANK_TYPE_LABELS.get(clean)?.get(safeFormatLocale(locale)) ?? null;
}
