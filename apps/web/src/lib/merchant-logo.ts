/**
 * Strict HTTPS logo URL sanitization and merchant logo extraction (DOS/Rate#3788).
 * Dependency-free (except client-guards), pure, and safe for both server and client bundles.
 */
import {
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
} from './client-guards';

export const MAX_MERCHANT_LOGO_URL_LENGTH = 1_024;

const LOGO_CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const LOGO_UNSAFE_RAW_CHARS_RE = /[\s\\]/;
const DOT_DOT_PATH_SEGMENT_RE =
  /(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?:[\\/?#]|%2f|%5c|$)/i;
const IPV4_QUAD_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function isDisallowedLogoHost(rawHost: string): boolean {
  if (
    !rawHost ||
    rawHost.startsWith('.') ||
    rawHost.endsWith('.') ||
    rawHost.includes('..')
  ) {
    return true;
  }
  const host = rawHost.toLowerCase();
  if (
    host.startsWith('[') ||
    host.endsWith(']') ||
    host.includes(':') ||
    !host.includes('.')
  ) {
    return true;
  }
  return (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    IPV4_QUAD_RE.test(host)
  );
}

function extractRawUrlPath(trimmedUrl: string): string {
  const schemeEnd = trimmedUrl.indexOf('://');
  if (schemeEnd === -1) return '';
  const afterScheme = trimmedUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  if (pathStart === -1) return '';
  const pathAndRest = afterScheme.slice(pathStart);
  const queryIdx = pathAndRest.indexOf('?');
  const hashIdx = pathAndRest.indexOf('#');
  let end = pathAndRest.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return pathAndRest.slice(0, end);
}

/**
 * Validates and normalizes an external HTTPS merchant/business logo URL.
 * Accepts only `https:` URLs on public hosts without credentials, non-default
 * ports, path traversal, control/format characters, lone surrogates, or length
 * exceeding 1024 characters.
 */
export function sanitizeMerchantLogoUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (
    value.length === 0 ||
    value.length > MAX_MERCHANT_LOGO_URL_LENGTH * 2 ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    LOGO_CONTROL_OR_FORMAT_RE.test(value)
  ) {
    return null;
  }

  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MERCHANT_LOGO_URL_LENGTH ||
    LOGO_UNSAFE_RAW_CHARS_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    DOT_DOT_PATH_SEGMENT_RE.test(extractRawUrlPath(trimmed))
  ) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      isDisallowedLogoHost(parsed.hostname) ||
      DOT_DOT_PATH_SEGMENT_RE.test(parsed.pathname)
    ) {
      return null;
    }
    const serialized = parsed.toString();
    if (
      !serialized ||
      serialized.length > MAX_MERCHANT_LOGO_URL_LENGTH ||
      HAS_LONE_SURROGATE_RE.test(serialized) ||
      LOGO_CONTROL_OR_FORMAT_RE.test(serialized)
    ) {
      return null;
    }
    return serialized;
  } catch {
    return null;
  }
}

/**
 * Extracts a validated HTTPS logo URL from a merchant database row.
 * Precedence:
 * 1. own `row.logo_url` (future-proof if a direct column is added via DOS.Me)
 * 2. own `row.metadata.logo_url`
 * 3. own `row.metadata.avatar_url`
 */
export function extractMerchantLogoUrl(row: unknown): string | null {
  if (!isPlainRecord(row)) return null;

  const directLogo = sanitizeMerchantLogoUrl(readSafeOwnProp(row, 'logo_url'));
  if (directLogo) return directLogo;

  const rawMeta = readSafeOwnProp(row, 'metadata');
  if (!isPlainRecord(rawMeta)) return null;

  const metaLogo = sanitizeMerchantLogoUrl(
    readSafeOwnProp(rawMeta, 'logo_url')
  );
  if (metaLogo) return metaLogo;

  return sanitizeMerchantLogoUrl(readSafeOwnProp(rawMeta, 'avatar_url'));
}
