#!/usr/bin/env node
// Live MCP/REST AI agent contract probe for Wave 192 surfaces (DOS/Rate#5996).
//
// Read-only, zero-cost deterministic probe that verifies:
//   1. POST /api/mcp (`tools/list`) exposes `match_shopping_intent` and
//      `advise_buy_or_wait` with the expected 21 read-only tools.
//   2. GET /api/v1/rate/ai-digest?format=json returns a bounded 5-star payload
//      with freshness headers and canonical https://rate.vn URLs.
//   3. GET /api/v1/rate/ai-digest?format=markdown achieves exact item-count
//      and canonical-URL parity with the JSON digest.
//   4. GET /api/v1/rate/buy-or-wait returns a valid verdict/confidence/signals
//      schema with canonical https://rate.vn citation URLs.
//
// Enforces strict HTTPS/allowlisted origin validation (no SSRF), disables
// redirects, tracks latency thresholds, paces sequential requests, and supports
// offline `--dry-run` fixture evaluation with zero network calls.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { checkHygieneCompliance } from './ai-feature-scorer.mjs';

export const DEFAULT_BASE_URL = 'https://rate.vn';
export const DEFAULT_ALLOWLISTED_HOSTS = Object.freeze(['rate.vn']);
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const PROBE_USER_AGENT =
  'Rate-AI-Agent-Contract-Probe/1.0 (+https://rate.vn)';
export const EXPECTED_MCP_TOOL_COUNT = 21;
export const REQUIRED_MCP_TOOLS = Object.freeze([
  'match_shopping_intent',
  'advise_buy_or_wait',
]);
export const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
export const CANONICAL_RATE_HOST = 'rate.vn';
export const DEFAULT_LOCALE = 'en';
export const DEFAULT_CATEGORY = 'all';
export const DEFAULT_LIMIT = 5;
export const DEFAULT_SLUG = 'iphone-16-256gb';
export const DEFAULT_MAX_LATENCY_MS = 2_500;
export const DEFAULT_DELAY_MS = 350;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RETRIES = 1;
export const DEFAULT_MAX_RETRY_AFTER_MS = 5_000;
export const MAX_RESPONSE_BODY_BYTES = 1_048_576;

export const VALID_BUY_OR_WAIT_VERDICTS = Object.freeze([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);
export const VALID_DATA_STATUSES = Object.freeze(['ok', 'insufficient_data']);
export const VALID_CONFIDENCE_BANDS = Object.freeze(['high', 'medium', 'low']);
export const VALID_CURRENCIES = Object.freeze(['VND', 'PCT']);
export const VALID_REVIEW_TRUST_STATUSES = Object.freeze([
  'verified',
  'caution',
  'unverified',
]);

const VERDICT_SET = new Set(VALID_BUY_OR_WAIT_VERDICTS);
const DATA_STATUS_SET = new Set(VALID_DATA_STATUSES);
const CONFIDENCE_BAND_SET = new Set(VALID_CONFIDENCE_BANDS);
const CURRENCY_SET = new Set(VALID_CURRENCIES);
const REVIEW_TRUST_SET = new Set(VALID_REVIEW_TRUST_STATUSES);
const SAFE_HEADER_ALLOWLIST = Object.freeze([
  'content-type',
  'cache-control',
  'x-content-type-options',
  'x-rate-data-freshness',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-policy',
  'mcp-protocol-version',
  'retry-after',
]);

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CATEGORY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UNICODE_DASH_RE = /[\u2013\u2014]/;
const HTML_DASH_ENTITY_RE = /&(?:m|n)dash;/i;
const STAR_TEXT_RE = /^★\s*(\d+(?:[.,]\d+)?)$/;
const ITEM_SECTION_KEYS = Object.freeze([
  'genuineDeals',
  'fakeSaleTraps',
  'priceSpreadLeaders',
]);
const MARKDOWN_LINK_RE = /\[[^\]]*\]\(([^)\s]+)\)/g;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_SAFE_PATH_LENGTH = 512;

const EXISTING_MCP_TOOL_NAMES = Object.freeze([
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'compare_devices_by_use_case',
  'audit_listing_url',
  'get_genuine_deals',
  'optimize_combo_cart',
  'calculate_effective_price',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_reviewer_profile',
  'get_price_history_summary',
  'get_item_review_highlights',
  'verify_product_origin',
  'match_shopping_intent',
  'advise_buy_or_wait',
]);

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(ip) {
  const clean = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === '::' || clean === '::1') return true;
  if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
  if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
    return true;
  }
  if (clean.startsWith('::ffff:')) {
    return true;
  }
  return false;
}

function isBlockedIpLiteral(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateOrReservedIpv4(clean);
  if (version === 6) return isPrivateOrReservedIpv6(clean);
  return false;
}

/**
 * Validates `--base-url` strictly to prevent SSRF:
 * - Rejects control chars, credentials, query strings, fragments, and non-root paths.
 * - Requires HTTPS and default port (443) for allowlisted hosts.
 * - Rejects private, loopback, link-local, and metadata IP literals unless
 *   `allowLocalhost: true` is explicitly passed for local mock testing.
 */
export function validateBaseUrl(
  rawUrl,
  {
    allowedHosts = DEFAULT_ALLOWLISTED_HOSTS,
    allowLocalhost = false,
  } = {}
) {
  if (typeof rawUrl !== 'string') {
    throw new Error('Base URL must be a non-empty string.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('Base URL is empty or contains control characters.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base URL: ${trimmed}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not include embedded credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Base URL must not include query strings or fragments.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(
      `Base URL must be an origin without a path prefix (got "${parsed.pathname}").`
    );
  }

  const host = parsed.hostname.toLowerCase();
  const normalizedHost = host.replace(/^\[|\]$/g, '');
  const isLocal = LOCALHOST_HOSTS.has(host) || LOCALHOST_HOSTS.has(normalizedHost);

  if (allowLocalhost && isLocal) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported protocol for localhost base URL: ${parsed.protocol}`);
    }
    return parsed.origin;
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Disallowed protocol "${parsed.protocol}" in base URL. Only https:// is allowed.`
    );
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error(
      `Disallowed port "${parsed.port}" in base URL. Only default HTTPS port 443 is allowed.`
    );
  }
  if (isBlockedIpLiteral(host)) {
    throw new Error(`Disallowed private or reserved IP address in base URL: ${host}`);
  }

  const allowSet = new Set(
    (Array.isArray(allowedHosts) ? allowedHosts : DEFAULT_ALLOWLISTED_HOSTS)
      .map((entry) => String(entry || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (!allowSet.has(host)) {
    throw new Error(
      `Base URL host "${host}" is not in the allowed origin list (${[...allowSet].join(', ')}).`
    );
  }

  return parsed.origin;
}

/**
 * Validates that a file output path is bounded and free of control chars.
 */
export function assertSafeOutputPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Output path must be a string.');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_PATH_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('Output path is invalid or contains control characters.');
  }
  return path.resolve(trimmed);
}

/**
 * Verifies a URL is a canonical https://rate.vn URL without credentials,
 * control characters, or non-default ports.
 */
export function isCanonicalRateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.startsWith('//')) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === CANONICAL_RATE_HOST &&
    !parsed.username &&
    !parsed.password &&
    (parsed.port === '' || parsed.port === '443')
  );
}

export function extractMarkdownLinks(markdownText) {
  if (typeof markdownText !== 'string' || !markdownText) return [];
  const urls = [];
  MARKDOWN_LINK_RE.lastIndex = 0;
  let match;
  while ((match = MARKDOWN_LINK_RE.exec(markdownText)) !== null) {
    if (match[1]) urls.push(match[1]);
    if (urls.length >= 200) break;
  }
  return urls;
}

export function findNonCanonicalUrls(urls) {
  if (!Array.isArray(urls)) return [];
  return urls.filter((url) => !isCanonicalRateUrl(url));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function roundPct(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return 0;
  }
  return Math.round((numerator / denominator) * 10_000) / 100;
}

function computePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) return null;
  const idx = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  const bounded = Math.max(0, Math.min(sortedValues.length - 1, idx));
  return roundMs(sortedValues[bounded]);
}

function sameUrlMultiset(urlsA, urlsB) {
  const sortedA = [...(Array.isArray(urlsA) ? urlsA : [])].sort();
  const sortedB = [...(Array.isArray(urlsB) ? urlsB : [])].sort();
  return (
    sortedA.length === sortedB.length &&
    sortedA.every((url, idx) => url === sortedB[idx])
  );
}

function probeChecksAllPassed(probes, requiredChecksByProbeId) {
  for (const [probeId, checkIds] of Object.entries(requiredChecksByProbeId)) {
    const probe = probes.find((p) => p.id === probeId);
    if (!probe || !Array.isArray(probe.checks)) return false;
    for (const checkId of checkIds) {
      const check = probe.checks.find((c) => c.id === checkId);
      if (!check || !check.pass) return false;
    }
  }
  return true;
}

function isLatencyWithinThreshold(latencyMs, maxLatencyMs) {
  return (
    typeof latencyMs === 'number' &&
    Number.isFinite(latencyMs) &&
    latencyMs >= 0 &&
    latencyMs <= maxLatencyMs
  );
}

function sanitizeHeaderValue(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(UNICODE_DASH_RE, '-')
    .slice(0, 256);
}

function extractSafeHeaders(headersLike) {
  const safe = {};
  if (!headersLike) return safe;
  for (const name of SAFE_HEADER_ALLOWLIST) {
    let val = null;
    if (typeof headersLike.get === 'function') {
      val = headersLike.get(name);
    } else if (isPlainObject(headersLike)) {
      const lowerKey = Object.keys(headersLike).find((k) => k.toLowerCase() === name);
      if (lowerKey) val = headersLike[lowerKey];
    }
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      safe[name] = sanitizeHeaderValue(val);
    }
  }
  return safe;
}

function makeCheck(id, pass, message, sample = null) {
  return {
    id,
    pass: Boolean(pass),
    message: String(message ?? '').replace(UNICODE_DASH_RE, '-'),
    sample: sample === null || sample === undefined ? null : String(sample).slice(0, 200),
  };
}

function inspectTextHygiene(text) {
  const result = checkHygieneCompliance(text);
  const hasRawDash = UNICODE_DASH_RE.test(text) || HTML_DASH_ENTITY_RE.test(text);
  const dashViolations = result.violations.filter(
    (v) => v.rule === 'unicode_em_or_en_dash' || v.rule === 'html_dash_entity'
  );
  const tenPointViolations = result.violations.filter((v) =>
    v.rule.startsWith('ten_point_')
  );
  const starScaleViolations = result.violations.filter(
    (v) =>
      v.rule === 'rating_exceeds_5_stars' || v.rule === 'worded_five_star_scale'
  );
  return {
    pass: result.pass && !hasRawDash,
    hasTenPointViolation: result.hasTenPointViolation,
    hasDashViolation: result.hasDashViolation || hasRawDash,
    hasStarScaleViolation: result.hasStarScaleViolation,
    tenPointSample: tenPointViolations[0]?.match ?? null,
    dashSample: dashViolations[0]?.match ?? (hasRawDash ? 'unicode_or_html_dash' : null),
    starScaleSample: starScaleViolations[0]?.match ?? null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal, maxRetryAfterMs) {
  if (!headerVal) return Math.min(1_000, maxRetryAfterMs);
  const seconds = Number(String(headerVal).trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.round(seconds * 1_000), maxRetryAfterMs);
  }
  const dateMs = Date.parse(String(headerVal));
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, maxRetryAfterMs);
  }
  return Math.min(1_000, maxRetryAfterMs);
}

/**
 * Parses a Markdown AI digest into structured section counts and links for
 * strict JSON-vs-Markdown parity checks.
 */
export function parseAiDigestMarkdown(markdown) {
  const emptySectionLinks = {
    genuineDeals: [],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  };
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return {
      hasHeading: false,
      canonicalUrl: null,
      hasFiveStarNote: false,
      sections: {
        genuineDeals: 0,
        fakeSaleTraps: 0,
        priceSpreadLeaders: 0,
        categoryCounts: 0,
      },
      sectionLinks: emptySectionLinks,
      links: [],
      sectionHeadersFound: 0,
    };
  }

  const lines = markdown.split(/\r?\n/);
  const hasHeading = lines.some((line) =>
    /^#\s+(?:Rate AI Deal Digest|Bản tin Deal Rate cho AI)\s*$/i.test(line.trim())
  );

  let canonicalUrl = null;
  for (const line of lines) {
    const m = line.match(/^-\s+(?:Canonical URL|URL chính thức):\s*(\S+)\s*$/i);
    if (m && m[1]) {
      canonicalUrl = m[1];
      break;
    }
  }

  const hasFiveStarNote = lines.some((line) =>
    /(?:5-star scale|thang 5 sao)/i.test(line)
  );

  const sections = {
    genuineDeals: 0,
    fakeSaleTraps: 0,
    priceSpreadLeaders: 0,
    categoryCounts: 0,
  };
  const sectionLinks = {
    genuineDeals: [],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  };
  let currentSection = null;
  let sectionHeadersFound = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^##\s+(?:Verified Genuine Deals|Deal giảm thật đã kiểm chứng)\s*$/i.test(line)) {
      currentSection = 'genuineDeals';
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Fake-Sale Traps|Cảnh báo giảm giá ảo)\s*$/i.test(line)) {
      currentSection = 'fakeSaleTraps';
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Cross-Platform Price Spreads|Chênh lệch giá giữa các sàn)\s*$/i.test(line)) {
      currentSection = 'priceSpreadLeaders';
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Category Counts|Số lượng theo danh mục)\s*$/i.test(line)) {
      currentSection = 'categoryCounts';
      sectionHeadersFound += 1;
      continue;
    }
    if (line.startsWith('## ')) {
      currentSection = null;
      continue;
    }

    if (!currentSection) continue;

    if (currentSection === 'categoryCounts') {
      if (/^-\s+[a-z0-9-]+:\s*\d+/i.test(line)) {
        sections.categoryCounts += 1;
      }
    } else if (/^\|\s*\[/.test(line)) {
      sections[currentSection] += 1;
      sectionLinks[currentSection].push(...extractMarkdownLinks(line));
    }
  }

  return {
    hasHeading,
    canonicalUrl,
    hasFiveStarNote,
    sections,
    sectionLinks,
    links: extractMarkdownLinks(markdown),
    sectionHeadersFound,
  };
}

/**
 * Evaluates MCP `tools/list` response against Wave 192 contract invariants.
 */
export function evaluateMcpToolsList(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requiredTools = REQUIRED_MCP_TOOLS,
  } = options;

  const checks = [];
  const rawText = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? null);
  let parsed = null;
  if (typeof rawResult === 'string') {
    try {
      parsed = JSON.parse(rawResult);
    } catch {
      parsed = null;
    }
  } else {
    parsed = rawResult;
  }

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'MCP tools/list returned HTTP 200.'
        : `Expected HTTP 200 from MCP tools/list, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.tools);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? 'Valid JSON-RPC 2.0 tools/list envelope.'
        : 'Invalid JSON-RPC 2.0 response or RPC error returned.',
      parsed?.error?.message ?? null
    )
  );

  const tools = isJsonRpcOk ? parsed.result.tools : [];
  const toolNames = tools
    .filter((t) => isPlainObject(t) && typeof t.name === 'string')
    .map((t) => t.name);
  const toolByName = new Map(
    tools
      .filter((t) => isPlainObject(t) && typeof t.name === 'string')
      .map((t) => [t.name, t])
  );

  checks.push(
    makeCheck(
      'tool_count_exact',
      tools.length === expectedToolCount,
      tools.length === expectedToolCount
        ? `MCP exposes exactly ${expectedToolCount} tools.`
        : `Expected ${expectedToolCount} MCP tools, got ${tools.length}.`,
      String(tools.length)
    )
  );

  const missingTools = requiredTools.filter((name) => !toolByName.has(name));
  checks.push(
    makeCheck(
      'required_wave192_tools_present',
      missingTools.length === 0,
      missingTools.length === 0
        ? `Both required Wave 192 tools are exposed (${requiredTools.join(', ')}).`
        : `Missing required MCP tools: ${missingTools.join(', ')}.`,
      missingTools.join(', ') || requiredTools.join(', ')
    )
  );

  const invalidToolSchemas = [];
  for (const name of requiredTools) {
    const tool = toolByName.get(name);
    if (!tool) continue;
    const valid =
      typeof tool.description === 'string' &&
      tool.description.trim().length > 0 &&
      isPlainObject(tool.inputSchema) &&
      isPlainObject(tool.outputSchema) &&
      isPlainObject(tool.annotations) &&
      tool.annotations.readOnlyHint === true;
    if (!valid) invalidToolSchemas.push(name);
  }
  checks.push(
    makeCheck(
      'required_tools_schema_readonly',
      missingTools.length === 0 && invalidToolSchemas.length === 0,
      invalidToolSchemas.length === 0 && missingTools.length === 0
        ? 'Required tools have description, inputSchema, outputSchema, and readOnlyHint=true.'
        : `Required tool schema/annotations invalid for: ${invalidToolSchemas.join(', ') || missingTools.join(', ')}.`,
      invalidToolSchemas.join(', ') || null
    )
  );

  const hygiene = inspectTextHygiene(rawText);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in tools/list.'
        : 'Forbidden 10-point or >5-star expression found in tools/list.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in tools/list.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in tools/list.',
      hygiene.dashSample
    )
  );

  const latencyOk = isLatencyWithinThreshold(latencyMs, maxLatencyMs);
  checks.push(
    makeCheck(
      'latency_within_threshold',
      latencyOk,
      latencyOk
        ? `Latency ${roundMs(latencyMs)}ms is within ${maxLatencyMs}ms threshold.`
        : `Latency ${roundMs(latencyMs)}ms exceeded ${maxLatencyMs}ms threshold.`,
      `${roundMs(latencyMs)}ms`
    )
  );

  return {
    id: 'mcp_tools_list',
    label: 'MCP tools/list',
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      toolCount: tools.length,
      expectedToolCount,
      requiredToolsPresent: requiredTools.filter((name) => toolByName.has(name)),
      missingTools,
      toolNames,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/ai-digest?format=json response.
 */
export function evaluateAiDigestJson(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedLocale = DEFAULT_LOCALE,
    expectedCategory = DEFAULT_CATEGORY,
    expectedLimit = DEFAULT_LIMIT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawText = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody ?? null);
  let parsed = null;
  if (typeof rawBody === 'string') {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }
  } else {
    parsed = rawBody;
  }

  const checks = [];
  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'AI Digest JSON returned HTTP 200.'
        : `Expected HTTP 200 from AI Digest JSON, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const freshness = safeHeaders['x-rate-data-freshness'] ?? '';
  checks.push(
    makeCheck(
      'freshness_header_present',
      freshness.length > 0,
      freshness.length > 0
        ? `X-Rate-Data-Freshness header present (${freshness}).`
        : 'Missing X-Rate-Data-Freshness header.',
      freshness || null
    )
  );

  const nosniff = (safeHeaders['x-content-type-options'] ?? '').toLowerCase() === 'nosniff';
  checks.push(
    makeCheck(
      'nosniff_header',
      nosniff,
      nosniff
        ? 'X-Content-Type-Options: nosniff header present.'
        : 'Missing X-Content-Type-Options: nosniff header.',
      safeHeaders['x-content-type-options'] ?? null
    )
  );

  const data = isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : null;

  const schemaValid =
    Boolean(data) &&
    data.schemaVersion === '1.0' &&
    data.ratingScale === '5-star' &&
    data.locale === expectedLocale &&
    data.category === expectedCategory &&
    typeof data.limit === 'number' &&
    Number.isInteger(data.limit) &&
    data.limit >= 1 &&
    data.limit <= 20 &&
    data.limit === expectedLimit &&
    isIsoTimestamp(data.generatedAt) &&
    isPlainObject(data.summary) &&
    Array.isArray(data.categoryCounts) &&
    Array.isArray(data.genuineDeals) &&
    Array.isArray(data.fakeSaleTraps) &&
    Array.isArray(data.priceSpreadLeaders);

  checks.push(
    makeCheck(
      'schema_valid',
      schemaValid,
      schemaValid
        ? 'AI Digest JSON matches bounded v1.0 5-star schema.'
        : 'AI Digest JSON failed v1.0 schema validation.'
    )
  );

  const genuineDeals = data && Array.isArray(data.genuineDeals) ? data.genuineDeals : [];
  const fakeSaleTraps = data && Array.isArray(data.fakeSaleTraps) ? data.fakeSaleTraps : [];
  const priceSpreadLeaders =
    data && Array.isArray(data.priceSpreadLeaders) ? data.priceSpreadLeaders : [];
  const categoryCounts = data && Array.isArray(data.categoryCounts) ? data.categoryCounts : [];

  const boundedOk =
    Boolean(data) &&
    genuineDeals.length <= data.limit &&
    fakeSaleTraps.length <= data.limit &&
    priceSpreadLeaders.length <= data.limit &&
    data.summary?.genuineDealCount === genuineDeals.length &&
    data.summary?.fakeSaleTrapCount === fakeSaleTraps.length &&
    data.summary?.priceSpreadCount === priceSpreadLeaders.length &&
    data.summary?.categoryCount === categoryCounts.length;

  checks.push(
    makeCheck(
      'bounded_counts_consistent',
      boundedOk,
      boundedOk
        ? 'Digest array lengths are bounded by limit and match summary counts.'
        : 'Digest array lengths exceed limit or disagree with summary counts.'
    )
  );

  const canonicalUrlsToCheck = [];
  if (data) {
    canonicalUrlsToCheck.push(data.canonicalUrl);
    for (const item of [...genuineDeals, ...fakeSaleTraps, ...priceSpreadLeaders]) {
      if (isPlainObject(item)) canonicalUrlsToCheck.push(item.canonicalUrl);
    }
  }
  const badCanonicalUrls = findNonCanonicalUrls(canonicalUrlsToCheck);
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      Boolean(data) && badCanonicalUrls.length === 0,
      Boolean(data) && badCanonicalUrls.length === 0
        ? `All ${canonicalUrlsToCheck.length} canonicalUrl values resolve to https://rate.vn.`
        : `Found ${badCanonicalUrls.length} non-canonical URL(s) in AI Digest JSON.`,
      badCanonicalUrls[0] ?? null
    )
  );

  const badStarRatings = [];
  for (const item of [...genuineDeals, ...fakeSaleTraps]) {
    if (!isPlainObject(item)) continue;
    if (item.expertRatingStars5 !== null && item.expertRatingStars5 !== undefined) {
      if (
        typeof item.expertRatingStars5 !== 'number' ||
        !Number.isFinite(item.expertRatingStars5) ||
        item.expertRatingStars5 < 0 ||
        item.expertRatingStars5 > 5
      ) {
        badStarRatings.push(String(item.expertRatingStars5));
      }
    }
    if (item.expertRatingStarsText !== null && item.expertRatingStarsText !== undefined) {
      const m = typeof item.expertRatingStarsText === 'string'
        ? item.expertRatingStarsText.match(STAR_TEXT_RE)
        : null;
      const numericRating = m ? Number(m[1].replace(',', '.')) : Number.NaN;
      if (!m || !Number.isFinite(numericRating) || numericRating > 5) {
        badStarRatings.push(String(item.expertRatingStarsText));
      }
    }
  }

  const hygiene = inspectTextHygiene(rawText);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation &&
        !hygiene.hasStarScaleViolation &&
        badStarRatings.length === 0,
      !hygiene.hasTenPointViolation &&
        !hygiene.hasStarScaleViolation &&
        badStarRatings.length === 0
        ? 'Strictly 5-star ratings with zero 10-point leakage in AI Digest JSON.'
        : 'Detected 10-point rating leakage or invalid 5-star rating in AI Digest JSON.',
      badStarRatings[0] ?? hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in AI Digest JSON.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity in AI Digest JSON.',
      hygiene.dashSample
    )
  );

  const latencyOk = isLatencyWithinThreshold(latencyMs, maxLatencyMs);
  checks.push(
    makeCheck(
      'latency_within_threshold',
      latencyOk,
      latencyOk
        ? `Latency ${roundMs(latencyMs)}ms is within ${maxLatencyMs}ms threshold.`
        : `Latency ${roundMs(latencyMs)}ms exceeded ${maxLatencyMs}ms threshold.`,
      `${roundMs(latencyMs)}ms`
    )
  );

  const extractSectionUrls = (items) =>
    items
      .filter((item) => isPlainObject(item) && typeof item.canonicalUrl === 'string')
      .map((item) => item.canonicalUrl);
  const itemCanonicalUrlsBySection = {
    genuineDeals: data ? extractSectionUrls(genuineDeals) : [],
    fakeSaleTraps: data ? extractSectionUrls(fakeSaleTraps) : [],
    priceSpreadLeaders: data ? extractSectionUrls(priceSpreadLeaders) : [],
  };

  return {
    id: 'ai_digest_json',
    label: 'REST ai-digest (JSON)',
    method: 'GET',
    path: options.requestPath ?? '/api/v1/rate/ai-digest?format=json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      freshness: freshness || null,
      canonicalUrl: data?.canonicalUrl ?? null,
      counts: {
        genuineDeals: genuineDeals.length,
        fakeSaleTraps: fakeSaleTraps.length,
        priceSpreadLeaders: priceSpreadLeaders.length,
        categoryCounts: categoryCounts.length,
      },
      itemCanonicalUrlsBySection,
      itemCanonicalUrls: [
        ...itemCanonicalUrlsBySection.genuineDeals,
        ...itemCanonicalUrlsBySection.fakeSaleTraps,
        ...itemCanonicalUrlsBySection.priceSpreadLeaders,
      ],
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/ai-digest?format=markdown response and parity
 * against the corresponding JSON probe result.
 */
export function evaluateAiDigestMarkdown(rawMarkdown, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    jsonProbeDetails = null,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const text = typeof rawMarkdown === 'string' ? rawMarkdown : '';
  const parsed = parseAiDigestMarkdown(text);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'AI Digest Markdown returned HTTP 200.'
        : `Expected HTTP 200 from AI Digest Markdown, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isMarkdownType = /^text\/markdown\b/i.test(safeHeaders['content-type'] ?? '');
  checks.push(
    makeCheck(
      'content_type_markdown',
      isMarkdownType,
      isMarkdownType
        ? 'Content-Type is text/markdown.'
        : `Expected text/markdown Content-Type, got "${safeHeaders['content-type'] ?? ''}".`,
      safeHeaders['content-type'] ?? null
    )
  );

  const freshness = safeHeaders['x-rate-data-freshness'] ?? '';
  checks.push(
    makeCheck(
      'freshness_header_present',
      freshness.length > 0,
      freshness.length > 0
        ? `X-Rate-Data-Freshness header present (${freshness}).`
        : 'Missing X-Rate-Data-Freshness header.',
      freshness || null
    )
  );

  const structureValid =
    parsed.hasHeading &&
    parsed.hasFiveStarNote &&
    parsed.sectionHeadersFound === 4 &&
    isCanonicalRateUrl(parsed.canonicalUrl);
  checks.push(
    makeCheck(
      'markdown_structure_valid',
      structureValid,
      structureValid
        ? 'Markdown digest contains heading, 5-star note, canonical URL, and all 4 sections.'
        : 'Markdown digest missing required heading, 5-star note, canonical URL, or sections.'
    )
  );

  const badLinks = findNonCanonicalUrls(parsed.links);
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isCanonicalRateUrl(parsed.canonicalUrl) && badLinks.length === 0,
      isCanonicalRateUrl(parsed.canonicalUrl) && badLinks.length === 0
        ? `Canonical header URL and ${parsed.links.length} Markdown link(s) resolve to https://rate.vn.`
        : `Found non-canonical URL(s) in Markdown digest.`,
      badLinks[0] ?? (isCanonicalRateUrl(parsed.canonicalUrl) ? null : parsed.canonicalUrl)
    )
  );

  let paritySummary = {
    evaluated: false,
    countsMatch: false,
    canonicalHeaderMatch: false,
    linksMatch: false,
    freshnessMatch: false,
    mismatches: [],
  };

  if (jsonProbeDetails && isPlainObject(jsonProbeDetails.counts)) {
    const mismatches = [];
    for (const key of [
      'genuineDeals',
      'fakeSaleTraps',
      'priceSpreadLeaders',
      'categoryCounts',
    ]) {
      const jsonCount = jsonProbeDetails.counts[key];
      const mdCount = parsed.sections[key];
      if (jsonCount !== mdCount) {
        mismatches.push(`${key}: json=${jsonCount} markdown=${mdCount}`);
      }
    }

    const canonicalHeaderMatch =
      Boolean(jsonProbeDetails.canonicalUrl) &&
      jsonProbeDetails.canonicalUrl === parsed.canonicalUrl;
    if (!canonicalHeaderMatch) {
      mismatches.push(
        `canonicalUrl: json=${jsonProbeDetails.canonicalUrl} markdown=${parsed.canonicalUrl}`
      );
    }

    let linksMatch = false;
    if (isPlainObject(jsonProbeDetails.itemCanonicalUrlsBySection)) {
      const linkMismatches = [];
      const expectedAllUrls = [];
      for (const sectionKey of ITEM_SECTION_KEYS) {
        const jsonSectionUrls = Array.isArray(
          jsonProbeDetails.itemCanonicalUrlsBySection[sectionKey]
        )
          ? jsonProbeDetails.itemCanonicalUrlsBySection[sectionKey]
          : [];
        const mdSectionUrls = parsed.sectionLinks[sectionKey];
        expectedAllUrls.push(...jsonSectionUrls);
        if (!sameUrlMultiset(jsonSectionUrls, mdSectionUrls)) {
          linkMismatches.push(
            `itemLinks.${sectionKey}: jsonCount=${jsonSectionUrls.length} markdownCount=${mdSectionUrls.length}`
          );
        }
      }
      if (!sameUrlMultiset(expectedAllUrls, parsed.links)) {
        linkMismatches.push(
          `itemLinks.total: jsonCount=${expectedAllUrls.length} markdownCount=${parsed.links.length}`
        );
      }
      linksMatch = linkMismatches.length === 0;
      mismatches.push(...linkMismatches);
    } else {
      const jsonItemUrls = Array.isArray(jsonProbeDetails.itemCanonicalUrls)
        ? jsonProbeDetails.itemCanonicalUrls
        : [];
      linksMatch = sameUrlMultiset(jsonItemUrls, parsed.links);
      if (!linksMatch) {
        mismatches.push(
          `itemLinks: jsonCount=${jsonItemUrls.length} markdownCount=${parsed.links.length}`
        );
      }
    }

    const jsonFreshness = jsonProbeDetails.freshness ?? null;
    const freshnessMatch = Boolean(jsonFreshness) && jsonFreshness === (freshness || null);
    if (!freshnessMatch) {
      mismatches.push(
        `freshness: json=${jsonFreshness ?? 'missing'} markdown=${freshness || 'missing'}`
      );
    }

    paritySummary = {
      evaluated: true,
      countsMatch:
        jsonProbeDetails.counts.genuineDeals === parsed.sections.genuineDeals &&
        jsonProbeDetails.counts.fakeSaleTraps === parsed.sections.fakeSaleTraps &&
        jsonProbeDetails.counts.priceSpreadLeaders === parsed.sections.priceSpreadLeaders &&
        jsonProbeDetails.counts.categoryCounts === parsed.sections.categoryCounts,
      canonicalHeaderMatch,
      linksMatch,
      freshnessMatch,
      jsonCounts: jsonProbeDetails.counts,
      markdownCounts: parsed.sections,
      mismatches,
    };

    checks.push(
      makeCheck(
        'json_markdown_parity',
        mismatches.length === 0,
        mismatches.length === 0
          ? 'Exact JSON/Markdown parity across item counts, canonical URLs, links, and freshness.'
          : `JSON/Markdown parity mismatch: ${mismatches.join('; ')}.`,
        mismatches[0] ?? null
      )
    );
  }

  const hygiene = inspectTextHygiene(text);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Strictly 5-star ratings with zero 10-point leakage in Markdown digest.'
        : 'Detected 10-point rating leakage or invalid 5-star rating in Markdown digest.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in Markdown digest.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity in Markdown digest.',
      hygiene.dashSample
    )
  );

  const latencyOk = isLatencyWithinThreshold(latencyMs, maxLatencyMs);
  checks.push(
    makeCheck(
      'latency_within_threshold',
      latencyOk,
      latencyOk
        ? `Latency ${roundMs(latencyMs)}ms is within ${maxLatencyMs}ms threshold.`
        : `Latency ${roundMs(latencyMs)}ms exceeded ${maxLatencyMs}ms threshold.`,
      `${roundMs(latencyMs)}ms`
    )
  );

  return {
    id: 'ai_digest_markdown',
    label: 'REST ai-digest (Markdown)',
    method: 'GET',
    path: options.requestPath ?? '/api/v1/rate/ai-digest?format=markdown',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      freshness: freshness || null,
      canonicalUrl: parsed.canonicalUrl,
      counts: parsed.sections,
      linkCount: parsed.links.length,
      parity: paritySummary,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/buy-or-wait response schema and invariants.
 */
export function evaluateBuyOrWait(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedSlug = DEFAULT_SLUG,
    expectedLocale = DEFAULT_LOCALE,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawText = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody ?? null);
  let parsed = null;
  if (typeof rawBody === 'string') {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }
  } else {
    parsed = rawBody;
  }

  const checks = [];
  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'Buy-or-Wait returned HTTP 200.'
        : `Expected HTTP 200 from Buy-or-Wait, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const nosniff = (safeHeaders['x-content-type-options'] ?? '').toLowerCase() === 'nosniff';
  checks.push(
    makeCheck(
      'nosniff_header',
      nosniff,
      nosniff
        ? 'X-Content-Type-Options: nosniff header present.'
        : 'Missing X-Content-Type-Options: nosniff header.',
      safeHeaders['x-content-type-options'] ?? null
    )
  );

  const data = isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : null;

  const signals = data && isPlainObject(data.signals) ? data.signals : null;
  const targetPrice = data ? data.suggestedTargetPriceVnd : undefined;
  const targetPriceValid =
    targetPrice === null ||
    (typeof targetPrice === 'number' && Number.isInteger(targetPrice) && targetPrice > 0);

  const schemaErrors = [];
  if (!data) {
    schemaErrors.push('missing ok=true data object');
  } else {
    if (data.slug !== expectedSlug) schemaErrors.push(`slug=${String(data.slug)}`);
    if (data.locale !== expectedLocale) schemaErrors.push(`locale=${String(data.locale)}`);
    if (!CURRENCY_SET.has(data.currency)) schemaErrors.push(`currency=${String(data.currency)}`);
    if (!VERDICT_SET.has(data.verdict)) schemaErrors.push(`verdict=${String(data.verdict)}`);
    if (!DATA_STATUS_SET.has(data.dataStatus)) {
      schemaErrors.push(`dataStatus=${String(data.dataStatus)}`);
    }
    if (typeof data.insufficientData !== 'boolean') {
      schemaErrors.push('insufficientData not boolean');
    }
    if (
      typeof data.confidence !== 'number' ||
      !Number.isInteger(data.confidence) ||
      data.confidence < 0 ||
      data.confidence > 100
    ) {
      schemaErrors.push(`confidence=${String(data.confidence)}`);
    }
    if (!CONFIDENCE_BAND_SET.has(data.confidenceBand)) {
      schemaErrors.push(`confidenceBand=${String(data.confidenceBand)}`);
    }
    if (!targetPriceValid) {
      schemaErrors.push(`suggestedTargetPriceVnd=${String(targetPrice)}`);
    }
    if (
      !Array.isArray(data.reasons) ||
      data.reasons.length === 0 ||
      !data.reasons.every((r) => typeof r === 'string' && r.trim().length > 0)
    ) {
      schemaErrors.push('reasons invalid');
    }
    if (!isIsoTimestamp(data.observedAt)) {
      schemaErrors.push(`observedAt=${String(data.observedAt)}`);
    }
    if (!signals) {
      schemaErrors.push('signals missing');
    } else {
      if (typeof signals.isOmnibusCertified !== 'boolean') {
        schemaErrors.push('signals.isOmnibusCertified not boolean');
      }
      if (typeof signals.observedSpanDays !== 'number' || !Number.isFinite(signals.observedSpanDays)) {
        schemaErrors.push('signals.observedSpanDays invalid');
      }
      if (
        typeof signals.validObservationCount !== 'number' ||
        !Number.isInteger(signals.validObservationCount) ||
        signals.validObservationCount < 0
      ) {
        schemaErrors.push('signals.validObservationCount invalid');
      }
      if (!REVIEW_TRUST_SET.has(signals.reviewTrustStatus)) {
        schemaErrors.push(`signals.reviewTrustStatus=${String(signals.reviewTrustStatus)}`);
      }
      if (typeof signals.windowTruncated !== 'boolean') {
        schemaErrors.push('signals.windowTruncated not boolean');
      }
      for (const intKey of [
        'trustedOfferCount',
        'inStockOfferCount',
        'outOfStockOfferCount',
        'stockCount',
      ]) {
        if (
          typeof signals[intKey] !== 'number' ||
          !Number.isInteger(signals[intKey]) ||
          signals[intKey] < 0
        ) {
          schemaErrors.push(`signals.${intKey} invalid`);
        }
      }
    }
  }

  checks.push(
    makeCheck(
      'verdict_confidence_schema',
      schemaErrors.length === 0,
      schemaErrors.length === 0
        ? `Valid Buy-or-Wait schema (verdict=${data.verdict}, confidence=${data.confidence}, band=${data.confidenceBand}).`
        : `Buy-or-Wait schema error(s): ${schemaErrors.join(', ')}.`,
      schemaErrors[0] ?? null
    )
  );

  const canonicalOk = Boolean(data) && isCanonicalRateUrl(data.canonicalUrl);
  checks.push(
    makeCheck(
      'canonical_rate_url',
      canonicalOk,
      canonicalOk
        ? `Canonical URL resolves to https://rate.vn (${data.canonicalUrl}).`
        : `Invalid or non-canonical Buy-or-Wait URL.`,
      data?.canonicalUrl ?? null
    )
  );

  const hygiene = inspectTextHygiene(rawText);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point leakage in Buy-or-Wait response.'
        : 'Detected 10-point rating leakage or >5-star expression in Buy-or-Wait response.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in Buy-or-Wait response.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity in Buy-or-Wait response.',
      hygiene.dashSample
    )
  );

  const latencyOk = isLatencyWithinThreshold(latencyMs, maxLatencyMs);
  checks.push(
    makeCheck(
      'latency_within_threshold',
      latencyOk,
      latencyOk
        ? `Latency ${roundMs(latencyMs)}ms is within ${maxLatencyMs}ms threshold.`
        : `Latency ${roundMs(latencyMs)}ms exceeded ${maxLatencyMs}ms threshold.`,
      `${roundMs(latencyMs)}ms`
    )
  );

  return {
    id: 'buy_or_wait',
    label: 'REST buy-or-wait',
    method: 'GET',
    path: options.requestPath ?? `/api/v1/rate/buy-or-wait?slug=${encodeURIComponent(expectedSlug)}`,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      slug: data?.slug ?? null,
      verdict: data?.verdict ?? null,
      confidence: data?.confidence ?? null,
      confidenceBand: data?.confidenceBand ?? null,
      dataStatus: data?.dataStatus ?? null,
      suggestedTargetPriceVnd: data?.suggestedTargetPriceVnd ?? null,
      canonicalUrl: data?.canonicalUrl ?? null,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Deterministic offline fixtures mirroring the live Wave 192 contracts.
 */
export function buildDryRunFixtures({
  locale = DEFAULT_LOCALE,
  category = DEFAULT_CATEGORY,
  limit = DEFAULT_LIMIT,
  slug = DEFAULT_SLUG,
} = {}) {
  const safeLocale = locale === 'vi' ? 'vi' : 'en';
  const isEn = safeLocale === 'en';
  const freshness = '2026-12-28T04:00:00.000Z';
  const digestCanonicalUrl =
    category === 'all'
      ? `${CANONICAL_RATE_ORIGIN}/deals`
      : `${CANONICAL_RATE_ORIGIN}/deals?cat=${encodeURIComponent(category)}`;

  const tools = EXISTING_MCP_TOOL_NAMES.map((name) => ({
    name,
    title: name.replace(/_/g, ' '),
    description: `Read-only Rate MCP tool ${name} returning canonical https://rate.vn URLs on the 5-star scale.`,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }));

  const digestPayload = {
    ok: true,
    data: {
      schemaVersion: '1.0',
      generatedAt: freshness,
      locale: safeLocale,
      category,
      limit,
      ratingScale: '5-star',
      canonicalUrl: digestCanonicalUrl,
      summary: {
        totalClustersAnalyzed: 48,
        totalOffersAnalyzed: 312,
        totalMerchantsAnalyzed: 19,
        genuineDealCount: 1,
        fakeSaleTrapCount: 1,
        priceSpreadCount: 1,
        categoryCount: 1,
      },
      categoryCounts: [
        {
          categorySlug: category === 'all' ? 'smartphones' : category,
          count: 3,
          genuineDeals: 1,
          fakeSaleTraps: 1,
          priceSpreadLeaders: 1,
        },
      ],
      genuineDeals: [
        {
          id: 'deal-iphone-16-256gb',
          verdict: 'genuine_all_time_low',
          productSlug: slug,
          productName: 'Apple iPhone 16 256GB',
          brand: 'Apple',
          categorySlug: category === 'all' ? 'smartphones' : category,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/${slug}`,
          platform: 'fptshop',
          merchantName: 'FPT Shop',
          isOfficialMall: true,
          merchantRiskScore: 8,
          offerUrl: 'https://fptshop.com.vn/dien-thoai/iphone-16',
          currency: 'VND',
          priceCurrent: 21990000,
          priceOriginal: 25990000,
          marketMedianPrice: 23490000,
          savingsVsMedianVnd: 1500000,
          savingsVsMedianPct: 6.39,
          marketOfferCount: 12,
          claimedDiscountPct: 15.39,
          fakeMarkupPct: 0,
          expertRatingStars5: 4.3,
          expertRatingStarsText: isEn ? '★ 4.3' : '★ 4,3',
          summary: 'Verified genuine price drop below 30-day median.',
          observedAt: freshness,
        },
      ],
      fakeSaleTraps: [
        {
          id: 'trap-galaxy-s25-ultra',
          verdict: 'inflated_fake_sale',
          productSlug: 'samsung-galaxy-s25-ultra-256gb',
          productName: 'Samsung Galaxy S25 Ultra 256GB',
          brand: 'Samsung',
          categorySlug: category === 'all' ? 'smartphones' : category,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/samsung-galaxy-s25-ultra-256gb`,
          platform: 'shopee',
          merchantName: 'Example Store',
          isOfficialMall: false,
          merchantRiskScore: 52,
          offerUrl: 'https://shopee.vn/example-listing',
          currency: 'VND',
          priceCurrent: 29990000,
          priceOriginal: 39990000,
          marketMedianPrice: 30490000,
          savingsVsMedianVnd: 500000,
          savingsVsMedianPct: 1.64,
          marketOfferCount: 9,
          claimedDiscountPct: 25.01,
          fakeMarkupPct: 31.16,
          expertRatingStars5: 4.5,
          expertRatingStarsText: isEn ? '★ 4.5' : '★ 4,5',
          summary: 'Strikethrough price inflated above market median.',
          observedAt: freshness,
        },
      ],
      priceSpreadLeaders: [
        {
          id: 'spread-pixel-9-pro',
          productSlug: 'google-pixel-9-pro-256gb',
          productName: 'Google Pixel 9 Pro 256GB',
          brand: 'Google',
          categorySlug: category === 'all' ? 'smartphones' : category,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/google-pixel-9-pro-256gb`,
          currency: 'VND',
          platformCount: 4,
          offerCount: 8,
          minPrice: 22990000,
          maxPrice: 27990000,
          medianPrice: 24990000,
          spreadVnd: 5000000,
          spreadPct: 21.75,
          cheapestPlatform: 'cellphones',
          cheapestMerchantName: 'CellphoneS',
          cheapestOfferUrl: 'https://cellphones.com.vn/google-pixel-9-pro.html',
          priciestPlatform: 'nguyenkim',
          priciestMerchantName: 'Nguyen Kim',
          summary: 'Notable price spread across verified retailers.',
          observedAt: freshness,
        },
      ],
    },
  };

  const catSlug = category === 'all' ? 'smartphones' : category;
  const digestMarkdown = [
    isEn ? '# Rate AI Deal Digest' : '# Bản tin Deal Rate cho AI',
    '',
    `- ${isEn ? 'Generated at' : 'Cập nhật lúc'}: ${freshness}`,
    `- ${isEn ? 'Canonical URL' : 'URL chính thức'}: ${digestCanonicalUrl}`,
    `- ${isEn ? 'Category' : 'Danh mục'}: ${category}`,
    `- ${isEn ? 'Clusters analyzed' : 'Cụm sản phẩm đã phân tích'}: 48`,
    `- ${isEn ? 'Offers analyzed' : 'Tin bán đã phân tích'}: 312`,
    `- ${isEn ? 'Merchants analyzed' : 'Cửa hàng đã phân tích'}: 19`,
    `- ${
      isEn
        ? 'Comparison scope: current market offers (current_market_offers).'
        : 'Phạm vi so sánh: giá thị trường hiện tại (current_market_offers).'
    }`,
    `- ${
      isEn
        ? 'Rating scale: all ratings use a 5-star scale.'
        : 'Thang đánh giá: tất cả điểm đều dùng thang 5 sao.'
    }`,
    '',
    isEn ? '## Verified Genuine Deals' : '## Deal giảm thật đã kiểm chứng',
    '',
    isEn
      ? '| Product | Merchant | Price | vs Median | Expert Rating | Verdict |'
      : '| Sản phẩm | Cửa hàng | Giá | So với trung vị | Chuyên gia | Kết luận |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Apple iPhone 16 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/${slug}) | FPT Shop (fptshop) | ${isEn ? '21,990,000 VND' : '21.990.000 ₫'} | ${isEn ? '-6.39%' : '-6,39%'} | ${isEn ? '★ 4.3' : '★ 4,3'} | ${isEn ? 'Lowest current price' : 'Giá thấp nhất hiện tại'} |`,
    '',
    isEn ? '## Fake-Sale Traps' : '## Cảnh báo giảm giá ảo',
    '',
    isEn
      ? '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |'
      : '| Sản phẩm | Cửa hàng | Giá bán | Giá gốc | Ghi giảm | Giá gốc so với trung vị | Chuyên gia |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| [Samsung Galaxy S25 Ultra 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/samsung-galaxy-s25-ultra-256gb) | Example Store (shopee) | ${isEn ? '29,990,000 VND' : '29.990.000 ₫'} | ${isEn ? '39,990,000 VND' : '39.990.000 ₫'} | ${isEn ? '-25.01%' : '-25,01%'} | ${isEn ? '+31.16%' : '+31,16%'} | ${isEn ? '★ 4.5' : '★ 4,5'} |`,
    '',
    isEn ? '## Cross-Platform Price Spreads' : '## Chênh lệch giá giữa các sàn',
    '',
    isEn
      ? '| Product | Lowest | Highest | Spread | Platforms |'
      : '| Sản phẩm | Thấp nhất | Cao nhất | Chênh lệch | Số sàn |',
    '| --- | --- | --- | --- | --- |',
    `| [Google Pixel 9 Pro 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/google-pixel-9-pro-256gb) | ${isEn ? '22,990,000 VND (cellphones)' : '22.990.000 ₫ (cellphones)'} | ${isEn ? '27,990,000 VND (nguyenkim)' : '27.990.000 ₫ (nguyenkim)'} | ${isEn ? '21.75%' : '21,75%'} | 4 |`,
    '',
    isEn ? '## Category Counts' : '## Số lượng theo danh mục',
    '',
    `- ${catSlug}: 3 (${isEn ? 'genuine' : 'deal thật'}: 1, ${isEn ? 'traps' : 'giá ảo'}: 1, ${isEn ? 'spreads' : 'chênh lệch'}: 1)`,
    '',
  ].join('\n');

  const buyOrWaitPayload = {
    ok: true,
    data: {
      slug,
      locale: safeLocale,
      currency: 'VND',
      verdict: 'buy_now',
      dataStatus: 'ok',
      insufficientData: false,
      confidence: 86,
      confidenceBand: 'high',
      suggestedTargetPriceVnd: 21500000,
      reasons: [
        isEn
          ? 'Current verified in-stock price matches the 30-day EU Omnibus floor.'
          : 'Giá bán đã xác thực hiện tại ngang mức đáy 30 ngày theo chuẩn EU Omnibus.',
      ],
      signals: {
        omnibusStatus: 'certified_30d',
        omnibusVerdict: 'genuine_drop',
        isOmnibusCertified: true,
        observedSpanDays: 45,
        validObservationCount: 92,
        percentile90d: 12,
        cycle90dSignal: 'low_window',
        lowestInStockPriceVnd: 21990000,
        claimedOriginalPriceVnd: 25990000,
        priorFloorPriceVnd: 22290000,
        low90dVnd: 21990000,
        high90dVnd: 25990000,
        median90dVnd: 23490000,
        deltaVsPriorFloorPct: -1.35,
        claimedVsPriorFloorMarkupPct: 16.6,
        trustedOfferCount: 8,
        inStockOfferCount: 12,
        outOfStockOfferCount: 2,
        reviewTrustStatus: 'verified',
        reviewAuthenticPct: 88,
        reviewTotalAnalyzed: 42,
        stockCount: 12,
        windowTruncated: false,
      },
      observedAt: freshness,
      canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/${slug}`,
    },
  };

  return {
    mcpToolsList: {
      httpStatus: 200,
      latencyMs: 14.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-tools-list',
        result: { tools },
      }),
    },
    aiDigestJson: {
      httpStatus: 200,
      latencyMs: 18.6,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=300, stale-while-revalidate=600',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '59',
        'ratelimit-policy': '60;w=60',
      },
      body: JSON.stringify(digestPayload),
    },
    aiDigestMarkdown: {
      httpStatus: 200,
      latencyMs: 16.4,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'public, s-maxage=300, stale-while-revalidate=600',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '58',
        'ratelimit-policy': '60;w=60',
      },
      body: digestMarkdown,
    },
    buyOrWait: {
      httpStatus: 200,
      latencyMs: 21.8,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=120, stale-while-revalidate=300',
        'x-content-type-options': 'nosniff',
        'ratelimit-limit': '60',
        'ratelimit-remaining': '60',
        'ratelimit-policy': '60;w=60',
      },
      body: JSON.stringify(buyOrWaitPayload),
    },
  };
}

function buildErrorProbeRecord({ id, label, method, requestPath, error, latencyMs = null }) {
  const message = error instanceof Error ? error.message : String(error);
  const safeLatency =
    typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0
      ? roundMs(latencyMs)
      : null;
  return {
    id,
    label,
    method,
    path: requestPath,
    httpStatus: null,
    latencyMs: safeLatency,
    safeHeaders: {},
    checks: [makeCheck('request_completed', false, `Request failed: ${message}`, message)],
    details: {},
    pass: false,
    error: message.replace(UNICODE_DASH_RE, '-'),
  };
}

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BODY_BYTES) {
  const declaredLen = response.headers?.get?.('content-length');
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new Error(`Response body exceeded ${maxBytes} byte safety bound.`);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes} byte safety bound.`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response body exceeded ${maxBytes} byte safety bound.`);
  }
  return text;
}

async function performPacedFetch(
  url,
  {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
    fetchImpl = globalThis.fetch,
    state,
    delayMs = DEFAULT_DELAY_MS,
  }
) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (delayMs > 0 && state.lastRequestAtMs > 0) {
      const elapsed = Date.now() - state.lastRequestAtMs;
      if (elapsed < delayMs) {
        await sleep(delayMs - elapsed);
      }
    }

    state.lastRequestAtMs = Date.now();
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try {
      res = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: {
          'User-Agent': PROBE_USER_AGENT,
          ...headers,
        },
        body,
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        if (res.body) {
          await res.body.cancel().catch(() => {});
        }
        throw new Error(`Disallowed HTTP redirect (${res.status}) from ${url}.`);
      }

      if (res.status === 429 && attempt < maxRetries) {
        const waitMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), maxRetryAfterMs);
        if (res.body) {
          await res.body.cancel().catch(() => {});
        }
        await sleep(waitMs);
        continue;
      }

      const text = await readBoundedText(res);
      const latencyMs = roundMs(performance.now() - started);
      return {
        httpStatus: res.status,
        latencyMs,
        headers: res.headers,
        body: text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Exhausted retries for ${method} ${url}`);
}

/**
 * Runs the 4-surface Wave 192 AI agent contract probe in either `--dry-run`
 * offline fixture mode or live HTTPS mode.
 */
export async function runAgentContractProbe(options = {}) {
  const {
    dryRun = false,
    baseUrl = DEFAULT_BASE_URL,
    allowedHosts = DEFAULT_ALLOWLISTED_HOSTS,
    allowLocalhost = false,
    locale = DEFAULT_LOCALE,
    category = DEFAULT_CATEGORY,
    limit = DEFAULT_LIMIT,
    slug = DEFAULT_SLUG,
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    delayMs = DEFAULT_DELAY_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  if (locale !== 'vi' && locale !== 'en') {
    throw new Error(`Invalid locale "${locale}". Expected "vi" or "en".`);
  }
  if (category !== 'all' && !CATEGORY_SLUG_RE.test(category)) {
    throw new Error(`Invalid category slug "${category}".`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new Error(`Invalid limit "${limit}". Expected integer 1..20.`);
  }
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 120) {
    throw new Error(`Invalid product slug "${slug}".`);
  }
  if (!Number.isInteger(expectedToolCount) || expectedToolCount < 1) {
    throw new Error(`Invalid expectedToolCount "${expectedToolCount}".`);
  }
  if (!Number.isFinite(maxLatencyMs) || maxLatencyMs <= 0) {
    throw new Error(`Invalid maxLatencyMs "${maxLatencyMs}".`);
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error(`Invalid delayMs "${delayMs}".`);
  }

  const validatedOrigin = validateBaseUrl(baseUrl, {
    allowedHosts,
    allowLocalhost,
  });

  const digestParamsJson = new URLSearchParams({
    format: 'json',
    locale,
    limit: String(limit),
  });
  const digestParamsMd = new URLSearchParams({
    format: 'markdown',
    locale,
    limit: String(limit),
  });
  if (category !== 'all') {
    digestParamsJson.set('category', category);
    digestParamsMd.set('category', category);
  }

  const digestJsonPath = `/api/v1/rate/ai-digest?${digestParamsJson.toString()}`;
  const digestMdPath = `/api/v1/rate/ai-digest?${digestParamsMd.toString()}`;
  const buyOrWaitPath = `/api/v1/rate/buy-or-wait?${new URLSearchParams({ slug, locale }).toString()}`;
  const mcpPath = '/api/mcp';

  const fixtures = dryRun
    ? buildDryRunFixtures({ locale, category, limit, slug })
    : null;
  const paceState = { lastRequestAtMs: 0 };
  const probes = [];

  // 1. MCP tools/list
  try {
    const res = dryRun
      ? fixtures.mcpToolsList
      : await performPacedFetch(`${validatedOrigin}${mcpPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'probe-tools-list-1',
            method: 'tools/list',
            params: {},
          }),
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          state: paceState,
          delayMs,
        });
    probes.push(
      evaluateMcpToolsList(res.body, {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedToolCount,
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_tools_list',
        label: 'MCP tools/list',
        method: 'POST',
        requestPath: mcpPath,
        error,
      })
    );
  }

  // 2. REST ai-digest (JSON)
  let jsonProbeDetails = null;
  try {
    const res = dryRun
      ? fixtures.aiDigestJson
      : await performPacedFetch(`${validatedOrigin}${digestJsonPath}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateAiDigestJson(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedLocale: locale,
      expectedCategory: category,
      expectedLimit: limit,
      maxLatencyMs,
      requestPath: digestJsonPath,
    });
    jsonProbeDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'ai_digest_json',
        label: 'REST ai-digest (JSON)',
        method: 'GET',
        requestPath: digestJsonPath,
        error,
      })
    );
  }

  // 3. REST ai-digest (Markdown) + parity
  let parity = {
    evaluated: false,
    countsMatch: false,
    canonicalHeaderMatch: false,
    linksMatch: false,
    freshnessMatch: false,
    mismatches: [],
  };
  try {
    const res = dryRun
      ? fixtures.aiDigestMarkdown
      : await performPacedFetch(`${validatedOrigin}${digestMdPath}`, {
          method: 'GET',
          headers: { Accept: 'text/markdown, text/plain' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateAiDigestMarkdown(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      jsonProbeDetails,
      maxLatencyMs,
      requestPath: digestMdPath,
    });
    parity = probe.details.parity;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'ai_digest_markdown',
        label: 'REST ai-digest (Markdown)',
        method: 'GET',
        requestPath: digestMdPath,
        error,
      })
    );
  }

  // 4. REST buy-or-wait
  try {
    const res = dryRun
      ? fixtures.buyOrWait
      : await performPacedFetch(`${validatedOrigin}${buyOrWaitPath}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          state: paceState,
          delayMs,
        });
    probes.push(
      evaluateBuyOrWait(res.body, {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedSlug: slug,
        expectedLocale: locale,
        maxLatencyMs,
        requestPath: buyOrWaitPath,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'buy_or_wait',
        label: 'REST buy-or-wait',
        method: 'GET',
        requestPath: buyOrWaitPath,
        error,
      })
    );
  }

  const allChecks = probes.flatMap((probe) =>
    probe.checks.map((check) => ({ probeId: probe.id, probeLabel: probe.label, ...check }))
  );
  const passedChecks = allChecks.filter((c) => c.pass).length;
  const failedChecks = allChecks.length - passedChecks;
  const violations = allChecks
    .filter((c) => !c.pass)
    .map(({ probeId, probeLabel, id, message, sample }) => ({
      probeId,
      probeLabel,
      rule: id,
      message,
      sample,
    }));

  const latencies = probes
    .map((p) => p.latencyMs)
    .filter((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  const avgLatency =
    latencies.length > 0
      ? roundMs(latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length)
      : null;

  const hygienePassed =
    probeChecksAllPassed(probes, {
      mcp_tools_list: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_json: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_markdown: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      buy_or_wait: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
    }) && allChecks.filter((c) => c.id.startsWith('hygiene_')).every((c) => c.pass);
  const canonicalUrlsPassed =
    probeChecksAllPassed(probes, {
      ai_digest_json: ['canonical_rate_urls'],
      ai_digest_markdown: ['canonical_rate_urls'],
      buy_or_wait: ['canonical_rate_url'],
    }) &&
    allChecks
      .filter((c) => c.id.startsWith('canonical_rate_url'))
      .every((c) => c.pass);
  const latencyWithinThreshold =
    probeChecksAllPassed(probes, {
      mcp_tools_list: ['latency_within_threshold'],
      ai_digest_json: ['latency_within_threshold'],
      ai_digest_markdown: ['latency_within_threshold'],
      buy_or_wait: ['latency_within_threshold'],
    }) &&
    allChecks
      .filter((c) => c.id === 'latency_within_threshold')
      .every((c) => c.pass);
  const parityPassed = Boolean(parity.evaluated) && (parity.mismatches?.length ?? 0) === 0;

  return {
    schemaVersion: '1.0',
    probeType: 'rate-ai-agent-contract-probe',
    generatedAt: new Date().toISOString(),
    mode: dryRun ? 'dry-run' : 'live',
    baseUrl: validatedOrigin,
    locale,
    category,
    limit,
    slug,
    thresholds: {
      expectedToolCount,
      maxLatencyMs,
      delayMs,
    },
    summary: {
      totalProbes: probes.length,
      passedProbes: probes.filter((p) => p.pass).length,
      totalChecks: allChecks.length,
      passedChecks,
      failedChecks,
      passRatePct: roundPct(passedChecks, allChecks.length),
      allPassed: failedChecks === 0 && probes.every((p) => p.pass),
      hygienePassed,
      canonicalUrlsPassed,
      parityPassed,
      latencyWithinThreshold,
      latencyMs: {
        min: latencies.length > 0 ? roundMs(latencies[0]) : null,
        avg: avgLatency,
        p50: computePercentile(latencies, 50),
        p95: computePercentile(latencies, 95),
        max: latencies.length > 0 ? roundMs(latencies[latencies.length - 1]) : null,
      },
    },
    parity,
    probes,
    violations,
  };
}

function parsePositiveInt(raw, flagName, fallback) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${flagName} must be a positive integer (got "${raw}").`);
  }
  return num;
}

function parseNonNegativeInt(raw, flagName, fallback) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${flagName} must be a non-negative integer (got "${raw}").`);
  }
  return num;
}

function parseNonNegativeNumber(raw, flagName, fallback) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${flagName} must be a non-negative number (got "${raw}").`);
  }
  return num;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'base-url': { type: 'string', default: DEFAULT_BASE_URL },
      'allow-host': { type: 'string', multiple: true, default: [] },
      'allow-localhost': { type: 'boolean', default: false },
      locale: { type: 'string', default: DEFAULT_LOCALE },
      category: { type: 'string', default: DEFAULT_CATEGORY },
      limit: { type: 'string', default: String(DEFAULT_LIMIT) },
      slug: { type: 'string', default: DEFAULT_SLUG },
      'expected-tools': { type: 'string', default: String(EXPECTED_MCP_TOOL_COUNT) },
      'max-latency-ms': { type: 'string', default: String(DEFAULT_MAX_LATENCY_MS) },
      'delay-ms': { type: 'string', default: String(DEFAULT_DELAY_MS) },
      'timeout-ms': { type: 'string', default: String(DEFAULT_TIMEOUT_MS) },
      'max-retries': { type: 'string', default: String(DEFAULT_MAX_RETRIES) },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(
      [
        'Usage: node run-agent-contract-probe.mjs [options]',
        '',
        'Options:',
        '  --dry-run                Run offline against built-in fixtures (zero network calls)',
        `  --base-url <url>         Target origin (default: ${DEFAULT_BASE_URL})`,
        '  --allow-host <host>      Additional allowed HTTPS hostname (repeatable)',
        '  --allow-localhost        Allow http://127.0.0.1 / localhost for local testing',
        '  --locale <vi|en>         Locale for digest and buy-or-wait (default: en)',
        '  --category <slug|all>    Category filter for ai-digest (default: all)',
        '  --limit <1..20>          Item limit for ai-digest (default: 5)',
        `  --slug <slug>            Product slug for buy-or-wait (default: ${DEFAULT_SLUG})`,
        `  --expected-tools <int>   Expected MCP tool count (default: ${EXPECTED_MCP_TOOL_COUNT})`,
        `  --max-latency-ms <ms>    Latency threshold per endpoint (default: ${DEFAULT_MAX_LATENCY_MS})`,
        `  --delay-ms <ms>          Pacing delay between live requests (default: ${DEFAULT_DELAY_MS})`,
        `  --timeout-ms <ms>        Per-request timeout (default: ${DEFAULT_TIMEOUT_MS})`,
        `  --max-retries <int>      Max retries on HTTP 429 (default: ${DEFAULT_MAX_RETRIES})`,
        '  --out <path>             Write JSON probe report to file',
      ].join('\n')
    );
    return;
  }

  const allowedHosts = [...DEFAULT_ALLOWLISTED_HOSTS, ...values['allow-host']];
  const report = await runAgentContractProbe({
    dryRun: values['dry-run'],
    baseUrl: values['base-url'],
    allowedHosts,
    allowLocalhost: values['allow-localhost'],
    locale: values.locale,
    category: values.category,
    limit: parsePositiveInt(values.limit, '--limit', DEFAULT_LIMIT),
    slug: values.slug,
    expectedToolCount: parsePositiveInt(
      values['expected-tools'],
      '--expected-tools',
      EXPECTED_MCP_TOOL_COUNT
    ),
    maxLatencyMs: parseNonNegativeNumber(
      values['max-latency-ms'],
      '--max-latency-ms',
      DEFAULT_MAX_LATENCY_MS
    ),
    delayMs: parseNonNegativeNumber(values['delay-ms'], '--delay-ms', DEFAULT_DELAY_MS),
    timeoutMs: parsePositiveInt(values['timeout-ms'], '--timeout-ms', DEFAULT_TIMEOUT_MS),
    maxRetries: parseNonNegativeInt(values['max-retries'], '--max-retries', DEFAULT_MAX_RETRIES),
  });

  if (values.out) {
    const outPath = assertSafeOutputPath(values.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[contract-probe] Wrote JSON report to ${outPath}`);
  }

  console.log(
    `[contract-probe] mode=${report.mode} base=${report.baseUrl} status=${report.summary.allPassed ? 'PASS' : 'FAIL'} checks=${report.summary.passedChecks}/${report.summary.totalChecks} (${report.summary.passRatePct}%) parity=${report.summary.parityPassed ? 'PASS' : 'FAIL'} latency(p50/p95/max)=${report.summary.latencyMs.p50 ?? 'n/a'}/${report.summary.latencyMs.p95 ?? 'n/a'}/${report.summary.latencyMs.max ?? 'n/a'}ms`
  );

  if (!report.summary.allPassed) {
    for (const v of report.violations) {
      console.error(`  - [${v.probeId}] ${v.rule}: ${v.message}`);
    }
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[contract-probe] Fatal error:', err.message);
    process.exitCode = 1;
  });
}
