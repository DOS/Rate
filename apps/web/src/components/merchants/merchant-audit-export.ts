import { trimOuterChars } from '@/lib/string-trim';
import { escapeCsvCell } from '@/lib/csv-safe';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LONE_SURROGATE_TEST_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const CONTROL_CHAR_TEST_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Sentinel URL substituted on the server when pre-rendering the Markdown audit
 * report so the client replaces it with `window.location.origin + pathname`
 * without shipping the `merchants` i18n catalog in RSC flight payload.
 */
export const MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER =
  'https://rate.vn/__profile_url__';

/**
 * Compact tuple for button UI labels:
 * [shareBtnTitle, shareCopyMd, shareCopiedMd, shareCopyUrlTitle, shareCopyUrl, shareCopiedUrl]
 */
export type MerchantShareAuditLabelsTuple = readonly [
  string,
  string,
  string,
  string,
  string,
  string,
];

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0 || value.length === 0) return '';
  if (value.length <= maxLength) return value;
  const lastCode = value.charCodeAt(maxLength - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? value.slice(0, maxLength - 1)
    : value.slice(0, maxLength);
}

export function readSafeOwnProp(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    typeof obj !== 'object' ||
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype'
  ) {
    return undefined;
  }
  try {
    if (Array.isArray(obj)) return undefined;
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return undefined;
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function toSafeFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    if (
      LONE_SURROGATE_TEST_RE.test(value) ||
      CONTROL_CHAR_TEST_RE.test(value)
    ) {
      return null;
    }
    const trimmed = value.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      RADIX_PREFIX_RE.test(trimmed) ||
      !STRICT_DECIMAL_RE.test(trimmed)
    ) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

export function sanitizeMerchantAuditText(
  value: unknown,
  fallback = '',
  maxLen = 160
): string {
  const safeFallback = typeof fallback === 'string' ? fallback : '';
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 160;
  if (typeof value !== 'string') return safeFallback;
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return safeFallback;
  return sliceUtf16Safe(cleaned, safeMax);
}

export function sanitizeMerchantScore100(value: unknown): number {
  const num = toSafeFiniteNumber(value);
  if (num === null) return 0;
  const clamped = Math.min(100, Math.max(0, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

export function sanitizeNullableMerchantScore100(
  value: unknown
): number | null {
  const num = toSafeFiniteNumber(value);
  if (num === null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

const DEFAULT_MERCHANT_AUDIT_URL = 'https://rate.vn/merchants';

export function sanitizeMerchantAuditProfileUrl(rawUrl: unknown): string {
  if (
    typeof rawUrl !== 'string' ||
    LONE_SURROGATE_TEST_RE.test(rawUrl) ||
    /[\s\p{Cc}\\]/u.test(rawUrl)
  ) {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    trimmed.startsWith('//') ||
    /(?:^|\/)\.\.(?:\/|$|[?#])/i.test(trimmed) ||
    /%2e%2e|%5c/i.test(trimmed)
  ) {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
  try {
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    if (!isAbsolute && !trimmed.startsWith('/')) {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    const parsed = isAbsolute
      ? new URL(trimmed)
      : new URL(trimmed, 'https://rate.vn');
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return DEFAULT_MERCHANT_AUDIT_URL;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return DEFAULT_MERCHANT_AUDIT_URL;
  }
}

export function sanitizeMerchantCount(value: unknown): number {
  const num = toSafeFiniteNumber(value);
  if (num === null || num <= 0) return 0;
  const rounded = Math.min(10_000_000, Math.round(num));
  return rounded === 0 ? 0 : rounded;
}

export function computeAuthenticReviewPercentage(
  authenticReviews: unknown,
  totalReviews: unknown
): number {
  const total = sanitizeMerchantCount(totalReviews);
  if (total <= 0) return 100;
  const authentic = Math.min(total, sanitizeMerchantCount(authenticReviews));
  return Math.min(100, Math.max(0, Math.round((authentic / total) * 100)));
}

export function sanitizeMerchantDownloadSlug(
  value: unknown,
  fallback = 'merchant'
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback ? fallback : 'merchant';
  if (typeof value !== 'string') return safeFallback;
  const normalized = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const slug = trimOuterChars(normalized, '-').slice(0, 80);
  return slug || safeFallback;
}

export interface MerchantShareAuditButtonProps {
  readonly merchantName: string;
  readonly platform: string;
  readonly platformShopId: string;
  readonly isOfficial: boolean;
  /** Null for a store with no data to score (DOS/Rate#1484). */
  readonly trustScore: number | null;
  readonly trustLevelLabel: string;
  /** Null when the seller has no DOSafe score (DOS/Rate#1479). */
  readonly dosafeRiskScore: number | null;
  /** Optional Rate pricing-anomaly risk score (0-100), separate from DOSafe (#4817). */
  readonly pricingRiskScore?: number | null;
  /** Optional human-readable pricing-risk reason(s), separate from DOSafe (#4817). */
  readonly pricingRiskReason?: string | null;
  /** Null when the seller has no measured review seeding risk (DOS/Rate#1821). */
  readonly reviewSeedingRiskScore: number | null;
  readonly authenticReviews: number;
  readonly totalReviews: number;
  readonly flaggedReviews: number;
  readonly productCount: number;
  readonly genuineDealCount?: number;
  readonly fakeSaleTrapCount?: number;
  /** Optional active locale (`vi` | `en` | `cs`) for lazy Markdown export without SSR i18n payload. */
  readonly locale?: string;
  /** Optional server-translated button labels to avoid client-side `merchants` i18n payload. */
  readonly labels?: MerchantShareAuditLabelsTuple;
  /** Optional server-rendered Markdown audit template using MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER. */
  readonly preRenderedMarkdown?: string;
}

type SanitizedMerchantAuditFields = {
  safeMerchantName: string;
  safePlatform: string;
  safeShopId: string;
  isOfficial: boolean;
  safeTrustScore: number | null;
  safeTrustLevelLabel: string;
  safeDosafeRisk: number | null;
  safePricingRisk: number | null;
  safePricingRiskReason: string | null;
  safeSeedingRisk: number | null;
  safeTotalReviews: number;
  safeAuthenticReviews: number;
  safeFlaggedReviews: number;
  safeProductCount: number;
  safeGenuineDeals: number;
  safeFakeTraps: number;
};

function sanitizeMerchantAuditFields(
  props: MerchantShareAuditButtonProps
): SanitizedMerchantAuditFields {
  const safeMerchantName = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'merchantName'),
    'Unknown'
  );
  const safePlatform = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'platform'),
    'shopee',
    32
  );
  const safeShopId = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'platformShopId'),
    'shop',
    80
  );
  const safeTrustLevelLabel = sanitizeMerchantAuditText(
    readSafeOwnProp(props, 'trustLevelLabel'),
    '-',
    80
  );
  const safeTrustScore = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'trustScore')
  );
  const safeDosafeRisk = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'dosafeRiskScore')
  );
  const safePricingRisk = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'pricingRiskScore')
  );
  const rawPricingReason = readSafeOwnProp(props, 'pricingRiskReason');
  const safePricingRiskReason =
    typeof rawPricingReason === 'string' && rawPricingReason.trim()
      ? sanitizeMerchantAuditText(rawPricingReason, '', 240) || null
      : null;
  const safeSeedingRisk = sanitizeNullableMerchantScore100(
    readSafeOwnProp(props, 'reviewSeedingRiskScore')
  );
  const safeTotalReviews = sanitizeMerchantCount(
    readSafeOwnProp(props, 'totalReviews')
  );
  const rawAuthenticCount = sanitizeMerchantCount(
    readSafeOwnProp(props, 'authenticReviews')
  );
  const safeAuthenticReviews = Math.min(
    safeTotalReviews > 0 ? safeTotalReviews : rawAuthenticCount,
    rawAuthenticCount
  );
  const safeFlaggedReviews = sanitizeMerchantCount(
    readSafeOwnProp(props, 'flaggedReviews')
  );
  const safeProductCount = sanitizeMerchantCount(
    readSafeOwnProp(props, 'productCount')
  );
  const safeGenuineDeals = sanitizeMerchantCount(
    readSafeOwnProp(props, 'genuineDealCount') ?? 0
  );
  const safeFakeTraps = sanitizeMerchantCount(
    readSafeOwnProp(props, 'fakeSaleTrapCount') ?? 0
  );
  return {
    safeMerchantName,
    safePlatform,
    safeShopId,
    isOfficial: readSafeOwnProp(props, 'isOfficial') === true,
    safeTrustScore,
    safeTrustLevelLabel,
    safeDosafeRisk,
    safePricingRisk,
    safePricingRiskReason,
    safeSeedingRisk,
    safeTotalReviews,
    safeAuthenticReviews,
    safeFlaggedReviews,
    safeProductCount,
    safeGenuineDeals,
    safeFakeTraps,
  };
}

export type MerchantAuditTranslateFn = (
  key:
    | 'mdHeading'
    | 'mdCategoryLine'
    | 'officialMallLabel'
    | 'standardShopLabel'
    | 'mdTrustLineNoData'
    | 'mdTrustLine'
    | 'mdDosafeLineNoData'
    | 'mdDosafeLine'
    | 'mdPricingLine'
    | 'mdPricingLineWithReason'
    | 'mdPricingLineNoData'
    | 'mdSeedingLine'
    | 'mdSeedingLineNoReviews'
    | 'riskReviewLabel'
    | 'reviewRiskNoDataShort'
    | 'mdRadarLine'
    | 'mdAuthenticLine'
    | 'mdAuthenticLineNoReviews'
    | 'mdProductsLine'
    | 'mdUrlLine',
  values?: Record<string, string | number>
) => string;

function resolvePluralCategory(
  locale: 'vi' | 'en',
  count: number
): 'one' | 'few' | 'other' {
  if (locale === 'vi' || !Number.isInteger(count)) return 'other';
  if (count === 1) return 'one';
  return 'other';
}

/**
 * Lightweight ICU formatter for the 17 merchant audit Markdown keys (simple
 * `{var}` placeholders plus `{var, plural, one {...} few {...} other {...}}`),
 * avoiding a client-side `createTranslator` import from `next-intl` that would
 * bloat the shared i18n chunk across every route (DOS/Rate#3741).
 */
export function createMerchantAuditTranslator(
  locale: 'vi' | 'en',
  messages: Readonly<Record<string, string>>
): MerchantAuditTranslateFn {
  const numFmt =
    typeof Intl !== 'undefined' ? new Intl.NumberFormat(locale) : null;
  const formatCount = (n: number) => (numFmt ? numFmt.format(n) : String(n));

  return (key, values) => {
    const raw = Object.hasOwn(messages, key) ? (messages[key] ?? '') : '';
    if (!values || !raw) return raw;
    let out = '';
    let idx = 0;
    while (idx < raw.length) {
      const open = raw.indexOf('{', idx);
      if (open === -1) {
        out += raw.slice(idx);
        break;
      }
      out += raw.slice(idx, open);
      // Scan balanced braces so nested plural forms (`one {# model} other {...}`) parse cleanly.
      let depth = 1;
      let cursor = open + 1;
      while (cursor < raw.length && depth > 0) {
        const ch = raw[cursor];
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) {
        out += raw.slice(open);
        break;
      }
      const expr = raw.slice(open + 1, cursor - 1);
      const comma = expr.indexOf(',');
      if (comma === -1) {
        const varName = expr.trim();
        const val = Object.hasOwn(values, varName) ? values[varName] : '';
        out += String(val ?? '');
      } else {
        const varName = expr.slice(0, comma).trim();
        const rest = expr.slice(comma + 1).trim();
        const rawVal = Object.hasOwn(values, varName) ? values[varName] : 0;
        const parsedCount =
          typeof rawVal === 'number' ? rawVal : Number(rawVal);
        const count = Number.isFinite(parsedCount) ? parsedCount : 0;
        if (rest.startsWith('plural,')) {
          const formsBody = rest.slice('plural,'.length);
          const forms = new Map<string, string>();
          let p = 0;
          while (p < formsBody.length) {
            while (p < formsBody.length && /\s/.test(formsBody[p] ?? '')) {
              p += 1;
            }
            const braceOpen = formsBody.indexOf('{', p);
            if (braceOpen === -1) break;
            const formName = formsBody.slice(p, braceOpen).trim();
            let d = 1;
            let q = braceOpen + 1;
            while (q < formsBody.length && d > 0) {
              if (formsBody[q] === '{') d += 1;
              else if (formsBody[q] === '}') d -= 1;
              q += 1;
            }
            if (d !== 0) break;
            if (formName) {
              forms.set(formName, formsBody.slice(braceOpen + 1, q - 1));
            }
            p = q;
          }
          const cat = resolvePluralCategory(locale, count);
          const chosen = forms.get(cat) ?? forms.get('other') ?? '';
          const formatted = formatCount(count);
          out += chosen.replace(/#/g, () => formatted);
        }
      }
      idx = cursor;
    }
    return out;
  };
}

export function buildMerchantAuditMarkdown(
  props: MerchantShareAuditButtonProps,
  t: MerchantAuditTranslateFn,
  profileUrl: string
): string {
  if (typeof t !== 'function') return '';
  const f = sanitizeMerchantAuditFields(props);
  const safeProfileUrl = sanitizeMerchantAuditProfileUrl(profileUrl);
  const authenticPct = computeAuthenticReviewPercentage(
    f.safeAuthenticReviews,
    f.safeTotalReviews
  );
  const lines = [
    t('mdHeading', {
      name: f.safeMerchantName,
      platform: f.safePlatform.toUpperCase(),
    }),
    t('mdCategoryLine', {
      type: f.isOfficial ? t('officialMallLabel') : t('standardShopLabel'),
      shopId: f.safeShopId,
    }),
    f.safeTrustScore == null
      ? t('mdTrustLineNoData')
      : t('mdTrustLine', {
          score: f.safeTrustScore,
          label: f.safeTrustLevelLabel,
        }),
    f.safeDosafeRisk == null
      ? t('mdDosafeLineNoData')
      : t('mdDosafeLine', { score: f.safeDosafeRisk }),
    ...(f.safePricingRisk != null
      ? [
          f.safePricingRiskReason
            ? t('mdPricingLineWithReason', {
                score: f.safePricingRisk,
                reason: f.safePricingRiskReason,
              })
            : t('mdPricingLine', { score: f.safePricingRisk }),
        ]
      : []),
    // Never coerce null/unknown review seeding risk to 0/100 (DOS/Rate#1249, #1821).
    f.safeSeedingRisk == null
      ? f.safeTotalReviews > 0
        ? `- **${t('riskReviewLabel')}:** ${t('reviewRiskNoDataShort').toLowerCase()}`
        : t('mdSeedingLineNoReviews')
      : t('mdSeedingLine', { score: f.safeSeedingRisk }),
    t('mdRadarLine', {
      genuine: f.safeGenuineDeals,
      traps: f.safeFakeTraps,
    }),
    f.safeTotalReviews > 0
      ? t('mdAuthenticLine', {
          pct: authenticPct,
          auth: f.safeAuthenticReviews,
          total: f.safeTotalReviews,
          flagged: f.safeFlaggedReviews,
        })
      : t('mdAuthenticLineNoReviews'),
    t('mdProductsLine', { count: f.safeProductCount }),
    t('mdUrlLine', { url: safeProfileUrl }),
  ];
  return lines.join('\n');
}

export function resolvePreRenderedMerchantAuditMarkdown(
  template: string,
  runtimeUrl: string
): string {
  if (typeof template !== 'string' || !template) return '';
  const safeUrl = sanitizeMerchantAuditProfileUrl(runtimeUrl);
  const idx = template.lastIndexOf(MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER);
  if (idx === -1) return template;
  return (
    template.slice(0, idx) +
    safeUrl +
    template.slice(idx + MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER.length)
  );
}

export function buildMerchantAuditCsv(
  props: MerchantShareAuditButtonProps
): string {
  const f = sanitizeMerchantAuditFields(props);
  const headers = [
    'MerchantName',
    'Platform',
    'ShopID',
    'Tier',
    'TrustScore(/100)',
    'TrustLevel',
    'DOSafeRisk(/100)',
    'PricingRisk(/100)',
    'PricingRiskReason',
    'SeedingRisk(/100)',
    'GenuineDeals60D',
    'FakeSaleTraps60D',
    'AuthenticReviews',
    'TotalReviews',
    'FlaggedReviews',
    'TrackedProducts',
  ];
  const row = [
    f.safeMerchantName,
    f.safePlatform.toUpperCase(),
    f.safeShopId,
    f.isOfficial ? 'Official Mall' : 'Standard',
    // Empty for a store with no data (DOS/Rate#1484).
    f.safeTrustScore ?? '',
    f.safeTrustLevelLabel,
    // Empty without a DOSafe score (DOS/Rate#1479).
    f.safeDosafeRisk ?? '',
    f.safePricingRisk ?? '',
    f.safePricingRiskReason ?? '',
    // Empty without measured review seeding risk (DOS/Rate#1258, #1821).
    f.safeSeedingRisk ?? '',
    f.safeGenuineDeals,
    f.safeFakeTraps,
    f.safeAuthenticReviews,
    f.safeTotalReviews,
    f.safeFlaggedReviews,
    f.safeProductCount,
  ];
  return `\uFEFF${headers.map(escapeCsvCell).join(',')}\n${row.map(escapeCsvCell).join(',')}`;
}

export function buildMerchantAuditCsvBlob(
  props: MerchantShareAuditButtonProps
): Blob {
  return new Blob([buildMerchantAuditCsv(props)], {
    type: 'text/csv;charset=utf-8;',
  });
}

export function buildMerchantAuditJson(
  props: MerchantShareAuditButtonProps,
  exportedAt = new Date().toISOString()
) {
  const f = sanitizeMerchantAuditFields(props);
  return {
    source: 'Rate seller risk summary',
    exportedAt,
    merchant: {
      name: f.safeMerchantName,
      platform: f.safePlatform,
      platformShopId: f.safeShopId,
      isOfficial: f.isOfficial,
      trustScore: f.safeTrustScore,
      trustLevelLabel: f.safeTrustLevelLabel,
      dosafeRiskScore: f.safeDosafeRisk,
      pricingRiskScore: f.safePricingRisk,
      pricingRiskReason: f.safePricingRiskReason,
      reviewSeedingRiskScore: f.safeSeedingRisk,
      genuineDealCount: f.safeGenuineDeals,
      fakeSaleTrapCount: f.safeFakeTraps,
      authenticReviews: f.safeAuthenticReviews,
      totalReviews: f.safeTotalReviews,
      flaggedReviews: f.safeFlaggedReviews,
      productCount: f.safeProductCount,
    },
  };
}
