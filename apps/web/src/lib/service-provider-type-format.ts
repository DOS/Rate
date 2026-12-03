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
const UNSAFE_PROVIDER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const HOSTING_PROVIDER_TYPE_LABELS: Readonly<
  Record<HostingProviderTypeCode, Readonly<Record<FormatLocale, string>>>
> = {
  vn_hosting_vps: {
    vi: 'Hosting & VPS nội địa',
    en: 'Vietnam Hosting & VPS',
    cs: 'Vietnamský hosting a VPS',
  },
  vn_enterprise_cloud: {
    vi: 'Cloud doanh nghiệp & IDC VN',
    en: 'Vietnam Enterprise Cloud & IDC',
    cs: 'Vietnamský firemní cloud a IDC',
  },
  global_cloud: {
    vi: 'Cloud quốc tế (Hyperscaler)',
    en: 'Global Cloud (Hyperscaler)',
    cs: 'Globální cloud (Hyperscaler)',
  },
};

const TELECOM_PROVIDER_TYPE_LABELS: Readonly<
  Record<TelecomProviderTypeCode, Readonly<Record<FormatLocale, string>>>
> = {
  full_service_carrier: {
    vi: 'Nhà mạng tích hợp (Cáp quang + Di động)',
    en: 'Full-service Carrier (Fiber + Mobile)',
    cs: 'Plnohodnotný operátor (Optika + Mobil)',
  },
  fixed_isp: {
    vi: 'ISP Internet cố định',
    en: 'Fixed Internet ISP',
    cs: 'Poskytovatel pevného internetu',
  },
  mobile_mvno: {
    vi: 'Mạng di động ảo (MVNO)',
    en: 'Mobile MVNO',
    cs: 'Virtuální mobilní operátor (MVNO)',
  },
};

function sanitizeToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/\p{Cc}/u.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_PROVIDER_KEYS.has(cleaned)) return null;
  return cleaned;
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
  return HOSTING_PROVIDER_TYPE_LABELS[clean][toFormatLocale(locale)];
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
  return TELECOM_PROVIDER_TYPE_LABELS[clean][toFormatLocale(locale)];
}
