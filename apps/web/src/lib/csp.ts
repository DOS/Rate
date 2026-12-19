import {
  GA_CONNECT_ORIGINS,
  GA_SCRIPT_ORIGIN,
  sanitizeGaMeasurementId,
} from './analytics';
import { DOS_CHAIN_VERIFY_ORIGIN } from './product-origin-verify-client';
import { THEME_INIT_SCRIPT_HASH } from './theme';

const MAX_CSP_NONCE_LENGTH = 256;
const MAX_CSP_HASH_LENGTH = 160;
const MAX_CSP_SCRIPT_HASHES = 64;
const MAX_CSP_REPORT_URI_LENGTH = 512;
const MAX_CSP_REPORT_GROUP_LENGTH = 64;
const MAX_CSP_ORIGIN_URL_LENGTH = 2048;
const MAX_CSP_SAMPLE_RATE_LENGTH = 64;
const MAX_CSP_FLAG_LENGTH = 16;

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

export function readOwnEnv(key: string): string | undefined {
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
  gaMeasurementId?: string;
}

export interface CspReportSamplingOptions {
  rate?: number;
  random?: () => number;
}

export interface ContentSecurityPolicyOptions {
  dev?: boolean;
  /**
   * True only on Vercel preview deployments (`VERCEL_ENV=preview`) so the
   * preview toolbar (`https://vercel.live`) can load without weakening production.
   */
  preview?: boolean;
  supabaseUrl?: string;
  /** Optional Sentry client DSN; only its http(s) origin is added to `connect-src`. */
  sentryDsn?: string;
  /** Optional GA4 Measurement ID (`G-XXXXXXXXXX`); enables Google Analytics hosts when valid. */
  gaMeasurementId?: string;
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
  gaMeasurementId?: string;
  report?: boolean;
  reportUri?: string;
  reportTo?: string;
}

/**
 * Content Security Policy for the pages (DOS/Rate#1311, DOS/Rate#3793). The
 * proxy enforces `Content-Security-Policy` by default with a fresh nonce per
 * request on dynamic pages, and puts the same header on the request so Next.js
 * attaches the nonce to its own scripts. Set `RATE_CSP_REPORT_ONLY=1` for an
 * emergency rollback to `Content-Security-Policy-Report-Only`.
 *
 * - `script-src`: the nonce, the theme init script hash, and `'strict-dynamic'`
 *   on per-request pages, so Next.js runtime chunks and same-origin `/_vercel/*`
 *   scripts are allowed while injected inline or cross-origin scripts are blocked.
 *   JSON-LD blocks (`type="application/ld+json"`) are data, not scripts.
 * - Cached (ISR or static) pages are rendered once, without a nonce, so they
 *   receive `script-src 'self' 'unsafe-inline'` plus `script-src-attr 'none'`
 *   (`cached: true`, routes in csp-routes.ts), keeping ISR fast (DOS/Rate#1348).
 * - Styles stay `'unsafe-inline'`: React `style` attributes and Next.js inline
 *   styles have no nonce.
 * - Images come from any HTTPS shop CDN (as `images.remotePatterns`).
 * - `connect-src` adds the DOS Chain public read-only verification API origin
 *   (`https://doschain.com`), the Supabase project, and optional Sentry ingest
 *   origin.
 */
export const CSP_ENFORCE_HEADER = 'Content-Security-Policy';
export const CSP_REPORT_ONLY_HEADER = 'Content-Security-Policy-Report-Only';
export const CSP_HEADER = CSP_ENFORCE_HEADER;

/**
 * True only when `RATE_CSP_REPORT_ONLY` is explicitly enabled (`1` or `true`).
 * Fails closed to `false` (enforce mode) on any unset, malformed, or hostile value.
 */
export function isCspReportOnlyMode(raw?: unknown): boolean {
  const value = raw === undefined ? readOwnEnv('RATE_CSP_REPORT_ONLY') : raw;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_CSP_FLAG_LENGTH
  ) {
    return false;
  }
  if (hasControlOrLoneSurrogate(value)) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/** Resolves the active CSP header name: enforced by default, report-only on rollback flag. */
export function resolveCspHeader(
  raw?: unknown
): typeof CSP_ENFORCE_HEADER | typeof CSP_REPORT_ONLY_HEADER {
  return isCspReportOnlyMode(raw) ? CSP_REPORT_ONLY_HEADER : CSP_ENFORCE_HEADER;
}

/**
 * The enforced static policy, sent as a header by next.config.mjs on every
 * path the proxy does not serve. Non-proxied paths (`/api/*`, `/_next/*`,
 * static files) keep this static header while proxied pages receive the full
 * per-route policy from `proxy.ts` (avoiding a nonce-less `next.config.mjs`
 * header overwriting the proxy's per-request nonce, DOS/Rate#1345). Pages also
 * carry `PAGE_META_CSP` in a `<meta>` tag as defense-in-depth (and as a floor
 * during any `RATE_CSP_REPORT_ONLY=1` rollback).
 */
export const STATIC_CSP =
  "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none';";

/**
 * The enforced policy of every page, in a <meta> tag (a header would hide the
 * nonce from Next.js, see STATIC_CSP). Besides STATIC_CSP without
 * frame-ancestors, which a <meta> policy ignores, it limits scripts to this
 * origin plus inline ones, never another host or `eval`, and workers to this
 * origin or `blob:` (Sentry Replay). `'unsafe-inline'` stays because ISR pages
 * are cached without a per-request nonce (DOS/Rate#1323), while `proxy.ts`
 * enforces the full per-route header policy (strict nonce on dynamic pages,
 * `script-src-attr 'none'` on cached pages, DOS/Rate#3793). Next.js does not
 * read a nonce from a `<meta>` tag.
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
  const gaEnabled = Boolean(
    safeOptions &&
    sanitizeGaMeasurementId(safeGetOwn(safeOptions, 'gaMeasurementId'))
  );
  const script = ["'self'", "'unsafe-inline'"];
  if (gaEnabled) script.push(GA_SCRIPT_ORIGIN);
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

/** The page policy for this build: development, preview, and optional GA4 get their extras. */
export const PAGE_META_CSP = buildPageMetaCsp({
  dev: readOwnEnv('NODE_ENV') === 'development',
  preview: readOwnEnv('VERCEL_ENV') === 'preview',
  gaMeasurementId: readOwnEnv('NEXT_PUBLIC_GA_MEASUREMENT_ID'),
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
 * Sampling keeps report-endpoint traffic bounded while leaving the active CSP
 * directives identical on every page; only the report endpoint is omitted when
 * a view is not sampled (DOS/Rate#2239, DOS/Rate#3793).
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
 * The `Reporting-Endpoints` header value naming the report group(s) of the page's
 * CSP: the strict nonce policy (`csp`) or, for a cached page, its own policy
 * (`csp-cached`), plus the measured inline-script policy (`csp-inline`) only when
 * `includeInline` is explicitly true (report-only rollback mode).
 */
export function buildReportingEndpoints(
  options: { cached?: boolean; includeInline?: boolean } = {}
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const cached = safeOptions
    ? safeGetOwn(safeOptions, 'cached') === true
    : false;
  const includeInline = safeOptions
    ? safeGetOwn(safeOptions, 'includeInline') === true
    : false;
  const endpoints = [
    cached
      ? `${CSP_CACHED_REPORT_GROUP}="${CSP_REPORT_PATH}?policy=${CSP_CACHED_POLICY_TAG}"`
      : `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`,
  ];
  if (includeInline) {
    endpoints.push(
      `${CSP_INLINE_REPORT_GROUP}="${CSP_REPORT_PATH}?policy=${CSP_INLINE_POLICY_TAG}"`
    );
  }
  return endpoints.join(', ');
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

/**
 * The origin of an http(s) URL, or null. Set `allowUsername: true` for Sentry
 * DSNs so the public-key username is stripped via `parsed.origin`.
 */
function originOf(
  url: unknown,
  { allowUsername = false }: { allowUsername?: boolean } = {}
): string | null {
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
      (!allowUsername && parsed.username) ||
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
  const preview = safeOptions
    ? safeGetOwn(safeOptions, 'preview') === true
    : false;
  const cached = safeOptions
    ? safeGetOwn(safeOptions, 'cached') === true
    : false;
  // Vercel Toolbar loads from `vercel.live` on cached preview pages. Dynamic
  // preview pages keep strict nonce + `'strict-dynamic'` parity with production
  // (where host allowlists in `script-src` are ignored by `'strict-dynamic'`).
  const allowVercelToolbar = preview && cached;
  const report = safeOptions
    ? safeGetOwn(safeOptions, 'report') !== false
    : true;
  const supabase = safeOptions
    ? originOf(safeGetOwn(safeOptions, 'supabaseUrl'))
    : null;
  const sentry = safeOptions
    ? originOf(safeGetOwn(safeOptions, 'sentryDsn'), { allowUsername: true })
    : null;
  const gaEnabled = Boolean(
    safeOptions &&
    sanitizeGaMeasurementId(safeGetOwn(safeOptions, 'gaMeasurementId'))
  );
  const connect = ["'self'", DOS_CHAIN_VERIFY_ORIGIN];
  const pushUniqueConnect = (entry: string) => {
    if (!connect.includes(entry)) connect.push(entry);
  };
  if (supabase) {
    pushUniqueConnect(supabase);
    pushUniqueConnect(supabase.replace(/^http/, 'ws'));
  }
  if (sentry) {
    pushUniqueConnect(sentry);
  }
  if (gaEnabled) {
    for (const origin of GA_CONNECT_ORIGINS) {
      pushUniqueConnect(origin);
    }
  }
  if (allowVercelToolbar) {
    pushUniqueConnect('https://vercel.live');
    pushUniqueConnect('wss://ws-us3.pusher.com');
  }
  if (dev) pushUniqueConnect('ws:');

  const safeNonce = sanitizeCspNonce(nonce);
  // On a per-request page the theme script in <head> runs before paint and is
  // allowed by its hash (DOS/Rate#1435). A cached page has no hash: `'unsafe-inline'`.
  const script = ["'self'"];
  if (cached) {
    // A cached page is rendered once, without a nonce: its inline Next.js flight scripts
    // can only be allowed as a class, and `'strict-dynamic'` would ignore `'unsafe-inline'`.
    script.push("'unsafe-inline'");
    if (gaEnabled) script.push(GA_SCRIPT_ORIGIN);
    if (allowVercelToolbar) script.push('https://vercel.live');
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

  const style = ["'self'", "'unsafe-inline'"];
  const font = ["'self'", 'data:'];
  const frame = ["'self'"];
  if (allowVercelToolbar) {
    style.push('https://vercel.live');
    font.push('https://vercel.live', 'https://assets.vercel.com');
    frame.push('https://vercel.live');
  }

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
    // injected `onerror=` still blocks and reports, as it does under the strict policy (where
    // script-src-attr falls back to the nonce list).
    ...(cached ? ["script-src-attr 'none'"] : []),
    `style-src ${style.join(' ')}`,
    "img-src 'self' data: blob: https:",
    `font-src ${font.join(' ')}`,
    `connect-src ${connect.join(' ')}`,
    `frame-src ${frame.join(' ')}`,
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
  const gaEnabled = Boolean(
    safeOptions &&
    sanitizeGaMeasurementId(safeGetOwn(safeOptions, 'gaMeasurementId'))
  );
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
  if (gaEnabled) script.push(GA_SCRIPT_ORIGIN);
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
