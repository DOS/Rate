import { THEME_INIT_SCRIPT_HASH } from './theme';

const MAX_CSP_NONCE_LENGTH = 256;
const MAX_CSP_HASH_LENGTH = 160;
const MAX_CSP_SCRIPT_HASHES = 64;
const MAX_CSP_REPORT_URI_LENGTH = 512;
const MAX_CSP_REPORT_GROUP_LENGTH = 64;
const MAX_CSP_ORIGIN_URL_LENGTH = 2048;
const MAX_CSP_SAMPLE_RATE_LENGTH = 64;

const CSP_NONCE_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const QUOTED_CSP_HASH_RE = /^'(sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2})'$/;
const UNQUOTED_CSP_HASH_RE = /^(sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2})$/;
const CSP_REPORT_GROUP_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CSP_SAMPLE_RATE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const UNSAFE_CSP_CHARS_RE = /[\p{Cc}\s;,'"`\\]/u;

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

function hasControlOrLoneSurrogate(value: string): boolean {
  return CONTROL_CHAR_RE.test(value) || hasLoneSurrogate(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  try {
    if (Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(record, key)
      ? record[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function denseArrayElements(value: unknown, maxItems: number): unknown[] {
  let limit = 0;
  try {
    if (!Array.isArray(value)) return [];
    const rawLength = value.length;
    if (
      typeof rawLength !== 'number' ||
      !Number.isFinite(rawLength) ||
      rawLength <= 0
    ) {
      return [];
    }
    limit = Math.min(Math.floor(rawLength), maxItems);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (hasOwnIndex(value, i)) {
        out.push(value[i]);
      }
    } catch {
      // Skip unreadable/throwing array elements.
    }
  }
  return out;
}

function readOwnEnv(key: string): string | undefined {
  if (typeof process === 'undefined' || process === null) {
    return undefined;
  }
  try {
    const env: unknown = process.env;
    if (typeof env !== 'object' || env === null || Array.isArray(env)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      return undefined;
    }
    const value = (env as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeCspNonce(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_CSP_NONCE_LENGTH) {
    return null;
  }
  if (hasControlOrLoneSurrogate(value) || UNSAFE_CSP_CHARS_RE.test(value)) {
    return null;
  }
  return CSP_NONCE_RE.test(value) ? value : null;
}

function sanitizeCspScriptHash(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_CSP_HASH_LENGTH) {
    return null;
  }
  if (hasControlOrLoneSurrogate(value) || /[\p{Cc}\s;,"`\\]/u.test(value)) {
    return null;
  }
  const quotedMatch = QUOTED_CSP_HASH_RE.exec(value);
  if (quotedMatch) {
    return `'${quotedMatch[1]}'`;
  }
  const unquotedMatch = UNQUOTED_CSP_HASH_RE.exec(value);
  if (unquotedMatch) {
    return `'${unquotedMatch[1]}'`;
  }
  return null;
}

function sanitizeCspReportGroup(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_CSP_REPORT_GROUP_LENGTH) {
    return null;
  }
  if (hasControlOrLoneSurrogate(value) || UNSAFE_CSP_CHARS_RE.test(value)) {
    return null;
  }
  return CSP_REPORT_GROUP_RE.test(value) ? value : null;
}

function sanitizeCspReportUri(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_CSP_REPORT_URI_LENGTH) {
    return null;
  }
  if (hasControlOrLoneSurrogate(value) || UNSAFE_CSP_CHARS_RE.test(value)) {
    return null;
  }
  if (value.startsWith('/') && !value.startsWith('//')) {
    return value;
  }
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin !== 'null'
    ) {
      return value;
    }
  } catch {
    return null;
  }
  return null;
}

export interface PageMetaCspOptions {
  dev?: boolean;
  preview?: boolean;
}

export interface CspReportSamplingOptions {
  rate?: number;
  random?: () => number;
}

export interface ContentSecurityPolicyOptions {
  dev?: boolean;
  supabaseUrl?: string;
  report?: boolean;
  scriptHashes?: readonly string[];
  reportUri?: string;
  reportTo?: string;
  /**
   * The page is served from the cache (ISR or static), so its HTML has no nonce: scripts are
   * limited to this origin plus inline ones instead of a nonce and `'strict-dynamic'`
   * (DOS/Rate#1348, see csp-routes.ts), event-handler attributes stay blocked
   * (`script-src-attr 'none'`) and its reports carry their own tag and group. The other
   * directives are the same.
   */
  cached?: boolean;
}

export interface InlineScriptPolicyOptions {
  dev?: boolean;
  report?: boolean;
  reportUri?: string;
  reportTo?: string;
}

/**
 * Content Security Policy for the pages (DOS/Rate#1311). The proxy sends it as
 * `Content-Security-Policy-Report-Only` with a fresh nonce per request, and puts
 * the same header on the request so Next.js adds the nonce to its own scripts.
 * Enforce it (rename the header) only after a clean report window.
 *
 * - `script-src`: the nonce plus `'strict-dynamic'`, so a script the nonced
 *   Next.js runtime loads (chunks, `/_vercel/*` analytics if added) is allowed
 *   and no other inline or injected script is. JSON-LD blocks
 *   (`type="application/ld+json"`) are data, not scripts, and need nothing.
 * - Cached (ISR or static) pages are rendered once, without a nonce, so the nonce
 *   policy would flag every one of their scripts. They get the same policy with
 *   `script-src 'self' 'unsafe-inline'` (`cached: true`, routes in csp-routes.ts),
 *   which their HTML satisfies; ISR stays (DOS/Rate#1348).
 * - Styles stay `'unsafe-inline'`: React `style` attributes and Next.js inline
 *   styles have no nonce.
 * - Images come from any HTTPS shop CDN (as `images.remotePatterns`).
 * - `connect-src` adds the Supabase project for the browser auth client.
 */
export const CSP_HEADER = 'Content-Security-Policy-Report-Only';

/**
 * The enforced static policy, sent as a header by next.config.mjs on every
 * path the proxy does not serve. A page must not carry an enforcing
 * Content-Security-Policy header at all: Next.js copies the proxy's response
 * headers onto the request, Vercel does the same with next.config.mjs
 * headers, and Next.js reads the nonce from an enforcing request header
 * before the report-only one. This policy has no script-src, so the pages
 * lost their nonce (DOS/Rate#1345). Pages get PAGE_META_CSP in a <meta> tag
 * instead, and X-Frame-Options keeps them from being framed.
 */
export const STATIC_CSP =
  "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none';";

/**
 * The enforced policy of every page, in a <meta> tag (a header would hide the
 * nonce from Next.js, see STATIC_CSP). Besides STATIC_CSP without
 * frame-ancestors, which a <meta> policy ignores, it limits scripts to this
 * origin plus inline ones, never another host or `eval`, and workers to this
 * origin or `blob:` (Sentry Replay). `'unsafe-inline'` stays because ISR pages
 * are cached without a per-request nonce (DOS/Rate#1323); the strict nonce
 * policy stays report-only. Next.js does not read a nonce from a <meta> tag.
 *
 * - `dev`: React Refresh evaluates code.
 * - `preview`: the Vercel toolbar on preview deployments loads from vercel.live.
 */
export function buildPageMetaCsp(options: PageMetaCspOptions = {}): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const preview = safeOptions
    ? safeGetOwn(safeOptions, 'preview') === true
    : false;
  const dev = safeOptions ? safeGetOwn(safeOptions, 'dev') === true : false;
  const script = ["'self'", "'unsafe-inline'"];
  if (preview) script.push('https://vercel.live');
  if (dev) script.push("'unsafe-eval'");
  return [
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    `script-src ${script.join(' ')}`,
    "worker-src 'self' blob:",
  ].join('; ');
}

/** The page policy for this build: development and preview get their extras. */
export const PAGE_META_CSP = buildPageMetaCsp({
  dev: readOwnEnv('NODE_ENV') === 'development',
  preview: readOwnEnv('VERCEL_ENV') === 'preview',
});
const CSP_REPORT_PATH = '/api/csp-report';

/**
 * Reporting API endpoint names (`report-to`, `Reporting-Endpoints`). A browser that supports
 * them sends one batched POST of many violation reports instead of one POST per violation,
 * and ignores `report-uri` when `report-to` is present; browsers without them keep using
 * `report-uri` (DOS/Rate#2239).
 */
const CSP_REPORT_GROUP = 'csp';
const CSP_INLINE_REPORT_GROUP = 'csp-inline';
const CSP_CACHED_REPORT_GROUP = 'csp-cached';
export const REPORTING_ENDPOINTS_HEADER = 'Reporting-Endpoints';

/**
 * The share of page views that carry a report endpoint (`CSP_REPORT_SAMPLE_RATE`, 0 to 1).
 * One page view with the strict nonce policy reports every inline script it holds (60 to 80
 * POSTs, each a function call), so the policy is measured on a sample: the report-only
 * policy itself is unchanged on every page, only the endpoint is left off when a view is
 * not sampled (DOS/Rate#2239).
 */
export const DEFAULT_CSP_REPORT_SAMPLE_RATE = 0.1;

/** The sample rate of a raw env value: a number from 0 to 1, else the default. */
export function cspReportSampleRate(raw?: string | undefined): number {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CSP_SAMPLE_RATE_LENGTH
  ) {
    return DEFAULT_CSP_REPORT_SAMPLE_RATE;
  }
  if (hasControlOrLoneSurrogate(raw)) {
    return DEFAULT_CSP_REPORT_SAMPLE_RATE;
  }
  const trimmed = raw.trim();
  if (!CSP_SAMPLE_RATE_DECIMAL_RE.test(trimmed)) {
    return DEFAULT_CSP_REPORT_SAMPLE_RATE;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) &&
    !Object.is(value, -0) &&
    value >= 0 &&
    value <= 1
    ? value
    : DEFAULT_CSP_REPORT_SAMPLE_RATE;
}

/** True when this page view is in the sample (a rate of 0 never is, 1 always is). */
export function shouldSendCspReports(
  rateOrOptions: number | CspReportSamplingOptions,
  random: () => number = Math.random
): boolean {
  let rate: unknown = rateOrOptions;
  let randomFn: unknown = random;
  if (isPlainRecord(rateOrOptions)) {
    rate = safeGetOwn(rateOrOptions, 'rate');
    const ownRandom = safeGetOwn(rateOrOptions, 'random');
    if (ownRandom !== undefined) {
      randomFn = ownRandom;
    }
  }
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    return false;
  }
  if (typeof randomFn !== 'function') {
    return false;
  }
  if (rate >= 1) {
    return true;
  }
  let sample: unknown;
  try {
    sample = (randomFn as () => unknown)();
  } catch {
    return false;
  }
  return (
    typeof sample === 'number' &&
    Number.isFinite(sample) &&
    sample >= 0 &&
    sample < rate
  );
}

/**
 * The `Reporting-Endpoints` header value naming the report groups of the page's two
 * policies: the strict nonce policy (`csp`) or, for a cached page, its own policy
 * (`csp-cached`), and the measured inline-script policy (`csp-inline`).
 */
export function buildReportingEndpoints(
  options: { cached?: boolean } = {}
): string {
  const cached =
    isPlainRecord(options) && safeGetOwn(options, 'cached') === true;
  return [
    cached
      ? `${CSP_CACHED_REPORT_GROUP}="${CSP_REPORT_PATH}?policy=${CSP_CACHED_POLICY_TAG}"`
      : `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`,
    `${CSP_INLINE_REPORT_GROUP}="${CSP_REPORT_PATH}?policy=${CSP_INLINE_POLICY_TAG}"`,
  ].join(', ');
}

/**
 * The tag on reports of the measured policy below, as `?policy=` on its report-uri.
 * Reports with no tag are the strict nonce policy's (DOS/Rate#1323).
 */
export const CSP_INLINE_POLICY_TAG = 'inline';

/**
 * The tag on reports of a cached page's policy. Its `script-src` allows inline scripts, so
 * its reports are not the strict nonce policy's and must not be counted as such (#1323).
 */
export const CSP_CACHED_POLICY_TAG = 'cached';

/** A base64 nonce from 128 random bits. */
export function createCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** The origin of an http(s) URL, or null. */
function originOf(url: unknown): string | null {
  if (
    typeof url !== 'string' ||
    url.length === 0 ||
    url.length > MAX_CSP_ORIGIN_URL_LENGTH
  ) {
    return null;
  }
  if (hasControlOrLoneSurrogate(url) || UNSAFE_CSP_CHARS_RE.test(url)) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      parsed.origin === 'null'
    ) {
      return null;
    }
    if (
      hasControlOrLoneSurrogate(parsed.origin) ||
      UNSAFE_CSP_CHARS_RE.test(parsed.origin)
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildContentSecurityPolicy(
  nonce: string,
  options: ContentSecurityPolicyOptions = {}
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const dev = safeOptions ? safeGetOwn(safeOptions, 'dev') === true : false;
  const report = safeOptions
    ? safeGetOwn(safeOptions, 'report') !== false
    : true;
  const supabase = safeOptions
    ? originOf(safeGetOwn(safeOptions, 'supabaseUrl'))
    : null;
  const connect = ["'self'"];
  if (supabase) {
    connect.push(supabase, supabase.replace(/^http/, 'ws'));
  }
  if (dev) connect.push('ws:');

  const cached = safeOptions
    ? safeGetOwn(safeOptions, 'cached') === true
    : false;
  const safeNonce = sanitizeCspNonce(nonce);
  // On a per-request page the theme script in <head> runs before paint and is
  // allowed by its hash (DOS/Rate#1435). A cached page has no hash: `'unsafe-inline'`.
  const script = ["'self'"];
  if (cached) {
    // A cached page is rendered once, without a nonce: its inline Next.js flight scripts
    // can only be allowed as a class, and `'strict-dynamic'` would ignore `'unsafe-inline'`.
    script.push("'unsafe-inline'");
  } else {
    if (safeNonce) {
      script.push(`'nonce-${safeNonce}'`);
    }
    script.push(THEME_INIT_SCRIPT_HASH);
    const seenHashes = new Set<string>([THEME_INIT_SCRIPT_HASH]);
    if (safeOptions) {
      const rawHashes = safeGetOwn(safeOptions, 'scriptHashes');
      for (const entry of denseArrayElements(
        rawHashes,
        MAX_CSP_SCRIPT_HASHES
      )) {
        const safeHash = sanitizeCspScriptHash(entry);
        if (safeHash && !seenHashes.has(safeHash)) {
          seenHashes.add(safeHash);
          script.push(safeHash);
        }
      }
    }
    script.push("'strict-dynamic'");
  }
  // React Refresh evaluates code in development.
  if (dev) script.push("'unsafe-eval'");

  const reportUri =
    (safeOptions
      ? sanitizeCspReportUri(safeGetOwn(safeOptions, 'reportUri'))
      : null) ??
    (cached
      ? `${CSP_REPORT_PATH}?policy=${CSP_CACHED_POLICY_TAG}`
      : CSP_REPORT_PATH);
  const reportTo =
    (safeOptions
      ? sanitizeCspReportGroup(safeGetOwn(safeOptions, 'reportTo'))
      : null) ?? (cached ? CSP_CACHED_REPORT_GROUP : CSP_REPORT_GROUP);

  return [
    "default-src 'self'",
    `script-src ${script.join(' ')}`,
    // Inline scripts stay allowed on a cached page, event-handler attributes do not: an
    // injected `onerror=` still reports, as it does under the strict policy (where
    // script-src-attr falls back to the nonce list).
    ...(cached ? ["script-src-attr 'none'"] : []),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(!report ? [] : [`report-uri ${reportUri}`, `report-to ${reportTo}`]),
  ].join('; ');
}

/**
 * Option (c) of Docs/Proposals/2026-10-30-csp-enforce-options.md, measured before
 * anyone enforces it (DOS/Rate#1323): scripts from this origin or inline, never
 * another host or `eval`, and workers from this origin or `blob:`. Report-only;
 * whether to enforce it is JOY's decision.
 */
export function buildInlineScriptPolicy(
  options: InlineScriptPolicyOptions = {}
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const dev = safeOptions ? safeGetOwn(safeOptions, 'dev') === true : false;
  const report = safeOptions
    ? safeGetOwn(safeOptions, 'report') !== false
    : true;
  const reportUri =
    (safeOptions
      ? sanitizeCspReportUri(safeGetOwn(safeOptions, 'reportUri'))
      : null) ?? `${CSP_REPORT_PATH}?policy=${CSP_INLINE_POLICY_TAG}`;
  const reportTo =
    (safeOptions
      ? sanitizeCspReportGroup(safeGetOwn(safeOptions, 'reportTo'))
      : null) ?? CSP_INLINE_REPORT_GROUP;

  const script = ["'self'", "'unsafe-inline'"];
  // React Refresh evaluates code in development.
  if (dev) script.push("'unsafe-eval'");
  return [
    `script-src ${script.join(' ')}`,
    "worker-src 'self' blob:",
    ...(!report ? [] : [`report-uri ${reportUri}`, `report-to ${reportTo}`]),
  ].join('; ');
}

/**
 * The report-only header value: both policies in one header, comma-joined, the
 * strict nonce policy first. Next.js (`getScriptNonceFromHeader`) splits the
 * header on ';' and reads the first script-src, so that must be the one with the
 * nonce, or the pages lose it (DOS/Rate#1323).
 */
export function buildReportOnlyCsp(
  nonce: string,
  options: ContentSecurityPolicyOptions = {}
): string {
  const safeOptions = isPlainRecord(options) ? options : {};
  return `${buildContentSecurityPolicy(nonce, safeOptions)}, ${buildInlineScriptPolicy(safeOptions)}`;
}
