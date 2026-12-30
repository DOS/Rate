import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { isRatingCriterionKey } from '@repo/shared-data/rules';

import {
  CSP_ENFORCE_HEADER,
  CSP_REPORT_ONLY_HEADER,
  REPORTING_ENDPOINTS_HEADER,
  buildContentSecurityPolicy,
  buildReportOnlyCsp,
  buildReportingEndpoints,
  createCspNonce,
  cspReportSampleRate,
  isCspReportOnlyMode,
  readOwnEnv,
  shouldSendCspReports,
} from './lib/csp';
import { isCachedPagePath } from './lib/csp-routes';
import { isDevelopment } from './lib/general-helpers';
import { isUnsafeCatalogSlugKey } from './lib/item-canonical-href';
import { cleanVariantKey } from './lib/variant-key';
import {
  CANONICAL_RATE_ORIGIN,
  MARKDOWN_COOKIE_LOCALE_HEADER,
  MARKDOWN_NEGOTIATED_HEADER,
  createMarkdownNegotiationProof,
  isKnownHtmlOnlyPagePath,
  isValidRequestCategorySlug,
  normalizeMarkdownPath,
  prefersMarkdownAccept,
  renderNotFoundMarkdown,
  resolvePreferredMarkdownLocale,
} from './lib/markdown-view';
import { isCanonicalCategorySlug } from './lib/rate-domain-core';
import { routing } from './lib/navigation';
import {
  createCookieSupabase,
  hasSupabaseAuthCookie,
} from './lib/supabase/cookies';
import { isPlainRecord } from './lib/client-guards';

const intlMiddleware = createMiddleware(routing);

const MAX_PROXY_PATHNAME_LENGTH = 2048;
const MAX_HOST_HEADER_LENGTH = 255;
const MAX_FORWARDED_PROTO_LENGTH = 256;
const SUBDOMAIN_NOINDEX_HEADER = 'noindex, nofollow';
const MCP_SUBDOMAIN_HOST = 'mcp.rate.vn';
const API_SUBDOMAIN_HOST = 'api.rate.vn';
const KNOWN_RATE_HOSTS: ReadonlySet<string> = new Set([
  'rate.vn',
  'www.rate.vn',
  API_SUBDOMAIN_HOST,
  MCP_SUBDOMAIN_HOST,
]);
const MCP_SUBDOMAIN_WELL_KNOWN_PATHS: ReadonlySet<string> = new Set([
  '/.well-known/mcp.json',
  '/.well-known/mcp/server-card.json',
  '/.well-known/agent-card.json',
  '/.well-known/ai-plugin.json',
  '/.well-known/api-catalog',
  '/.well-known/openai-apps-challenge',
  '/.well-known/security.txt',
]);
const MCP_SUBDOMAIN_ROBOTS_ALLOW_PATHS: readonly string[] = [
  '/.well-known/mcp.json$',
  '/.well-known/mcp/server-card.json$',
  '/.well-known/agent-card.json$',
  '/.well-known/ai-plugin.json$',
  '/.well-known/api-catalog$',
  '/.well-known/security.txt$',
  '/llms.txt$',
  '/llms-full.txt$',
];
const MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER =
  '</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';
const API_SUBDOMAIN_DISCOVERY_LINK_HEADER =
  '</.well-known/api-catalog>; rel="api-catalog", </v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", <https://rate.vn/llms.txt>; rel="alternate"; type="text/plain", <https://rate.vn/llms-full.txt>; rel="alternate"; type="text/plain"';
const API_SUBDOMAIN_CORS_EXPOSE_HEADERS = 'Content-Signal, Link';
const API_SUBDOMAIN_WELL_KNOWN_PATHS: ReadonlySet<string> = new Set([
  '/.well-known/mcp.json',
  '/.well-known/mcp/server-card.json',
  '/.well-known/agent-card.json',
  '/.well-known/ai-plugin.json',
  '/.well-known/api-catalog',
  '/.well-known/security.txt',
]);
const API_SUBDOMAIN_ROBOTS_ALLOW_PATHS: readonly string[] = [
  '/v1/openapi.json$',
  '/v1/openapi$',
  '/api/v1/rate/openapi.json$',
  '/health$',
  '/api/health$',
  '/v1/ai-digest$',
  '/v1/ai-digest?',
  '/v1/buy-or-wait?',
  '/v1/products$',
  '/v1/products/',
  '/v1/products?',
  '/v1/deals$',
  '/v1/deals?',
  '/v1/leaderboard$',
  '/v1/leaderboard?',
  '/v1/stats$',
  '/v1/stats?',
  '/v1/merchants$',
  '/v1/merchants/',
  '/v1/merchants?',
  '/v1/businesses$',
  '/v1/businesses/',
  '/v1/businesses?',
  '/v1/markdown?',
  '/v1/compare?',
  '/v1/versus?',
  '/v1/lookup?',
  '/v1/inspect?',
  '/v1/origin-lookup$',
  '/v1/origin-lookup?',
  '/v1/origin-evidence/',
  '/v1/chains/',
  '/v1/item-size/',
  '/v1/reviews?',
  '/v1/requests$',
  '/v1/requests?',
  '/v1/combo-cart$',
  '/v1/combo-cart?',
  '/v1/og?',
  '/.well-known/mcp.json$',
  '/.well-known/mcp/server-card.json$',
  '/.well-known/agent-card.json$',
  '/.well-known/ai-plugin.json$',
  '/.well-known/api-catalog$',
  '/.well-known/security.txt$',
];
// Re-disallow nested authenticated/write routes exposed under Allow prefixes.
const API_SUBDOMAIN_ROBOTS_DISALLOW_PATHS: readonly string[] = [
  '/v1/products/*/social-link',
  '/v1/merchants/*/bait-report',
];
const EXACT_RATE_API_SUBPATHS: ReadonlySet<string> = new Set([
  'admin/businesses',
  'admin/place-claims',
  'admin/place-photos',
  'admin/reviews',
  'ai-digest',
  'assistant/interrupt',
  'assistant/messages',
  'assistant/sessions',
  'business',
  'business/listings',
  'businesses',
  'buy-or-wait',
  'combo-cart',
  'compare',
  'deals',
  'email/preferences',
  'email/unsubscribe',
  'extension/ingest',
  'extension/lookup',
  'extension/observation',
  'extension/submitter',
  'inspect',
  'leaderboard',
  'lookup',
  'markdown',
  'merchants',
  'merchants/directory',
  'og',
  'onboarding/welcome',
  'openapi',
  'openapi.json',
  'origin-lookup',
  'products',
  'requests',
  'requests/my-watches',
  'revalidate',
  'reviews',
  'reviews/my-ids',
  'reviews/my-values',
  'rewards/summary',
  'stats',
  'telemetry/item-view',
  'versus',
  'watchlist',
  'watchlist/intent-check',
  'watchlist/intent-match',
  'watchlist/intent-parse',
  'watchlist/unsubscribe',
]);
const DYNAMIC_RATE_API_PATTERNS: readonly RegExp[] = [
  /^business\/reviews\/[^/]+\/reply$/,
  /^businesses\/[^/]+$/,
  /^chains\/[^/]+\/branches$/,
  /^item-size\/[^/]+$/,
  /^merchants\/[^/]+$/,
  /^merchants\/[^/]+\/bait-report$/,
  /^origin-evidence\/[^/]+$/,
  /^places\/[^/]+\/claim$/,
  /^places\/[^/]+\/google-photos$/,
  /^places\/[^/]+\/photos$/,
  /^places\/[^/]+\/photos\/[^/]+$/,
  /^places\/[^/]+\/photos\/[^/]+\/report$/,
  /^products\/[^/]+$/,
  /^products\/[^/]+\/social-link$/,
  /^requests\/[^/]+\/watch$/,
  /^reviewers\/[^/]+\/claim$/,
  /^reviews\/[^/]+$/,
];
const MAX_PATH_DECODE_PASSES = 3;
const API_INDEX_PAYLOAD = {
  name: 'Rate API',
  docs: 'https://rate.vn/developers',
  openapi: 'https://api.rate.vn/v1/openapi.json',
  mcp: 'https://mcp.rate.vn',
} as const;

const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?$/;
const HOSTNAME_HOST_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*(?::(\d{1,5}))?$/;
const VALID_PORT_RE = /^[1-9]\d{0,4}$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEALS_MARKDOWN_PLATFORM_SLUGS: ReadonlySet<string> = new Set([
  'shopee',
  'lazada',
  'tiki',
  'tiktok',
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
]);
const LEADERBOARD_BASE_CRITERIA: ReadonlySet<string> = new Set([
  'combined',
  'user',
  'expert',
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
]);
const REQUESTS_MARKDOWN_SORTS: ReadonlySet<string> = new Set([
  'hot',
  'bounty',
  'newest',
  'answered',
]);

function normalizeValidatedParam(
  raw: string | null,
  predicate: (normalized: string) => boolean
): string | null {
  if (
    raw === null ||
    raw.length === 0 ||
    raw.length > 64 ||
    hasControlOrLoneSurrogate(raw)
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    isProtoPollutionKey(normalized) ||
    !predicate(normalized)
  ) {
    return null;
  }
  return normalized;
}

/**
 * Extracts validated resource-selecting query parameters for a normalized
 * Markdown-negotiable path so direct Markdown rewrites and HTML
 * `rel="alternate"; type="text/markdown"` Link headers stay aligned.
 */
function extractMarkdownResourceParams(
  cleanPath: string,
  searchParams: URLSearchParams
): URLSearchParams {
  const params = new URLSearchParams();
  if (cleanPath === '/leaderboard') {
    const cat = normalizeValidatedParam(
      searchParams.get('cat'),
      isCanonicalCategorySlug
    );
    if (cat) params.set('cat', cat);
    const criterion = normalizeValidatedParam(
      searchParams.get('criterion'),
      (value) =>
        LEADERBOARD_BASE_CRITERIA.has(value) || isRatingCriterionKey(value)
    );
    if (criterion) params.set('criterion', criterion);
    return params;
  }
  if (cleanPath === '/deals') {
    const cat = normalizeValidatedParam(
      searchParams.get('cat'),
      isCanonicalCategorySlug
    );
    if (cat) params.set('cat', cat);
    const platform = normalizeValidatedParam(
      searchParams.get('platform'),
      (value) => DEALS_MARKDOWN_PLATFORM_SLUGS.has(value)
    );
    if (platform) params.set('platform', platform);
    return params;
  }
  if (cleanPath === '/chains') {
    const sector = normalizeValidatedParam(searchParams.get('sector'), (v) =>
      /^[a-z0-9][a-z0-9-]{0,63}$/.test(v)
    );
    if (sector) params.set('sector', sector);
    return params;
  }
  if (cleanPath === '/requests') {
    const sort = normalizeValidatedParam(searchParams.get('sort'), (value) =>
      REQUESTS_MARKDOWN_SORTS.has(value)
    );
    if (sort) params.set('sort', sort);
    const category = normalizeValidatedParam(
      searchParams.get('category'),
      isValidRequestCategorySlug
    );
    if (category) params.set('category', category);
    return params;
  }
  const negotiableSegments = cleanPath.slice(1).split('/');
  if (
    negotiableSegments.length === 2 &&
    negotiableSegments[0] !== 'businesses' &&
    negotiableSegments[0] !== 'compare' &&
    negotiableSegments[0] !== 'merchants' &&
    negotiableSegments[0] !== 'reviewers'
  ) {
    const cleanV = cleanVariantKey(searchParams.get('v'));
    if (cleanV && !isUnsafeCatalogSlugKey(cleanV)) {
      params.set('v', cleanV);
    }
  }
  return params;
}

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

function isProtoPollutionKey(value: string): boolean {
  return PROTO_POLLUTION_KEYS.has(value.toLowerCase());
}

function isValidPort(portStr: string | undefined): boolean {
  if (portStr === undefined) return true;
  if (typeof portStr !== 'string' || !VALID_PORT_RE.test(portStr)) {
    return false;
  }
  const port = Number(portStr);
  return (
    Number.isInteger(port) && !Object.is(port, -0) && port >= 1 && port <= 65535
  );
}

/** Strict local-host matcher (localhost, 127.0.0.1, [::1] with optional numeric port). */
export function isLocalHostHeader(host: unknown): boolean {
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > MAX_HOST_HEADER_LENGTH
  ) {
    return false;
  }
  if (hasControlOrLoneSurrogate(host) || isProtoPollutionKey(host)) {
    return false;
  }
  const match = LOCAL_HOST_RE.exec(host);
  if (!match) return false;
  return isValidPort(match[1]);
}

/** Strict parser for the first comma-separated token of x-forwarded-proto. */
export function isHttpsForwardedProto(header: string | null): boolean {
  if (
    typeof header !== 'string' ||
    header.length === 0 ||
    header.length > MAX_FORWARDED_PROTO_LENGTH
  ) {
    return false;
  }
  if (hasControlOrLoneSurrogate(header)) {
    return false;
  }
  const tokens = header.split(',');
  for (const rawToken of tokens) {
    if (isProtoPollutionKey(rawToken.trim())) {
      return false;
    }
  }
  const firstToken = tokens[0]!.trim().toLowerCase();
  return firstToken === 'https';
}

/** Validates an HTTP Host header value before using it in redirect URLs. */
export function sanitizeHostHeader(host: unknown): string | null {
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > MAX_HOST_HEADER_LENGTH
  ) {
    return null;
  }
  if (
    hasControlOrLoneSurrogate(host) ||
    /[\p{Cc}\s@/\\?#,'"`]/u.test(host) ||
    isProtoPollutionKey(host)
  ) {
    return null;
  }
  const ipv6Match = IPV6_HOST_RE.exec(host);
  const hostnameMatch = ipv6Match ? null : HOSTNAME_HOST_RE.exec(host);
  const match = ipv6Match ?? hostnameMatch;
  if (!match || !isValidPort(match[1])) {
    return null;
  }
  try {
    const parsed = new URL(`https://${host}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.hostname.length === 0 ||
      isProtoPollutionKey(parsed.hostname)
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return host;
}

/** Validates the first comma-separated entry of x-forwarded-host. */
export function sanitizeForwardedHostHeader(header: unknown): string | null {
  if (
    typeof header !== 'string' ||
    header.length === 0 ||
    header.length > MAX_HOST_HEADER_LENGTH
  ) {
    return null;
  }
  if (hasControlOrLoneSurrogate(header)) {
    return null;
  }
  const tokens = header.split(',');
  for (const rawToken of tokens) {
    if (isProtoPollutionKey(rawToken.trim())) {
      return null;
    }
  }
  return sanitizeHostHeader(tokens[0]!.trim());
}

/** Extracts a validated lowercase hostname (port stripped) from a host header. */
export function extractNormalizedHostname(host: unknown): string | null {
  const sanitized = sanitizeHostHeader(host);
  if (!sanitized) return null;
  try {
    const parsed = new URL(`https://${sanitized}`);
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname.length === 0 ||
      hasControlOrLoneSurrogate(hostname) ||
      isProtoPollutionKey(hostname)
    ) {
      return null;
    }
    return hostname;
  } catch {
    return null;
  }
}

function resolveRequestHostInfo(req: NextRequest): {
  redirectHost: string | null;
  hostname: string | null;
} {
  const sanitizedForwardedHost = sanitizeForwardedHostHeader(
    req.headers.get('x-forwarded-host')
  );
  const sanitizedHeaderHost = sanitizeHostHeader(req.headers.get('host'));
  const sanitizedNextUrlHost = sanitizeHostHeader(req.nextUrl.host);

  const forwardedHostname = sanitizedForwardedHost
    ? extractNormalizedHostname(sanitizedForwardedHost)
    : null;
  const trustedForwardedHost =
    sanitizedForwardedHost &&
    forwardedHostname &&
    KNOWN_RATE_HOSTS.has(forwardedHostname)
      ? sanitizedForwardedHost
      : null;
  const effectiveHost =
    trustedForwardedHost ?? sanitizedHeaderHost ?? sanitizedNextUrlHost;
  const hostname = effectiveHost
    ? extractNormalizedHostname(effectiveHost)
    : null;

  return { redirectHost: effectiveHost, hostname };
}

function isSafeSubdomainPathname(pathname: string): boolean {
  if (
    typeof pathname !== 'string' ||
    pathname.length === 0 ||
    pathname.length > MAX_PROXY_PATHNAME_LENGTH ||
    !pathname.startsWith('/') ||
    pathname.includes('//') ||
    pathname.includes('\\') ||
    pathname.includes('?') ||
    pathname.includes('#') ||
    hasControlOrLoneSurrogate(pathname)
  ) {
    return false;
  }
  const segments = pathname.split('/');
  for (const segment of segments) {
    if (segment.length === 0) continue;
    if (segment === '.' || segment === '..' || isProtoPollutionKey(segment)) {
      return false;
    }
    let current = segment;
    for (let pass = 0; pass < MAX_PATH_DECODE_PASSES; pass += 1) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        return false;
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('?') ||
        decoded.includes('#') ||
        hasControlOrLoneSurrogate(decoded) ||
        isProtoPollutionKey(decoded)
      ) {
        return false;
      }
      if (decoded === current) {
        break;
      }
      current = decoded;
      if (pass === MAX_PATH_DECODE_PASSES - 1) {
        try {
          if (decodeURIComponent(current) !== current) {
            return false;
          }
        } catch {
          return false;
        }
      }
    }
  }
  return true;
}

function isKnownRateApiSubpath(subpath: string): boolean {
  if (EXACT_RATE_API_SUBPATHS.has(subpath)) {
    return true;
  }
  return DYNAMIC_RATE_API_PATTERNS.some((pattern) => pattern.test(subpath));
}

/** Matches /mcp and /mcp/ alias paths on the main domain. */
export function isMcpAliasPath(pathname: string): boolean {
  if (!isSafeSubdomainPathname(pathname)) {
    return false;
  }
  return /^\/mcp\/?$/i.test(pathname);
}

/**
 * Distinguishes MCP Streamable HTTP protocol requests on `/mcp` from browser,
 * search-crawler, or Markdown documentation visits so `GET /mcp` can serve the
 * dedicated Rate MCP Server page while `POST`/`OPTIONS`/`DELETE` and explicit
 * JSON/SSE `GET` probes continue rewriting to `/api/mcp`.
 */
export function isMcpProtocolRequest(
  req: Pick<NextRequest, 'method' | 'headers'>
): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return true;
  }
  const accept = req.headers.get('accept')?.toLowerCase() ?? '';
  if (!accept) return false;
  if (accept.includes('text/html') || accept.includes('text/markdown')) {
    return false;
  }
  return (
    accept.includes('text/event-stream') || accept.includes('application/json')
  );
}

const PUBLIC_CONTENT_SIGNAL_HEADER = 'ai-train=yes, search=yes, ai-input=yes';
const PUBLIC_MARKDOWN_CORS_EXPOSE_HEADERS =
  'Content-Signal, X-Markdown-Tokens, Link';

const NON_PUBLIC_HTML_PREFIXES: readonly string[] = [
  '/admin',
  '/api',
  '/email',
  '/auth',
  '/_next',
  '/_vercel',
  '/login',
  '/register',
  '/forgot-password',
  '/two-factor-auth',
  '/account',
  '/watchlist',
  '/business',
];

/**
 * Returns true when a page pathname represents a public indexable HTML surface
 * eligible for the `Content-Signal` header (excluding private, auth, email,
 * owner portal, and internal routes; never blocks `/businesses`).
 */
export function isPublicIndexableHtmlPath(pathname: string): boolean {
  if (
    typeof pathname !== 'string' ||
    pathname.length === 0 ||
    pathname.length > MAX_PROXY_PATHNAME_LENGTH ||
    !pathname.startsWith('/') ||
    hasControlOrLoneSurrogate(pathname)
  ) {
    return false;
  }
  const stripped = pathname.replace(/^\/(?:vi|en|cs)(?=\/|$)/i, '') || '/';
  const normalized =
    stripped.length > 1 ? stripped.replace(/\/+$/, '').toLowerCase() : '/';
  for (const segment of normalized.split('/')) {
    if (segment && isProtoPollutionKey(segment)) {
      return false;
    }
  }
  for (const prefix of NON_PUBLIC_HTML_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return false;
    }
  }
  return true;
}

function renderMcpGuideMarkdown(): string {
  return [
    '# Rate MCP Server',
    '',
    `Canonical Page: ${CANONICAL_RATE_ORIGIN}/mcp`,
    `Canonical MCP Endpoint: https://${MCP_SUBDOMAIN_HOST}`,
    `Compatibility Aliases: ${CANONICAL_RATE_ORIGIN}/api/mcp, POST ${CANONICAL_RATE_ORIGIN}/mcp`,
    'Transport: Streamable HTTP (JSON-RPC 2.0, read-only, authentication not required)',
    '',
    'Rate provides a public, read-only Model Context Protocol (MCP) server for verified product prices across 22 Vietnamese marketplaces and retailers, 5-star AI-audited reviews, listing URL audits, merchant trust scores, and cross-store combo cart optimization.',
    '',
    '## Quickstart Config (.mcp.json / Cursor / Claude Code)',
    '',
    '```json',
    '{',
    '  "mcpServers": {',
    '    "rate-vn": {',
    '      "type": "streamable-http",',
    '      "url": "https://mcp.rate.vn"',
    '    }',
    '  }',
    '}',
    '```',
    '',
    '## Discovery & API Links',
    '',
    `- MCP Server Card (SEP-1649): ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`,
    `- Legacy MCP Descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- Rate API & Developers Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
    `- OpenAPI 3.1.0 Specification: https://${API_SUBDOMAIN_HOST}/v1/openapi.json`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    '- GitHub Repository: https://github.com/DOS/Rate',
    '',
  ].join('\n');
}

function enrichNotFoundMarkdownBody(baseBody: string): string {
  const extraLines: string[] = [];
  if (!baseBody.includes(`${CANONICAL_RATE_ORIGIN}/mcp`)) {
    extraLines.push(`- Rate MCP Server Guide: ${CANONICAL_RATE_ORIGIN}/mcp`);
  }
  if (
    !baseBody.includes(
      `${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`
    )
  ) {
    extraLines.push(
      `- MCP Server Card (SEP-1649): ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`
    );
  }
  if (!baseBody.includes(`https://${API_SUBDOMAIN_HOST}/v1/lookup`)) {
    extraLines.push(
      `- Search & Catalog Lookup Hint: https://${API_SUBDOMAIN_HOST}/v1/lookup?q=<product-or-brand>`
    );
  }
  if (extraLines.length === 0) {
    return baseBody;
  }
  const trimmed = baseBody.endsWith('\n') ? baseBody.slice(0, -1) : baseBody;
  return `${trimmed}\n${extraLines.join('\n')}\n`;
}

function isDedicatedSubdomainHost(hostname: string | null): boolean {
  return hostname === MCP_SUBDOMAIN_HOST || hostname === API_SUBDOMAIN_HOST;
}

function stripClientCspHeaders(req: NextRequest): void {
  req.headers.delete('content-security-policy');
  req.headers.delete('content-security-policy-report-only');
}

function buildInternalRewriteUrl(req: NextRequest, pathname: string): URL {
  const rewriteUrl = new URL(pathname, req.nextUrl.origin);
  rewriteUrl.search = req.nextUrl.search;
  return rewriteUrl;
}

function buildSubdomainJsonResponse(
  method: string,
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>
): NextResponse {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Robots-Tag': SUBDOMAIN_NOINDEX_HEADER,
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  if (method === 'HEAD') {
    return new NextResponse(null, { status, headers });
  }
  return NextResponse.json(body, { status, headers });
}

function buildSubdomainRobotsTxtResponse(
  method: string,
  hostLabel: string,
  allowPaths: readonly string[],
  discoveryLinkHeader: string,
  disallowPaths: readonly string[] = []
): NextResponse {
  if (method === 'OPTIONS') {
    const response = new NextResponse(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
        Allow: 'GET, HEAD, OPTIONS',
        'Cache-Control': 'public, max-age=3600',
        'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
        'X-Robots-Tag': SUBDOMAIN_NOINDEX_HEADER,
        'X-Content-Type-Options': 'nosniff',
      },
    });
    appendLinkHeader(response, discoveryLinkHeader);
    return response;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    const response = buildSubdomainJsonResponse(
      method,
      {
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: `Use GET https://${hostLabel}/robots.txt for crawler directives.`,
        },
      },
      405,
      {
        'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
        Allow: 'GET, HEAD, OPTIONS',
        'Cache-Control': 'no-store',
        'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
      }
    );
    appendLinkHeader(response, discoveryLinkHeader);
    return response;
  }
  const lines = [
    'User-agent: *',
    ...allowPaths.map((allowPath) => `Allow: ${allowPath}`),
    ...disallowPaths.map((disallowPath) => `Disallow: ${disallowPath}`),
    'Disallow: /',
    '',
  ];
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
    'Cache-Control': 'public, max-age=3600',
    'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Robots-Tag': SUBDOMAIN_NOINDEX_HEADER,
    'X-Content-Type-Options': 'nosniff',
  };
  const response = new NextResponse(
    method === 'HEAD' ? null : lines.join('\n'),
    {
      status: 200,
      headers,
    }
  );
  appendLinkHeader(response, discoveryLinkHeader);
  return response;
}

const ACCEPT_Q_VALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;

function splitUnquoted(input: string, delimiter: ',' | ';'): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '\\') {
        if (i + 1 >= input.length) return null;
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes) return null;
  parts.push(input.slice(start));
  return parts;
}

function parseAcceptQValue(params: readonly string[]): number | null {
  let q = 1;
  for (const rawParam of params) {
    const trimmed = rawParam.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    if (key !== 'q') continue;
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    if (!ACCEPT_Q_VALUE_RE.test(rawValue)) {
      return null;
    }
    q = Number(rawValue);
  }
  return q;
}

/**
 * Returns true ONLY when an Accept header explicitly requests `text/markdown`
 * with `q > 0` and strictly higher quality than `application/json`,
 * `text/event-stream`, and `text/html`. Wildcards never match.
 */
export function prefersMcpSubdomainMarkdown(
  acceptHeader: string | null
): boolean {
  if (
    typeof acceptHeader !== 'string' ||
    acceptHeader.length === 0 ||
    acceptHeader.length > 2048
  ) {
    return false;
  }
  if (!acceptHeader.toLowerCase().includes('text/markdown')) {
    return false;
  }

  const ranges = splitUnquoted(acceptHeader, ',');
  if (ranges === null) {
    return false;
  }

  let markdownQ = -1;
  let competingQ: number | null = null;

  for (const rawRange of ranges) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const segments = splitUnquoted(trimmed, ';');
    if (segments === null) {
      return false;
    }
    const [rawType, ...params] = segments;
    const mediaType = (rawType ?? '').trim().toLowerCase();
    if (
      mediaType !== 'text/markdown' &&
      mediaType !== 'application/json' &&
      mediaType !== 'text/event-stream' &&
      mediaType !== 'text/html'
    ) {
      continue;
    }
    const q = parseAcceptQValue(params);
    if (q === null) return false;
    if (mediaType === 'text/markdown') {
      markdownQ = Math.max(markdownQ, q);
    } else {
      competingQ = competingQ === null ? q : Math.max(competingQ, q);
    }
  }

  if (markdownQ <= 0) return false;
  if (competingQ !== null) return markdownQ > competingQ;
  return true;
}

function renderMcpSubdomainNotFoundMarkdown(): string {
  return [
    '# 404 Not Found - Rate MCP Server',
    '',
    `The requested path does not exist on https://${MCP_SUBDOMAIN_HOST}.`,
    '',
    `Use POST https://${MCP_SUBDOMAIN_HOST} for MCP Streamable HTTP JSON-RPC 2.0 requests, or explore the Rate guides below:`,
    '',
    `- Rate MCP Server Guide: ${CANONICAL_RATE_ORIGIN}/mcp`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Rate Developers Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
    `- MCP Server Card (SEP-1649): ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`,
    '',
  ].join('\n');
}

function buildMcpSubdomainMarkdownResponse(
  method: string,
  body: string,
  status: number,
  cacheControl: string
): NextResponse {
  const tokenEstimate = Math.max(1, Math.ceil(body.length / 4));
  const response = new NextResponse(method === 'HEAD' ? null : body, {
    status,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': PUBLIC_MARKDOWN_CORS_EXPOSE_HEADERS,
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
      'X-Markdown-Tokens': String(tokenEstimate),
      'Cache-Control': cacheControl,
      'X-Robots-Tag': SUBDOMAIN_NOINDEX_HEADER,
      'X-Content-Type-Options': 'nosniff',
    },
  });
  appendVaryHeader(response, 'Accept');
  return response;
}

function handleMcpSubdomain(req: NextRequest, pathname: string): NextResponse {
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const wantsMarkdown =
    isGetOrHead && prefersMcpSubdomainMarkdown(req.headers.get('accept'));

  const notFound = () => {
    if (wantsMarkdown) {
      const response = buildMcpSubdomainMarkdownResponse(
        req.method,
        renderMcpSubdomainNotFoundMarkdown(),
        404,
        'no-store'
      );
      appendLinkHeader(response, MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER);
      return response;
    }
    const response = buildSubdomainJsonResponse(
      req.method,
      {
        error: {
          code: 'NOT_FOUND',
          message: 'Use POST https://mcp.rate.vn for MCP JSON-RPC 2.0.',
        },
      },
      404,
      {
        'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
        'Cache-Control': 'no-store',
        'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
      }
    );
    appendLinkHeader(response, MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER);
    appendVaryHeader(response, 'Accept');
    return response;
  };

  if (!isSafeSubdomainPathname(pathname)) {
    return notFound();
  }

  const lowerPath = pathname.toLowerCase();
  if (lowerPath === '/robots.txt') {
    return buildSubdomainRobotsTxtResponse(
      req.method,
      MCP_SUBDOMAIN_HOST,
      MCP_SUBDOMAIN_ROBOTS_ALLOW_PATHS,
      MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER
    );
  }
  if (lowerPath === '/llms.txt' || lowerPath === '/llms.txt/') {
    stripClientCspHeaders(req);
    const response =
      pathname === '/llms.txt'
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, '/llms.txt'), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }
  if (lowerPath === '/llms-full.txt' || lowerPath === '/llms-full.txt/') {
    stripClientCspHeaders(req);
    const response =
      pathname === '/llms-full.txt'
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, '/llms-full.txt'), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }
  if (
    wantsMarkdown &&
    (lowerPath === '/' || lowerPath === '/mcp' || lowerPath === '/mcp/')
  ) {
    const response = buildMcpSubdomainMarkdownResponse(
      req.method,
      renderMcpGuideMarkdown(),
      200,
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    appendLinkHeader(response, MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER);
    return response;
  }
  if (
    lowerPath === '/' ||
    lowerPath === '/mcp' ||
    lowerPath === '/mcp/' ||
    lowerPath === '/api/mcp' ||
    lowerPath === '/api/mcp/'
  ) {
    stripClientCspHeaders(req);
    const response =
      pathname === '/api/mcp'
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, '/api/mcp'), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    response.headers.set('Content-Signal', PUBLIC_CONTENT_SIGNAL_HEADER);
    appendLinkHeader(response, MCP_SUBDOMAIN_DISCOVERY_LINK_HEADER);
    appendVaryHeader(response, 'Accept');
    return response;
  }

  if (MCP_SUBDOMAIN_WELL_KNOWN_PATHS.has(lowerPath)) {
    stripClientCspHeaders(req);
    const response =
      pathname === lowerPath
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, lowerPath), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  return notFound();
}

function handleApiSubdomain(req: NextRequest, pathname: string): NextResponse {
  const notFound = () => {
    const response = buildSubdomainJsonResponse(
      req.method,
      {
        error: {
          code: 'NOT_FOUND',
          message:
            'Unknown Rate API endpoint. See https://api.rate.vn/v1/openapi.json or https://rate.vn/developers.',
        },
      },
      404,
      {
        'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
        'Cache-Control': 'no-store',
        'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
      }
    );
    appendLinkHeader(response, API_SUBDOMAIN_DISCOVERY_LINK_HEADER);
    return response;
  };

  if (!isSafeSubdomainPathname(pathname)) {
    return notFound();
  }

  const lowerPath = pathname.toLowerCase();
  if (lowerPath === '/robots.txt') {
    return buildSubdomainRobotsTxtResponse(
      req.method,
      API_SUBDOMAIN_HOST,
      API_SUBDOMAIN_ROBOTS_ALLOW_PATHS,
      API_SUBDOMAIN_DISCOVERY_LINK_HEADER,
      API_SUBDOMAIN_ROBOTS_DISALLOW_PATHS
    );
  }
  if (lowerPath === '/') {
    if (req.method === 'OPTIONS') {
      const response = new NextResponse(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers':
            'Content-Type, Accept, Authorization, X-Rate-Extension-Version',
          'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
          Allow: 'GET, HEAD, OPTIONS',
          'Cache-Control': 'public, max-age=300',
          'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
          'X-Robots-Tag': SUBDOMAIN_NOINDEX_HEADER,
          'X-Content-Type-Options': 'nosniff',
        },
      });
      appendLinkHeader(response, API_SUBDOMAIN_DISCOVERY_LINK_HEADER);
      return response;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const response = buildSubdomainJsonResponse(
        req.method,
        {
          error: {
            code: 'METHOD_NOT_ALLOWED',
            message: 'Use GET https://api.rate.vn for the API index.',
          },
        },
        405,
        {
          'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
          Allow: 'GET, HEAD, OPTIONS',
          'Cache-Control': 'no-store',
          'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
        }
      );
      appendLinkHeader(response, API_SUBDOMAIN_DISCOVERY_LINK_HEADER);
      return response;
    }
    const response = buildSubdomainJsonResponse(
      req.method,
      { ...API_INDEX_PAYLOAD },
      200,
      {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Expose-Headers': API_SUBDOMAIN_CORS_EXPOSE_HEADERS,
        'Cache-Control': 'public, max-age=300',
        'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
      }
    );
    appendLinkHeader(response, API_SUBDOMAIN_DISCOVERY_LINK_HEADER);
    return response;
  }

  if (
    lowerPath === '/health' ||
    lowerPath === '/health/' ||
    lowerPath === '/api/health' ||
    lowerPath === '/api/health/'
  ) {
    stripClientCspHeaders(req);
    const response =
      pathname === '/api/health'
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, '/api/health'), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  if (API_SUBDOMAIN_WELL_KNOWN_PATHS.has(lowerPath)) {
    stripClientCspHeaders(req);
    const response =
      pathname === lowerPath
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, lowerPath), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  const reviewVoteMatch = /^\/(?:api|v1)\/reviews\/([^/]+)\/vote\/?$/i.exec(
    pathname
  );
  if (reviewVoteMatch && reviewVoteMatch[1]) {
    stripClientCspHeaders(req);
    const canonicalVotePath = `/api/reviews/${reviewVoteMatch[1]}/vote`;
    const response =
      pathname === canonicalVotePath
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(
            buildInternalRewriteUrl(req, canonicalVotePath),
            {
              request: { headers: req.headers },
            }
          );
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  const v1Match = /^\/v1\/(.+)$/i.exec(pathname);
  if (v1Match && v1Match[1]) {
    const v1Subpath = v1Match[1].replace(/\/+$/, '');
    if (v1Subpath.length === 0 || !isKnownRateApiSubpath(v1Subpath)) {
      return notFound();
    }
    stripClientCspHeaders(req);
    const response = NextResponse.rewrite(
      buildInternalRewriteUrl(req, `/api/v1/rate/${v1Subpath}`),
      {
        request: { headers: req.headers },
      }
    );
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  const apiV1RateMatch = /^\/api\/v1\/rate\/(.+)$/i.exec(pathname);
  if (apiV1RateMatch && apiV1RateMatch[1]) {
    const apiSubpath = apiV1RateMatch[1].replace(/\/+$/, '');
    if (apiSubpath.length === 0 || !isKnownRateApiSubpath(apiSubpath)) {
      return notFound();
    }
    stripClientCspHeaders(req);
    const canonicalApiPath = `/api/v1/rate/${apiSubpath}`;
    const response =
      pathname === canonicalApiPath
        ? NextResponse.next({ request: { headers: req.headers } })
        : NextResponse.rewrite(buildInternalRewriteUrl(req, canonicalApiPath), {
            request: { headers: req.headers },
          });
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    return response;
  }

  return notFound();
}

function sanitizeCookieOptions(
  rawOptions: unknown
): Parameters<NextResponse['cookies']['set']>[2] {
  if (rawOptions === undefined) return undefined;
  if (!isPlainRecord(rawOptions)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(rawOptions);
  } catch {
    return undefined;
  }
  const clean: Record<string, unknown> = {};
  for (const key of keys) {
    if (
      key.length === 0 ||
      hasControlOrLoneSurrogate(key) ||
      isProtoPollutionKey(key)
    ) {
      continue;
    }
    try {
      const val = rawOptions[key];
      if (typeof val === 'string' && hasControlOrLoneSurrogate(val)) {
        continue;
      }
      if (
        typeof val === 'number' &&
        (!Number.isFinite(val) || Object.is(val, -0))
      ) {
        continue;
      }
      clean[key] = val;
    } catch {
      // Skip unreadable/throwing cookie option getters.
    }
  }
  return clean as Parameters<NextResponse['cookies']['set']>[2];
}

/**
 * Safely applies refreshed Supabase cookies and cache-control headers to the
 * request/response without prototype-pollution inheritance or uncaught throws.
 */
export function applySupabaseSessionUpdates(
  req: Pick<NextRequest, 'cookies'>,
  response: Pick<NextResponse, 'cookies' | 'headers'>,
  cookies: unknown,
  headers: unknown
): void {
  let cookieLength = 0;
  let isCookieArray = false;
  try {
    if (Array.isArray(cookies)) {
      isCookieArray = true;
      const rawLength = cookies.length;
      if (
        typeof rawLength === 'number' &&
        Number.isFinite(rawLength) &&
        rawLength > 0
      ) {
        cookieLength = Math.floor(rawLength);
      }
    }
  } catch {
    isCookieArray = false;
  }

  if (isCookieArray) {
    const cookieList = cookies as readonly unknown[];
    for (let i = 0; i < cookieLength; i += 1) {
      try {
        if (!Object.prototype.hasOwnProperty.call(cookieList, i)) continue;
        const entry: unknown = cookieList[i];
        if (!isPlainRecord(entry)) {
          continue;
        }
        if (
          !Object.prototype.hasOwnProperty.call(entry, 'name') ||
          !Object.prototype.hasOwnProperty.call(entry, 'value')
        ) {
          continue;
        }
        const name = entry.name;
        const value = entry.value;
        if (
          typeof name !== 'string' ||
          name.length === 0 ||
          hasControlOrLoneSurrogate(name) ||
          isProtoPollutionKey(name) ||
          typeof value !== 'string' ||
          hasControlOrLoneSurrogate(value)
        ) {
          continue;
        }
        const rawOptions = Object.prototype.hasOwnProperty.call(
          entry,
          'options'
        )
          ? entry.options
          : undefined;
        const options = sanitizeCookieOptions(rawOptions);
        req.cookies.set(name, value);
        response.cookies.set(name, value, options);
      } catch {
        // Ignore malformed cookie entries rather than failing the request.
      }
    }
  }
  // A response carrying a refreshed session must never be cached and
  // replayed to another visitor.
  if (isPlainRecord(headers)) {
    let headerKeys: string[];
    try {
      headerKeys = Object.keys(headers);
    } catch {
      headerKeys = [];
    }
    for (const header of headerKeys) {
      if (
        header.length === 0 ||
        hasControlOrLoneSurrogate(header) ||
        isProtoPollutionKey(header)
      ) {
        continue;
      }
      try {
        const value = headers[header];
        if (typeof value !== 'string' || hasControlOrLoneSurrogate(value)) {
          continue;
        }
        response.headers.set(header, value);
      } catch {
        // Ignore malformed header entries rather than failing the request.
      }
    }
  }
}

/**
 * Refreshes an expiring Supabase cookie session so Server Components and route
 * handlers see a valid one. Visitors without an auth cookie skip the network call.
 */
async function refreshSupabaseSession(
  req: NextRequest,
  response: NextResponse
): Promise<void> {
  if (!hasSupabaseAuthCookie(req.cookies.getAll())) return;
  const supabase = createCookieSupabase({
    getAll: () => req.cookies.getAll(),
    setAll: (cookies, headers) => {
      applySupabaseSessionUpdates(req, response, cookies, headers);
    },
  });
  if (!supabase) return;
  try {
    // getClaims() validates the JWT and refreshes it when it is about to expire.
    await supabase.auth.getClaims();
  } catch {
    // An unreachable auth server must not take the page down; routes re-check auth.
  }
}

const API_DISCOVERY_LINK_HEADER =
  '</.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain", </opensearch.xml>; rel="search"; type="application/opensearchdescription+xml"';

export function appendVaryHeader(
  response: Pick<NextResponse, 'headers'>,
  token: string
): void {
  if (typeof token !== 'string' || hasControlOrLoneSurrogate(token)) {
    return;
  }
  const trimmed = token.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes(',') ||
    isProtoPollutionKey(trimmed)
  ) {
    return;
  }
  try {
    const existing = response.headers.get('Vary');
    if (!existing) {
      response.headers.set('Vary', trimmed);
      return;
    }
    const parts = existing
      .split(',')
      .map((part) => part.trim())
      .filter(
        (part) =>
          part.length > 0 &&
          !hasControlOrLoneSurrogate(part) &&
          !isProtoPollutionKey(part)
      );
    if (!parts.some((part) => part.toLowerCase() === trimmed.toLowerCase())) {
      parts.push(trimmed);
      response.headers.set('Vary', parts.join(', '));
    }
  } catch {
    // Ignore revoked/throwing header objects rather than failing the request.
  }
}

export function appendLinkHeader(
  response: Pick<NextResponse, 'headers'>,
  value: string
): void {
  if (typeof value !== 'string' || hasControlOrLoneSurrogate(value)) {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || isProtoPollutionKey(trimmed)) {
    return;
  }
  try {
    const existing = response.headers.get('Link');
    if (!existing) {
      response.headers.set('Link', trimmed);
      return;
    }
    response.headers.set('Link', `${existing}, ${trimmed}`);
  } catch {
    // Ignore revoked/throwing header objects rather than failing the request.
  }
}

/** Direct API and AI discovery endpoints that never undergo locale rewriting. */
export function isDirectNonLocalePath(pathname: string): boolean {
  if (
    typeof pathname !== 'string' ||
    pathname.length === 0 ||
    pathname.length > MAX_PROXY_PATHNAME_LENGTH
  ) {
    return false;
  }
  if (hasControlOrLoneSurrogate(pathname)) {
    return false;
  }
  const segments = pathname.split('/');
  for (const segment of segments) {
    if (isProtoPollutionKey(segment)) {
      return false;
    }
  }
  return /^\/(?:api(?:\/|$)|llms(?:-full)?\.txt\/?$|(?:\.well-known)(?:\/|$))/i.test(
    pathname
  );
}

/** HTTPS + locale routing (synchronous, so it is testable without a network). */
export function localeProxy(req: NextRequest): NextResponse {
  // Always strip client-supplied internal Markdown negotiation headers on page
  // requests (note: config.matcher skips /api/*, so /api/v1/rate/markdown verifies
  // the HMAC proof directly instead of trusting a raw header flag).
  req.headers.delete(MARKDOWN_NEGOTIATED_HEADER);
  req.headers.delete(MARKDOWN_COOKIE_LOCALE_HEADER);

  const xForwardedProtoHeader = req.headers.get('x-forwarded-proto');
  const { redirectHost: effectiveHost, hostname } = resolveRequestHostInfo(req);
  const isLocalHost =
    effectiveHost !== null && isLocalHostHeader(effectiveHost);

  if (
    !isDevelopment() &&
    !isLocalHost &&
    !isHttpsForwardedProto(xForwardedProtoHeader)
  ) {
    if (!effectiveHost) {
      return new NextResponse('Bad Request', { status: 400 });
    }
    try {
      const redirectUrl = req.nextUrl.clone();
      redirectUrl.protocol = 'https:';
      const parsedHost = new URL(`https://${effectiveHost}`);
      redirectUrl.hostname = parsedHost.hostname;
      redirectUrl.port = parsedHost.port;
      const redirectResponse = NextResponse.redirect(redirectUrl, 301);
      if (isDedicatedSubdomainHost(hostname)) {
        redirectResponse.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
      }
      return redirectResponse;
    } catch {
      return new NextResponse('Bad Request', { status: 400 });
    }
  }

  // Strip any explicit /vi, /en, /cs URL prefix so URLs never contain a locale slug
  const pathname = req.nextUrl.pathname;
  if (hostname === MCP_SUBDOMAIN_HOST) {
    return handleMcpSubdomain(req, pathname);
  }
  if (hostname === API_SUBDOMAIN_HOST) {
    return handleApiSubdomain(req, pathname);
  }
  const isMcpPath = isMcpAliasPath(pathname);
  if (isMcpPath && isMcpProtocolRequest(req)) {
    stripClientCspHeaders(req);
    const response = NextResponse.rewrite(
      buildInternalRewriteUrl(req, '/api/mcp'),
      {
        request: {
          headers: req.headers,
        },
      }
    );
    response.headers.set('X-Robots-Tag', SUBDOMAIN_NOINDEX_HEADER);
    response.headers.set('Content-Signal', PUBLIC_CONTENT_SIGNAL_HEADER);
    appendLinkHeader(response, API_DISCOVERY_LINK_HEADER);
    appendVaryHeader(response, 'Accept');
    return response;
  }
  if (isMcpPath && pathname !== '/mcp' && pathname !== '/mcp/') {
    const canonicalMcpUrl = req.nextUrl.clone();
    canonicalMcpUrl.pathname = '/mcp';
    const redirectResponse = NextResponse.redirect(canonicalMcpUrl, 308);
    appendVaryHeader(redirectResponse, 'Accept');
    return redirectResponse;
  }
  if (isDirectNonLocalePath(pathname)) {
    stripClientCspHeaders(req);
    return NextResponse.next({
      request: {
        headers: req.headers,
      },
    });
  }
  // Strip any explicit /vi, /en, or legacy /cs URL prefix so URLs never contain a locale slug
  const localePrefixMatch = pathname.match(/^\/(vi|en|cs)(\/.*)?$/i);
  if (localePrefixMatch) {
    const matchedLocale = localePrefixMatch[1]!.toLowerCase();
    const targetLocale = (routing.locales as readonly string[]).includes(
      matchedLocale
    )
      ? matchedLocale
      : routing.defaultLocale;
    // One leading slash: "/en//host" or "/en/\host" must not become a protocol-relative Location.
    const cleanPath = `/${(localePrefixMatch[2] ?? '').replace(/^[\\/]+/, '')}`;
    const redirectUrl = req.nextUrl.clone();
    redirectUrl.pathname = cleanPath;
    const response = NextResponse.redirect(redirectUrl, 308);
    response.cookies.set('NEXT_LOCALE', targetLocale, {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
    });
    return response;
  }

  // Default to Vietnamese ('vi') when no valid NEXT_LOCALE cookie is present
  // so browser Accept-Language headers do not unexpectedly override default locale,
  // while still honoring explicit NEXT_LOCALE=vi|en cookies via next-intl middleware.
  const cookieLocale = req.cookies.get('NEXT_LOCALE')?.value;
  const hasValidCookieLocale =
    Boolean(cookieLocale) &&
    (routing.locales as readonly string[]).includes(cookieLocale!);

  // Content negotiation for AI agents: serve Markdown when Accept explicitly
  // prefers text/markdown over text/html on negotiable public routes, and
  // return an agent-friendly Markdown 404 for nonexistent paths.
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const isRscOrPrefetch =
    req.headers.get('rsc') === '1' ||
    Boolean(req.headers.get('next-router-prefetch'));
  const wantsMarkdown =
    isGetOrHead &&
    !isRscOrPrefetch &&
    prefersMarkdownAccept(req.headers.get('accept'));
  const cleanNegotiablePath = wantsMarkdown
    ? normalizeMarkdownPath(pathname)
    : null;
  if (wantsMarkdown && cleanNegotiablePath) {
    const acceptLanguageHeader = req.headers.get('accept-language');
    const markdownLocale = hasValidCookieLocale
      ? cookieLocale!
      : resolvePreferredMarkdownLocale(
          acceptLanguageHeader,
          routing.defaultLocale
        );
    const markdownUrl = new URL('/api/v1/rate/markdown', req.nextUrl.origin);
    markdownUrl.searchParams.set('path', cleanNegotiablePath);
    markdownUrl.searchParams.set('locale', markdownLocale);
    const resourceParams = extractMarkdownResourceParams(
      cleanNegotiablePath,
      req.nextUrl.searchParams
    );
    for (const [key, value] of resourceParams.entries()) {
      markdownUrl.searchParams.set(key, value);
    }
    const requestHeaders = new Headers(req.headers);
    requestHeaders.delete('content-security-policy');
    requestHeaders.delete('content-security-policy-report-only');
    requestHeaders.set(
      MARKDOWN_NEGOTIATED_HEADER,
      createMarkdownNegotiationProof(
        cleanNegotiablePath,
        markdownLocale,
        hasValidCookieLocale
      )
    );
    if (hasValidCookieLocale) {
      requestHeaders.set(MARKDOWN_COOKIE_LOCALE_HEADER, '1');
    } else {
      requestHeaders.delete(MARKDOWN_COOKIE_LOCALE_HEADER);
    }
    const markdownResponse = NextResponse.rewrite(markdownUrl, {
      request: { headers: requestHeaders },
    });
    appendVaryHeader(markdownResponse, 'Accept');
    if (!hasValidCookieLocale) {
      appendVaryHeader(markdownResponse, 'Accept-Language');
    }
    appendLinkHeader(markdownResponse, API_DISCOVERY_LINK_HEADER);
    appendLinkHeader(
      markdownResponse,
      `<${CANONICAL_RATE_ORIGIN}${cleanNegotiablePath}>; rel="canonical"`
    );
    return markdownResponse;
  }

  if (wantsMarkdown && isMcpPath) {
    const body = renderMcpGuideMarkdown();
    const tokenEstimate = Math.max(1, Math.ceil(body.length / 4));
    const mcpMarkdownResponse = new NextResponse(
      req.method === 'HEAD' ? null : body,
      {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': PUBLIC_MARKDOWN_CORS_EXPOSE_HEADERS,
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
          'X-Markdown-Tokens': String(tokenEstimate),
          'Cache-Control':
            'public, s-maxage=3600, stale-while-revalidate=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
    appendVaryHeader(mcpMarkdownResponse, 'Accept');
    appendLinkHeader(mcpMarkdownResponse, API_DISCOVERY_LINK_HEADER);
    appendLinkHeader(
      mcpMarkdownResponse,
      `<${CANONICAL_RATE_ORIGIN}/mcp>; rel="canonical"`
    );
    return mcpMarkdownResponse;
  }

  if (wantsMarkdown && !isKnownHtmlOnlyPagePath(pathname)) {
    const acceptLanguageHeader = req.headers.get('accept-language');
    const markdownLocale = hasValidCookieLocale
      ? cookieLocale!
      : resolvePreferredMarkdownLocale(
          acceptLanguageHeader,
          routing.defaultLocale
        );
    const body = enrichNotFoundMarkdownBody(
      renderNotFoundMarkdown({
        path: pathname,
        locale: markdownLocale,
        observedAt: new Date().toISOString(),
      })
    );
    const tokenEstimate = Math.max(1, Math.ceil(body.length / 4));
    const notFoundMarkdownResponse = new NextResponse(
      req.method === 'HEAD' ? null : body,
      {
        status: 404,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': PUBLIC_MARKDOWN_CORS_EXPOSE_HEADERS,
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Signal': PUBLIC_CONTENT_SIGNAL_HEADER,
          'X-Markdown-Tokens': String(tokenEstimate),
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex',
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
    appendVaryHeader(notFoundMarkdownResponse, 'Accept');
    if (!hasValidCookieLocale) {
      appendVaryHeader(notFoundMarkdownResponse, 'Accept-Language');
    }
    appendLinkHeader(notFoundMarkdownResponse, API_DISCOVERY_LINK_HEADER);
    return notFoundMarkdownResponse;
  }

  if (!hasValidCookieLocale) {
    req.cookies.set('NEXT_LOCALE', routing.defaultLocale);
  }

  // Enforced CSP by default (DOS/Rate#3793), with emergency rollback to
  // Content-Security-Policy-Report-Only when RATE_CSP_REPORT_ONLY=1|true.
  // A fresh nonce per request on dynamic pages goes on both the forwarded
  // request (so Next.js attaches it to its scripts) and the response (DOS/Rate#1311).
  // Only a sample of page views carries a report endpoint (DOS/Rate#2239).
  const report = shouldSendCspReports(
    cspReportSampleRate(readOwnEnv('CSP_REPORT_SAMPLE_RATE'))
  );
  // A cached (ISR or static) page is rendered once without a nonce, so it receives
  // the policy its HTML satisfies (`cached: true`) and no nonce is minted
  // (DOS/Rate#1348, src/lib/csp-routes.ts).
  const cached = isCachedPagePath(pathname);
  const reportOnly = isCspReportOnlyMode();
  const cspHeaderName = reportOnly
    ? CSP_REPORT_ONLY_HEADER
    : CSP_ENFORCE_HEADER;
  const cspOptions = {
    dev: isDevelopment(),
    preview: readOwnEnv('VERCEL_ENV') === 'preview',
    supabaseUrl: readOwnEnv('NEXT_PUBLIC_SUPABASE_URL'),
    sentryDsn: readOwnEnv('NEXT_PUBLIC_SENTRY_DSN'),
    gaMeasurementId: readOwnEnv('NEXT_PUBLIC_GA_MEASUREMENT_ID'),
    report,
    cached,
  };
  const nonce = cached ? '' : createCspNonce();
  const csp = reportOnly
    ? buildReportOnlyCsp(nonce, cspOptions)
    : buildContentSecurityPolicy(nonce, cspOptions);
  // Strip any client-supplied CSP headers first so an attacker cannot inject a
  // chosen nonce into Next.js's SSR render (DOS/Rate#1345).
  req.headers.delete('content-security-policy');
  req.headers.delete('content-security-policy-report-only');
  req.headers.set(cspHeaderName, csp);
  const response = intlMiddleware(req);
  response.headers.set(cspHeaderName, csp);
  if (report) {
    response.headers.set(
      REPORTING_ENDPOINTS_HEADER,
      buildReportingEndpoints({ cached, includeInline: reportOnly })
    );
  }
  if (response.status < 300 || response.status >= 400) {
    const cleanMarkdownPath = normalizeMarkdownPath(pathname);
    const isAlreadyMarkdown = Boolean(
      response.headers
        .get('content-type')
        ?.toLowerCase()
        .startsWith('text/markdown')
    );
    if (cleanMarkdownPath || isMcpPath) {
      appendVaryHeader(response, 'Accept');
    }
    if (
      response.status === 200 &&
      !isAlreadyMarkdown &&
      isPublicIndexableHtmlPath(pathname)
    ) {
      response.headers.set('Content-Signal', PUBLIC_CONTENT_SIGNAL_HEADER);
    }
    appendLinkHeader(response, API_DISCOVERY_LINK_HEADER);
    if (cleanMarkdownPath && !isAlreadyMarkdown) {
      const alternateParams = extractMarkdownResourceParams(
        cleanMarkdownPath,
        req.nextUrl.searchParams
      );
      const alternateQuery = alternateParams.toString();
      const alternateHref = alternateQuery
        ? `${CANONICAL_RATE_ORIGIN}${cleanMarkdownPath}?${alternateQuery}`
        : `${CANONICAL_RATE_ORIGIN}${cleanMarkdownPath}`;
      appendLinkHeader(
        response,
        `<${alternateHref}>; rel="alternate"; type="text/markdown"`
      );
    } else if (isMcpPath && !isAlreadyMarkdown) {
      appendLinkHeader(
        response,
        `<${CANONICAL_RATE_ORIGIN}/mcp>; rel="alternate"; type="text/markdown"`
      );
    }
  }
  return response;
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  const { hostname } = resolveRequestHostInfo(req);
  const response = localeProxy(req);
  const rewriteTarget = response.headers.get('x-middleware-rewrite');
  const isMarkdownRewrite = Boolean(
    rewriteTarget && rewriteTarget.includes('/api/v1/rate/markdown')
  );
  const isMarkdownResponse = Boolean(
    response.headers
      .get('content-type')
      ?.toLowerCase()
      .startsWith('text/markdown')
  );
  // Redirects, dedicated API/MCP subdomains, /mcp protocol alias, and stateless discovery routes skip cookie session refresh.
  if (
    isDedicatedSubdomainHost(hostname) ||
    (isMcpAliasPath(req.nextUrl.pathname) && isMcpProtocolRequest(req)) ||
    isDirectNonLocalePath(req.nextUrl.pathname) ||
    isMarkdownRewrite ||
    isMarkdownResponse ||
    (response.status >= 300 && response.status < 400)
  ) {
    return response;
  }
  await refreshSupabaseSession(req, response);
  return response;
}

// Dotted slugs under dynamic page routes (/merchants/:id, /compare/:versus, and
// /:category/:slug, with or without a /vi|/en|/cs prefix) are pages rather than
// static files, so they still run through the proxy for locale routing and CSP
// nonces (DOS/Rate#1807); next.config.mjs mirrors this in headers() and rewrites().
// Next.js compiles config.matcher without the /i flag while routes-manifest.json
// sets caseSensitive: false, so literal prefixes here match both cases explicitly.
// Dedicated api.rate.vn and mcp.rate.vn subdomains match all paths via a host-scoped
// rule so dotted/API paths (/v1/openapi.json, /v1/products/nokia-8.1, /.well-known/*,
// /api/*) and unknown paths are handled cleanly with X-Robots-Tag: noindex, nofollow
// and JSON 404s before next.config.mjs HTML not-found rewrites (DOS/Rate#4091).
export const config = {
  matcher: [
    '/',
    '/((?!_[nN][eE][xX][tT]|_[vV][eE][rR][cC][eE][lL]|[aA][pP][iI]|[mM][oO][nN][iI][tT][oO][rR][iI][nN][gG]|[sS][iI][tT][eE][mM][aA][pP]|(?!(?:(?:[cC][sS]|[eE][nN]|[vV][iI])/)?(?:[mM][eE][rR][cC][hH][aA][nN][tT][sS]|[cC][oO][mM][pP][aA][rR][eE]|[sS][mM][aA][rR][tT][pP][hH][oO][nN][eE][sS]|[lL][aA][pP][tT][oO][pP][sS]|[tT][aA][bB][lL][eE][tT][sS]|[sS][mM][aA][rR][tT][wW][aA][tT][cC][hH][eE][sS]|[eE][aA][rR][bB][uU][dD][sS]|[tT][vV][sS]|[aA][iI][rR]-[cC][oO][nN][dD][iI][tT][iI][oO][nN][eE][rR][sS]|[rR][eE][fF][rR][iI][gG][eE][rR][aA][tT][oO][rR][sS]|[wW][aA][sS][hH][iI][nN][gG]-[mM][aA][cC][hH][iI][nN][eE][sS]|[aA][iI][rR]-[pP][uU][rR][iI][fF][iI][eE][rR][sS]|[bB][aA][nN][kK]-[sS][aA][vV][iI][nN][gG][sS]|[iI][nN][tT][eE][rR][nN][eE][tT]-[tT][eE][lL][eE][cC][oO][mM]|[sS][uU][pP][pP][lL][eE][mM][eE][nN][tT][sS]|[cC][oO][sS][mM][eE][tT][iI][cC][sS]|[mM][oO][tT][hH][eE][rR]-[bB][aA][bB][yY]|[rR][eE][sS][tT][aA][uU][rR][aA][nN][tT][sS]|[cC][aA][fF][eE][sS]|[hH][oO][tT][eE][lL][sS]|[hH][oO][mM][eE][sS][tT][aA][yY][sS]|[dD][eE][nN][tT][aA][lL]-[cC][lL][iI][nN][iI][cC][sS]|[gG][yY][mM][sS]-[fF][iI][tT][nN][eE][sS][sS]|[sS][pP][aA][sS]-[aA][eE][sS][tT][hH][eE][tT][iI][cC][sS]|[eE][nN][gG][lL][iI][sS][hH]-[cC][eE][nN][tT][eE][rR][sS]|[cC][rR][eE][dD][iI][tT]-[cC][aA][rR][dD][sS]|[mM][oO][nN][iI][tT][oO][rR][sS]|[cC][aA][mM][eE][rR][aA][sS]|[vV][pP][sS]-[hH][oO][sS][tT][iI][nN][gG]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[pP][rR][oO][jJ][eE][cC][tT][sS]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[dD][eE][vV][eE][lL][oO][pP][eE][rR][sS]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[cC][oO][nN][tT][rR][aA][cC][tT][oO][rR][sS]|[pP][rR][oO][pP][eE][rR][tT][yY]-[mM][aA][nN][aA][gG][eE][mM][eE][nN][tT]|[cC][hH][aA][iI][nN][sS]|[bB][aA][nN][kK][sS]|[bB][aA][nN][kK]-[bB][rR][aA][nN][cC][hH][eE][sS]|[hH][oO][sS][tT][iI][nN][gG]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]|[tT][eE][lL][eE][cC][oO][mM]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]|[hH][oO][sS][pP][iI][tT][aA][lL][sS]-[cC][lL][iI][nN][iI][cC][sS]|[sS][cC][hH][oO][oO][lL][sS])/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*/?$)[^.]*\\..*).*)',
    {
      source: '/:path*',
      has: [{ type: 'host', value: '(?:api|mcp)\\.rate\\.vn' }],
    },
  ],
};
