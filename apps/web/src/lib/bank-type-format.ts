import { BANK_TYPE_CODES, type BankTypeCode } from '@repo/shared-data/rules';
import { toFormatLocale, type FormatLocale } from './locale-format';

const BANK_TYPE_SET: ReadonlySet<string> = new Set(BANK_TYPE_CODES);
const UNSAFE_BANK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const BANK_TYPE_LABELS: Readonly<
  Record<BankTypeCode, Readonly<Record<FormatLocale, string>>>
> = {
  state_owned: {
    vi: 'Ngân hàng TM Nhà nước (Big4)',
    en: 'State-owned commercial bank (Big4)',
    cs: 'Státní komerční banka (Big4)',
  },
  joint_stock: {
    vi: 'Ngân hàng TMCP',
    en: 'Joint-stock commercial bank',
    cs: 'Akciová komerční banka',
  },
  foreign: {
    vi: 'Ngân hàng 100% vốn nước ngoài',
    en: 'Wholly foreign-owned bank',
    cs: 'Zahraniční banka',
  },
  digital_bank: {
    vi: 'Ngân hàng số',
    en: 'Digital bank',
    cs: 'Digitální banka',
  },
};

/**
 * Validates and normalizes a `bank_type` filter token against the canonical
 * 4-value taxonomy (`state_owned | joint_stock | foreign | digital_bank`).
 */
export function sanitizeBankType(raw: unknown): BankTypeCode | null {
  if (typeof raw !== 'string') return null;
  if (/\p{Cc}/u.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_BANK_KEYS.has(cleaned)) return null;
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
  return BANK_TYPE_LABELS[clean][toFormatLocale(locale)];
}
