import {
  HOSTING_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDER_TYPE_CODES,
  type HostingProviderTypeCode,
  type TelecomProviderTypeCode,
} from '@repo/shared-data/rules';
import { toFormatLocale, type FormatLocale } from './locale-format';

const HOSTING_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(
  HOSTING_PROVIDER_TYPE_CODES
);
const TELECOM_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(
  TELECOM_PROVIDER_TYPE_CODES
);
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

const HOSTING_PROVIDER_TYPE_LABELS: ReadonlyMap<
  HostingProviderTypeCode,
  ReadonlyMap<FormatLocale, string>
> = new Map<HostingProviderTypeCode, ReadonlyMap<FormatLocale, string>>([
  [
    'vn_hosting_vps',
    new Map<FormatLocale, string>([
      ['vi', 'Hosting & VPS nội địa'],
      ['en', 'Vietnam Hosting & VPS'],
      ['cs', 'Vietnamský hosting a VPS'],
    ]),
  ],
  [
    'vn_enterprise_cloud',
    new Map<FormatLocale, string>([
      ['vi', 'Cloud doanh nghiệp & IDC VN'],
      ['en', 'Vietnam Enterprise Cloud & IDC'],
      ['cs', 'Vietnamský firemní cloud a IDC'],
    ]),
  ],
  [
    'global_cloud',
    new Map<FormatLocale, string>([
      ['vi', 'Cloud quốc tế (Hyperscaler)'],
      ['en', 'Global Cloud (Hyperscaler)'],
      ['cs', 'Globální cloud (Hyperscaler)'],
    ]),
  ],
]);

const TELECOM_PROVIDER_TYPE_LABELS: ReadonlyMap<
  TelecomProviderTypeCode,
  ReadonlyMap<FormatLocale, string>
> = new Map<TelecomProviderTypeCode, ReadonlyMap<FormatLocale, string>>([
  [
    'full_service_carrier',
    new Map<FormatLocale, string>([
      ['vi', 'Nhà mạng tích hợp (Cáp quang + Di động)'],
      ['en', 'Full-service Carrier (Fiber + Mobile)'],
      ['cs', 'Plnohodnotný operátor (Optika + Mobil)'],
    ]),
  ],
  [
    'fixed_isp',
    new Map<FormatLocale, string>([
      ['vi', 'ISP Internet cố định'],
      ['en', 'Fixed Internet ISP'],
      ['cs', 'Poskytovatel pevného internetu'],
    ]),
  ],
  [
    'mobile_mvno',
    new Map<FormatLocale, string>([
      ['vi', 'Mạng di động ảo (MVNO)'],
      ['en', 'Mobile MVNO'],
      ['cs', 'Virtuální mobilní operátor (MVNO)'],
    ]),
  ],
]);

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

const MAX_TOKEN_RAW_LEN = 128;
const MAX_LOCALE_INPUT_LEN = 128;

function sanitizeToken(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_TOKEN_RAW_LEN) return null;
  if (CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return null;
  return cleaned;
}

function safeFormatLocale(locale: unknown): FormatLocale {
  if (typeof locale !== 'string') return toFormatLocale(undefined);
  const bounded =
    locale.length > MAX_LOCALE_INPUT_LEN
      ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
      : locale;
  return toFormatLocale(sanitizeLoneSurrogates(bounded));
}

/**
 * Validates and normalizes a `hosting_provider_type` filter token against
 * `vn_hosting_vps | vn_enterprise_cloud | global_cloud`.
 */
export function sanitizeHostingProviderType(
  raw: unknown
): HostingProviderTypeCode | null {
  const cleaned = sanitizeToken(raw);
  return cleaned && HOSTING_PROVIDER_TYPE_SET.has(cleaned)
    ? (cleaned as HostingProviderTypeCode)
    : null;
}

/**
 * Localized display label for a canonical `hosting_provider_type` code.
 */
export function formatHostingProviderTypeLabel(
  providerType: unknown,
  locale?: string | null
): string | null {
  const clean = sanitizeHostingProviderType(providerType);
  if (!clean) return null;
  return (
    HOSTING_PROVIDER_TYPE_LABELS.get(clean)?.get(safeFormatLocale(locale)) ??
    null
  );
}

/**
 * Validates and normalizes a `telecom_provider_type` filter token against
 * `full_service_carrier | fixed_isp | mobile_mvno`.
 */
export function sanitizeTelecomProviderType(
  raw: unknown
): TelecomProviderTypeCode | null {
  const cleaned = sanitizeToken(raw);
  return cleaned && TELECOM_PROVIDER_TYPE_SET.has(cleaned)
    ? (cleaned as TelecomProviderTypeCode)
    : null;
}

/**
 * Localized display label for a canonical `telecom_provider_type` code.
 */
export function formatTelecomProviderTypeLabel(
  providerType: unknown,
  locale?: string | null
): string | null {
  const clean = sanitizeTelecomProviderType(providerType);
  if (!clean) return null;
  return (
    TELECOM_PROVIDER_TYPE_LABELS.get(clean)?.get(safeFormatLocale(locale)) ??
    null
  );
}
