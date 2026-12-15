// Rate Platform Environment Configuration (Zero-Strapi 2026 Architecture)
const DEFAULT_PUBLIC_ORIGIN = 'https://rate.vn';
const MAX_PUBLIC_ORIGIN_LENGTH = 2048;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const NON_DECIMAL_RADIX_RE = /^[+-]?0[xbo]/i;
const GA_MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,20}$/;
const MAX_GA_MEASUREMENT_ID_LENGTH = 64;

/**
 * Detect unpaired UTF-16 surrogate code units.
 * @param {string} value
 * @returns {boolean}
 */
const hasLoneSurrogate = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

/**
 * Coerce a revalidate interval to a safe non-negative finite number,
 * `undefined` when unset, or `false` on invalid input.
 * @param {unknown} v
 * @returns {number | false | undefined}
 */
export const coerceRevalidate = (v) => {
  if (v == null) return undefined;

  if (typeof v === 'number') {
    if (
      !Number.isFinite(v) ||
      Object.is(v, -0) ||
      v < 0 ||
      v > Number.MAX_SAFE_INTEGER
    ) {
      return false;
    }
    return v;
  }

  if (typeof v !== 'string') return false;
  if (CONTROL_OR_FORMAT_RE.test(v) || hasLoneSurrogate(v)) return false;

  const trimmed = v.trim();
  if (trimmed.length === 0 || NON_DECIMAL_RADIX_RE.test(trimmed)) {
    return false;
  }

  const n = Number(trimmed);
  if (
    !Number.isFinite(n) ||
    Object.is(n, -0) ||
    n < 0 ||
    n > Number.MAX_SAFE_INTEGER
  ) {
    return false;
  }
  return n;
};

/**
 * Normalize a public HTTP(S) origin string without credentials, control chars,
 * or lone surrogates. Falls back to `https://rate.vn` on any invalid input.
 * @param {unknown} v
 * @returns {string}
 */
export const normalizePublicOrigin = (v) => {
  if (typeof v !== 'string') return DEFAULT_PUBLIC_ORIGIN;
  if (CONTROL_OR_FORMAT_RE.test(v) || hasLoneSurrogate(v)) {
    return DEFAULT_PUBLIC_ORIGIN;
  }

  const trimmed = v.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PUBLIC_ORIGIN_LENGTH ||
    /\s/.test(trimmed)
  ) {
    return DEFAULT_PUBLIC_ORIGIN;
  }

  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) return DEFAULT_PUBLIC_ORIGIN;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes('@')) return DEFAULT_PUBLIC_ORIGIN;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_PUBLIC_ORIGIN;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return DEFAULT_PUBLIC_ORIGIN;
    }
    if (!parsed.origin || parsed.origin === 'null') {
      return DEFAULT_PUBLIC_ORIGIN;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_PUBLIC_ORIGIN;
  }
};

/**
 * Normalize an optional GA4 Measurement ID (`G-XXXXXXXXXX`), returning
 * `undefined` when unset or invalid.
 * @param {unknown} v
 * @returns {string | undefined}
 */
export const sanitizeGaMeasurementId = (v) => {
  if (typeof v !== 'string') return undefined;
  if (v.length === 0 || v.length > MAX_GA_MEASUREMENT_ID_LENGTH) {
    return undefined;
  }
  if (CONTROL_OR_FORMAT_RE.test(v) || hasLoneSurrogate(v)) {
    return undefined;
  }
  const trimmed = v.trim();
  return GA_MEASUREMENT_ID_RE.test(trimmed) ? trimmed : undefined;
};

export const env = {
  APP_PUBLIC_URL: normalizePublicOrigin(process.env.APP_PUBLIC_URL),
  NEXT_PUBLIC_SUPABASE_URL:
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '',
  NEXT_PUBLIC_SUPABASE_ANON_KEY:
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    '',
  NEXT_OUTPUT: process.env.NEXT_OUTPUT,
  WEBPACK_CACHE_TYPE: process.env.WEBPACK_CACHE_TYPE,
  SENTRY_AUTH_TOKEN: process.env.SENTRY_AUTH_TOKEN,
  SENTRY_ORG: process.env.SENTRY_ORG,
  SENTRY_PROJECT: process.env.SENTRY_PROJECT,
  SENTRY_SUPPRESS_GLOBAL_ERROR_HANDLER_FILE_WARNING:
    process.env.SENTRY_SUPPRESS_GLOBAL_ERROR_HANDLER_FILE_WARNING,
  NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
  NEXT_PUBLIC_GA_MEASUREMENT_ID: sanitizeGaMeasurementId(
    process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID
  ),
  NEXT_PUBLIC_REVALIDATE: coerceRevalidate(process.env.NEXT_PUBLIC_REVALIDATE),
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
};
