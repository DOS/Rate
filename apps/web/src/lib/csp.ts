import { THEME_INIT_SCRIPT_HASH } from './theme';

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
export function buildPageMetaCsp(
  options: { dev?: boolean; preview?: boolean } = {}
): string {
  const script = ["'self'", "'unsafe-inline'"];
  if (options.preview) script.push('https://vercel.live');
  if (options.dev) script.push("'unsafe-eval'");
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
  dev: process.env.NODE_ENV === 'development',
  preview: process.env.VERCEL_ENV === 'preview',
});
export const CSP_REPORT_PATH = '/api/csp-report';

/**
 * Reporting API endpoint names (`report-to`, `Reporting-Endpoints`). A browser that supports
 * them sends one batched POST of many violation reports instead of one POST per violation,
 * and ignores `report-uri` when `report-to` is present; browsers without them keep using
 * `report-uri` (DOS/Rate#2239).
 */
export const CSP_REPORT_GROUP = 'csp';
export const CSP_INLINE_REPORT_GROUP = 'csp-inline';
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
export function cspReportSampleRate(raw: string | undefined): number {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return DEFAULT_CSP_REPORT_SAMPLE_RATE;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : DEFAULT_CSP_REPORT_SAMPLE_RATE;
}

/** True when this page view is in the sample (a rate of 0 never is, 1 always is). */
export function shouldSendCspReports(
  rate: number,
  random: () => number = Math.random
): boolean {
  if (!(rate > 0)) return false;
  return rate >= 1 || random() < rate;
}

/** The `Reporting-Endpoints` header value naming both report groups. */
export function buildReportingEndpoints(): string {
  return [
    `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`,
    `${CSP_INLINE_REPORT_GROUP}="${CSP_REPORT_PATH}?policy=${CSP_INLINE_POLICY_TAG}"`,
  ].join(', ');
}

/**
 * The tag on reports of the measured policy below, as `?policy=` on its report-uri.
 * Reports with no tag are the strict nonce policy's (DOS/Rate#1323).
 */
export const CSP_INLINE_POLICY_TAG = 'inline';

/** A base64 nonce from 128 random bits. */
export function createCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** The origin of an http(s) URL, or null. */
function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { origin, protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? origin : null;
  } catch {
    return null;
  }
}

export function buildContentSecurityPolicy(
  nonce: string,
  options: { dev?: boolean; supabaseUrl?: string; report?: boolean } = {}
): string {
  const supabase = originOf(options.supabaseUrl);
  const connect = ["'self'"];
  if (supabase) {
    connect.push(supabase, supabase.replace(/^http/, 'ws'));
  }
  if (options.dev) connect.push('ws:');
  // The theme script in <head> runs before paint on cached pages too, which
  // carry no nonce, so it is allowed by its hash (DOS/Rate#1435).
  const script = [
    "'self'",
    `'nonce-${nonce}'`,
    THEME_INIT_SCRIPT_HASH,
    "'strict-dynamic'",
  ];
  // React Refresh evaluates code in development.
  if (options.dev) script.push("'unsafe-eval'");
  return [
    "default-src 'self'",
    `script-src ${script.join(' ')}`,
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
    ...(options.report === false
      ? []
      : [`report-uri ${CSP_REPORT_PATH}`, `report-to ${CSP_REPORT_GROUP}`]),
  ].join('; ');
}

/**
 * Option (c) of Docs/Proposals/2026-10-30-csp-enforce-options.md, measured before
 * anyone enforces it (DOS/Rate#1323): scripts from this origin or inline, never
 * another host or `eval`, and workers from this origin or `blob:`. Report-only;
 * whether to enforce it is JOY's decision.
 */
export function buildInlineScriptPolicy(
  options: { dev?: boolean; report?: boolean } = {}
): string {
  const script = ["'self'", "'unsafe-inline'"];
  // React Refresh evaluates code in development.
  if (options.dev) script.push("'unsafe-eval'");
  return [
    `script-src ${script.join(' ')}`,
    "worker-src 'self' blob:",
    ...(options.report === false
      ? []
      : [
          `report-uri ${CSP_REPORT_PATH}?policy=${CSP_INLINE_POLICY_TAG}`,
          `report-to ${CSP_INLINE_REPORT_GROUP}`,
        ]),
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
  options: { dev?: boolean; supabaseUrl?: string; report?: boolean } = {}
): string {
  return `${buildContentSecurityPolicy(nonce, options)}, ${buildInlineScriptPolicy(options)}`;
}
