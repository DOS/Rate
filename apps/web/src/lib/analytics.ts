const GA_MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,20}$/;
const MAX_GA_MEASUREMENT_ID_LENGTH = 64;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;

export const GA_SCRIPT_ORIGIN = 'https://www.googletagmanager.com';
export const GA_CONNECT_ORIGINS = [
  'https://www.google-analytics.com',
  'https://*.google-analytics.com',
  'https://*.analytics.google.com',
  'https://www.googletagmanager.com',
] as const;
export const GA_SCRIPT_ELEMENT_ID = 'rate-ga4-gtag';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and trims a Google Analytics 4 Measurement ID (`G-XXXXXXXXXX`).
 * Returns null for unset, malformed, control-char, or hostile inputs so neither
 * script injection nor CSP weakening can occur.
 */
export function sanitizeGaMeasurementId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_GA_MEASUREMENT_ID_LENGTH) {
    return null;
  }
  if (CONTROL_OR_FORMAT_RE.test(value) || hasLoneSurrogate(value)) {
    return null;
  }
  const trimmed = value.trim();
  return GA_MEASUREMENT_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Builds the canonical gtag.js script URL for a validated GA4 Measurement ID.
 */
export function buildGaScriptSrc(measurementId: unknown): string | null {
  const safeId = sanitizeGaMeasurementId(measurementId);
  if (!safeId) return null;
  return `${GA_SCRIPT_ORIGIN}/gtag/js?id=${encodeURIComponent(safeId)}`;
}
