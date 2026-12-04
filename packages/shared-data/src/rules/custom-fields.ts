/**
 * Per-category `custom_fields` stored in `specifications.custom_fields` (DOS/Rate#1923).
 *
 * Crawlers extract deterministic, category-specific facts that the 10 spec groups do not
 * model (an air conditioner's `capacity_btu`, a supplement's `dosage_form`, a cosmetic's
 * `skin_type`). They travel as a flat record of snake_case keys whose values are a string,
 * a finite number, a boolean or a list of strings.
 *
 * Plain functions and constants only (no zod), so `@repo/shared-data/rules` stays free of
 * zod; `CustomFieldsSchema` in `specs.schema.ts` validates the same bounds.
 */

export type CustomFieldValue = string | number | boolean | string[];
export type CustomFields = Record<string, CustomFieldValue>;

/** Lower snake_case: starts with a letter, single underscores between letter/digit runs. */
const CUSTOM_FIELD_KEY_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const MAX_CUSTOM_FIELD_KEY_LENGTH = 64;
const MAX_CUSTOM_FIELDS = 64;
const MAX_CUSTOM_FIELD_STRING_LENGTH = 500;
const MAX_CUSTOM_FIELD_LIST_ITEMS = 50;
const MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH = 200;
/** Bound for numeric values: wide enough for prices in VND, narrow enough to stay exact. */
const MAX_CUSTOM_FIELD_ABS_NUMBER = 1e15;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// C0 and C1 control characters plus the zero-width and bidi format characters.
const CONTROL_CHARS_RE =
  /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu;
// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function cleanText(value: string, maxLength: number): string | undefined {
  const normalized = clipCodePoints(value, maxLength * 4)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
  const cleaned = clipCodePoints(normalized, maxLength).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

const UNDERSCORE_CODE = 95;

function trimTrailingUnderscores(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === UNDERSCORE_CODE) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function trimOuterUnderscores(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === UNDERSCORE_CODE) {
    start += 1;
  }
  return trimTrailingUnderscores(start === 0 ? value : value.slice(start));
}

/**
 * The snake_case key a raw key stands for, or null when none can be derived.
 * `skinType`, `Skin Type` and `skin-type` all become `skin_type`.
 */
function sanitizeCustomFieldKey(rawKey: unknown): string | null {
  if (typeof rawKey !== 'string') return null;
  if (RESERVED_KEYS.has(rawKey)) return null;
  if (
    rawKey.length <= MAX_CUSTOM_FIELD_KEY_LENGTH &&
    CUSTOM_FIELD_KEY_RE.test(rawKey)
  ) {
    return rawKey;
  }
  const normalized = rawKey
    .slice(0, MAX_CUSTOM_FIELD_KEY_LENGTH * 2)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  const key = trimTrailingUnderscores(
    trimOuterUnderscores(normalized).slice(0, MAX_CUSTOM_FIELD_KEY_LENGTH)
  );
  if (RESERVED_KEYS.has(key)) return null;
  return CUSTOM_FIELD_KEY_RE.test(key) ? key : null;
}

/** A bounded custom field value, or undefined when the value is empty or unsupported. */
function sanitizeCustomFieldValue(
  value: unknown
): CustomFieldValue | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) &&
      Math.abs(value) <= MAX_CUSTOM_FIELD_ABS_NUMBER
      ? value === 0
        ? 0
        : value
      : undefined;
  }
  if (typeof value === 'string') {
    return cleanText(value, MAX_CUSTOM_FIELD_STRING_LENGTH);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value.slice(0, MAX_CUSTOM_FIELD_LIST_ITEMS * 4)) {
      if (items.length >= MAX_CUSTOM_FIELD_LIST_ITEMS) break;
      let text: string | undefined;
      if (typeof item === 'string') {
        text = cleanText(item, MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH);
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        text = String(item);
      }
      if (text && !items.includes(text)) items.push(text);
    }
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

/**
 * The bounded `custom_fields` record of a raw value, or undefined when nothing valid is
 * left. Keys are coerced to snake_case; when two raw keys map to one key, the first wins.
 * At most `MAX_CUSTOM_FIELDS` entries are kept, in input order.
 */
function sanitizeCustomFields(raw: unknown): CustomFields | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: CustomFields = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (count >= MAX_CUSTOM_FIELDS) break;
    const key = sanitizeCustomFieldKey(rawKey);
    if (!key || Object.hasOwn(out, key)) continue;
    const value = sanitizeCustomFieldValue(rawValue);
    if (value === undefined) continue;
    out[key] = value;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * Deterministic merge of two `custom_fields` records: every valid base key is kept, an
 * incoming non-empty value replaces the base value of the same key, and new incoming keys
 * are appended while fewer than `MAX_CUSTOM_FIELDS` entries exist.
 */
function mergeCustomFields(
  base: unknown,
  incoming: unknown
): CustomFields | undefined {
  const safeBase = sanitizeCustomFields(base) ?? {};
  const safeIncoming = sanitizeCustomFields(incoming) ?? {};
  const merged: CustomFields = { ...safeBase };
  let count = Object.keys(merged).length;
  for (const [key, value] of Object.entries(safeIncoming)) {
    if (Object.hasOwn(merged, key)) {
      merged[key] = Array.isArray(value) ? [...value] : value;
      continue;
    }
    if (count >= MAX_CUSTOM_FIELDS) continue;
    merged[key] = Array.isArray(value) ? [...value] : value;
    count += 1;
  }
  return count > 0 ? merged : undefined;
}

/** Canonical Real Estate project legal status enum codes (DOS/Rate#2082). */
const REAL_ESTATE_LEGAL_STATUS_CODES = [
  'pink_book_ready',
  'pink_book_in_progress',
  'spa_signed',
  'construction_permit',
  'in_review',
  'fifty_year_ownership',
] as const;

type RealEstateLegalStatusCode =
  (typeof REAL_ESTATE_LEGAL_STATUS_CODES)[number];

/** Canonical Real Estate custom_fields keys per category (DOS/Rate#2082). */
const REAL_ESTATE_CUSTOM_FIELD_KEYS: Readonly<
  Record<
    | 'real-estate-projects'
    | 'real-estate-developers'
    | 'real-estate-contractors'
    | 'property-management',
    readonly string[]
  >
> = {
  'real-estate-projects': [
    'property_type',
    'legal_status',
    'legal_verified_at',
    'total_area_ha',
    'building_density_pct',
    'total_towers',
    'total_units',
    'handover_year',
    'management_fee_vnd_m2',
    'parking_ratio',
    'reference_price_m2_range',
    'official_website',
  ],
  'real-estate-developers': [
    'founded_year',
    'headquarters',
    'stock_ticker',
    'origin_type',
    'primary_segment',
    'delivered_projects_count',
    'official_website',
  ],
  'real-estate-contractors': [
    'specialty',
    'capacity_grade',
    'founded_year',
    'stock_ticker',
    'certifications',
    'official_website',
  ],
  'property-management': [
    'operating_standard',
    'active_since_vn',
    'managed_projects_count',
    'management_fee_range_vnd_m2',
    'has_resident_app',
    'building_certifications',
    'official_website',
  ],
};

/** Canonical bank classification enum codes (`specifications.custom_fields.bank_type`, DOS/Rate#2157). */
const BANK_TYPE_CODES = [
  'state_owned',
  'joint_stock',
  'foreign',
  'digital_bank',
] as const;

type BankTypeCode = (typeof BANK_TYPE_CODES)[number];

/** Canonical Banks custom_fields keys (DOS/Rate#2157). */
const BANKS_CUSTOM_FIELD_KEYS = [
  'bank_type',
  'bank_code',
  'stock_ticker',
  'established_year',
  'headquarters',
  'hotline',
  'official_website',
  'deposit_insurance',
] as const;

/** Canonical bank branch classification enum codes (`specifications.custom_fields.branch_type`, DOS/Rate#2276, #2356, #2362). */
const BANK_BRANCH_TYPE_CODES = [
  'headquarters',
  'main_branch',
  'branch',
  'transaction_office',
  'atm_kiosk',
  'priority_lounge',
] as const;

type BankBranchTypeCode = (typeof BANK_BRANCH_TYPE_CODES)[number];

/** Canonical bank branch service enum codes (`specifications.custom_fields.services`, DOS/Rate#2356, #2362). */
const BANK_BRANCH_SERVICE_CODES = [
  'atm',
  'cdm',
  'teller',
  'foreign_exchange',
  'safe_deposit',
  'wealth_management',
  'business_banking',
  'mortgage',
] as const;

type BankBranchServiceCode = (typeof BANK_BRANCH_SERVICE_CODES)[number];

/** Canonical Bank Branches custom_fields keys (DOS/Rate#2276, #2356, #2362). */
const BANK_BRANCHES_CUSTOM_FIELD_KEYS = [
  'branch_type',
  'services',
  'atm_24_7',
  'cdm_deposit',
  'open_saturday',
  'has_parking',
] as const;

/** Canonical hosting provider classification enum codes (`specifications.custom_fields.hosting_provider_type`, DOS/Rate#2382). */
const HOSTING_PROVIDER_TYPE_CODES = [
  'vn_hosting_vps',
  'vn_enterprise_cloud',
  'global_cloud',
] as const;

type HostingProviderTypeCode = (typeof HOSTING_PROVIDER_TYPE_CODES)[number];

/** Canonical Hosting & Cloud Providers custom_fields keys (DOS/Rate#2382). */
const HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS = [
  'hosting_provider_type',
  'founded_year',
  'headquarters_city',
  'datacenter_locations',
  'sla_uptime_pct',
  'tier3_datacenter',
  'ipv6_support',
  'support_24_7',
  'official_website',
] as const;

/** Canonical telecom provider classification enum codes (`specifications.custom_fields.telecom_provider_type`, DOS/Rate#2382). */
const TELECOM_PROVIDER_TYPE_CODES = [
  'full_service_carrier',
  'fixed_isp',
  'mobile_mvno',
] as const;

type TelecomProviderTypeCode = (typeof TELECOM_PROVIDER_TYPE_CODES)[number];

/** Canonical Telecom & ISP Providers custom_fields keys (DOS/Rate#2382). */
const TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS = [
  'telecom_provider_type',
  'founded_year',
  'headquarters_city',
  'service_lines',
  'hotline',
  'asn_number',
  'official_website',
] as const;

// One export list: the rules test reads quoted text in export statements as import paths.
export {
  CUSTOM_FIELD_KEY_RE,
  LONE_SURROGATE_RE,
  MAX_CUSTOM_FIELD_KEY_LENGTH,
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_FIELD_STRING_LENGTH,
  MAX_CUSTOM_FIELD_LIST_ITEMS,
  MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH,
  MAX_CUSTOM_FIELD_ABS_NUMBER,
  REAL_ESTATE_CUSTOM_FIELD_KEYS,
  REAL_ESTATE_LEGAL_STATUS_CODES,
  BANK_TYPE_CODES,
  BANKS_CUSTOM_FIELD_KEYS,
  BANK_BRANCH_TYPE_CODES,
  BANK_BRANCH_SERVICE_CODES,
  BANK_BRANCHES_CUSTOM_FIELD_KEYS,
  HOSTING_PROVIDER_TYPE_CODES,
  HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS,
  TELECOM_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS,
  sanitizeCustomFieldKey,
  sanitizeCustomFieldValue,
  sanitizeCustomFields,
  mergeCustomFields,
};
export type {
  BankBranchServiceCode,
  BankBranchTypeCode,
  BankTypeCode,
  HostingProviderTypeCode,
  RealEstateLegalStatusCode,
  TelecomProviderTypeCode,
};
