#!/usr/bin/env node
// Live MCP/REST AI agent contract probe for Wave 192-195 surfaces (DOS/Rate#5996, DOS/Rate#6045).
//
// Read-only, zero-cost deterministic probe that verifies:
//   1. POST /api/mcp (`tools/list`) exposes `match_shopping_intent` and
//      `advise_buy_or_wait` with the expected 21 read-only tools.
//   2. POST /api/mcp (`prompts/list`, `prompts/get`) exposes 6 prompts incl.
//      `advise-buy-or-wait` and `verify-product-origin`, rendering cleanly for
//      default slug & locale.
//   3. POST /api/mcp (`resources/list`, `resources/read`) exposes 4 static
//      resources incl. `rate://digest/deals` and `rate://llms.txt` with strict
//      5-star, ASCII hyphen, and canonical https://rate.vn compliance.
//   4. POST /api/mcp (`resources/templates/list`) exposes >= 7 templates
//      containing all 7 baseline URI templates.
//   5. POST /api/mcp (`completion/complete`) returns the 19 Deal Radar
//      categories for `rate://digest/deals/{category}`.
//   6. GET /api/v1/rate/ai-digest (default + category=smartphones&limit=5) in
//      JSON and Markdown with exact parity and zero cross-category leakage.
//   7. GET /api/v1/rate/buy-or-wait returns a valid verdict/confidence/signals
//      schema with canonical https://rate.vn citation URLs.
//   8. GET /.well-known/agent-card.json and /.well-known/mcp/server-card.json
//      match live MCP parity (21 tools, 4 resources, 6 prompts, 9 templates,
//      read-only flags, `advise-buy-or-wait` skill, and hygiene invariants).
//
// Enforces strict HTTPS/allowlisted origin validation (no SSRF), disables
// redirects, tracks latency thresholds, paces sequential requests, and supports
// offline `--dry-run` fixture evaluation with zero network calls.

import { createHash } from 'node:crypto';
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
export const EXPECTED_MCP_PROMPT_COUNT = 6;
export const REQUIRED_MCP_PROMPTS = Object.freeze([
  'compare-products',
  'find-real-deals',
  'audit-merchant-trust',
  'build-shopping-plan',
  'advise-buy-or-wait',
  'verify-product-origin',
]);
export const EXPECTED_MCP_RESOURCE_COUNT = 4;
export const REQUIRED_MCP_RESOURCES = Object.freeze([
  'rate://llms.txt',
  'rate://catalog/categories',
  'rate://methodology/trust-model',
  'rate://digest/deals',
]);
export const BASELINE_MCP_RESOURCE_TEMPLATE_COUNT = 7;
export const BASELINE_MCP_RESOURCE_TEMPLATES = Object.freeze([
  'rate://product/{category}/{slug}',
  'rate://merchant/{id}',
  'rate://business/{slug}',
  'rate://versus/{slugA}-vs-{slugB}',
  'rate://categories/{slug}',
  'rate://chains/{slug}/branches',
  'rate://reviewers/{slug}',
]);
export const COMPLETION_DIGEST_URI_TEMPLATE = 'rate://digest/deals/{category}';
export const WAVE198_MCP_RESOURCE_TEMPLATE_COUNT = 8;
export const WAVE198_MCP_RESOURCE_TEMPLATES = Object.freeze([
  ...BASELINE_MCP_RESOURCE_TEMPLATES,
  COMPLETION_DIGEST_URI_TEMPLATE,
]);
export const ORIGIN_URI_TEMPLATE = 'rate://origin/{code}';
export const ORIGIN_PROMPT_NAME = 'verify-product-origin';
export const DEFAULT_ORIGIN_PROMPT_GTIN = '8935049500018';
export const DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED = '0901%2F234%2F567';
export const DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL = 'SN C02XYZ12345';
export const WAVE215_MCP_RESOURCE_TEMPLATE_COUNT = 9;
export const WAVE215_MCP_RESOURCE_TEMPLATES = Object.freeze([
  ...WAVE198_MCP_RESOURCE_TEMPLATES,
  ORIGIN_URI_TEMPLATE,
]);
export const EXPECTED_AGENT_COMPLETION_METHOD = 'completion/complete';
export const COMPLETION_PRODUCT_URI_TEMPLATE = 'rate://product/{category}/{slug}';
export const COMPLETION_BUSINESS_URI_TEMPLATE = 'rate://business/{slug}';
export const COMPLETION_VERSUS_URI_TEMPLATE = 'rate://versus/{slugA}-vs-{slugB}';
export const COMPLETION_PROMPT_BUILD_PLAN = 'build-shopping-plan';
export const COMPLETION_PROMPT_COMPARE_PRODUCTS = 'compare-products';
export const EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT = 19;
export const MAX_MCP_COMPLETION_VALUES = 100;
export const MAX_MCP_COMPLETION_VALUE_LENGTH = 160;
export const MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH = 200;
export const MAX_MCP_BUSINESS_SLUG_LENGTH = 80;
export const WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY = 'restaurants';
export const WAVE200_DEFAULT_BUSINESS_SPACE_QUERY = 'fpt retail';
export const WAVE200_DEFAULT_BUSINESS_VI_QUERY = 'công ty';
export const WAVE200_VI_GOAL_QUERIES = Object.freeze({
  phoneNfc: 'điện thoại',
  phoneNfd: 'điện thoại'.normalize('NFD'),
  ancNfc: 'chống ồn',
});
export const REQUIRED_DIGEST_COMPLETION_CATEGORIES = Object.freeze([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
]);
export const FORBIDDEN_DIGEST_COMPLETION_CATEGORIES = Object.freeze([
  'all',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);
export const REQUIRED_AGENT_CARD_SKILLS = Object.freeze([
  'match-shopping-intent',
  'advise-buy-or-wait',
  'verify-product-origin',
]);
export const MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS = 100;
export const DEFAULT_FILTERED_CATEGORY = 'smartphones';
export const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
export const CANONICAL_RATE_HOST = 'rate.vn';
export const DEFAULT_LOCALE = 'en';
export const DEFAULT_CATEGORY = 'all';
export const DEFAULT_LIMIT = 5;
export const DEFAULT_SLUG = 'apple-iphone-16-pro-max-256gb';
export const DEFAULT_COMBO_CART_ITEMS = Object.freeze([
  'apple-iphone-16-pro-max-256gb',
  'apple-airpods-pro-2',
]);
export const DEFAULT_ORIGIN_LOOKUP_GTIN = '8934563138165';
export const DEFAULT_ORIGIN_LOOKUP_IMEI = '356938035643809';
export const DEFAULT_ORIGIN_EVIDENCE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';
export const DEFAULT_ORIGIN_EVIDENCE_BAD_UID = 'not-a-valid-uid';
export const CANONICAL_API_ORIGIN = 'https://api.rate.vn';
export const CANONICAL_MCP_ORIGIN = 'https://mcp.rate.vn';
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
  'x-content-sha256',
  'x-rate-data-freshness',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-policy',
  'mcp-protocol-version',
  'retry-after',
]);

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CATEGORY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UNICODE_DASH_RE = /[\u2013\u2014]/;
const UNICODE_DASH_GLOBAL_RE = /[\u2013\u2014]/g;
const HTML_DASH_ENTITY_RE = /&(?:m|n)dash;/i;
const STAR_TEXT_RE = /^★\s*(\d+(?:[.,]\d+)?)$/;
const ITEM_SECTION_KEYS = Object.freeze([
  'genuineDeals',
  'fakeSaleTraps',
  'priceSpreadLeaders',
]);
const DIGEST_SECTION_KEYS = Object.freeze([
  'genuineDeals',
  'fakeSaleTraps',
  'priceSpreadLeaders',
  'categoryCounts',
]);
const MARKDOWN_LINK_RE = /\[[^\]]*\]\(([^)\s]+)\)/g;
const BARE_URL_RE =
  /(?:^|[\s<>"'(\[`*|])(https?:\/\/(?:\[[0-9a-fA-F:.%]+\][^\s<>"')\]`]*|[^\s<>"')\]`]+))/gi;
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

function isAllowedLlmsTxtLink(rawUrl) {
  if (isCanonicalRateUrl(rawUrl)) return true;
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.startsWith('//')) {
    return false;
  }
  if (trimmed === 'https://github.com/DOS/Rate') {
    return true;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === 'api.rate.vn' &&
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

function stripTrailingUrlPunctuation(rawUrl) {
  let end = rawUrl.length;
  while (end > 0 && '.,;:!?*|'.includes(rawUrl[end - 1])) {
    end -= 1;
  }
  return rawUrl.slice(0, end);
}

const GFM_DELIMITER_CELL_RE = /^:?-+:?$/;
const GFM_NON_TABLE_BLOCK_RE = /^(?:`{3}|~{3}|#{1,6}(?:[ \t]|$))/;
const COMMONMARK_HTML_BLOCK_TYPE1_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const COMMONMARK_HTML_BLOCK_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const COMMONMARK_HTML_BLOCK_TYPE4_RE = /^<![A-Za-z]/;
const COMMONMARK_HTML_BLOCK_TYPE6_RE =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i;

function isAsciiAlphaChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

function isAsciiAlnumOrHyphen(ch) {
  return isAsciiAlphaChar(ch) || (ch >= '0' && ch <= '9') || ch === '-';
}

function isHtmlAttrNameStart(ch) {
  return isAsciiAlphaChar(ch) || ch === '_' || ch === ':';
}

function isHtmlAttrNameChar(ch) {
  return isAsciiAlnumOrHyphen(ch) || ch === '_' || ch === '.' || ch === ':';
}

function isUnquotedHtmlAttrValChar(ch) {
  return (
    ch !== ' ' &&
    ch !== '\t' &&
    ch !== '"' &&
    ch !== "'" &&
    ch !== '=' &&
    ch !== '<' &&
    ch !== '>' &&
    ch !== '`'
  );
}

function isCommonMarkHtmlBlockType7Start(line) {
  const len = line.length;
  if (len < 3 || line[0] !== '<') return false;
  let i = 1;
  if (line[1] === '/') {
    i = 2;
    if (i >= len || !isAsciiAlphaChar(line[i])) return false;
    while (i < len && isAsciiAlnumOrHyphen(line[i])) i += 1;
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i >= len || line[i] !== '>') return false;
    i += 1;
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
    return i === len;
  }
  if (!isAsciiAlphaChar(line[i])) return false;
  const nameStart = i;
  while (i < len && isAsciiAlnumOrHyphen(line[i])) i += 1;
  const tagName = line.slice(nameStart, i).toLowerCase();
  if (
    tagName === 'pre' ||
    tagName === 'script' ||
    tagName === 'style' ||
    tagName === 'textarea'
  ) {
    return false;
  }
  while (true) {
    let wsCount = 0;
    while (i < len && (line[i] === ' ' || line[i] === '\t')) {
      i += 1;
      wsCount += 1;
    }
    if (i >= len) return false;
    if (line[i] === '/') {
      i += 1;
      break;
    }
    if (line[i] === '>') {
      break;
    }
    if (wsCount === 0 || !isHtmlAttrNameStart(line[i])) return false;
    while (i < len && isHtmlAttrNameChar(line[i])) i += 1;
    const afterAttrName = i;
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i < len && line[i] === '=') {
      i += 1;
      while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
      if (i >= len) return false;
      if (line[i] === "'" || line[i] === '"') {
        const quote = line[i];
        const closeIdx = line.indexOf(quote, i + 1);
        if (closeIdx === -1) return false;
        i = closeIdx + 1;
      } else {
        const valStart = i;
        while (i < len && isUnquotedHtmlAttrValChar(line[i])) i += 1;
        if (i === valStart) return false;
      }
    } else {
      i = afterAttrName;
    }
  }
  if (i >= len || line[i] !== '>') return false;
  i += 1;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i === len;
}

function matchCommonMarkHtmlBlockStart(line, { allowType7 = false } = {}) {
  if (typeof line !== 'string' || line.length < 2 || line[0] !== '<') return null;
  if (COMMONMARK_HTML_BLOCK_TYPE1_RE.test(line)) return 1;
  if (line.startsWith('<!--')) return 2;
  if (line.startsWith('<?')) return 3;
  if (COMMONMARK_HTML_BLOCK_TYPE4_RE.test(line)) return 4;
  if (line.startsWith('<![CDATA[')) return 5;
  if (COMMONMARK_HTML_BLOCK_TYPE6_RE.test(line)) return 6;
  if (allowType7 && isCommonMarkHtmlBlockType7Start(line)) return 7;
  return null;
}

function isCommonMarkHtmlBlockEnd(blockType, content) {
  switch (blockType) {
    case 1:
      return COMMONMARK_HTML_BLOCK_TYPE1_END_RE.test(content);
    case 2:
      return content.includes('-->');
    case 3:
      return content.includes('?>');
    case 4:
      return content.includes('>');
    case 5:
      return content.includes(']]>');
    case 6:
    case 7:
      return false;
    default:
      return false;
  }
}

function trimAsciiWs(str) {
  let start = 0;
  let end = str.length;
  while (start < end && (str[start] === ' ' || str[start] === '\t')) start += 1;
  while (end > start && (str[end - 1] === ' ' || str[end - 1] === '\t')) end -= 1;
  return str.slice(start, end);
}

function countLeadingIndentSpaces(str, startCol = 0) {
  let col = startCol;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === ' ') {
      col += 1;
      i += 1;
    } else if (ch === '\t') {
      col += 4 - (col % 4);
      i += 1;
    } else {
      break;
    }
  }
  return { spaces: col - startCol, offset: i };
}

function matchOpeningFence(afterIndent, indentSpaces) {
  if (indentSpaces > 3 || afterIndent.length < 3) return null;
  const ch = afterIndent[0];
  if (ch !== '`' && ch !== '~') return null;
  let runLen = 0;
  while (runLen < afterIndent.length && afterIndent[runLen] === ch) {
    runLen += 1;
  }
  if (runLen < 3) return null;
  if (ch === '`' && afterIndent.indexOf('`', runLen) !== -1) return null;
  return { char: ch, len: runLen };
}

function isClosingFence(afterIndent, indentSpaces, openFence) {
  if (indentSpaces < 0 || indentSpaces > 3 || afterIndent.length < openFence.len) return false;
  if (afterIndent[0] !== openFence.char) return false;
  let runLen = 0;
  while (runLen < afterIndent.length && afterIndent[runLen] === openFence.char) {
    runLen += 1;
  }
  if (runLen < openFence.len) return false;
  for (let i = runLen; i < afterIndent.length; i += 1) {
    if (afterIndent[i] !== ' ' && afterIndent[i] !== '\t') return false;
  }
  return true;
}

function isThematicBreak(afterIndent) {
  if (afterIndent.length < 3) return false;
  const marker = afterIndent[0];
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (let i = 0; i < afterIndent.length; i += 1) {
    const ch = afterIndent[i];
    if (ch === marker) {
      count += 1;
    } else if (ch !== ' ' && ch !== '\t') {
      return false;
    }
  }
  return count >= 3;
}

function parseListMarkerIndent(afterIndent, baseIndent, startCol = baseIndent) {
  if (baseIndent > 3 || afterIndent.length === 0 || isThematicBreak(afterIndent)) return null;
  let i = 0;
  const ch = afterIndent[0];
  if (ch === '-' || ch === '*' || ch === '+') {
    i = 1;
  } else if (ch >= '0' && ch <= '9') {
    while (i < afterIndent.length && i < 9 && afterIndent[i] >= '0' && afterIndent[i] <= '9') {
      i += 1;
    }
    if (i === afterIndent.length || (afterIndent[i] !== '.' && afterIndent[i] !== ')')) {
      return null;
    }
    i += 1;
  } else {
    return null;
  }
  if (i === afterIndent.length) {
    return {
      listIndent: baseIndent + i + 1,
      extraSpaces: 0,
      rest: '',
      endCol: startCol + i + 1,
    };
  }
  if (afterIndent[i] !== ' ' && afterIndent[i] !== '\t') {
    return null;
  }
  const wsStart = i;
  let col = startCol + wsStart;
  let wsWidth = 0;
  while (i < afterIndent.length && (afterIndent[i] === ' ' || afterIndent[i] === '\t')) {
    const step = afterIndent[i] === '\t' ? 4 - (col % 4) : 1;
    wsWidth += step;
    col += step;
    i += 1;
  }
  const rest = afterIndent.slice(i);
  const isEmptyItem = rest.length === 0;
  const usedWs = isEmptyItem || wsWidth > 4 ? 1 : wsWidth;
  const extraSpaces = isEmptyItem ? 0 : wsWidth > 4 ? wsWidth - 1 : 0;
  return {
    listIndent: baseIndent + wsStart + usedWs,
    extraSpaces,
    rest,
    endCol: col,
  };
}

function hasEvenBackslashesBefore(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function isCellBoundaryMarker(ch) {
  return ch === ' ' || ch === '\t' || ch === '*' || ch === '_' || ch === '~' || ch === '`';
}

function hasCellOpeningPipeBefore(text, gapStart, rawStart) {
  let i = rawStart - 1;
  while (i >= gapStart && isCellBoundaryMarker(text[i])) {
    i -= 1;
  }
  return i >= gapStart && text[i] === '|' && hasEvenBackslashesBefore(text, i);
}

function getLineBounds(text, pos) {
  const start = text.lastIndexOf('\n', pos) + 1;
  const endRaw = text.indexOf('\n', start);
  return { start, end: endRaw === -1 ? text.length : endRaw };
}

function parseBlockquotePrefix(text, start, end, { maxDepth = Infinity, listStacks = null } = {}) {
  let depth = 0;
  const indents = [];
  let i = start;
  let col = 0;
  let virtualSpaces = 0;
  let outerPopped = false;
  while (i < end && depth < maxDepth) {
    let j = i;
    let c = col;
    let v = virtualSpaces;
    while (j < end || v > 0) {
      if (v > 0) {
        c += 1;
        v -= 1;
      } else if (text[j] === ' ') {
        c += 1;
        j += 1;
      } else if (text[j] === '\t') {
        c += 4 - (c % 4);
        j += 1;
      } else {
        break;
      }
    }
    const stack = outerPopped ? null : listStacks?.get(depth);
    const activeIndent = stack && stack.length > 0 ? stack[stack.length - 1] : 0;
    const leadIndent = c - col;
    let effectiveIndent = 0;
    if (stack) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s] <= leadIndent) {
          effectiveIndent = stack[s];
          break;
        }
      }
    }
    if (j < end && text[j] === '>' && leadIndent - effectiveIndent <= 3) {
      if (effectiveIndent < activeIndent) {
        outerPopped = true;
      }
      indents.push(leadIndent);
      depth += 1;
      c += 1;
      j += 1;
      if (j < end) {
        if (text[j] === ' ') {
          c += 1;
          j += 1;
        } else if (text[j] === '\t') {
          const tabWidth = 4 - (c % 4);
          c += 1;
          j += 1;
          v = tabWidth - 1;
        }
      }
      i = j;
      col = c;
      virtualSpaces = v;
    } else {
      break;
    }
  }
  if (depth === 0) return { depth: 0, length: 0, col: 0, virtualSpaces: 0, indents: [] };
  return { depth, length: i - start, col, virtualSpaces, indents };
}

function hasUnescapedPipe(text, start, end) {
  let backslashes = 0;
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      backslashes += 1;
    } else {
      if (ch === '|' && backslashes % 2 === 0) {
        return true;
      }
      backslashes = 0;
    }
  }
  return false;
}

function isGfmTableDelimiterContent(trimmedContent) {
  let s = trimmedContent;
  if (!s) return false;
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = s.split('|');
  if (cells.length < 2) return false;
  for (let i = 0; i < cells.length; i += 1) {
    if (!GFM_DELIMITER_CELL_RE.test(trimAsciiWs(cells[i]))) {
      return false;
    }
  }
  return true;
}

function isGfmTableCandidateContent(
  text,
  contentStart,
  lineTextEnd,
  trimmedContent,
  isIndentedCode = false
) {
  if (isIndentedCode || !trimmedContent || GFM_NON_TABLE_BLOCK_RE.test(trimmedContent)) {
    return false;
  }
  return hasUnescapedPipe(text, contentStart, lineTextEnd);
}

const MAX_SAME_LINE_LIST_DEPTH = 32;

export function buildGfmTableLineStates(text) {
  const states = new Map();
  let openFence = null;
  let openHtmlBlock = null;
  let tableState = 'none';
  let tableBqDepth = -1;
  let pendingHeaderStart = -1;
  const listStacks = new Map();
  let prevBqDepth = 0;
  let prevPara = null;
  let emptyListItemBqDepth = -1;

  function getListStack(depth) {
    let stack = listStacks.get(depth);
    if (!stack) {
      stack = [];
      listStacks.set(depth, stack);
    }
    return stack;
  }

  function clearDeeperListStacks(maxDepth) {
    for (const d of listStacks.keys()) {
      if (d > maxDepth) {
        listStacks.delete(d);
      }
    }
  }

  function parseListOpenedBlockquote(rest, startCol) {
    let count = 0;
    let i = 0;
    let col = startCol;
    let virtualSpaces = 0;
    let nestedListDepth = 0;
    const len = rest.length;
    while (i < len) {
      let j = i;
      let c = col;
      let v = virtualSpaces;
      while (j < len || v > 0) {
        if (v > 0) {
          c += 1;
          v -= 1;
        } else if (rest[j] === ' ') {
          c += 1;
          j += 1;
        } else if (rest[j] === '\t') {
          c += 4 - (c % 4);
          j += 1;
        } else {
          break;
        }
      }
      const leadIndent = c - col;
      if (j < len && rest[j] === '>' && leadIndent <= 3) {
        count += 1;
        c += 1;
        j += 1;
        if (j < len) {
          if (rest[j] === ' ') {
            c += 1;
            j += 1;
          } else if (rest[j] === '\t') {
            const tabWidth = 4 - (c % 4);
            c += 1;
            j += 1;
            v = tabWidth - 1;
          }
        }
        i = j;
        col = c;
        virtualSpaces = v;
        continue;
      }
      if (nestedListDepth < MAX_SAME_LINE_LIST_DEPTH && leadIndent <= 3) {
        const nextList = parseListMarkerIndent(rest.slice(j), leadIndent, c);
        if (nextList !== null) {
          nestedListDepth += 1;
          if (nextList.rest.length === 0 || nextList.extraSpaces > 3) {
            return { count, isNonPara: true };
          }
          i = len - nextList.rest.length;
          col = nextList.endCol;
          virtualSpaces = 0;
          continue;
        }
      }
      break;
    }
    const trailing = rest.slice(i);
    const trimmedTrailing = trimAsciiWs(trailing);
    const indent = countLeadingIndentSpaces(trailing, col + virtualSpaces);
    const innerIndent = virtualSpaces + indent.spaces;
    const afterInnerIndent = trailing.slice(indent.offset);
    const isEmpty = count > 0 && trimmedTrailing.length === 0;
    const isIndentedCode = count > 0 && trimmedTrailing.length > 0 && innerIndent >= 4;
    const isNonPara =
      count > 0 &&
      (isEmpty ||
        isIndentedCode ||
        isThematicBreak(trimmedTrailing) ||
        matchOpeningFence(afterInnerIndent, innerIndent) !== null ||
        /^#{1,6}(?:[ \t]|$)/.test(trimmedTrailing) ||
        matchCommonMarkHtmlBlockStart(trimmedTrailing, { allowType7: true }) !== null);
    return { count, isNonPara };
  }

  let lineStart = 0;
  const len = text.length;
  while (lineStart <= len) {
    const nextNl = text.indexOf('\n', lineStart);
    const lineEnd = nextNl === -1 ? len : nextNl;
    const lineTextEnd = lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;

    const activeBlockBqDepth = openFence?.bqDepth ?? openHtmlBlock?.bqDepth ?? null;
    let bq = parseBlockquotePrefix(
      text,
      lineStart,
      lineTextEnd,
      activeBlockBqDepth !== null ? { maxDepth: activeBlockBqDepth, listStacks } : { listStacks }
    );
    let contentStart = lineStart + bq.length;
    let rawContent = text.slice(contentStart, lineTextEnd);
    let trimmedContent = trimAsciiWs(rawContent);
    let indentInfo = countLeadingIndentSpaces(rawContent, bq.col + bq.virtualSpaces);
    let lineIndent = bq.virtualSpaces + indentInfo.spaces;
    let contentStartCol = bq.col + lineIndent;
    let afterIndent = rawContent.slice(indentInfo.offset);

    if (openFence !== null) {
      let exitedOuterBqList = false;
      const checkDepth = Math.min(bq.depth, openFence.bqDepth);
      for (let d = 0; d < checkDepth; d += 1) {
        const outerStack = listStacks.get(d);
        if (
          outerStack &&
          outerStack.length > 0 &&
          bq.indents[d] < outerStack[outerStack.length - 1]
        ) {
          exitedOuterBqList = true;
          break;
        }
      }
      if (
        bq.depth < openFence.bqDepth ||
        exitedOuterBqList ||
        (openFence.listIndent > 0 &&
          trimmedContent.length > 0 &&
          lineIndent < openFence.listIndent)
      ) {
        const exitedAtSameDepth = bq.depth === openFence.bqDepth;
        openFence = null;
        if (exitedAtSameDepth) {
          bq = parseBlockquotePrefix(text, lineStart, lineTextEnd, { listStacks });
          contentStart = lineStart + bq.length;
          rawContent = text.slice(contentStart, lineTextEnd);
          trimmedContent = trimAsciiWs(rawContent);
          indentInfo = countLeadingIndentSpaces(rawContent, bq.col + bq.virtualSpaces);
          lineIndent = bq.virtualSpaces + indentInfo.spaces;
          contentStartCol = bq.col + lineIndent;
          afterIndent = rawContent.slice(indentInfo.offset);
        }
      } else {
        if (
          bq.depth === openFence.bqDepth &&
          isClosingFence(afterIndent, lineIndent - openFence.listIndent, openFence)
        ) {
          openFence = null;
        }
        states.set(lineStart, {
          state: 'none',
          inFence: true,
          isCandidate: false,
          bqLen: bq.length,
          startsWithPipe: false,
        });
        tableState = 'none';
        tableBqDepth = -1;
        pendingHeaderStart = -1;
        prevPara = null;
        emptyListItemBqDepth = -1;
        if (nextNl === -1) break;
        lineStart = nextNl + 1;
        continue;
      }
    }

    if (openHtmlBlock !== null) {
      let exitedOuterBqList = false;
      const checkDepth = Math.min(bq.depth, openHtmlBlock.bqDepth);
      for (let d = 0; d < checkDepth; d += 1) {
        const outerStack = listStacks.get(d);
        if (
          outerStack &&
          outerStack.length > 0 &&
          bq.indents[d] < outerStack[outerStack.length - 1]
        ) {
          exitedOuterBqList = true;
          break;
        }
      }
      if (
        bq.depth < openHtmlBlock.bqDepth ||
        exitedOuterBqList ||
        (openHtmlBlock.listIndent > 0 &&
          trimmedContent.length > 0 &&
          lineIndent < openHtmlBlock.listIndent)
      ) {
        const exitedAtSameDepth = bq.depth === openHtmlBlock.bqDepth;
        openHtmlBlock = null;
        if (exitedAtSameDepth) {
          bq = parseBlockquotePrefix(text, lineStart, lineTextEnd, { listStacks });
          contentStart = lineStart + bq.length;
          rawContent = text.slice(contentStart, lineTextEnd);
          trimmedContent = trimAsciiWs(rawContent);
          indentInfo = countLeadingIndentSpaces(rawContent, bq.col + bq.virtualSpaces);
          lineIndent = bq.virtualSpaces + indentInfo.spaces;
          contentStartCol = bq.col + lineIndent;
          afterIndent = rawContent.slice(indentInfo.offset);
        }
      } else if (
        (openHtmlBlock.type === 6 || openHtmlBlock.type === 7) &&
        trimmedContent.length === 0
      ) {
        openHtmlBlock = null;
      } else {
        if (
          bq.depth === openHtmlBlock.bqDepth &&
          isCommonMarkHtmlBlockEnd(openHtmlBlock.type, trimmedContent)
        ) {
          openHtmlBlock = null;
        }
        states.set(lineStart, {
          state: 'none',
          inFence: false,
          isCandidate: false,
          bqLen: bq.length,
          startsWithPipe: false,
        });
        tableState = 'none';
        tableBqDepth = -1;
        pendingHeaderStart = -1;
        prevPara = null;
        emptyListItemBqDepth = -1;
        if (nextNl === -1) break;
        lineStart = nextNl + 1;
        continue;
      }
    }

    if (bq.depth < prevBqDepth) {
      clearDeeperListStacks(bq.depth);
    }
    if (bq.depth > 0) {
      for (let d = 0; d < bq.depth; d += 1) {
        const outerStack = listStacks.get(d);
        if (outerStack) {
          let poppedOuter = false;
          while (outerStack.length > 0 && bq.indents[d] < outerStack[outerStack.length - 1]) {
            outerStack.pop();
            poppedOuter = true;
          }
          if (poppedOuter) {
            clearDeeperListStacks(d);
            prevPara = null;
            emptyListItemBqDepth = -1;
            tableState = 'none';
            tableBqDepth = -1;
            pendingHeaderStart = -1;
            break;
          }
        }
      }
    }
    prevBqDepth = bq.depth;

    const listStack = getListStack(bq.depth);
    if (emptyListItemBqDepth !== -1) {
      if (
        trimmedContent.length === 0 &&
        bq.depth === emptyListItemBqDepth &&
        listStack.length > 0
      ) {
        listStack.pop();
      }
      emptyListItemBqDepth = -1;
    }
    const poppedIndents = [];
    if (trimmedContent.length > 0) {
      while (listStack.length > 0 && lineIndent < listStack[listStack.length - 1]) {
        poppedIndents.push(listStack.pop());
      }
    }
    const sameBqAsPrevPara = prevPara !== null && prevPara.bqDepth === bq.depth;
    const isLazyParaContinuation = prevPara !== null && bq.depth <= prevPara.bqDepth;
    const sameContainerAsPrevPara =
      sameBqAsPrevPara &&
      prevPara.listDepth === listStack.length &&
      poppedIndents.length === 0;
    const baseListIndent = listStack.length > 0 ? listStack[listStack.length - 1] : 0;
    const relIndent = lineIndent - baseListIndent;

    let opened = null;
    let openedListIndent = 0;
    let lastListRest = '';
    let lastListExtraSpaces = 0;
    let lastListRestEmpty = false;
    let lastListEndCol = contentStartCol;
    const pushedListIndents = [];
    if (relIndent >= 0) {
      opened = matchOpeningFence(afterIndent, relIndent);
      if (opened !== null) {
        openedListIndent = baseListIndent;
      } else {
        let curAfter = afterIndent;
        let curBase = relIndent;
        let curCol = contentStartCol;
        let accumListIndent = 0;
        let nestedDepth = 0;
        while (nestedDepth < MAX_SAME_LINE_LIST_DEPTH) {
          const nextList = parseListMarkerIndent(curAfter, curBase, curCol);
          if (nextList === null) break;
          if (
            nestedDepth === 0 &&
            nextList.rest.length === 0 &&
            sameContainerAsPrevPara
          ) {
            break;
          }
          nestedDepth += 1;
          accumListIndent += nextList.listIndent;
          pushedListIndents.push(baseListIndent + accumListIndent);
          lastListRest = nextList.rest;
          lastListExtraSpaces = nextList.extraSpaces;
          lastListRestEmpty = nextList.rest.length === 0;
          lastListEndCol = nextList.endCol;
          opened = matchOpeningFence(nextList.rest, nextList.extraSpaces);
          if (opened !== null) {
            openedListIndent = baseListIndent + accumListIndent;
            break;
          }
          if (nextList.extraSpaces > 3 || nextList.rest.length === 0) break;
          curAfter = nextList.rest;
          curBase = nextList.extraSpaces;
          curCol = nextList.endCol;
        }
      }
    }
    if (opened !== null) {
      for (const indent of pushedListIndents) {
        listStack.push(indent);
      }
      openFence = {
        char: opened.char,
        len: opened.len,
        bqDepth: bq.depth,
        listIndent: openedListIndent,
      };
      states.set(lineStart, {
        state: 'none',
        inFence: true,
        isCandidate: false,
        bqLen: bq.length,
        startsWithPipe: false,
      });
      tableState = 'none';
      tableBqDepth = -1;
      pendingHeaderStart = -1;
      prevPara = null;
      if (nextNl === -1) break;
      lineStart = nextNl + 1;
      continue;
    }

    const hasPushedList = pushedListIndents.length > 0;
    const paraText = hasPushedList ? trimAsciiWs(lastListRest) : trimmedContent;
    const withinBlockIndent = hasPushedList ? lastListExtraSpaces <= 3 : relIndent <= 3;
    const canStartType7 =
      hasPushedList || prevPara === null || bq.depth > prevPara.bqDepth;
    const htmlBlockType = withinBlockIndent
      ? matchCommonMarkHtmlBlockStart(paraText, { allowType7: canStartType7 })
      : null;
    const isHtmlBlockStart = htmlBlockType !== null;
    const isIndentedCode = hasPushedList
      ? lastListExtraSpaces > 3
      : relIndent >= 4 && !isLazyParaContinuation;
    const isCandidate = isGfmTableCandidateContent(
      text,
      contentStart,
      lineTextEnd,
      trimmedContent,
      isIndentedCode || isHtmlBlockStart
    );
    const isDelimiter = isCandidate && isGfmTableDelimiterContent(trimmedContent);
    const isTableBody =
      tableState === 'body' &&
      bq.depth === tableBqDepth &&
      isCandidate &&
      !hasPushedList &&
      poppedIndents.length === 0;
    const isTableDelimiter =
      tableState === 'pending-header' &&
      bq.depth === tableBqDepth &&
      isDelimiter &&
      relIndent < 4 &&
      poppedIndents.length === 0;
    if (!isTableBody && !isTableDelimiter) {
      for (const indent of pushedListIndents) {
        listStack.push(indent);
      }
    }
    const startsWithPipe = trimmedContent.startsWith('|');

    if (isTableBody) {
      states.set(lineStart, {
        state: 'body',
        inFence: false,
        isCandidate: true,
        bqLen: bq.length,
        startsWithPipe,
      });
    } else if (isTableDelimiter) {
      const prevMeta = states.get(pendingHeaderStart);
      if (prevMeta) {
        prevMeta.state = 'header';
      }
      states.set(lineStart, {
        state: 'delimiter',
        inFence: false,
        isCandidate: true,
        bqLen: bq.length,
        startsWithPipe,
      });
      tableState = 'body';
      pendingHeaderStart = -1;
    } else if (isCandidate && !isDelimiter) {
      states.set(lineStart, {
        state: 'none',
        inFence: false,
        isCandidate: true,
        bqLen: bq.length,
        startsWithPipe,
      });
      tableState = 'pending-header';
      tableBqDepth = bq.depth;
      pendingHeaderStart = lineStart;
    } else {
      states.set(lineStart, {
        state: 'none',
        inFence: false,
        isCandidate: false,
        bqLen: bq.length,
        startsWithPipe: false,
      });
      tableState = 'none';
      tableBqDepth = -1;
      pendingHeaderStart = -1;
    }

    const listOpenedBq =
      hasPushedList && !isIndentedCode && lastListRest[0] === '>'
        ? parseListOpenedBlockquote(lastListRest, lastListEndCol)
        : null;
    const isSetextUnderline =
      sameContainerAsPrevPara && /^(?:=+|-+)$/.test(trimmedContent);
    const isEmptyListMarker = hasPushedList && lastListRestEmpty;
    const isNonParaBlock =
      trimmedContent.length === 0 ||
      isTableBody ||
      isTableDelimiter ||
      isSetextUnderline ||
      isThematicBreak(hasPushedList ? lastListRest : afterIndent) ||
      GFM_NON_TABLE_BLOCK_RE.test(paraText) ||
      isHtmlBlockStart ||
      isEmptyListMarker ||
      isIndentedCode ||
      listOpenedBq?.isNonPara === true;
    if (!isNonParaBlock && !hasPushedList && isLazyParaContinuation && poppedIndents.length > 0) {
      // Lazy paragraph continuation keeps enclosing list items open (CommonMark 4.8).
      for (let i = poppedIndents.length - 1; i >= 0; i -= 1) {
        listStack.push(poppedIndents[i]);
      }
    }
    const isLazyExit =
      !isNonParaBlock && !hasPushedList && prevPara !== null && bq.depth < prevPara.bqDepth;
    const effectiveBqDepth = listOpenedBq ? bq.depth + listOpenedBq.count : bq.depth;
    prevPara = isNonParaBlock
      ? null
      : isLazyExit
        ? prevPara
        : {
            bqDepth: effectiveBqDepth,
            listDepth: listOpenedBq
              ? (listStacks.get(effectiveBqDepth)?.length ?? 0)
              : listStack.length,
          };
    if (isEmptyListMarker) {
      emptyListItemBqDepth = bq.depth;
    }
    if (isHtmlBlockStart && !isCommonMarkHtmlBlockEnd(htmlBlockType, paraText)) {
      openHtmlBlock = {
        type: htmlBlockType,
        bqDepth: bq.depth,
        listIndent: listStack.length > 0 ? listStack[listStack.length - 1] : 0,
      };
    }

    if (nextNl === -1) break;
    lineStart = nextNl + 1;
  }
  return states;
}

function findSafePipeBoundary(
  rawUrl,
  {
    requireFollowingUrl = false,
    allowGfmTablePipe = false,
    allowBareOriginTablePipe = false,
  } = {}
) {
  const schemeSep = rawUrl.indexOf('://');
  if (schemeSep === -1) return -1;
  const afterScheme = schemeSep + 3;
  let authEnd = rawUrl.length;
  let queryOrFragStart = rawUrl.length;
  for (let i = afterScheme; i < rawUrl.length; i += 1) {
    const ch = rawUrl[i];
    if (authEnd === rawUrl.length && (ch === '/' || ch === '?' || ch === '#')) {
      authEnd = i;
    }
    if (ch === '?' || ch === '#') {
      queryOrFragStart = i;
      break;
    }
  }
  const atInAuthorityIdx = rawUrl.indexOf('@', afterScheme);
  const hasAtInAuthority = atInAuthorityIdx !== -1 && atInAuthorityIdx < authEnd;
  let backslashes = 0;
  for (let i = afterScheme; i < rawUrl.length; i += 1) {
    const ch = rawUrl[i];
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    const isUnescaped = backslashes % 2 === 0;
    backslashes = 0;
    if (ch !== '|' || !isUnescaped) {
      continue;
    }
    const inAuthority = i < authEnd;
    if (inAuthority && hasAtInAuthority) {
      continue;
    }
    if (requireFollowingUrl) {
      if (inAuthority) {
        if (allowBareOriginTablePipe) return i;
      } else if (allowGfmTablePipe) {
        return i;
      }
      if (i < queryOrFragStart && /^\|[*`]*https?:\/\//i.test(rawUrl.slice(i))) {
        return i;
      }
      continue;
    }
    return i;
  }
  return -1;
}

function extractBareUrls(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const urls = [];
  const re = new RegExp(BARE_URL_RE.source, BARE_URL_RE.flags);
  let tableLineStates = null;
  let currentLineStart = -1;
  let currentLineEnd = -1;
  let currentLineMeta = null;
  let lineHasTablePipe = false;
  let gapStart = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const raw = match[1];
    const prefixLen = match[0].length - raw.length;
    const rawStart = match.index + prefixLen;
    let candidate = raw;
    if (currentLineStart === -1 || rawStart < currentLineStart || rawStart > currentLineEnd) {
      if (tableLineStates === null) {
        tableLineStates = buildGfmTableLineStates(text);
      }
      const bounds = getLineBounds(text, rawStart);
      currentLineStart = bounds.start;
      currentLineEnd = bounds.end;
      currentLineMeta = tableLineStates.get(currentLineStart) ?? {
        state: 'none',
        inFence: false,
        isCandidate: false,
        bqLen: 0,
        startsWithPipe: false,
      };
      lineHasTablePipe = false;
      gapStart = currentLineStart + Math.min(currentLineMeta.bqLen, rawStart - currentLineStart);
    }
    const lineIsGfmTable =
      currentLineMeta.state === 'header' || currentLineMeta.state === 'body';
    const lineIsGfmBody = currentLineMeta.state === 'body';
    let effectiveLineHasTablePipe = false;
    if (lineIsGfmTable) {
      if (!lineHasTablePipe && gapStart < rawStart) {
        if (hasUnescapedPipe(text, gapStart, rawStart)) {
          lineHasTablePipe = true;
        }
      }
      effectiveLineHasTablePipe = lineHasTablePipe;
    } else if (currentLineMeta.isCandidate && currentLineMeta.state === 'none') {
      effectiveLineHasTablePipe = currentLineMeta.startsWithPipe
        ? true
        : gapStart < rawStart && hasCellOpeningPipeBefore(text, gapStart, rawStart);
    }
    const pipeCut = findSafePipeBoundary(raw, {
      requireFollowingUrl: !effectiveLineHasTablePipe,
      allowGfmTablePipe: lineIsGfmTable,
      allowBareOriginTablePipe: lineIsGfmBody,
    });
    if (pipeCut !== -1) {
      candidate = raw.slice(0, pipeCut);
      re.lastIndex = rawStart + pipeCut;
      gapStart = rawStart + pipeCut;
    } else {
      gapStart = rawStart + raw.length;
    }
    urls.push(stripTrailingUrlPunctuation(candidate));
  }
  return urls;
}

/**
 * Returns true only when text contains a Markdown link or bare URL that parses
 * as a canonical https://rate.vn URL (no credentials, foreign host, or bad port).
 */
export function hasCanonicalRateOriginUrl(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const candidate of extractMarkdownLinks(text)) {
    if (isCanonicalRateUrl(candidate)) return true;
  }
  for (const candidate of extractBareUrls(text)) {
    if (isCanonicalRateUrl(candidate)) return true;
  }
  return false;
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
    .replace(UNICODE_DASH_GLOBAL_RE, '-');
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
      safe[name] = redactProbeText(sanitizeHeaderValue(val), 256);
    }
  }
  return safe;
}

function safeFormatValue(value) {
  if (typeof value === 'string') return value;
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  if (typeof value === 'symbol') {
    return value.description ? `Symbol(${value.description})` : 'Symbol()';
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return serialized;
  } catch {
    // Circular or unserializable object; fall through to tag representation.
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[unformattable]';
  }
}

function serializeRawPayloadForHygiene(raw) {
  if (typeof raw === 'string') {
    return { text: raw, error: null };
  }
  const value = raw ?? null;
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return { text: String(value), error: null };
  }
  if (typeof value === 'symbol') {
    return {
      text: '',
      error: 'serialization_error: symbol payload cannot be scanned for hygiene',
    };
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return {
        text: '',
        error: 'serialization_error: undefined JSON payload cannot be scanned for hygiene',
      };
    }
    return { text: serialized, error: null };
  } catch {
    return {
      text: '',
      error: 'serialization_error: raw payload failed JSON serialization for hygiene inspection',
    };
  }
}

const URI_TEMPLATE_PLACEHOLDER_RE = /^[a-zA-Z0-9_-]+$/;

function hasBalancedUriTemplateBraces(value) {
  let inBrace = false;
  let placeholder = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '{') {
      if (inBrace) return false;
      inBrace = true;
      placeholder = '';
    } else if (ch === '}') {
      if (!inBrace || !URI_TEMPLATE_PLACEHOLDER_RE.test(placeholder)) return false;
      inBrace = false;
      placeholder = '';
    } else if (inBrace) {
      placeholder += ch;
    }
  }
  return !inBrace;
}

function isValidTemplateUri(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value === value.trim() &&
    !/\s/.test(value) &&
    !CONTROL_CHAR_RE.test(value) &&
    hasBalancedUriTemplateBraces(value)
  );
}

function makeCheck(id, pass, message, sample = null) {
  return {
    id,
    pass: Boolean(pass),
    message: safeFormatValue(message ?? '').replace(UNICODE_DASH_GLOBAL_RE, '-'),
    sample:
      sample === null || sample === undefined
        ? null
        : safeFormatValue(sample).replace(UNICODE_DASH_GLOBAL_RE, '-').slice(0, 200),
  };
}

function redactHygieneSample(sample) {
  if (sample === null || sample === undefined) return null;
  return redactProbeText(sample, 200) || '[REDACTED]';
}

function inspectTextHygiene(text, serializationError = null) {
  if (serializationError) {
    const safeSerializationError = redactHygieneSample(serializationError);
    return {
      pass: false,
      serializationFailed: true,
      hasTenPointViolation: true,
      hasDashViolation: true,
      hasStarScaleViolation: false,
      tenPointSample: safeSerializationError,
      dashSample: safeSerializationError,
      starScaleSample: null,
    };
  }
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
  const dashSample =
    dashViolations[0]?.rule === 'html_dash_entity'
      ? 'html_dash_entity'
      : dashViolations[0]?.rule === 'unicode_em_or_en_dash'
        ? 'unicode_em_or_en_dash'
        : hasRawDash
          ? 'unicode_or_html_dash'
          : null;
  return {
    pass: result.pass && !hasRawDash,
    hasTenPointViolation: result.hasTenPointViolation,
    hasDashViolation: result.hasDashViolation || hasRawDash,
    hasStarScaleViolation: result.hasStarScaleViolation,
    tenPointSample: tenPointViolations[0]?.rule ?? null,
    dashSample,
    starScaleSample: starScaleViolations[0]?.rule ?? null,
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

export function expectedAiDigestCanonicalUrl(category = DEFAULT_CATEGORY) {
  if (!category || category === 'all') {
    return `${CANONICAL_RATE_ORIGIN}/deals`;
  }
  return `${CANONICAL_RATE_ORIGIN}/deals?cat=${encodeURIComponent(category)}`;
}

function hasExactDigestSections(parsed) {
  if (!parsed || !isPlainObject(parsed.sectionHeaderCounts)) return false;
  return (
    parsed.sectionHeadersFound === DIGEST_SECTION_KEYS.length &&
    DIGEST_SECTION_KEYS.every((key) => parsed.sectionHeaderCounts[key] === 1)
  );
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
  const emptySectionHeaderCounts = {
    genuineDeals: 0,
    fakeSaleTraps: 0,
    priceSpreadLeaders: 0,
    categoryCounts: 0,
  };
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return {
      hasHeading: false,
      canonicalUrl: null,
      category: null,
      hasFiveStarNote: false,
      sections: {
        genuineDeals: 0,
        fakeSaleTraps: 0,
        priceSpreadLeaders: 0,
        categoryCounts: 0,
      },
      sectionHeaderCounts: emptySectionHeaderCounts,
      categoryCountSlugs: [],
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
  let category = null;
  for (const line of lines) {
    if (!canonicalUrl) {
      const m = line.match(/^-\s+(?:Canonical URL|URL chính thức):\s*(\S+)\s*$/i);
      if (m && m[1]) canonicalUrl = m[1];
    }
    if (!category) {
      const cm = line.match(/^-\s+(?:Category|Danh mục):\s*([a-z0-9][a-z0-9-]*)\s*$/i);
      if (cm && cm[1]) category = cm[1].toLowerCase();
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
  const sectionHeaderCounts = {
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
  const categoryCountSlugs = [];
  let currentSection = null;
  let sectionHeadersFound = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^##\s+(?:Verified Genuine Deals|Deal giảm thật đã kiểm chứng)\s*$/i.test(line)) {
      currentSection = 'genuineDeals';
      sectionHeaderCounts.genuineDeals += 1;
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Fake-Sale Traps|Cảnh báo giảm giá ảo)\s*$/i.test(line)) {
      currentSection = 'fakeSaleTraps';
      sectionHeaderCounts.fakeSaleTraps += 1;
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Cross-Platform Price Spreads|Chênh lệch giá giữa các sàn)\s*$/i.test(line)) {
      currentSection = 'priceSpreadLeaders';
      sectionHeaderCounts.priceSpreadLeaders += 1;
      sectionHeadersFound += 1;
      continue;
    }
    if (/^##\s+(?:Category Counts|Số lượng theo danh mục)\s*$/i.test(line)) {
      currentSection = 'categoryCounts';
      sectionHeaderCounts.categoryCounts += 1;
      sectionHeadersFound += 1;
      continue;
    }
    if (line.startsWith('## ')) {
      currentSection = null;
      continue;
    }

    if (!currentSection) continue;

    if (currentSection === 'categoryCounts') {
      const catMatch = line.match(/^-\s+([a-z0-9-]+):\s*\d+/i);
      if (catMatch) {
        sections.categoryCounts += 1;
        categoryCountSlugs.push(catMatch[1].toLowerCase());
      }
    } else if (/^\|\s*\[/.test(line)) {
      sections[currentSection] += 1;
      sectionLinks[currentSection].push(...extractMarkdownLinks(line));
    }
  }

  return {
    hasHeading,
    canonicalUrl,
    category,
    hasFiveStarNote,
    sections,
    sectionHeaderCounts,
    categoryCountSlugs,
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
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
      redactJsonRpcErrorMessage(parsed)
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

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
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
    requireTimestampFreshness = false,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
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
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_present', {
      requireTimestampFreshness,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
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
  const expectedCanonicalUrl = expectedAiDigestCanonicalUrl(expectedCategory);
  const canonicalUrlExact = Boolean(data) && data.canonicalUrl === expectedCanonicalUrl;
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      Boolean(data) && badCanonicalUrls.length === 0 && canonicalUrlExact,
      !data
        ? 'Missing AI Digest JSON payload for canonical URL check.'
        : badCanonicalUrls.length > 0
          ? `Found ${badCanonicalUrls.length} non-canonical URL(s) in AI Digest JSON.`
          : !canonicalUrlExact
            ? `AI Digest JSON canonicalUrl "${safeFormatValue(data.canonicalUrl)}" does not match expected "${expectedCanonicalUrl}".`
            : `All ${canonicalUrlsToCheck.length} canonicalUrl values resolve to https://rate.vn and match ${expectedCanonicalUrl}.`,
      badCanonicalUrls[0] ?? (canonicalUrlExact ? null : data?.canonicalUrl ?? null)
    )
  );

  const crossCategoryLeaks = [];
  if (data && expectedCategory !== 'all') {
    for (const item of [...genuineDeals, ...fakeSaleTraps, ...priceSpreadLeaders]) {
      if (!isPlainObject(item)) continue;
      if (item.categorySlug !== expectedCategory) {
        crossCategoryLeaks.push(`item:${safeFormatValue(item.productSlug ?? item.id ?? 'unknown')}=${safeFormatValue(item.categorySlug)}`);
      }
      if (typeof item.canonicalUrl === 'string' && isCanonicalRateUrl(item.canonicalUrl)) {
        const pathname = new URL(item.canonicalUrl).pathname;
        if (!pathname.startsWith(`/${expectedCategory}/`)) {
          crossCategoryLeaks.push(`url:${pathname}`);
        }
      }
    }
    for (const entry of categoryCounts) {
      if (!isPlainObject(entry)) continue;
      if (entry.categorySlug !== expectedCategory) {
        crossCategoryLeaks.push(`categoryCounts:${safeFormatValue(entry.categorySlug)}`);
      }
    }
    checks.push(
      makeCheck(
        'no_cross_category_leakage',
        crossCategoryLeaks.length === 0,
        crossCategoryLeaks.length === 0
          ? `Zero cross-category leakage for category=${expectedCategory}.`
          : `Cross-category leakage detected for category=${expectedCategory}: ${crossCategoryLeaks.slice(0, 3).join(', ')}.`,
        crossCategoryLeaks[0] ?? null
      )
    );
  }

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
        badStarRatings.push(safeFormatValue(item.expertRatingStars5));
      }
    }
    if (item.expertRatingStarsText !== null && item.expertRatingStarsText !== undefined) {
      const m = typeof item.expertRatingStarsText === 'string'
        ? item.expertRatingStarsText.match(STAR_TEXT_RE)
        : null;
      const numericRating = m ? Number(m[1].replace(',', '.')) : Number.NaN;
      if (!m || !Number.isFinite(numericRating) || numericRating > 5) {
        badStarRatings.push(safeFormatValue(item.expertRatingStarsText));
      }
    }
  }

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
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
      redactHygieneSample(badStarRatings[0]) ?? hygiene.tenPointSample ?? hygiene.starScaleSample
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
  const extractItemCategoryEntries = (items) =>
    items
      .filter((item) => isPlainObject(item))
      .map((item) => ({
        productSlug: typeof item.productSlug === 'string' ? item.productSlug : null,
        categorySlug: typeof item.categorySlug === 'string' ? item.categorySlug : null,
        canonicalUrl: typeof item.canonicalUrl === 'string' ? item.canonicalUrl : null,
      }))
      .filter((entry) => entry.productSlug || entry.canonicalUrl);
  const itemCanonicalUrlsBySection = {
    genuineDeals: data ? extractSectionUrls(genuineDeals) : [],
    fakeSaleTraps: data ? extractSectionUrls(fakeSaleTraps) : [],
    priceSpreadLeaders: data ? extractSectionUrls(priceSpreadLeaders) : [],
  };
  const itemCategoryEntries = data
    ? extractItemCategoryEntries([...genuineDeals, ...fakeSaleTraps, ...priceSpreadLeaders])
    : [];

  return {
    id: options.probeId ?? 'ai_digest_json',
    label: options.probeLabel ?? 'REST ai-digest (JSON)',
    method: 'GET',
    path: options.requestPath ?? '/api/v1/rate/ai-digest?format=json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      category: data?.category ?? null,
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
      itemCategoryEntries,
      crossCategoryLeaks,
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
    expectedCategory = null,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requireTimestampFreshness = false,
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
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_present', {
      requireTimestampFreshness,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
  );

  const sectionCountIssues = DIGEST_SECTION_KEYS.flatMap((key) => {
    const count = parsed.sectionHeaderCounts[key];
    return count === 1 ? [] : [`${key}=${count}`];
  });
  const structureValid =
    parsed.hasHeading &&
    parsed.hasFiveStarNote &&
    hasExactDigestSections(parsed) &&
    isCanonicalRateUrl(parsed.canonicalUrl);
  checks.push(
    makeCheck(
      'markdown_structure_valid',
      structureValid,
      structureValid
        ? 'Markdown digest contains heading, 5-star note, canonical URL, and all 4 distinct sections once.'
        : sectionCountIssues.length > 0
          ? `Markdown digest has missing or duplicate section headers (${sectionCountIssues.join(', ')}).`
          : 'Markdown digest missing required heading, 5-star note, or canonical URL.',
      sectionCountIssues.join(', ') || null
    )
  );

  const effectiveCategory =
    expectedCategory !== null && expectedCategory !== undefined
      ? expectedCategory
      : (jsonProbeDetails?.category ?? null);
  const expectedCanonicalUrl =
    effectiveCategory !== null && effectiveCategory !== undefined
      ? expectedAiDigestCanonicalUrl(effectiveCategory)
      : null;
  const canonicalMatchesExpected =
    expectedCanonicalUrl === null || parsed.canonicalUrl === expectedCanonicalUrl;
  const badLinks = findNonCanonicalUrls(parsed.links);
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isCanonicalRateUrl(parsed.canonicalUrl) &&
        canonicalMatchesExpected &&
        badLinks.length === 0,
      isCanonicalRateUrl(parsed.canonicalUrl) &&
        canonicalMatchesExpected &&
        badLinks.length === 0
        ? `Canonical header URL and ${parsed.links.length} Markdown link(s) resolve to https://rate.vn${expectedCanonicalUrl ? ` (${expectedCanonicalUrl})` : ''}.`
        : !isCanonicalRateUrl(parsed.canonicalUrl) || badLinks.length > 0
          ? `Found non-canonical URL(s) in Markdown digest.`
          : `Markdown digest canonical URL "${safeFormatValue(parsed.canonicalUrl)}" does not match expected "${expectedCanonicalUrl}".`,
      badLinks[0] ??
        (isCanonicalRateUrl(parsed.canonicalUrl) && canonicalMatchesExpected
          ? null
          : parsed.canonicalUrl)
    )
  );

  const mdCrossCategoryLeaks = [];
  if (expectedCategory && expectedCategory !== 'all') {
    if (parsed.category !== expectedCategory) {
      mdCrossCategoryLeaks.push(`header:${parsed.category ?? 'missing'}`);
    }
    for (const slugEntry of parsed.categoryCountSlugs) {
      if (slugEntry !== expectedCategory) {
        mdCrossCategoryLeaks.push(`categoryCounts:${slugEntry}`);
      }
    }
    for (const sectionKey of ITEM_SECTION_KEYS) {
      for (const link of parsed.sectionLinks[sectionKey]) {
        if (!isCanonicalRateUrl(link)) continue;
        const pathname = new URL(link).pathname;
        if (!pathname.startsWith(`/${expectedCategory}/`)) {
          mdCrossCategoryLeaks.push(`${sectionKey}:${pathname}`);
        }
      }
    }
    checks.push(
      makeCheck(
        'no_cross_category_leakage',
        mdCrossCategoryLeaks.length === 0,
        mdCrossCategoryLeaks.length === 0
          ? `Zero cross-category leakage in Markdown digest for category=${expectedCategory}.`
          : `Cross-category leakage in Markdown digest for category=${expectedCategory}: ${mdCrossCategoryLeaks.slice(0, 3).join(', ')}.`,
        mdCrossCategoryLeaks[0] ?? null
      )
    );
  }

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
        `canonicalUrl: json=${safeFormatValue(jsonProbeDetails.canonicalUrl)} markdown=${safeFormatValue(parsed.canonicalUrl)}`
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
    id: options.probeId ?? 'ai_digest_markdown',
    label: options.probeLabel ?? 'REST ai-digest (Markdown)',
    method: 'GET',
    path: options.requestPath ?? '/api/v1/rate/ai-digest?format=markdown',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      category: parsed.category,
      freshness: freshness || null,
      canonicalUrl: parsed.canonicalUrl,
      counts: parsed.sections,
      linkCount: parsed.links.length,
      crossCategoryLeaks: mdCrossCategoryLeaks,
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
    requireTimestampFreshness = false,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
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

  checks.push(
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_valid', {
      requireTimestampFreshness,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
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
    if (data.slug !== expectedSlug) schemaErrors.push(`slug=${safeFormatValue(data.slug)}`);
    if (data.locale !== expectedLocale) schemaErrors.push(`locale=${safeFormatValue(data.locale)}`);
    if (!CURRENCY_SET.has(data.currency)) schemaErrors.push(`currency=${safeFormatValue(data.currency)}`);
    if (!VERDICT_SET.has(data.verdict)) schemaErrors.push(`verdict=${safeFormatValue(data.verdict)}`);
    if (!DATA_STATUS_SET.has(data.dataStatus)) {
      schemaErrors.push(`dataStatus=${safeFormatValue(data.dataStatus)}`);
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
      schemaErrors.push(`confidence=${safeFormatValue(data.confidence)}`);
    }
    if (!CONFIDENCE_BAND_SET.has(data.confidenceBand)) {
      schemaErrors.push(`confidenceBand=${safeFormatValue(data.confidenceBand)}`);
    }
    if (!targetPriceValid) {
      schemaErrors.push(`suggestedTargetPriceVnd=${safeFormatValue(targetPrice)}`);
    }
    if (
      !Array.isArray(data.reasons) ||
      data.reasons.length === 0 ||
      !data.reasons.every((r) => typeof r === 'string' && r.trim().length > 0)
    ) {
      schemaErrors.push('reasons invalid');
    }
    if (!isIsoTimestamp(data.observedAt)) {
      schemaErrors.push(`observedAt=${safeFormatValue(data.observedAt)}`);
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
        schemaErrors.push(`signals.reviewTrustStatus=${safeFormatValue(signals.reviewTrustStatus)}`);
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

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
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

const WAVE205_FRESHNESS_MIN_MS = Date.UTC(2000, 0, 1, 0, 0, 0, 0);
const WAVE205_FRESHNESS_MAX_MS = Date.UTC(2100, 0, 1, 0, 0, 0, 0);
const WAVE205_FRESHNESS_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const VALID_COMBO_BASE_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_COMBO_SLUG_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
  'infinity',
  '-infinity',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) => key.toLowerCase()),
]);
const MAX_URL_DECODE_DEPTH = 4;
const WAVE205_FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'dosaferiskknown',
  'email',
  'useremail',
  'customeremail',
  'phone',
  'phonenumber',
  'userphone',
  'password',
  'accesstoken',
  'refreshtoken',
  'secret',
]);
function normalizeForbiddenKey(key) {
  const lower = key.toLowerCase();
  return lower === '__proto__' ? '__proto__' : lower.replace(/[_-]/g, '');
}
const WAVE205_URL_EMAIL_GLOBAL_RE =
  /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const WAVE205_IMAGE_ASSET_EXT_RE = /\.(?:webp|png|jpe?g|gif|avif|svg|ico)$/i;
const WAVE205_OPAQUE_ID_KEYS = new Set([
  'id',
  'platform_shop_id',
  'masterProductId',
  'master_product_id',
  'offerId',
  'offer_id',
  'merchantId',
  'merchant_id',
  'itemId',
  'item_id',
  'cluster_id',
  'product_id',
]);
const WAVE205_DISPLAY_TEXT_KEYS = new Set([
  'name',
  'display_name',
  'brand',
  'model',
  'title',
  'itemName',
  'offerTitle',
  'merchantName',
  'description',
  'error',
  'message',
]);
const WAVE205_URL_KEYS = new Set([
  'thumbnail',
  'logo_url',
  'url',
  'offerUrl',
  'offer_url',
  'shop_url',
  'productHref',
  'product_url',
  'compare_top_3_url',
  'canonicalUrl',
  'canonical_url',
]);
const ALNUM_CHAR_RE = /[a-zA-Z0-9]/;
const WAVE205_THUMBNAIL_ASSET_FILENAME_RE =
  /^([a-z0-9][a-z0-9._-]*[-_])(0\d{8})(\.(?:jpe?g|png|webp|avif))((?:;[a-z0-9_-]+=[a-z0-9_.-]+)*)$/i;
const WAVE205_THUMBNAIL_PHONE_HINT_RE =
  /(?:^|[-_.])(?:phone|tel|hotline|call|mobile|zalo|whatsapp|contact|sdt|lh)(?:[-_.]*\d){0,4}[-_]+$/i;
const WAVE205_THUMBNAIL_SPLIT_PHONE_PREFIX_RE =
  /(?:^|[-_.])(?:\+?8[-_.]*4(?:[-_.]*\d)?|0(?:[-_.]*\d){0,2})[-_]+$/i;

function maskSafeThumbnailImageAssetId(raw) {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 2048 ||
    !raw.startsWith('https://') ||
    CONTROL_CHAR_RE.test(raw) ||
    BIDI_OR_FORMAT_RE.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    return raw;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return raw;
  }
  const schemeEnd = raw.indexOf('://');
  const rawAfterScheme = raw.slice(schemeEnd + 3);
  const relPathStart = rawAfterScheme.indexOf('/');
  if (relPathStart < 0) return raw;
  const pathStart = schemeEnd + 3 + relPathStart;
  const relQueryHash = raw.slice(pathStart).search(/[?#]/);
  const pathEnd = relQueryHash >= 0 ? pathStart + relQueryHash : raw.length;
  const rawPath = raw.slice(pathStart, pathEnd);
  if (rawPath !== parsed.pathname || rawPath.includes('%')) return raw;

  const lastSlash = rawPath.lastIndexOf('/');
  const basename = rawPath.slice(lastSlash + 1);
  const match = WAVE205_THUMBNAIL_ASSET_FILENAME_RE.exec(basename);
  if (!match) return raw;
  if (
    WAVE205_THUMBNAIL_PHONE_HINT_RE.test(match[1]) ||
    WAVE205_THUMBNAIL_SPLIT_PHONE_PREFIX_RE.test(match[1])
  ) {
    return raw;
  }

  const assetIdStart = pathStart + lastSlash + 1 + match[1].length;
  const assetIdEnd = assetIdStart + match[2].length;
  if (raw.slice(assetIdStart, assetIdEnd) !== match[2]) return raw;
  return `${raw.slice(0, assetIdStart)}${'x'.repeat(match[2].length)}${raw.slice(assetIdEnd)}`;
}

function isSafeComboBaseSlug(token) {
  if (typeof token !== 'string' || !VALID_COMBO_BASE_SLUG_RE.test(token)) {
    return false;
  }
  const lower = token.toLowerCase();
  if (
    /^0+$/.test(token) ||
    token.endsWith('.') ||
    token.includes('..') ||
    Object.prototype.hasOwnProperty.call(Object.prototype, token) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, lower) ||
    UNSAFE_COMBO_SLUG_TOKENS.has(lower)
  ) {
    return false;
  }
  return true;
}

function normalizeComboCartItems(raw) {
  let list;
  if (raw === undefined || raw === null) {
    return [...DEFAULT_COMBO_CART_ITEMS];
  }
  if (typeof raw === 'string') {
    list = raw.split(',').map((part) => part.trim());
  } else if (Array.isArray(raw)) {
    list = raw.map((part) => (typeof part === 'string' ? part.trim() : ''));
  } else {
    throw new Error('Invalid comboCartItems. Expected 2..5 comma-separated slugs.');
  }
  if (list.length < 2 || list.length > 5) {
    throw new Error(`Invalid comboCartItems count (${list.length}). Expected 2..5 slugs.`);
  }
  const seen = new Set();
  for (const item of list) {
    if (!item || !isSafeComboBaseSlug(item)) {
      throw new Error(`Invalid combo-cart item slug "${redactProbeText(item, 60)}".`);
    }
    const sensitiveKind = findSensitiveIdentifierInQuery(item, item);
    if (sensitiveKind !== null) {
      throw new Error(
        `Invalid combo-cart item slug: sensitive identifier rejected (${sensitiveKind}).`
      );
    }
    const lower = item.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`Duplicate combo-cart item slug "${redactProbeText(item, 60)}".`);
    }
    seen.add(lower);
  }
  return list;
}

/**
 * Validates `X-Rate-Data-Freshness` header values emitted by Wave 203-205 REST routes.
 * Accepts ISO-8601 UTC/offset timestamps in [2000-01-01, 2100-01-01] or "unknown"
 * (unless `allowUnknown: false`), matching server `parseValidIsoTimestampMs` bounds.
 */
export function validateDataFreshnessHeader(rawValue, options = {}) {
  const { allowUnknown = true } = options;
  if (typeof rawValue !== 'string') {
    return { valid: false, kind: 'missing', value: null };
  }
  if (CONTROL_CHAR_RE.test(rawValue) || hasLoneSurrogate(rawValue)) {
    return { valid: false, kind: 'invalid', value: redactProbeText(rawValue, 80) };
  }
  if (rawValue.length > 64) {
    return { valid: false, kind: 'invalid', value: redactProbeText(rawValue, 80) };
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { valid: false, kind: 'missing', value: null };
  }
  if (trimmed === 'unknown') {
    return { valid: Boolean(allowUnknown), kind: 'unknown', value: 'unknown' };
  }
  if (trimmed.length < 19 || trimmed.length > 64) {
    return { valid: false, kind: 'invalid', value: redactProbeText(trimmed, 80) };
  }
  const match = WAVE205_FRESHNESS_ISO_RE.exec(trimmed);
  if (!match || !isValidCalendarDate(match[1], match[2], match[3])) {
    return { valid: false, kind: 'invalid', value: redactProbeText(trimmed, 80) };
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = Number.parseInt(match[4], 10);
  const minute = Number.parseInt(match[5], 10);
  const second = Number.parseInt(match[6], 10);
  const fracRaw = match[7] ?? '';
  const tzToken = match[8];
  if (year < 2000 || year > 2100 || hour > 23 || minute > 59 || second > 59) {
    return { valid: false, kind: 'invalid', value: redactProbeText(trimmed, 80) };
  }
  let offsetMinutes = 0;
  if (tzToken !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1;
    const offH = Number.parseInt(match[10], 10);
    const offM = Number.parseInt(match[11], 10);
    if (offH > 14 || offM > 59 || (offH === 14 && offM > 0)) {
      return { valid: false, kind: 'invalid', value: redactProbeText(trimmed, 80) };
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }
  const millis = fracRaw ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, '0'), 10) : 0;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
  if (!Number.isFinite(ms) || ms < WAVE205_FRESHNESS_MIN_MS || ms > WAVE205_FRESHNESS_MAX_MS) {
    return { valid: false, kind: 'invalid', value: redactProbeText(trimmed, 80) };
  }
  return { valid: true, kind: 'iso', value: trimmed };
}

function sanitizeFreshnessDiagnosticValue(value) {
  return typeof value === 'string'
    ? redactProbeText(sanitizeHeaderValue(value), 80)
    : value;
}

export const ORIGIN_EXPECTED_RATELIMIT_POLICY = '30;w=60';
export const REST_STANDARD_EXPECTED_RATELIMIT_POLICY = '60;w=60';
export const REST_PUBLIC_EXPECTED_RATELIMIT_POLICY = '120;w=60';
const RATELIMIT_POLICY_RE = /^(\d+);w=(\d+)$/;

/**
 * Validates an RFC `RateLimit-Policy` header value (`<quota>;w=<window>`).
 * Returns static diagnostic tokens so untrusted header content is never echoed.
 */
export function validateRateLimitPolicyHeader(rawValue, options = {}) {
  const { expectedPolicy = null } = options;
  const hasExpectedPolicy =
    typeof expectedPolicy === 'string' && expectedPolicy.length > 0;
  if (typeof rawValue !== 'string') {
    return { valid: false, kind: 'missing', value: null };
  }
  if (CONTROL_CHAR_RE.test(rawValue) || hasLoneSurrogate(rawValue)) {
    return { valid: false, kind: 'malformed', value: 'malformed' };
  }
  if (rawValue.length > 64) {
    return { valid: false, kind: 'malformed', value: 'malformed' };
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { valid: false, kind: 'missing', value: null };
  }
  const match = RATELIMIT_POLICY_RE.exec(trimmed);
  if (!match) {
    return { valid: false, kind: 'malformed', value: 'malformed' };
  }
  const quota = Number(match[1]);
  const windowSeconds = Number(match[2]);
  if (
    !Number.isSafeInteger(quota) ||
    quota < 1 ||
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < 1
  ) {
    return { valid: false, kind: 'malformed', value: 'malformed' };
  }
  if (hasExpectedPolicy && trimmed !== expectedPolicy) {
    return { valid: false, kind: 'wrong_policy', value: 'policy_mismatch' };
  }
  return { valid: true, kind: 'valid', value: trimmed };
}

function buildRateLimitPolicyHeaderCheck(
  safeHeaders,
  checkId = 'ratelimit_policy_valid',
  { expectedPolicy = null, rawPolicyValue } = {}
) {
  const valueToValidate =
    rawPolicyValue !== undefined
      ? rawPolicyValue
      : safeHeaders['ratelimit-policy'];
  const policyResult = validateRateLimitPolicyHeader(valueToValidate, {
    expectedPolicy,
  });
  const hasExpectedPolicy =
    typeof expectedPolicy === 'string' && expectedPolicy.length > 0;
  let policyMessage;
  if (policyResult.valid) {
    policyMessage = hasExpectedPolicy
      ? `RateLimit-Policy header matches expected policy (${expectedPolicy}).`
      : `RateLimit-Policy header matches RFC format (${policyResult.value}).`;
  } else if (policyResult.kind === 'missing') {
    policyMessage = hasExpectedPolicy
      ? `Missing RateLimit-Policy header (expected ${expectedPolicy}).`
      : 'Missing RateLimit-Policy header.';
  } else if (policyResult.kind === 'wrong_policy') {
    policyMessage = `RateLimit-Policy header does not match expected policy (${expectedPolicy}).`;
  } else {
    policyMessage = hasExpectedPolicy
      ? `Malformed RateLimit-Policy header (expected ${expectedPolicy}).`
      : 'Malformed RateLimit-Policy header.';
  }
  return makeCheck(checkId, policyResult.valid, policyMessage, policyResult.value);
}

function buildFreshnessHeaderCheck(
  safeHeaders,
  checkId,
  { requireTimestampFreshness = false, rawFreshnessValue } = {}
) {
  const valueToValidate =
    rawFreshnessValue !== undefined
      ? rawFreshnessValue
      : safeHeaders['x-rate-data-freshness'];
  const freshnessResult = validateDataFreshnessHeader(valueToValidate, {
    allowUnknown: !requireTimestampFreshness,
  });
  const diagnosticValue = sanitizeFreshnessDiagnosticValue(freshnessResult.value);
  let freshnessMessage;
  if (freshnessResult.valid && freshnessResult.kind === 'iso') {
    freshnessMessage = `X-Rate-Data-Freshness header valid ISO timestamp (${diagnosticValue}).`;
  } else if (freshnessResult.valid && freshnessResult.kind === 'unknown') {
    freshnessMessage = 'X-Rate-Data-Freshness header present with valid fallback "unknown".';
  } else if (freshnessResult.kind === 'missing') {
    freshnessMessage = 'Missing X-Rate-Data-Freshness header.';
  } else if (freshnessResult.kind === 'unknown') {
    freshnessMessage = 'X-Rate-Data-Freshness header was "unknown" when timestamp was required.';
  } else {
    freshnessMessage = `Invalid X-Rate-Data-Freshness header value (${diagnosticValue}).`;
  }
  return makeCheck(checkId, freshnessResult.valid, freshnessMessage, diagnosticValue);
}

const WAVE205_EMBEDDED_PHONE_RE = /(?<!\d)(?:\+?84|0)(?:[ .-]?\d){8,10}(?!\d)/;

function scanDigitRunsForPiiKinds(text, allowedKinds, { requireNonAlnumBoundary = false } = {}) {
  const found = [];
  const tsRe = new RegExp(STANDARD_TIMESTAMP_GLOBAL_RE.source, STANDARD_TIMESTAMP_GLOBAL_RE.flags);
  const checkSlice = (segment) => {
    if (!segment) return;
    const digitRe = new RegExp(DIGIT_RUN_GLOBAL_RE.source, DIGIT_RUN_GLOBAL_RE.flags);
    let m;
    while ((m = digitRe.exec(segment)) !== null) {
      let candidates = [m[0]];
      if (requireNonAlnumBoundary) {
        let candidate = m[0];
        const prevChar = m.index > 0 ? segment[m.index - 1] : '';
        const nextIdx = m.index + m[0].length;
        const nextChar = nextIdx < segment.length ? segment[nextIdx] : '';
        const leadTainted = ALNUM_CHAR_RE.test(prevChar);
        const trailTainted = ALNUM_CHAR_RE.test(nextChar);
        if (leadTainted) {
          // Strip only the edge digit group glued to prevChar so separated runs (e.g. phone1-012345678) are still scanned.
          const leadSep = /[^\p{L}\d]+/u.exec(candidate);
          candidate = leadSep ? candidate.slice(leadSep.index + leadSep[0].length) : '';
        }
        if (trailTainted && candidate) {
          const trailSepRe = /[^\p{L}\d]+/gu;
          let lastSepStart = -1;
          let sepMatch;
          while ((sepMatch = trailSepRe.exec(candidate)) !== null) {
            lastSepStart = sepMatch.index;
          }
          candidate = lastSepStart >= 0 ? candidate.slice(0, lastSepStart) : '';
        }
        if (!candidate) {
          continue;
        }
        if (leadTainted || trailTainted) {
          // Never join digits across URL path/query/hash delimiters after trimming an edge group.
          candidates = candidate.split(/[/?#&=]+/).filter(Boolean);
        } else {
          candidates = [candidate];
        }
      }
      for (const candidate of candidates) {
        const kind = classifyPiiOrInternalId(candidate.replace(/\D/g, ''));
        if (kind && allowedKinds.has(kind)) {
          found.push(kind);
          return;
        }
        // Fallback: inspect merged multi-number runs (e.g., "0912345678 24/7", "88 - 0912345678").
        if (allowedKinds.has('phone')) {
          const embeddedPhone = WAVE205_EMBEDDED_PHONE_RE.exec(candidate);
          if (embeddedPhone) {
            const subKind = classifyPiiOrInternalId(embeddedPhone[0].replace(/\D/g, ''));
            if (subKind === 'phone') {
              found.push('phone');
              return;
            }
          }
        }
        const groups = candidate.split(/[^\d+]+/);
        for (const group of groups) {
          if (!group) continue;
          const groupKind = classifyPiiOrInternalId(group.replace(/\D/g, ''));
          if (groupKind && allowedKinds.has(groupKind)) {
            found.push(groupKind);
            return;
          }
        }
      }
    }
  };
  let lastIndex = 0;
  let tsMatch;
  while ((tsMatch = tsRe.exec(text)) !== null) {
    const start = tsMatch.index;
    if (!isValidCalendarDate(tsMatch[1], tsMatch[2], tsMatch[3])) {
      continue;
    }
    const frac = tsMatch[4] ?? '';
    const tz = tsMatch[5] ?? '';
    let exemptEnd = start + tsMatch[0].length;
    if (tz) {
      const tzStart = exemptEnd - tz.length;
      if (shouldDropTimestampSuffix(tz, text.slice(exemptEnd), tz.includes(':'))) {
        exemptEnd = tzStart;
      }
    }
    if (frac && exemptEnd === start + tsMatch[0].length - (tz ? tz.length : 0)) {
      const fracStart = exemptEnd - frac.length;
      if (shouldDropTimestampSuffix(frac, text.slice(exemptEnd), false)) {
        exemptEnd = fracStart;
      }
    }
    checkSlice(text.slice(lastIndex, start));
    if (found.length > 0) return found;
    lastIndex = exemptEnd;
    tsRe.lastIndex = exemptEnd;
  }
  checkSlice(text.slice(lastIndex));
  return found;
}

const UTF8_LENIENT_DECODER = new TextDecoder('utf-8', { fatal: false });

function decodePercentRunsSafely(value) {
  if (typeof value !== 'string' || !value.includes('%')) return value;
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      const bytes = Uint8Array.from(run.match(/%[0-9a-f]{2}/gi) ?? [], (h) =>
        Number.parseInt(h.slice(1), 16)
      );
      return UTF8_LENIENT_DECODER.decode(bytes);
    }
  });
}

function hasDecodablePercentLayer(value) {
  if (typeof value !== 'string' || !value.includes('%')) return false;
  return decodePercentRunsSafely(value) !== value;
}

function scanStringForPii(
  raw,
  {
    checkPhone = true,
    checkUuidAndImei = false,
    requireNonAlnumBoundary = false,
    isUrlValue = false,
    urlDecodeDepth = 0,
    allowUrlDecode = true,
    exemptThumbnailImageAssetId = false,
  } = {}
) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const maxChunk = REDACTION_SCAN_WINDOW;
  const overlap = 256;
  const step = maxChunk - overlap;
  const digitKinds = new Set();
  if (checkPhone) digitKinds.add('phone');
  if (checkUuidAndImei) digitKinds.add('imei_or_serial');
  const digitScanSource =
    exemptThumbnailImageAssetId && urlDecodeDepth === 0
      ? maskSafeThumbnailImageAssetId(raw)
      : raw;

  let offset = 0;
  while (offset < raw.length) {
    let end = Math.min(raw.length, offset + maxChunk);
    if (end < raw.length) {
      const prev = raw.charCodeAt(end - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        end -= 1;
      }
    }
    const chunk = sliceUtf16Safe(raw.slice(offset, end), maxChunk)
      .normalize('NFKC')
      .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
      .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
      .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');

    if (isUrlValue) {
      const emailRe = new RegExp(
        WAVE205_URL_EMAIL_GLOBAL_RE.source,
        WAVE205_URL_EMAIL_GLOBAL_RE.flags
      );
      let emailMatch;
      while ((emailMatch = emailRe.exec(chunk)) !== null) {
        if (!WAVE205_IMAGE_ASSET_EXT_RE.test(emailMatch[0])) {
          return 'email';
        }
      }
    } else {
      const emailRe = new RegExp(EMAIL_IN_TEXT_GLOBAL_RE.source, EMAIL_IN_TEXT_GLOBAL_RE.flags);
      if (emailRe.test(chunk)) {
        return 'email';
      }
    }
    if (checkUuidAndImei) {
      const uuidRe = new RegExp(EMBEDDED_UUID_GLOBAL_RE.source, EMBEDDED_UUID_GLOBAL_RE.flags);
      if (uuidRe.test(chunk)) {
        return 'uuid';
      }
    }
    if (digitKinds.size > 0) {
      const digitChunk =
        digitScanSource === raw
          ? chunk
          : sliceUtf16Safe(digitScanSource.slice(offset, end), maxChunk)
              .normalize('NFKC')
              .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
              .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
              .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');
      const kinds = scanDigitRunsForPiiKinds(digitChunk, digitKinds, { requireNonAlnumBoundary });
      if (kinds.length > 0) {
        return kinds[0];
      }
    }
    if (end >= raw.length) break;
    let nextOffset = offset + step;
    if (nextOffset < raw.length) {
      const prev = raw.charCodeAt(nextOffset - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        nextOffset -= 1;
      }
    }
    offset = nextOffset > offset ? nextOffset : end;
  }

  if (
    isUrlValue &&
    allowUrlDecode &&
    (raw.includes('?') || raw.includes('%') || raw.includes('#'))
  ) {
    try {
      const parsedUrl = new URL(raw, CANONICAL_RATE_ORIGIN);
      for (const component of [parsedUrl.pathname, parsedUrl.hash]) {
        if (!component || !component.includes('%')) continue;
        const decoded = decodePercentRunsSafely(component);
        if (decoded !== component) {
          if (urlDecodeDepth >= MAX_URL_DECODE_DEPTH) {
            const leafKind = scanStringForPii(decoded, {
              checkPhone,
              checkUuidAndImei: false,
              requireNonAlnumBoundary: true,
              isUrlValue: true,
              allowUrlDecode: false,
            });
            if (leafKind) return leafKind;
            if (hasDecodablePercentLayer(decoded)) return 'url_decode_limit';
            continue;
          }
          const componentKind = scanStringForPii(decoded, {
            checkPhone,
            checkUuidAndImei: false,
            requireNonAlnumBoundary: true,
            isUrlValue: true,
            urlDecodeDepth: urlDecodeDepth + 1,
          });
          if (componentKind) return componentKind;
        }
      }
      for (const [queryKey, queryVal] of parsedUrl.searchParams.entries()) {
        for (const paramPart of [queryKey, queryVal]) {
          if (!paramPart) continue;
          if (urlDecodeDepth >= MAX_URL_DECODE_DEPTH) {
            const leafKind = scanStringForPii(paramPart, {
              checkPhone,
              checkUuidAndImei: false,
              requireNonAlnumBoundary: true,
              isUrlValue: true,
              allowUrlDecode: false,
            });
            if (leafKind) return leafKind;
            if (hasDecodablePercentLayer(paramPart)) return 'url_decode_limit';
            continue;
          }
          const queryKind = scanStringForPii(paramPart, {
            checkPhone,
            checkUuidAndImei: false,
            requireNonAlnumBoundary: true,
            isUrlValue: true,
            urlDecodeDepth: urlDecodeDepth + 1,
          });
          if (queryKind) return queryKind;
        }
      }
    } catch {
      // Malformed URL already scanned raw above.
    }
  }
  return null;
}

function findPublicPayloadPiiIssues(rootValue, maxIssues = 10, options = {}) {
  const { extraForbiddenKeys = null } = options;
  const issues = [];
  const seen = new WeakSet();
  let visitedNodes = 0;
  let scanTruncated = false;
  const maxNodes = 5_000;
  const maxDepth = 12;

  const visit = (value, fieldPath, keyName, depth, inDisplayNames = false) => {
    if (issues.length >= maxIssues) return;
    if (value === null || value === undefined) return;
    if (typeof value === 'object') {
      if (visitedNodes >= maxNodes || depth > maxDepth) {
        scanTruncated = true;
        return;
      }
    }
    if (typeof value === 'string') {
      const isOpaqueId = keyName !== null && WAVE205_OPAQUE_ID_KEYS.has(keyName);
      const trimmedStoreKey = keyName === 'storeKey' ? value.trim() : '';
      const offerKeyUuidIdx = trimmedStoreKey.indexOf(':offer:');
      const isStoreKeyUuid =
        keyName === 'storeKey' &&
        (UUID_RE.test(trimmedStoreKey) ||
          (offerKeyUuidIdx > 0 &&
            trimmedStoreKey.indexOf(':') === offerKeyUuidIdx &&
            UUID_RE.test(trimmedStoreKey.slice(offerKeyUuidIdx + ':offer:'.length))));
      const isDisplayText =
        inDisplayNames || (keyName !== null && WAVE205_DISPLAY_TEXT_KEYS.has(keyName));
      const isUrlKey = keyName !== null && WAVE205_URL_KEYS.has(keyName);
      const kind = scanStringForPii(value, {
        checkPhone: !isOpaqueId && !isStoreKeyUuid,
        checkUuidAndImei: isDisplayText,
        requireNonAlnumBoundary: isUrlKey,
        isUrlValue: isUrlKey,
        exemptThumbnailImageAssetId: keyName === 'thumbnail',
      });
      if (kind) {
        const rendered = isUrlKey
          ? `[REDACTED:${kind}]`
          : redactProbeText(value, 60) || `[REDACTED:${kind}]`;
        issues.push(`${fieldPath}:${kind}=${rendered}`);
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    visitedNodes += 1;

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && issues.length < maxIssues; i += 1) {
        visit(value[i], `${fieldPath}[${i}]`, keyName, depth + 1, inDisplayNames);
      }
      return;
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length && issues.length < maxIssues; i += 1) {
        const key = keys[i];
        const normalizedKey = normalizeForbiddenKey(key);
        if (
          WAVE205_FORBIDDEN_KEYS.has(normalizedKey) ||
          (extraForbiddenKeys !== null && extraForbiddenKeys.has(normalizedKey))
        ) {
          issues.push(`${fieldPath}.${redactProbeText(key, 40)}:forbidden_key`);
          continue;
        }
        const keyPiiKind = scanStringForPii(key, {
          checkPhone: true,
          checkUuidAndImei: true,
        });
        if (keyPiiKind) {
          issues.push(
            `${fieldPath}.[REDACTED:${keyPiiKind}]:key_${keyPiiKind}=[REDACTED:${keyPiiKind}]`
          );
          continue;
        }
        visit(
          value[key],
          `${fieldPath}.${redactProbeText(key, 40)}`,
          key,
          depth + 1,
          inDisplayNames || key === 'displayNames'
        );
      }
    }
  };

  visit(rootValue, '$', null, 0);
  if (scanTruncated && issues.length < maxIssues) {
    issues.push('$:scan_truncated=[REDACTED:scan_truncated]');
  }
  return issues;
}

function inspectDecodedJsonStringHygiene(rootValue) {
  const result = {
    hasTenPointViolation: false,
    hasStarScaleViolation: false,
    hasDashViolation: false,
    scanTruncated: false,
    tenPointSample: null,
    starScaleSample: null,
    dashSample: null,
  };
  if (rootValue === null || rootValue === undefined) return result;
  const seen = new WeakSet();
  let visitedNodes = 0;
  const maxNodes = 5_000;
  const maxDepth = 12;

  const done = () =>
    result.hasTenPointViolation &&
    result.hasStarScaleViolation &&
    result.hasDashViolation;

  const checkText = (str) => {
    if (!str) return;
    const h = inspectTextHygiene(str);
    if (!result.hasTenPointViolation && h.hasTenPointViolation) {
      result.hasTenPointViolation = true;
      result.tenPointSample = h.tenPointSample;
    }
    if (!result.hasStarScaleViolation && h.hasStarScaleViolation) {
      result.hasStarScaleViolation = true;
      result.starScaleSample = h.starScaleSample;
    }
    if (!result.hasDashViolation && h.hasDashViolation) {
      result.hasDashViolation = true;
      result.dashSample = h.dashSample;
    }
  };

  const visit = (value, depth) => {
    if (done() || value === null || value === undefined) return;
    if (typeof value === 'string') {
      checkText(value);
      return;
    }
    if (typeof value !== 'object') return;
    if (visitedNodes >= maxNodes || depth > maxDepth) {
      result.scanTruncated = true;
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    visitedNodes += 1;

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && !done(); i += 1) {
        visit(value[i], depth + 1);
      }
      return;
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length && !done(); i += 1) {
        checkText(keys[i]);
        if (done()) break;
        visit(value[keys[i]], depth + 1);
      }
    }
  };

  visit(rootValue, 0);
  return result;
}

function buildWave205RestCommonChecks({
  probeLabel,
  httpStatus,
  latencyMs,
  maxLatencyMs,
  safeHeaders,
  rawFreshnessValue,
  expectedRateLimitPolicy = null,
  rawRateLimitPolicyValue,
  rawPayload,
  parsed,
  piiScanValue = parsed,
  extraForbiddenKeys = null,
  extraPiiIssues = [],
  requireTimestampFreshness,
}) {
  const checks = [];
  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? `${probeLabel} returned HTTP 200.`
        : `Expected HTTP 200 from ${probeLabel}, got ${httpStatus}.`,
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
      redactProbeText(safeHeaders['x-content-type-options'] ?? '', 64) || null
    )
  );

  const valueToValidate =
    rawFreshnessValue !== undefined
      ? rawFreshnessValue
      : safeHeaders['x-rate-data-freshness'];
  const rawFreshnessResult = validateDataFreshnessHeader(valueToValidate, {
    allowUnknown: !requireTimestampFreshness,
  });
  const freshnessResult = {
    ...rawFreshnessResult,
    value: sanitizeFreshnessDiagnosticValue(rawFreshnessResult.value),
  };
  let freshnessMessage;
  if (freshnessResult.valid && freshnessResult.kind === 'iso') {
    freshnessMessage = `X-Rate-Data-Freshness header valid ISO timestamp (${freshnessResult.value}).`;
  } else if (freshnessResult.valid && freshnessResult.kind === 'unknown') {
    freshnessMessage = 'X-Rate-Data-Freshness header present with valid fallback "unknown".';
  } else if (freshnessResult.kind === 'missing') {
    freshnessMessage = 'Missing X-Rate-Data-Freshness header.';
  } else if (freshnessResult.kind === 'unknown') {
    freshnessMessage = 'X-Rate-Data-Freshness header was "unknown" when timestamp was required.';
  } else {
    freshnessMessage = `Invalid X-Rate-Data-Freshness header value (${freshnessResult.value}).`;
  }
  checks.push(
    makeCheck('freshness_header_valid', freshnessResult.valid, freshnessMessage, freshnessResult.value)
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: expectedRateLimitPolicy,
      rawPolicyValue: rawRateLimitPolicyValue,
    })
  );

  let piiIssues;
  if (piiScanValue !== null && piiScanValue !== undefined) {
    piiIssues = findPublicPayloadPiiIssues(piiScanValue, 10, { extraForbiddenKeys });
  } else if (rawPayload.error) {
    piiIssues = ['$:unscannable_payload=[REDACTED:unscannable_payload]'];
  } else {
    const rawKind = scanStringForPii(rawPayload.text, {
      checkPhone: true,
      checkUuidAndImei: true,
    });
    piiIssues = rawKind ? [`$:raw_body:${rawKind}=[REDACTED:${rawKind}]`] : [];
  }
  if (Array.isArray(extraPiiIssues) && extraPiiIssues.length > 0) {
    piiIssues = [...piiIssues, ...extraPiiIssues];
  }
  checks.push(
    makeCheck(
      'pii_redaction',
      piiIssues.length === 0,
      piiIssues.length === 0
        ? `Zero raw PII or forbidden internal fields detected in ${probeLabel} response.`
        : `PII/internal-field issue(s) in ${probeLabel}: ${piiIssues.join(', ')}.`,
      piiIssues[0] ? redactProbeText(piiIssues[0], 200) : null
    )
  );

  const rawHygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  const decodedHygiene = inspectDecodedJsonStringHygiene(parsed);
  const hygieneScanTruncated = decodedHygiene.scanTruncated === true;
  const hasTenPointViolation =
    rawHygiene.hasTenPointViolation ||
    decodedHygiene.hasTenPointViolation ||
    hygieneScanTruncated;
  const hasStarScaleViolation =
    rawHygiene.hasStarScaleViolation ||
    decodedHygiene.hasStarScaleViolation ||
    hygieneScanTruncated;
  const hasDashViolation =
    rawHygiene.hasDashViolation ||
    decodedHygiene.hasDashViolation ||
    hygieneScanTruncated;
  const fiveStarPass = !hasTenPointViolation && !hasStarScaleViolation;
  const dashPass = !hasDashViolation;
  const fiveStarSample =
    rawHygiene.tenPointSample ??
    decodedHygiene.tenPointSample ??
    rawHygiene.starScaleSample ??
    decodedHygiene.starScaleSample ??
    (hygieneScanTruncated ? 'scan_truncated' : null);
  const dashSample =
    rawHygiene.dashSample ??
    decodedHygiene.dashSample ??
    (hygieneScanTruncated ? 'scan_truncated' : null);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      fiveStarPass,
      fiveStarPass
        ? `Zero 10-point leakage in ${probeLabel} response.`
        : hygieneScanTruncated &&
            !rawHygiene.hasTenPointViolation &&
            !decodedHygiene.hasTenPointViolation &&
            !rawHygiene.hasStarScaleViolation &&
            !decodedHygiene.hasStarScaleViolation
          ? `Decoded JSON hygiene scan truncated (node/depth cap) in ${probeLabel} response; failing closed.`
          : `Detected 10-point rating leakage or >5-star expression in ${probeLabel} response.`,
      fiveStarSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      dashPass,
      dashPass
        ? `Zero Unicode em/en-dashes in ${probeLabel} response.`
        : hygieneScanTruncated &&
            !rawHygiene.hasDashViolation &&
            !decodedHygiene.hasDashViolation
          ? `Decoded JSON hygiene scan truncated (node/depth cap) in ${probeLabel} response; failing closed.`
          : `Forbidden Unicode em/en-dash or HTML dash entity in ${probeLabel} response.`,
      dashSample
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

  return { checks, freshnessResult };
}

function parseJsonBodyForRestProbe(rawBody) {
  if (typeof rawBody === 'string') {
    try {
      return JSON.parse(rawBody);
    } catch {
      return null;
    }
  }
  return rawBody;
}

/**
 * Evaluates GET /api/v1/rate/combo-cart response against Wave 203-205 contract invariants.
 */
export function evaluateComboCart(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    items = DEFAULT_COMBO_CART_ITEMS,
    locale = DEFAULT_LOCALE,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requireTimestampFreshness = false,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const data = isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : null;

  const schemaErrors = [];
  if (!data) {
    schemaErrors.push('missing ok=true data object');
  } else {
    if (!Array.isArray(data.items)) {
      schemaErrors.push('items not array');
    } else {
      const expectedSlugs = Array.isArray(items)
        ? items.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        : typeof items === 'string'
          ? items
              .split(',')
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean)
          : [];
      const observedSlugs = [];
      for (let i = 0; i < data.items.length; i += 1) {
        const entry = data.items[i];
        if (!isPlainObject(entry)) {
          schemaErrors.push(`items[${i}] not object`);
          break;
        }
        if (typeof entry.requestedSlug !== 'string' || !entry.requestedSlug.trim()) {
          schemaErrors.push(`items[${i}].requestedSlug invalid`);
        } else {
          observedSlugs.push(entry.requestedSlug.trim().toLowerCase());
        }
        if (typeof entry.found !== 'boolean') {
          schemaErrors.push(`items[${i}].found not boolean`);
        }
        if (
          entry.offerCount !== undefined &&
          (typeof entry.offerCount !== 'number' || !Number.isInteger(entry.offerCount) || entry.offerCount < 0)
        ) {
          schemaErrors.push(`items[${i}].offerCount invalid`);
        }
      }
      if (expectedSlugs.length > 0) {
        if (data.items.length !== expectedSlugs.length) {
          schemaErrors.push(
            `items count mismatch (${data.items.length} vs expected ${expectedSlugs.length})`
          );
        } else {
          const sortedExpected = [...expectedSlugs].sort();
          const sortedObserved = [...observedSlugs].sort();
          const slugsMatch = sortedExpected.every((slugVal, idx) => slugVal === sortedObserved[idx]);
          if (!slugsMatch) {
            schemaErrors.push('requestedSlug mismatch against requested items');
          }
        }
      }
    }
    if (!Array.isArray(data.missingSlugs) || !data.missingSlugs.every((s) => typeof s === 'string')) {
      schemaErrors.push('missingSlugs invalid');
    }
    if (!Array.isArray(data.uncoveredSlugs) || !data.uncoveredSlugs.every((s) => typeof s === 'string')) {
      schemaErrors.push('uncoveredSlugs invalid');
    }
    if (data.singleStoreBest !== null && !isPlainObject(data.singleStoreBest)) {
      schemaErrors.push('singleStoreBest invalid');
    }
    if (data.multiStoreOptimal !== null && !isPlainObject(data.multiStoreOptimal)) {
      schemaErrors.push('multiStoreOptimal invalid');
    }
    if (typeof data.savingsVsSingleStoreVnd !== 'number' || !Number.isFinite(data.savingsVsSingleStoreVnd)) {
      schemaErrors.push('savingsVsSingleStoreVnd invalid');
    }
    if (!Array.isArray(data.merchantBadges)) {
      schemaErrors.push('merchantBadges not array');
    }
    if (data.diagnostics !== undefined && !isPlainObject(data.diagnostics)) {
      schemaErrors.push('diagnostics invalid');
    }
  }

  const { checks: commonChecks, freshnessResult } = buildWave205RestCommonChecks({
    probeLabel: 'Combo-Cart',
    httpStatus,
    latencyMs,
    maxLatencyMs,
    safeHeaders,
    rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    expectedRateLimitPolicy: REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
    rawRateLimitPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    rawPayload,
    parsed,
    requireTimestampFreshness,
  });

  const schemaCheck = makeCheck(
    'combo_cart_schema',
    schemaErrors.length === 0,
    schemaErrors.length === 0
      ? `Valid combo-cart schema (items=${data.items.length}, badges=${data.merchantBadges.length}).`
      : `Combo-cart schema error(s): ${redactProbeText(schemaErrors.join(', '), 200)}.`,
    schemaErrors[0] ? redactProbeText(schemaErrors[0], 200) : null
  );

  const checks = [
    commonChecks[0],
    commonChecks[1],
    commonChecks[2],
    schemaCheck,
    ...commonChecks.slice(3),
  ];

  const fallbackItems = Array.isArray(items)
    ? items.map((s) => redactProbeText(String(s), 120)).join(',')
    : redactProbeText(String(items), 600);
  const requestPath =
    options.requestPath ??
    `/api/v1/rate/combo-cart?items=${encodeURIComponent(fallbackItems)}&locale=${encodeURIComponent(redactProbeText(String(locale), 32))}`;

  return {
    id: 'combo_cart',
    label: 'REST combo-cart',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      itemCount: Array.isArray(data?.items) ? data.items.length : null,
      missingCount: Array.isArray(data?.missingSlugs) ? data.missingSlugs.length : null,
      uncoveredCount: Array.isArray(data?.uncoveredSlugs) ? data.uncoveredSlugs.length : null,
      merchantBadgeCount: Array.isArray(data?.merchantBadges) ? data.merchantBadges.length : null,
      freshness: freshnessResult.value,
      freshnessKind: freshnessResult.kind,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/leaderboard response against Wave 203-205 contract invariants.
 */
export function evaluateLeaderboard(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedCategory = DEFAULT_FILTERED_CATEGORY,
    limit = DEFAULT_LIMIT,
    locale = DEFAULT_LOCALE,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requireTimestampFreshness = false,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const data = isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : null;

  const schemaErrors = [];
  if (!data) {
    schemaErrors.push('missing ok=true data object');
  } else {
    if (typeof data.category !== 'string' || !data.category.trim()) {
      schemaErrors.push(`category=${redactProbeText(data.category, 40)}`);
    } else if (expectedCategory && expectedCategory !== 'all' && data.category !== expectedCategory) {
      schemaErrors.push(`category mismatch (${redactProbeText(data.category, 40)})`);
    }
    if (typeof data.criterion !== 'string' || !data.criterion.trim()) {
      schemaErrors.push('criterion invalid');
    }
    if (typeof data.price_segment !== 'string') {
      schemaErrors.push('price_segment invalid');
    }
    if (typeof data.brand !== 'string') {
      schemaErrors.push('brand invalid');
    }
    if (
      typeof data.total_matched !== 'number' ||
      !Number.isInteger(data.total_matched) ||
      data.total_matched < 0
    ) {
      schemaErrors.push('total_matched invalid');
    }
    if (
      typeof data.returned_count !== 'number' ||
      !Number.isInteger(data.returned_count) ||
      data.returned_count < 0
    ) {
      schemaErrors.push('returned_count invalid');
    }
    if (!Array.isArray(data.items)) {
      schemaErrors.push('items not array');
    } else {
      if (typeof data.returned_count === 'number' && data.items.length !== data.returned_count) {
        schemaErrors.push(`returned_count mismatch (${data.returned_count} vs ${data.items.length})`);
      }
      if (Number.isInteger(limit) && limit > 0 && data.items.length > limit) {
        schemaErrors.push(`items length ${data.items.length} exceeded limit ${limit}`);
      }
      for (let i = 0; i < data.items.length; i += 1) {
        const entry = data.items[i];
        if (!isPlainObject(entry)) {
          schemaErrors.push(`items[${i}] not object`);
          break;
        }
        if (typeof entry.rank !== 'number' || !Number.isInteger(entry.rank) || entry.rank < 1) {
          schemaErrors.push(`items[${i}].rank invalid`);
        }
        if (typeof entry.slug !== 'string' || !entry.slug.trim()) {
          schemaErrors.push(`items[${i}].slug invalid`);
        }
        if (typeof entry.name !== 'string' || typeof entry.display_name !== 'string') {
          schemaErrors.push(`items[${i}].name/display_name invalid`);
        }
        if (typeof entry.category !== 'string') {
          schemaErrors.push(`items[${i}].category invalid`);
        }
        for (const scoreKey of ['user_score_5', 'combined_score_5', 'rating_score_5', 'active_score_5']) {
          const val = entry[scoreKey];
          if (val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 5)) {
            schemaErrors.push(`items[${i}].${scoreKey} invalid`);
          }
        }
        if (
          typeof entry.authentic_review_count !== 'number' ||
          !Number.isInteger(entry.authentic_review_count) ||
          entry.authentic_review_count < 0
        ) {
          schemaErrors.push(`items[${i}].authentic_review_count invalid`);
        }
        if (
          typeof entry.merchant_count !== 'number' ||
          !Number.isInteger(entry.merchant_count) ||
          entry.merchant_count < 0
        ) {
          schemaErrors.push(`items[${i}].merchant_count invalid`);
        }
      }
    }
    if (!Array.isArray(data.podium_top_3) || data.podium_top_3.length > 3) {
      schemaErrors.push('podium_top_3 invalid');
    }
    if (
      data.compare_top_3_url !== null &&
      (typeof data.compare_top_3_url !== 'string' || !data.compare_top_3_url.startsWith('/compare?'))
    ) {
      schemaErrors.push('compare_top_3_url invalid');
    }
  }

  const { checks: commonChecks, freshnessResult } = buildWave205RestCommonChecks({
    probeLabel: 'Leaderboard',
    httpStatus,
    latencyMs,
    maxLatencyMs,
    safeHeaders,
    rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    expectedRateLimitPolicy: REST_PUBLIC_EXPECTED_RATELIMIT_POLICY,
    rawRateLimitPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    rawPayload,
    parsed,
    requireTimestampFreshness,
  });

  const schemaCheck = makeCheck(
    'leaderboard_schema',
    schemaErrors.length === 0,
    schemaErrors.length === 0
      ? `Valid leaderboard schema (category=${redactProbeText(data.category, 64)}, returned=${data.returned_count}).`
      : `Leaderboard schema error(s): ${redactProbeText(schemaErrors.join(', '), 200)}.`,
    schemaErrors[0] ? redactProbeText(schemaErrors[0], 200) : null
  );

  const checks = [
    commonChecks[0],
    commonChecks[1],
    commonChecks[2],
    schemaCheck,
    ...commonChecks.slice(3),
  ];

  const requestPath =
    options.requestPath ??
    `/api/v1/rate/leaderboard?category=${encodeURIComponent(redactProbeText(String(expectedCategory), 64))}&limit=${encodeURIComponent(redactProbeText(String(limit), 32))}&locale=${encodeURIComponent(redactProbeText(String(locale), 32))}`;

  return {
    id: 'leaderboard',
    label: 'REST leaderboard',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      category: typeof data?.category === 'string' ? redactProbeText(data.category, 64) : null,
      criterion: typeof data?.criterion === 'string' ? redactProbeText(data.criterion, 64) : null,
      returnedCount: typeof data?.returned_count === 'number' ? data.returned_count : null,
      totalMatched: typeof data?.total_matched === 'number' ? data.total_matched : null,
      freshness: freshnessResult.value,
      freshnessKind: freshnessResult.kind,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/merchants/directory response against Wave 203-205 contract invariants.
 */
export function evaluateMerchantsDirectory(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    offset = 0,
    limit = DEFAULT_LIMIT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requireTimestampFreshness = false,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const data = isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : null;

  const schemaErrors = [];
  if (!data) {
    schemaErrors.push('missing ok=true data object');
  } else {
    if (typeof data.matched !== 'number' || !Number.isInteger(data.matched) || data.matched < 0) {
      schemaErrors.push('matched invalid');
    }
    if (typeof data.offset !== 'number' || !Number.isInteger(data.offset) || data.offset < 0) {
      schemaErrors.push('offset invalid');
    } else if (Number.isInteger(offset) && data.offset !== offset) {
      schemaErrors.push(`offset mismatch (${data.offset} vs expected ${offset})`);
    }
    if (!Array.isArray(data.items)) {
      schemaErrors.push('items not array');
    } else {
      if (Number.isInteger(limit) && limit > 0 && data.items.length > limit) {
        schemaErrors.push(`items length ${data.items.length} exceeded limit ${limit}`);
      }
      if (
        typeof data.matched === 'number' &&
        typeof data.offset === 'number' &&
        data.offset === 0 &&
        data.items.length > data.matched
      ) {
        schemaErrors.push(`items length ${data.items.length} exceeded matched ${data.matched}`);
      }
      for (let i = 0; i < data.items.length; i += 1) {
        const entry = data.items[i];
        if (!isPlainObject(entry)) {
          schemaErrors.push(`items[${i}] not object`);
          break;
        }
        if (typeof entry.id !== 'string' || !entry.id.trim()) {
          schemaErrors.push(`items[${i}].id invalid`);
        }
        if (typeof entry.name !== 'string') {
          schemaErrors.push(`items[${i}].name invalid`);
        }
        if (typeof entry.platform !== 'string' || !entry.platform.trim()) {
          schemaErrors.push(`items[${i}].platform invalid`);
        }
        if (typeof entry.is_official !== 'boolean') {
          schemaErrors.push(`items[${i}].is_official not boolean`);
        }
        for (const scoreKey of ['trust_score', 'dosafe_risk_score', 'review_risk_score']) {
          const val = entry[scoreKey];
          if (val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
            schemaErrors.push(`items[${i}].${scoreKey} invalid`);
          }
        }
        if (Object.hasOwn(entry, 'dosafe_risk_known')) {
          schemaErrors.push(`items[${i}].dosafe_risk_known leaked`);
        }
      }
    }
  }

  const { checks: commonChecks, freshnessResult } = buildWave205RestCommonChecks({
    probeLabel: 'Merchants directory',
    httpStatus,
    latencyMs,
    maxLatencyMs,
    safeHeaders,
    rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    expectedRateLimitPolicy: REST_PUBLIC_EXPECTED_RATELIMIT_POLICY,
    rawRateLimitPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    rawPayload,
    parsed,
    requireTimestampFreshness,
  });

  const schemaCheck = makeCheck(
    'merchants_directory_schema',
    schemaErrors.length === 0,
    schemaErrors.length === 0
      ? `Valid merchants/directory schema (items=${data.items.length}, matched=${data.matched}).`
      : `Merchants directory schema error(s): ${redactProbeText(schemaErrors.join(', '), 200)}.`,
    schemaErrors[0] ? redactProbeText(schemaErrors[0], 200) : null
  );

  const checks = [
    commonChecks[0],
    commonChecks[1],
    commonChecks[2],
    schemaCheck,
    ...commonChecks.slice(3),
  ];

  const requestPath =
    options.requestPath ??
    `/api/v1/rate/merchants/directory?offset=${encodeURIComponent(redactProbeText(String(offset), 32))}&limit=${encodeURIComponent(redactProbeText(String(limit), 32))}`;

  return {
    id: 'merchants_directory',
    label: 'REST merchants/directory',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      itemCount: Array.isArray(data?.items) ? data.items.length : null,
      matched: typeof data?.matched === 'number' ? data.matched : null,
      offset: typeof data?.offset === 'number' ? data.offset : null,
      freshness: freshnessResult.value,
      freshnessKind: freshnessResult.kind,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `prompts/list` response against Wave 194/195 contract invariants.
 */
export function evaluateMcpPromptsList(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedPromptCount = EXPECTED_MCP_PROMPT_COUNT,
    requiredPrompts = REQUIRED_MCP_PROMPTS,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? 'MCP prompts/list returned HTTP 200.'
        : `Expected HTTP 200 from MCP prompts/list, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.prompts);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? 'Valid JSON-RPC 2.0 prompts/list envelope.'
        : 'Invalid JSON-RPC 2.0 prompts/list response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed)
    )
  );

  const prompts = isJsonRpcOk ? parsed.result.prompts : [];
  const promptNames = prompts
    .filter((p) => isPlainObject(p) && typeof p.name === 'string')
    .map((p) => p.name);
  const promptByName = new Map(
    prompts
      .filter((p) => isPlainObject(p) && typeof p.name === 'string')
      .map((p) => [p.name, p])
  );

  checks.push(
    makeCheck(
      'prompt_count_exact',
      prompts.length === expectedPromptCount,
      prompts.length === expectedPromptCount
        ? `MCP exposes exactly ${expectedPromptCount} prompts.`
        : `Expected ${expectedPromptCount} MCP prompts, got ${prompts.length}.`,
      String(prompts.length)
    )
  );

  const missingPrompts = requiredPrompts.filter((name) => !promptByName.has(name));
  checks.push(
    makeCheck(
      'required_prompts_present',
      missingPrompts.length === 0,
      missingPrompts.length === 0
        ? `All required prompts are exposed (incl. advise-buy-or-wait).`
        : `Missing required MCP prompt(s): ${missingPrompts.join(', ')}.`,
      missingPrompts.join(', ') || 'advise-buy-or-wait'
    )
  );

  const advisePrompt = promptByName.get('advise-buy-or-wait');
  const adviseSchemaOk =
    Boolean(advisePrompt) &&
    typeof advisePrompt.description === 'string' &&
    advisePrompt.description.trim().length > 0 &&
    Array.isArray(advisePrompt.arguments) &&
    advisePrompt.arguments.some((a) => isPlainObject(a) && a.name === 'slug' && a.required === true);
  checks.push(
    makeCheck(
      'advise_prompt_schema_valid',
      adviseSchemaOk,
      adviseSchemaOk
        ? 'advise-buy-or-wait prompt declares description and required slug argument.'
        : 'advise-buy-or-wait prompt is missing or has invalid argument schema.'
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in prompts/list.'
        : 'Forbidden 10-point or >5-star expression found in prompts/list.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in prompts/list.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in prompts/list.',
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
    id: 'mcp_prompts_list',
    label: 'MCP prompts/list',
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      promptCount: prompts.length,
      expectedPromptCount,
      promptNames,
      missingPrompts,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `prompts/get` for `advise-buy-or-wait`.
 */
export function evaluateMcpPromptsGet(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedSlug = DEFAULT_SLUG,
    expectedLocale = DEFAULT_LOCALE,
    promptName = 'advise-buy-or-wait',
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `MCP prompts/get (${promptName}) returned HTTP 200.`
        : `Expected HTTP 200 from MCP prompts/get, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    typeof parsed.result.description === 'string' &&
    Array.isArray(parsed.result.messages) &&
    parsed.result.messages.length > 0;

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 prompts/get envelope for ${promptName}.`
        : `Invalid JSON-RPC 2.0 prompts/get response or RPC error returned.`,
      redactJsonRpcErrorMessage(parsed)
    )
  );

  const messageText = isJsonRpcOk
    ? parsed.result.messages
        .map((m) => (isPlainObject(m?.content) && typeof m.content.text === 'string' ? m.content.text : ''))
        .join('\n')
    : '';

  const contentValid =
    isJsonRpcOk &&
    messageText.includes(expectedSlug) &&
    messageText.includes(`"${expectedLocale}"`) &&
    messageText.includes('advise_buy_or_wait') &&
    hasCanonicalRateOriginUrl(messageText);

  checks.push(
    makeCheck(
      'prompt_payload_valid',
      contentValid,
      contentValid
        ? `Prompt ${promptName} references slug=${expectedSlug}, locale=${expectedLocale}, advise_buy_or_wait, and https://rate.vn.`
        : `Prompt ${promptName} missing required slug, locale, tool, or canonical https://rate.vn reference.`,
      expectedSlug
    )
  );

  const badLinks = findNonCanonicalUrls(extractMarkdownLinks(messageText));
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isJsonRpcOk && badLinks.length === 0,
      isJsonRpcOk && badLinks.length === 0
        ? `All Markdown links in prompts/get resolve to https://rate.vn.`
        : `Found non-canonical URL(s) in prompts/get output.`,
      badLinks[0] ?? null
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in prompts/get.'
        : 'Forbidden 10-point or >5-star expression found in prompts/get.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in prompts/get.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in prompts/get.',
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
    id: 'mcp_prompts_get',
    label: `MCP prompts/get (${promptName})`,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      promptName,
      slug: expectedSlug,
      locale: expectedLocale,
      messageCount: isJsonRpcOk ? parsed.result.messages.length : 0,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `resources/list` response (4 static resources incl.
 * `rate://digest/deals` and `rate://llms.txt`).
 */
export function evaluateMcpResourcesList(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedResourceCount = EXPECTED_MCP_RESOURCE_COUNT,
    requiredResources = REQUIRED_MCP_RESOURCES,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? 'MCP resources/list returned HTTP 200.'
        : `Expected HTTP 200 from MCP resources/list, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.resources);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? 'Valid JSON-RPC 2.0 resources/list envelope.'
        : 'Invalid JSON-RPC 2.0 resources/list response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed)
    )
  );

  const resources = isJsonRpcOk ? parsed.result.resources : [];
  const resourceUris = resources
    .filter((r) => isPlainObject(r) && typeof r.uri === 'string')
    .map((r) => r.uri);
  const resourceSet = new Set(resourceUris);

  checks.push(
    makeCheck(
      'resource_count_exact',
      resources.length === expectedResourceCount,
      resources.length === expectedResourceCount
        ? `MCP exposes exactly ${expectedResourceCount} static resources.`
        : `Expected ${expectedResourceCount} MCP static resources, got ${resources.length}.`,
      String(resources.length)
    )
  );

  const missingResources = requiredResources.filter((uri) => !resourceSet.has(uri));
  checks.push(
    makeCheck(
      'required_resources_present',
      missingResources.length === 0,
      missingResources.length === 0
        ? 'All required static resources are exposed (incl. rate://digest/deals and rate://llms.txt).'
        : `Missing required MCP resource(s): ${missingResources.join(', ')}.`,
      missingResources.join(', ') || 'rate://digest/deals, rate://llms.txt'
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in resources/list.'
        : 'Forbidden 10-point or >5-star expression found in resources/list.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in resources/list.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in resources/list.',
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
    id: 'mcp_resources_list',
    label: 'MCP resources/list',
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      resourceCount: resources.length,
      expectedResourceCount,
      resourceUris,
      missingResources,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `resources/read` for static Markdown resources
 * (`rate://digest/deals` and `rate://llms.txt`).
 */
export function evaluateMcpResourceRead(rawResult, options = {}) {
  const {
    uri = 'rate://digest/deals',
    probeId = uri === 'rate://llms.txt'
      ? 'mcp_resource_read_llms_txt'
      : 'mcp_resource_read_digest_deals',
    probeLabel = `MCP resources/read (${uri})`,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `MCP resources/read (${uri}) returned HTTP 200.`
        : `Expected HTTP 200 from MCP resources/read (${uri}), got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const firstContent =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.contents) &&
    parsed.result.contents.length > 0 &&
    isPlainObject(parsed.result.contents[0])
      ? parsed.result.contents[0]
      : null;

  const isJsonRpcOk =
    Boolean(firstContent) &&
    firstContent.uri === uri &&
    firstContent.mimeType === 'text/markdown' &&
    typeof firstContent.text === 'string' &&
    firstContent.text.trim().length > 0;

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid text/markdown resource content for ${uri}.`
        : `Invalid JSON-RPC 2.0 resources/read response for ${uri}.`,
      redactJsonRpcErrorMessage(parsed) ??
        (firstContent?.uri !== undefined && firstContent?.uri !== null
          ? redactProbeText(firstContent.uri, 200)
          : null)
    )
  );

  const text = isJsonRpcOk ? firstContent.text : '';
  const mdLinks = extractMarkdownLinks(text);
  const badLinks = findNonCanonicalUrls(mdLinks);

  if (uri === 'rate://digest/deals') {
    const parsedMd = parseAiDigestMarkdown(text);
    const expectedCanonicalUrl = expectedAiDigestCanonicalUrl('all');
    const sectionCountIssues = DIGEST_SECTION_KEYS.flatMap((key) => {
      const count = parsedMd.sectionHeaderCounts[key];
      return count === 1 ? [] : [`${key}=${count}`];
    });
    const structureOk =
      isJsonRpcOk &&
      parsedMd.hasHeading &&
      parsedMd.hasFiveStarNote &&
      hasExactDigestSections(parsedMd) &&
      isCanonicalRateUrl(parsedMd.canonicalUrl);
    checks.push(
      makeCheck(
        'resource_content_valid',
        structureOk,
        structureOk
          ? 'rate://digest/deals contains heading, 5-star policy note, canonical URL, and all 4 distinct sections once.'
          : sectionCountIssues.length > 0
            ? `rate://digest/deals has missing or duplicate section headers (${sectionCountIssues.join(', ')}).`
            : 'rate://digest/deals missing required heading, 5-star policy note, or canonical URL.',
        sectionCountIssues.join(', ') || null
      )
    );
    checks.push(
      makeCheck(
        'canonical_rate_urls',
        isJsonRpcOk &&
          isCanonicalRateUrl(parsedMd.canonicalUrl) &&
          parsedMd.canonicalUrl === expectedCanonicalUrl &&
          badLinks.length === 0,
        isJsonRpcOk &&
          isCanonicalRateUrl(parsedMd.canonicalUrl) &&
          parsedMd.canonicalUrl === expectedCanonicalUrl &&
          badLinks.length === 0
          ? `Canonical header URL (${expectedCanonicalUrl}) and ${mdLinks.length} Markdown link(s) resolve to https://rate.vn.`
          : 'Found non-canonical or unexpected header URL(s) in rate://digest/deals.',
        badLinks[0] ??
          (isCanonicalRateUrl(parsedMd.canonicalUrl) &&
          parsedMd.canonicalUrl === expectedCanonicalUrl
            ? null
            : parsedMd.canonicalUrl)
      )
    );
  } else {
    const llmsBadLinks = mdLinks.filter((url) => !isAllowedLlmsTxtLink(url));
    const llmsOk =
      isJsonRpcOk &&
      hasCanonicalRateOriginUrl(text) &&
      /5-star/i.test(text);
    checks.push(
      makeCheck(
        'resource_content_valid',
        llmsOk,
        llmsOk
          ? `${uri} includes https://rate.vn references and 5-star policy guidance.`
          : `${uri} missing https://rate.vn or 5-star policy reference.`
      )
    );
    checks.push(
      makeCheck(
        'canonical_rate_urls',
        isJsonRpcOk && llmsBadLinks.length === 0 && mdLinks.length > 0,
        isJsonRpcOk && llmsBadLinks.length === 0 && mdLinks.length > 0
          ? `All ${mdLinks.length} Markdown link(s) in ${uri} resolve to allowlisted Rate origins (rate.vn, api.rate.vn, github.com/DOS/Rate).`
          : mdLinks.length === 0
            ? `${uri} contains zero canonical Markdown links.`
            : `Found non-canonical Markdown link(s) in ${uri}.`,
        llmsBadLinks[0] ?? null
      )
    );
  }

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? `Strictly 5-star ratings with zero 10-point leakage in ${uri}.`
        : `Detected 10-point rating leakage or >5-star expression in ${uri}.`,
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? `Zero Unicode em/en-dashes in ${uri}.`
        : `Forbidden Unicode em/en-dash or HTML dash entity in ${uri}.`,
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
    id: probeId,
    label: probeLabel,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      uri,
      mimeType: firstContent?.mimeType ?? null,
      linkCount: mdLinks.length,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

const RAW_TEMPLATE_URIS_BY_DETAILS = new WeakMap();

/**
 * Evaluates MCP `resources/templates/list` asserting `>= 7` templates and
 * presence of all 7 baseline URI templates (merge-order independent with #6041).
 */
export function evaluateMcpResourceTemplatesList(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    minTemplateCount = BASELINE_MCP_RESOURCE_TEMPLATE_COUNT,
    baselineTemplates = BASELINE_MCP_RESOURCE_TEMPLATES,
    requiredTemplates = minTemplateCount >= WAVE215_MCP_RESOURCE_TEMPLATE_COUNT
      ? [ORIGIN_URI_TEMPLATE]
      : [],
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? 'MCP resources/templates/list returned HTTP 200.'
        : `Expected HTTP 200 from MCP resources/templates/list, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.resourceTemplates);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? 'Valid JSON-RPC 2.0 resources/templates/list envelope.'
        : 'Invalid JSON-RPC 2.0 resources/templates/list response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed)
    )
  );

  const templates = isJsonRpcOk ? parsed.result.resourceTemplates : [];
  const templateUris = [];
  const malformedTemplateIndexes = [];
  const duplicateTemplateUris = [];
  const templateSet = new Set();

  templates.forEach((t, index) => {
    if (!isPlainObject(t) || !isValidTemplateUri(t.uriTemplate)) {
      malformedTemplateIndexes.push(index);
      return;
    }
    const uri = t.uriTemplate;
    templateUris.push(uri);
    if (templateSet.has(uri)) {
      duplicateTemplateUris.push(uri);
    } else {
      templateSet.add(uri);
    }
  });

  const templatesWellFormed =
    isJsonRpcOk &&
    malformedTemplateIndexes.length === 0 &&
    duplicateTemplateUris.length === 0 &&
    templateUris.length === templates.length;

  const sanitizeTemplateUri = (uri) => sanitizeDiscoveryUrl(uri, 200) ?? '[REDACTED]';
  const safeTemplateUris = templateUris.map(sanitizeTemplateUri);
  const safeDuplicateTemplateUris = duplicateTemplateUris.map(sanitizeTemplateUri);

  checks.push(
    makeCheck(
      'templates_valid_and_unique',
      templatesWellFormed,
      !isJsonRpcOk
        ? 'Invalid JSON-RPC 2.0 resources/templates/list envelope.'
        : malformedTemplateIndexes.length > 0
          ? `Found ${malformedTemplateIndexes.length} malformed resource template entr(y/ies) without a valid uriTemplate.`
          : safeDuplicateTemplateUris.length > 0
            ? `Found duplicate uriTemplate entr(y/ies): ${safeDuplicateTemplateUris.join(', ')}.`
            : `All ${templateUris.length} resource templates have valid unique uriTemplate strings.`,
      !isJsonRpcOk
        ? 'invalid_envelope'
        : malformedTemplateIndexes.length > 0
          ? `malformed_index:${malformedTemplateIndexes[0]}`
          : safeDuplicateTemplateUris[0] ?? `${templateUris.length}`
    )
  );

  checks.push(
    makeCheck(
      'template_count_min',
      templateSet.size >= minTemplateCount,
      templateSet.size >= minTemplateCount
        ? `MCP exposes ${templateSet.size} unique valid resource templates (>= ${minTemplateCount}).`
        : `Expected at least ${minTemplateCount} unique valid MCP resource templates, got ${templateSet.size} (raw=${templates.length}).`,
      String(templateSet.size)
    )
  );

  const requiredTemplateList = Array.isArray(requiredTemplates)
    ? requiredTemplates.filter((uri) => typeof uri === 'string' && uri.length > 0)
    : [];
  const expectedTemplateList = Array.from(
    new Set([...baselineTemplates, ...requiredTemplateList])
  );
  const missingTemplates = expectedTemplateList.filter((uri) => !templateSet.has(uri));
  checks.push(
    makeCheck(
      'baseline_templates_present',
      missingTemplates.length === 0,
      missingTemplates.length === 0
        ? requiredTemplateList.length > 0
          ? `All ${baselineTemplates.length} baseline and required resource URI templates are present (${requiredTemplateList.join(', ')}).`
          : `All ${baselineTemplates.length} baseline resource URI templates are present.`
        : `Missing required resource template(s): ${missingTemplates.join(', ')}.`,
      missingTemplates[0] ?? `${expectedTemplateList.length}/${expectedTemplateList.length}`
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in resources/templates/list.'
        : 'Forbidden 10-point or >5-star expression found in resources/templates/list.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in resources/templates/list.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in resources/templates/list.',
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

  const details = {
    templateCount: templates.length,
    validTemplateCount: templateUris.length,
    uniqueTemplateCount: templateSet.size,
    malformedTemplateCount: malformedTemplateIndexes.length,
    malformedTemplateIndexes,
    duplicateTemplateUris: safeDuplicateTemplateUris,
    templatesWellFormed,
    minTemplateCount,
    templateUris: safeTemplateUris,
    missingTemplates,
  };
  RAW_TEMPLATE_URIS_BY_DETAILS.set(details, templateUris);

  return {
    id: 'mcp_resource_templates_list',
    label: 'MCP resources/templates/list',
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details,
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

function validateCompletionEnvelope(parsed, expectedId) {
  const completion =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    isPlainObject(parsed.result.completion)
      ? parsed.result.completion
      : null;

  const isExpectedIdValid =
    expectedId === undefined
      ? true
      : (typeof expectedId === 'string' && expectedId.length > 0) ||
        (typeof expectedId === 'number' && Number.isFinite(expectedId));
  const hasMatchingId =
    isPlainObject(parsed) &&
    Object.hasOwn(parsed, 'id') &&
    isExpectedIdValid &&
    (expectedId !== undefined
      ? parsed.id === expectedId
      : (typeof parsed.id === 'string' && parsed.id.length > 0) ||
        (typeof parsed.id === 'number' && Number.isFinite(parsed.id)));
  const observedIdLabel =
    isPlainObject(parsed) && Object.hasOwn(parsed, 'id')
      ? formatRedactedJsonRpcId(parsed.id)
      : 'missing';
  const expectedIdLabel =
    expectedId !== undefined
      ? formatRedactedJsonRpcId(expectedId)
      : 'non-empty string/number';

  const totalValid =
    completion !== null &&
    (completion.hasMore === true
      ? completion.total === undefined ||
        (typeof completion.total === 'number' &&
          Number.isInteger(completion.total) &&
          completion.total >= (Array.isArray(completion.values) ? completion.values.length : 0))
      : typeof completion.total === 'number' &&
        Number.isInteger(completion.total) &&
        completion.total === (Array.isArray(completion.values) ? completion.values.length : -1));

  const isJsonRpcOk =
    Boolean(completion) &&
    hasMatchingId &&
    Array.isArray(completion.values) &&
    typeof completion.hasMore === 'boolean' &&
    completion.values.length <= MAX_MCP_COMPLETION_VALUES &&
    totalValid;

  return {
    completion,
    hasMatchingId,
    observedIdLabel,
    expectedIdLabel,
    isJsonRpcOk,
  };
}

/**
 * Evaluates MCP `completion/complete` for `rate://digest/deals/{category}`.
 */
export function evaluateMcpCompletionComplete(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    uriTemplate = COMPLETION_DIGEST_URI_TEMPLATE,
    argumentName = 'category',
    argumentValue = '',
    expectedCategoryCount = EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    requiredCategories = REQUIRED_DIGEST_COMPLETION_CATEGORIES,
    forbiddenCategories = FORBIDDEN_DIGEST_COMPLETION_CATEGORIES,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `MCP completion/complete (${uriTemplate}) returned HTTP 200.`
        : `Expected HTTP 200 from MCP completion/complete, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${uriTemplate}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const values = isJsonRpcOk ? completion.values : [];
  const allStringsValid =
    isJsonRpcOk &&
    values.every((v) => typeof v === 'string' && CATEGORY_SLUG_RE.test(v));
  const valueSet = new Set(allStringsValid ? values : []);
  const hasDuplicates = allStringsValid && valueSet.size !== values.length;
  const hasInvalidArgumentValue = typeof argumentValue !== 'string';
  const queryLower = hasInvalidArgumentValue ? '' : argumentValue.trim().toLowerCase();
  const expectedCategories =
    queryLower === ''
      ? requiredCategories
      : requiredCategories.filter((slug) => slug.toLowerCase().startsWith(queryLower));
  const expectedSet = new Set(expectedCategories);
  const targetCount =
    queryLower === '' ? expectedCategoryCount : expectedCategories.length;
  const forbiddenFound = allStringsValid
    ? forbiddenCategories.filter((slug) => valueSet.has(slug))
    : [];
  const forbiddenSet = new Set(forbiddenFound);
  const missingCategories = allStringsValid
    ? expectedCategories.filter((slug) => !valueSet.has(slug))
    : [];
  const prefixMismatch =
    queryLower !== '' && allStringsValid
      ? values.filter((slug) => !slug.startsWith(queryLower))
      : [];
  const unexpectedCategories = allStringsValid
    ? [...valueSet].filter(
        (slug) =>
          !expectedSet.has(slug) &&
          !forbiddenSet.has(slug) &&
          (queryLower === '' || slug.startsWith(queryLower))
      )
    : [];
  const countOk =
    isJsonRpcOk &&
    completion.hasMore === false &&
    completion.total === targetCount &&
    values.length === targetCount;

  const completionErrors = [];
  if (hasInvalidArgumentValue) completionErrors.push('invalid non-string argumentValue');
  if (!isJsonRpcOk) completionErrors.push('invalid completion envelope');
  else if (!allStringsValid) completionErrors.push('invalid category slug entry');
  if (hasDuplicates) completionErrors.push('duplicate category entries');
  if (forbiddenFound.length > 0) {
    completionErrors.push(`forbidden categories: ${forbiddenFound.join(', ')}`);
  }
  if (missingCategories.length > 0) {
    completionErrors.push(`missing categories: ${missingCategories.join(', ')}`);
  }
  if (unexpectedCategories.length > 0) {
    completionErrors.push(`unexpected categories: ${unexpectedCategories.join(', ')}`);
  }
  if (prefixMismatch.length > 0) {
    completionErrors.push(`prefix mismatch: ${prefixMismatch.join(', ')}`);
  }
  if (isJsonRpcOk && !countOk) {
    completionErrors.push(
      `expected ${targetCount} categories with hasMore=false, got values=${values.length} total=${safeFormatValue(completion.total)} hasMore=${safeFormatValue(completion.hasMore)}`
    );
  }

  checks.push(
    makeCheck(
      'completion_values_valid',
      completionErrors.length === 0,
      completionErrors.length === 0
        ? `completion/complete returned ${values.length} valid Deal Radar category suggestion(s) for ${uriTemplate}.`
        : `completion/complete validation failed: ${completionErrors.join('; ')}.`,
      completionErrors[0] ?? `${values.length}`
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in completion/complete.'
        : 'Forbidden 10-point or >5-star expression found in completion/complete.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in completion/complete.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in completion/complete.',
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
    id: 'mcp_completion_complete',
    label: `MCP completion/complete (${uriTemplate})`,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      uriTemplate,
      argumentName,
      argumentValue,
      valueCount: values.length,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values,
      missingCategories,
      unexpectedCategories,
      forbiddenFound,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

const RESERVED_NON_PRODUCT_SEGMENTS = new Set([
  '.well-known',
  'api',
  'businesses',
  'categories',
  'chains',
  'deals',
  'developers',
  'mcp',
  'merchants',
  'reviewers',
  'versus',
]);

function normalizeKnownProductCategories(input) {
  const map = new Map();
  if (!input) return map;

  const addEntry = (rawSlug, rawCategory) => {
    if (typeof rawSlug !== 'string') return;
    const slugLower = rawSlug.trim().toLowerCase();
    if (!slugLower || !SLUG_RE.test(slugLower)) return;
    const rawValues =
      rawCategory instanceof Set || Array.isArray(rawCategory)
        ? rawCategory
        : [rawCategory];
    for (const val of rawValues) {
      if (typeof val !== 'string') continue;
      const catLower = val.trim().toLowerCase();
      if (!catLower || !CATEGORY_SLUG_RE.test(catLower)) continue;
      if (!map.has(slugLower)) {
        map.set(slugLower, new Set());
      }
      map.get(slugLower).add(catLower);
    }
  };

  if (input instanceof Map) {
    for (const [slug, cat] of input.entries()) {
      addEntry(slug, cat);
    }
  } else if (isPlainObject(input)) {
    for (const key of Object.keys(input)) {
      if (Object.hasOwn(input, key)) {
        addEntry(key, input[key]);
      }
    }
  }

  return map;
}

function extractCanonicalCategoryFromUrl(rawUrl) {
  if (!isCanonicalRateUrl(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  const catLower = segments[0].toLowerCase();
  const slugLower = segments[1].toLowerCase();
  if (
    RESERVED_NON_PRODUCT_SEGMENTS.has(catLower) ||
    !CATEGORY_SLUG_RE.test(catLower) ||
    !SLUG_RE.test(slugLower)
  ) {
    return null;
  }
  return { categorySlug: catLower, slug: slugLower };
}

function recordKnownProductCategory(targetMap, rawSlug, categorySlug) {
  if (typeof rawSlug !== 'string') return;
  const slugLower = rawSlug.trim().toLowerCase();
  if (!slugLower || !SLUG_RE.test(slugLower)) return;
  if (!targetMap.has(slugLower)) {
    targetMap.set(slugLower, new Set());
  }
  targetMap.get(slugLower).add(categorySlug);
}

function collectCanonicalProductCategories(entries, targetMap = new Map()) {
  if (!Array.isArray(entries)) return targetMap;
  for (const entry of entries) {
    const rawUrl = typeof entry === 'string' ? entry : isPlainObject(entry) ? entry.canonicalUrl : null;
    const urlEvidence = extractCanonicalCategoryFromUrl(rawUrl);
    const entryCategory =
      isPlainObject(entry) && typeof entry.categorySlug === 'string'
        ? entry.categorySlug.trim().toLowerCase()
        : null;
    const validEntryCategory =
      entryCategory && CATEGORY_SLUG_RE.test(entryCategory) ? entryCategory : null;

    if (urlEvidence) {
      recordKnownProductCategory(targetMap, urlEvidence.slug, urlEvidence.categorySlug);
      if (validEntryCategory) {
        recordKnownProductCategory(targetMap, urlEvidence.slug, validEntryCategory);
      }
      if (isPlainObject(entry) && typeof entry.productSlug === 'string') {
        recordKnownProductCategory(targetMap, entry.productSlug, urlEvidence.categorySlug);
      }
    }
    if (isPlainObject(entry) && typeof entry.productSlug === 'string' && validEntryCategory) {
      recordKnownProductCategory(targetMap, entry.productSlug, validEntryCategory);
    }
  }
  return targetMap;
}

/**
 * Evaluates MCP `completion/complete` for prompt context (`context.arguments.locale`)
 * and multi-placeholder resource templates (`rate://product/{category}/{slug}` and
 * `rate://versus/{slugA}-vs-{slugB}`).
 */
export function evaluateMcpContextCompletion(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_context',
    probeLabel,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    refType = 'ref/resource',
    refLabel = COMPLETION_PRODUCT_URI_TEMPLATE,
    argumentName = 'slug',
    argumentValue = '',
    contextArguments = {},
    valueKind = 'slug',
    expectedLocale = null,
    expectedCategory = null,
    knownProductCategories = null,
    categoryMemberSlugs = null,
    strictCategoryMembership = true,
    requireCategoryOverlap = false,
    excludeValues = [],
    forbidSubstring = null,
    requireNonEmpty = true,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const label = probeLabel ?? `MCP completion/complete (${refLabel})`;
  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `${label} returned HTTP 200.`
        : `Expected HTTP 200 from ${label}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${refLabel}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const values = isJsonRpcOk ? completion.values : [];
  const completionErrors = [];
  const excludeSet = new Set(
    (Array.isArray(excludeValues) ? excludeValues : [])
      .map((entry) => (typeof entry === 'string' ? entry.trim().toLowerCase() : ''))
      .filter(Boolean)
  );
  const queryLower = typeof argumentValue === 'string' ? argumentValue.trim().toLowerCase() : '';
  const forbidSubStr = typeof forbidSubstring === 'string' ? forbidSubstring : null;

  if (!isJsonRpcOk) {
    completionErrors.push('invalid completion envelope');
  } else {
    if (requireNonEmpty && values.length === 0) {
      completionErrors.push('empty completion values');
    }
    const seen = new Set();
    let hasDuplicates = false;
    let invalidEntry = null;
    let excludedHit = null;
    let forbiddenSubHit = null;
    let prefixMismatch = null;

    for (const v of values) {
      if (typeof v !== 'string' || !v.trim() || CONTROL_CHAR_RE.test(v)) {
        invalidEntry = invalidEntry ?? safeFormatValue(v);
        continue;
      }
      if (valueKind === 'slug' && (v.length > 120 || !SLUG_RE.test(v))) {
        invalidEntry = invalidEntry ?? v;
        continue;
      }
      const lower = v.toLowerCase();
      if (seen.has(lower)) {
        hasDuplicates = true;
      }
      seen.add(lower);
      if (excludeSet.has(lower)) {
        excludedHit = excludedHit ?? v;
      }
      if (forbidSubStr && lower.includes(forbidSubStr.toLowerCase())) {
        forbiddenSubHit = forbiddenSubHit ?? v;
      }
      if (valueKind === 'slug' && queryLower !== '' && !lower.startsWith(queryLower)) {
        prefixMismatch = prefixMismatch ?? v;
      }
    }

    if (invalidEntry !== null) {
      completionErrors.push(`invalid completion entry: ${invalidEntry}`);
    }
    if (hasDuplicates) {
      completionErrors.push('duplicate completion entries');
    }
    if (excludedHit !== null) {
      completionErrors.push(`excluded value echoed: ${excludedHit}`);
    }
    if (forbiddenSubHit !== null) {
      completionErrors.push(`forbidden substring "${forbidSubstring}" in value: ${forbiddenSubHit}`);
    }
    if (prefixMismatch !== null) {
      completionErrors.push(`prefix mismatch: ${prefixMismatch}`);
    }

    if (expectedLocale === 'en' && values.length > 0) {
      const hasEnMarker = values.some(
        (v) => typeof v === 'string' && /\b(?:under|VND)\b/i.test(v)
      );
      const hasViMarker = values.some(
        (v) => typeof v === 'string' && /\b(?:duoi|chinh hang|giam gia|chup anh|loc khong khi)\b/i.test(v)
      );
      if (!hasEnMarker || hasViMarker) {
        completionErrors.push('locale context "en" was not reflected in completion values');
      }
    } else if (expectedLocale === 'vi' && values.length > 0) {
      const hasViMarker = values.some(
        (v) => typeof v === 'string' && (/\bduoi\b/i.test(v) || /\d+tr\b/i.test(v))
      );
      const hasEnMarker = values.some(
        (v) => typeof v === 'string' && /\b(?:under|VND)\b/i.test(v)
      );
      if (!hasViMarker || hasEnMarker) {
        completionErrors.push('locale context "vi" was not reflected in completion values');
      }
    }
  }

  checks.push(
    makeCheck(
      'completion_values_valid',
      completionErrors.length === 0,
      completionErrors.length === 0
        ? `completion/complete returned ${values.length} valid suggestion(s) for ${refLabel}.`
        : `completion/complete validation failed: ${completionErrors.join('; ')}.`,
      completionErrors[0] ?? `${values.length}`
    )
  );

  const expectedCatLower =
    typeof expectedCategory === 'string' && expectedCategory.trim()
      ? expectedCategory.trim().toLowerCase()
      : null;
  const hasCategoryEvidence =
    expectedCatLower !== null &&
    (knownProductCategories !== null || categoryMemberSlugs !== null);
  const categoryMemberMatches = [];
  const crossCategoryMismatches = [];
  const unverifiedCategorySlugs = [];

  if (hasCategoryEvidence) {
    const knownMap = normalizeKnownProductCategories(knownProductCategories);
    const hasMemberAllowlist = categoryMemberSlugs !== null;
    const memberSet = hasMemberAllowlist
      ? new Set(
          Array.from(categoryMemberSlugs, (entry) =>
            typeof entry === 'string' ? entry.trim().toLowerCase() : ''
          ).filter(Boolean)
        )
      : null;
    const categoryErrors = [];

    if (!isJsonRpcOk) {
      categoryErrors.push('invalid completion envelope');
    } else {
      for (const v of values) {
        if (typeof v !== 'string') continue;
        const lower = v.trim().toLowerCase();
        if (!lower) continue;

        const knownCats = knownMap.get(lower);
        if (knownCats && knownCats.size > 0) {
          const conflictingCats = [...knownCats].filter((cat) => cat !== expectedCatLower);
          if (conflictingCats.length > 0) {
            crossCategoryMismatches.push(`${v} (${conflictingCats.join(',')})`);
            continue;
          }
          if (knownCats.has(expectedCatLower)) {
            categoryMemberMatches.push(v);
            continue;
          }
        }

        if (memberSet !== null) {
          if (memberSet.has(lower)) {
            categoryMemberMatches.push(v);
          } else if (strictCategoryMembership) {
            crossCategoryMismatches.push(`${v} (not in ${expectedCatLower})`);
          } else {
            unverifiedCategorySlugs.push(v);
          }
        } else {
          unverifiedCategorySlugs.push(v);
        }
      }

      if (crossCategoryMismatches.length > 0) {
        categoryErrors.push(
          `cross-category or non-member slug(s) for "${expectedCatLower}": ${crossCategoryMismatches.join(', ')}`
        );
      } else if (
        !strictCategoryMembership &&
        requireCategoryOverlap &&
        memberSet !== null &&
        memberSet.size > 0 &&
        values.length > 0 &&
        categoryMemberMatches.length === 0
      ) {
        categoryErrors.push(
          `none of the returned slugs matched verified "${expectedCatLower}" category evidence`
        );
      }
    }

    const categoryMembershipStatus =
      categoryErrors.length > 0
        ? 'failed'
        : categoryMemberMatches.length > 0
          ? 'verified'
          : 'inconclusive';
    checks.push(
      makeCheck(
        'category_membership_valid',
        categoryErrors.length === 0,
        categoryErrors.length === 0
          ? categoryMembershipStatus === 'verified'
            ? `Category membership check passed for "${expectedCatLower}" (${categoryMemberMatches.length} confirmed, ${unverifiedCategorySlugs.length} unverified, 0 cross-category).`
            : `No cross-category conflict detected for "${expectedCatLower}" (0 confirmed, ${unverifiedCategorySlugs.length} unverified; inconclusive without matching catalog evidence).`
          : `Category membership check failed: ${categoryErrors.join('; ')}.`,
        crossCategoryMismatches[0] ?? `${categoryMemberMatches.length}/${values.length}`
      )
    );
  }

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in completion/complete.'
        : 'Forbidden 10-point or >5-star expression found in completion/complete.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in completion/complete.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in completion/complete.',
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
    id: probeId,
    label,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      refType,
      refLabel,
      argumentName,
      argumentValue,
      contextArguments,
      expectedLocale,
      expectedCategory: expectedCatLower,
      categoryMembershipEvaluated: hasCategoryEvidence,
      categoryMembershipStatus: !hasCategoryEvidence
        ? 'not_evaluated'
        : crossCategoryMismatches.length > 0 ||
            checks.find((c) => c.id === 'category_membership_valid')?.pass === false
          ? 'failed'
          : categoryMemberMatches.length > 0
            ? 'verified'
            : 'inconclusive',
      categoryMemberMatchCount: categoryMemberMatches.length,
      crossCategoryMismatches,
      unverifiedCategorySlugs,
      valueCount: values.length,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

const BIDI_OR_FORMAT_RE = /[\p{Cf}\uFEFF]/u;
const BIDI_OR_FORMAT_GLOBAL_RE = /[\p{Cf}\uFEFF]+/gu;
const HAS_LONE_SURROGATE_RE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
const BUSINESS_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UNICODE_DASH_FOLD_GLOBAL_RE = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMBEDDED_UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMBEDDED_UUID_GLOBAL_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL_IN_TEXT_GLOBAL_RE =
  /[^\s"'`<>()\[\]{},;:@]+@(?:[\p{L}\p{M}\p{N}-]+\.)+[\p{L}\p{M}\p{N}]{2,}|[^\s"'`<>()\[\]{},;:@]+@[\p{L}\p{M}\p{N}-]+/gu;
const DIGIT_RUN_GLOBAL_RE = /\+?\d(?:[^\p{L}\d]*\d){8,}/gu;
const LEADING_DIGIT_RUN_RE = /^\+?\d(?:[^\p{L}\d]*\d){8,}/u;
const LEADING_CONTIGUOUS_DIGIT_RUN_RE = /^(?:\+?84|0)?\d{9,}(?![\p{L}\d])/u;
const LEADING_TIMESTAMP_PREFIX_RE =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?![\p{L}\d])/u;
const STANDARD_TIMESTAMP_GLOBAL_RE =
  /(?<![\p{L}\d])(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?( ?[+-](?:[01]\d|2[0-3]):?[0-5]\d|Z)?(?![\p{L}\d]|\.\d)/gu;
const IMEI_OR_SERIAL_DIGITS_RE = /^\d{14,17}$/;
const PHONE_LIKE_DIGITS_RE = /^(?:\+?84|0)\d{8,10}$/;
const LONG_NUMERIC_ID_RE = /^\d{9,}$/;
const REDACTION_SCAN_WINDOW = 4096;
const UNSAFE_COMPLETION_TOKENS = new Set([
  ...Object.getOwnPropertyNames(Object.prototype).map((key) => key.toLowerCase()),
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
]);

function hasLoneSurrogate(raw) {
  if (typeof raw.isWellFormed === 'function') {
    return !raw.isWellFormed();
  }
  return HAS_LONE_SURROGATE_RE.test(raw);
}

function isWellFormedCompletionString(raw) {
  return (
    typeof raw === 'string' &&
    !CONTROL_CHAR_RE.test(raw) &&
    !BIDI_OR_FORMAT_RE.test(raw) &&
    !hasLoneSurrogate(raw)
  );
}

function classifyPiiOrInternalId(token) {
  if (typeof token !== 'string') return null;
  const normalized = token.normalize('NFKC');
  if (normalized.includes('@')) return 'email';
  const uuidCandidate = normalized.replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');
  if (UUID_RE.test(uuidCandidate) || EMBEDDED_UUID_RE.test(uuidCandidate)) return 'uuid';
  if (IMEI_OR_SERIAL_DIGITS_RE.test(normalized)) return 'imei_or_serial';
  if (PHONE_LIKE_DIGITS_RE.test(normalized)) return 'phone';
  if (LONG_NUMERIC_ID_RE.test(normalized)) return 'numeric_id';
  return null;
}

function sliceUtf16Safe(value, maxLen) {
  if (!Number.isFinite(maxLen) || maxLen <= 0 || value.length === 0) return '';
  const limit = Math.floor(maxLen);
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function isValidCalendarDate(yearStr, monthStr, dayStr) {
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  // Date.UTC maps years 0000-0099 to 1900-1999, intentionally failing closed for sub-100 years.
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function startsWithValidTimestamp(text) {
  const match = LEADING_TIMESTAMP_PREFIX_RE.exec(text);
  if (!match) return false;
  return isValidCalendarDate(text.slice(0, 4), match[1], match[2]);
}

function findNextValidTimestampIndex(text) {
  const tsRe = new RegExp(STANDARD_TIMESTAMP_GLOBAL_RE.source, STANDARD_TIMESTAMP_GLOBAL_RE.flags);
  let tsMatch;
  while ((tsMatch = tsRe.exec(text)) !== null) {
    if (isValidCalendarDate(tsMatch[1], tsMatch[2], tsMatch[3])) {
      return tsMatch.index;
    }
  }
  return -1;
}

function shouldDropTimestampSuffix(suffix, after, isColonTz) {
  const trimmedSuffix = suffix.trimStart();
  if (!trimmedSuffix || trimmedSuffix === 'Z' || !after) return false;
  if (!after.trimStart()) return false;

  // Avoid consuming the leading year of a hyphen-joined second timestamp (e.g., ts1-2026-12-28 15:27:00).
  if (trimmedSuffix.startsWith('-') && startsWithValidTimestamp(`${trimmedSuffix.slice(1)}${after}`)) {
    return true;
  }

  // Bound suffix lookahead to the next valid exempt timestamp so it cannot split a digit run.
  const nextTsIdx = findNextValidTimestampIndex(after);
  const boundedAfter = nextTsIdx >= 0 ? after.slice(0, nextTsIdx) : after;

  // Only guard when boundedAfter actually continues with a digit (with optional non-letter separators).
  if (!/^[^\p{L}\d]*\d/u.test(boundedAfter)) return false;

  // Only guard when suffix + boundedAfter would actually match DIGIT_RUN_GLOBAL_RE.
  const combinedCandidate = `${trimmedSuffix.replace(/^[.-]/, '')}${boundedAfter}`;
  if (!LEADING_DIGIT_RUN_RE.test(combinedCandidate)) return false;

  // Never let an optional TZ or fractional suffix swallow digits joined by a hyphen.
  if (boundedAfter.startsWith('-')) return true;

  const afterDigitsStart = boundedAfter.replace(/^[^\p{L}\d]+/u, '');

  if (trimmedSuffix.startsWith('+') || trimmedSuffix.startsWith('-')) {
    if (!isColonTz) {
      if (!/^[ ,;)\]]/.test(boundedAfter)) return true;
      if (LEADING_CONTIGUOUS_DIGIT_RUN_RE.test(afterDigitsStart)) return false;
      // Keep only VN-phone-shaped grouped runs here so IMEI/numeric_id prefixes (e.g. +0912 3456 7890 12) fail closed.
      const leadRun = LEADING_DIGIT_RUN_RE.exec(afterDigitsStart);
      const isStandaloneGroupedPhone =
        leadRun !== null &&
        classifyPiiOrInternalId(leadRun[0].replace(/\D/g, '')) === 'phone';
      return !isStandaloneGroupedPhone;
    }
    return !LEADING_DIGIT_RUN_RE.test(afterDigitsStart);
  }

  if (trimmedSuffix.startsWith('.')) {
    return !LEADING_DIGIT_RUN_RE.test(afterDigitsStart);
  }

  return false;
}

function redactDigitRunSlice(segment) {
  if (!segment) return '';
  return segment.replace(DIGIT_RUN_GLOBAL_RE, (match) => {
    const kind = classifyPiiOrInternalId(match.replace(/\D/g, ''));
    return kind !== null ? `[REDACTED:${kind}]` : match;
  });
}

function redactDigitRuns(text) {
  let out = '';
  let lastIndex = 0;
  const tsRe = new RegExp(STANDARD_TIMESTAMP_GLOBAL_RE.source, STANDARD_TIMESTAMP_GLOBAL_RE.flags);
  let tsMatch;
  while ((tsMatch = tsRe.exec(text)) !== null) {
    const start = tsMatch.index;
    const rawTs = tsMatch[0];
    if (!isValidCalendarDate(tsMatch[1], tsMatch[2], tsMatch[3])) {
      continue;
    }
    const frac = tsMatch[4] ?? '';
    const tz = tsMatch[5] ?? '';
    let exemptEnd = start + rawTs.length;
    if (tz) {
      const tzStart = exemptEnd - tz.length;
      if (shouldDropTimestampSuffix(tz, text.slice(exemptEnd), tz.includes(':'))) {
        exemptEnd = tzStart;
      }
    }
    if (frac && exemptEnd === start + rawTs.length - (tz ? tz.length : 0)) {
      const fracStart = exemptEnd - frac.length;
      if (shouldDropTimestampSuffix(frac, text.slice(exemptEnd), false)) {
        exemptEnd = fracStart;
      }
    }
    out += redactDigitRunSlice(text.slice(lastIndex, start));
    out += text.slice(start, exemptEnd);
    lastIndex = exemptEnd;
    tsRe.lastIndex = exemptEnd;
  }
  out += redactDigitRunSlice(text.slice(lastIndex));
  return out;
}

/**
 * Sanitizes and redacts untrusted probe text (error messages, mismatched IDs,
 * resource URIs) so probe reports never emit raw emails, phones, UUIDs,
 * numeric IDs, control/bidi characters, or Unicode em/en-dashes.
 */
export function redactProbeText(value, maxLength = 200) {
  if (value === null || value === undefined) return '';
  const bound =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : 200;
  const scanLimit = Math.max(bound * 4, REDACTION_SCAN_WINDOW);
  let text = sliceUtf16Safe(safeFormatValue(value), scanLimit)
    .normalize('NFKC')
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
    .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-')
    .replace(EMBEDDED_UUID_GLOBAL_RE, '[REDACTED:uuid]')
    .replace(EMAIL_IN_TEXT_GLOBAL_RE, '[REDACTED:email]')
    .replace(/\s+/g, ' ')
    .trim();
  text = redactDigitRuns(text);
  if (text.length > bound) {
    text = sliceUtf16Safe(text, bound);
    const lastBracketIdx = text.lastIndexOf('[');
    if (lastBracketIdx >= 0) {
      const tail = text.slice(lastBracketIdx);
      if ('[REDACTED:'.startsWith(tail) || /^\[REDACTED(?::[a-z_]*)?$/.test(tail)) {
        text = text.slice(0, lastBracketIdx).trimEnd();
        if (!text && bound >= 10) return '[REDACTED]';
      }
    }
  }
  return text;
}

function redactJsonRpcErrorMessage(parsed) {
  if (!isPlainObject(parsed) || !isPlainObject(parsed.error)) return null;
  const errMsg = parsed.error.message;
  if (errMsg === null || errMsg === undefined || errMsg === '') return null;
  const redacted = redactProbeText(errMsg, 200);
  return redacted || '[REDACTED]';
}

function formatRedactedJsonRpcId(id) {
  if (id === null) return 'null';
  if (typeof id === 'string') return JSON.stringify(redactProbeText(id, 120));
  if (typeof id === 'number') {
    if (!Number.isFinite(id)) return JSON.stringify(redactProbeText(id, 120));
    const raw = String(id);
    const redacted = redactProbeText(raw, 120);
    return redacted === raw ? raw : JSON.stringify(redacted);
  }
  return typeof id;
}

function isPiiOrInternalIdLike(token) {
  return classifyPiiOrInternalId(token) !== null;
}

/**
 * Folds Vietnamese diacritics (NFC/NFD) and D-stroke to lowercase ASCII.
 * Applies NFKC first to catch full-width Latin/digits/punctuation (note: the
 * server `foldVietnameseCompletionText` in `mcp-completions.ts` folds NFD/NFC only).
 */
export function foldVietnameseCompletionText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

const BUSINESS_LEADING_SEP_RE = /[\s\-_.]/;
const BUSINESS_TRAILING_NON_SLUG_SEP_RE = /[\s._]/;
const BUSINESS_SEPARATOR_ONLY_RE = /^[\s\-_.]+$/;
const COMBINING_MARK_ONLY_RE = /^\p{M}+$/u;

function isCombiningMarkOnlyBusinessQuery(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return false;
  const normalizedPrefix = normalizeBusinessSlugPrefix(trimmed);
  // Match server normalizeBusinessSlugPrefixQuery (NFC only) so NFKC-only
  // separator overrides like '\u2026', '\uff0e\uff0e', and '\uff0d\uff0d'
  // are not treated as unfiltered ASCII separators.
  const isSeparatorOnly = BUSINESS_SEPARATOR_ONLY_RE.test(trimmed.normalize('NFC'));
  return (
    COMBINING_MARK_ONLY_RE.test(trimmed) ||
    (normalizedPrefix.length === 0 && !isSeparatorOnly)
  );
}

export function normalizeBusinessSlugPrefix(raw) {
  const folded = foldVietnameseCompletionText(raw).trim();
  if (!folded) return '';
  let start = 0;
  let end = folded.length;
  // Strip leading separators (no public business slug starts with one) and
  // trailing non-slug separators (whitespace, `.`, `_`), while preserving an
  // intentional trailing `-` so inputs like `cong-` / `công-` do not falsely
  // widen prefix matching to `conglomerate` (matches server mcp-completions.ts).
  while (start < end && BUSINESS_LEADING_SEP_RE.test(folded[start])) {
    start += 1;
  }
  while (end > start && BUSINESS_TRAILING_NON_SLUG_SEP_RE.test(folded[end - 1])) {
    end -= 1;
  }
  if (start >= end) return '';
  return folded.slice(start, end).replace(/[\s\-_.]+/g, '-');
}

function normalizeForIdentifierScan(value) {
  return typeof value === 'string'
    ? value
        .normalize('NFKC')
        .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
        .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-')
    : '';
}

function findSensitiveIdentifierInQuery(raw, prefix) {
  const normalizedRaw = normalizeForIdentifierScan(raw);
  const normalizedPrefix = normalizeForIdentifierScan(prefix);
  const strippedPrefix = normalizedPrefix.replace(/^-+|-+$/g, '');
  const directKind =
    classifyPiiOrInternalId(normalizedRaw) ??
    classifyPiiOrInternalId(normalizedPrefix) ??
    classifyPiiOrInternalId(strippedPrefix);
  if (directKind !== null) return directKind;
  if (EMBEDDED_UUID_RE.test(normalizedRaw) || EMBEDDED_UUID_RE.test(normalizedPrefix)) return 'uuid';
  for (const run of normalizedRaw.match(DIGIT_RUN_GLOBAL_RE) ?? []) {
    const runKind = classifyPiiOrInternalId(run.replace(/\D/g, ''));
    if (runKind !== null) return runKind;
  }
  return null;
}

function assertSafeBusinessQueryOverride(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  const prefix = normalizeBusinessSlugPrefix(trimmed);
  const kind = findSensitiveIdentifierInQuery(trimmed, prefix);
  if (kind !== null) {
    throw new Error(`Invalid business query override: sensitive identifier rejected (${kind}).`);
  }
  return prefix;
}

function evaluateUtf16LengthList(values, maxValueUtf16Length) {
  let maxObservedUtf16Length = 0;
  let violatingEntry = null;
  let violatingEntryCount = 0;
  let malformedEntry = null;

  for (const v of values) {
    if (typeof v !== 'string') {
      malformedEntry = malformedEntry ?? safeFormatValue(v);
      continue;
    }
    if (!v.trim() || !isWellFormedCompletionString(v)) {
      malformedEntry = malformedEntry ?? safeFormatValue(v);
      continue;
    }
    if (v.length > maxObservedUtf16Length) {
      maxObservedUtf16Length = v.length;
    }
    if (v.length > maxValueUtf16Length) {
      violatingEntryCount += 1;
      violatingEntry = violatingEntry ?? `${v.length} UTF-16 units`;
    }
  }

  return {
    maxObservedUtf16Length,
    violatingEntry,
    violatingEntryCount,
    malformedEntry,
  };
}

/**
 * Evaluates Vietnamese diacritic-insensitive / NFC / NFD `completion/complete`
 * probes (e.g., `build-shopping-plan:goal`) including UTF-16 length hygiene.
 */
export function evaluateMcpViCompletion(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_prompt_goal_vi_folded',
    probeLabel,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    refType = 'ref/prompt',
    refLabel = COMPLETION_PROMPT_BUILD_PLAN,
    argumentName = 'goal',
    argumentValue = '',
    contextArguments = { locale: 'vi' },
    matchMode = 'substring',
    expectedLocale = 'vi',
    expectedSubstrings = [],
    requireNonEmpty = true,
    maxValueUtf16Length = MAX_MCP_COMPLETION_VALUE_LENGTH,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const label = probeLabel ?? `MCP completion/complete (${refLabel}:${argumentName})`;
  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `${label} returned HTTP 200.`
        : `Expected HTTP 200 from ${label}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${refLabel}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const values = isJsonRpcOk ? completion.values : [];
  const completionErrors = [];
  const trimmedQuery = typeof argumentValue === 'string' ? argumentValue.trim() : '';
  const queryFolded = foldVietnameseCompletionText(trimmedQuery).trim();

  if (!isJsonRpcOk) {
    completionErrors.push('invalid completion envelope');
  } else {
    if (requireNonEmpty && values.length === 0) {
      completionErrors.push('empty completion values');
    }
    if (trimmedQuery.length > 0 && queryFolded.length === 0 && values.length > 0) {
      completionErrors.push('combining-mark-only query must not return matches');
    }

    const seen = new Set();
    let hasDuplicates = false;
    let invalidEntry = null;
    let foldedMismatch = null;

    for (const v of values) {
      if (typeof v !== 'string' || !v.trim() || !isWellFormedCompletionString(v)) {
        invalidEntry = invalidEntry ?? safeFormatValue(v);
        continue;
      }
      const lower = v.toLowerCase();
      if (seen.has(lower)) {
        hasDuplicates = true;
      }
      seen.add(lower);

      if (queryFolded.length > 0) {
        const foldedCandidate = foldVietnameseCompletionText(v);
        const matches =
          matchMode === 'prefix'
            ? foldedCandidate.startsWith(queryFolded)
            : foldedCandidate.includes(queryFolded);
        if (!matches) {
          foldedMismatch = foldedMismatch ?? v;
        }
      }
    }

    if (invalidEntry !== null) {
      completionErrors.push(`invalid completion entry: ${invalidEntry}`);
    }
    if (hasDuplicates) {
      completionErrors.push('duplicate completion entries');
    }
    if (foldedMismatch !== null) {
      completionErrors.push(`diacritic-folded ${matchMode} mismatch: ${foldedMismatch}`);
    }

    if (Array.isArray(expectedSubstrings) && expectedSubstrings.length > 0) {
      for (const snippet of expectedSubstrings) {
        const foldedSnippet = foldVietnameseCompletionText(snippet).trim();
        if (!foldedSnippet) continue;
        const found = values.some(
          (v) =>
            typeof v === 'string' && foldVietnameseCompletionText(v).includes(foldedSnippet)
        );
        if (!found) {
          completionErrors.push(`missing expected folded match "${snippet}"`);
        }
      }
    }

    if (expectedLocale === 'vi' && values.length > 0) {
      const hasViMarker = values.some(
        (v) => typeof v === 'string' && (/\bduoi\b/i.test(v) || /\d+tr\b/i.test(v))
      );
      const hasEnMarker = values.some(
        (v) => typeof v === 'string' && /\b(?:under|VND)\b/i.test(v)
      );
      if (!hasViMarker || hasEnMarker) {
        completionErrors.push('locale context "vi" was not reflected in completion values');
      }
    } else if (expectedLocale === 'en' && values.length > 0) {
      const hasEnMarker = values.some(
        (v) => typeof v === 'string' && /\b(?:under|VND)\b/i.test(v)
      );
      const hasViMarker = values.some(
        (v) =>
          typeof v === 'string' &&
          /\b(?:duoi|chinh hang|giam gia|chup anh|loc khong khi)\b/i.test(v)
      );
      if (!hasEnMarker || hasViMarker) {
        completionErrors.push('locale context "en" was not reflected in completion values');
      }
    }
  }

  checks.push(
    makeCheck(
      'completion_values_valid',
      completionErrors.length === 0,
      completionErrors.length === 0
        ? `Vietnamese folded completion/complete returned ${values.length} valid suggestion(s) for ${refLabel}.`
        : `Vietnamese completion/complete validation failed: ${completionErrors.join('; ')}.`,
      completionErrors[0] ?? `${values.length}`
    )
  );

  const lengthCheck = evaluateUtf16LengthList(values, maxValueUtf16Length);
  const lengthErrors = [];
  if (!isJsonRpcOk) lengthErrors.push('invalid completion envelope');
  if (lengthCheck.malformedEntry !== null) {
    lengthErrors.push(`malformed UTF-16 entry: ${lengthCheck.malformedEntry}`);
  }
  if (lengthCheck.violatingEntryCount > 0) {
    lengthErrors.push(
      `${lengthCheck.violatingEntryCount} entry(ies) exceeded ${maxValueUtf16Length} UTF-16 code units`
    );
  }
  checks.push(
    makeCheck(
      'utf16_length_hygiene',
      lengthErrors.length === 0,
      lengthErrors.length === 0
        ? `All ${values.length} completion value(s) satisfy <= ${maxValueUtf16Length} UTF-16 code units (max=${lengthCheck.maxObservedUtf16Length}).`
        : `UTF-16 length hygiene failed: ${lengthErrors.join('; ')}.`,
      lengthCheck.violatingEntry ?? lengthCheck.malformedEntry ?? String(lengthCheck.maxObservedUtf16Length)
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in completion/complete.'
        : 'Forbidden 10-point or >5-star expression found in completion/complete.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in completion/complete.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in completion/complete.',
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
    id: probeId,
    label,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      refType,
      refLabel,
      argumentName,
      argumentValue,
      queryFolded,
      contextArguments,
      expectedLocale,
      maxValueUtf16Length,
      maxObservedUtf16Length: lengthCheck.maxObservedUtf16Length,
      valueCount: values.length,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `completion/complete` for `rate://business/{slug}` verifying
 * space-to-hyphen / accented Vietnamese prefix matching, PII-free sanitized
 * business slugs (`<= 80` chars), bounded (`<= 100`) output, and UTF-16 hygiene.
 */
export function evaluateMcpBusinessSlugCompletion(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_resource_business_slug',
    probeLabel,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    argumentValue = '',
    requireNonEmpty = false,
    maxSlugLength = MAX_MCP_BUSINESS_SLUG_LENGTH,
    maxValueUtf16Length = MAX_MCP_COMPLETION_VALUE_LENGTH,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const label = probeLabel ?? `MCP completion/complete (${COMPLETION_BUSINESS_URI_TEMPLATE})`;
  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `${label} returned HTTP 200.`
        : `Expected HTTP 200 from ${label}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${COMPLETION_BUSINESS_URI_TEMPLATE}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const values = isJsonRpcOk ? completion.values : [];
  const reportedValues = isJsonRpcOk ? values.slice() : [];
  const slugErrors = [];
  let firstErrorSample = null;
  let redactedValueCount = 0;
  let firstMalformedIndex = null;
  const trimmedQuery = typeof argumentValue === 'string' ? argumentValue.trim() : '';
  const normalizedPrefix = normalizeBusinessSlugPrefix(trimmedQuery);

  if (!isJsonRpcOk) {
    slugErrors.push('invalid completion envelope');
  } else {
    if (values.length > MAX_MCP_COMPLETION_VALUES) {
      slugErrors.push(`exceeded max completion bound (${values.length} > ${MAX_MCP_COMPLETION_VALUES})`);
    }
    if (requireNonEmpty && values.length === 0) {
      slugErrors.push('empty business slug completion values');
    }
    if (isCombiningMarkOnlyBusinessQuery(trimmedQuery) && values.length > 0) {
      slugErrors.push('combining-mark-only query must not return business slugs');
    }

    const seen = new Set();
    let hasDuplicates = false;
    let firstDuplicateIndex = null;
    let invalidSlugInfo = null;
    let piiSlugInfo = null;
    let prefixMismatchIndex = null;

    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (typeof v !== 'string') {
        invalidSlugInfo = invalidSlugInfo ?? { index: i, reason: 'non_string' };
        firstMalformedIndex = firstMalformedIndex ?? i;
        reportedValues[i] = '[REDACTED:invalid]';
        redactedValueCount += 1;
        continue;
      }
      if (!v.trim() || !isWellFormedCompletionString(v)) {
        const reason = !v.trim() ? 'empty' : 'malformed';
        invalidSlugInfo = invalidSlugInfo ?? { index: i, reason };
        firstMalformedIndex = firstMalformedIndex ?? i;
        reportedValues[i] = '[REDACTED:invalid]';
        redactedValueCount += 1;
        continue;
      }
      const piiKind = classifyPiiOrInternalId(v);
      if (piiKind !== null) {
        piiSlugInfo = piiSlugInfo ?? { index: i, kind: piiKind };
        reportedValues[i] = `[REDACTED:${piiKind}]`;
        redactedValueCount += 1;
        continue;
      }
      const lower = v.toLowerCase();
      if (
        v !== lower ||
        v.length > maxSlugLength ||
        !BUSINESS_SLUG_RE.test(v) ||
        UNSAFE_COMPLETION_TOKENS.has(lower)
      ) {
        const reason =
          v !== lower
            ? 'uppercase'
            : v.length > maxSlugLength
              ? 'too_long'
              : UNSAFE_COMPLETION_TOKENS.has(lower)
                ? 'unsafe_token'
                : 'bad_format';
        invalidSlugInfo = invalidSlugInfo ?? { index: i, reason };
        reportedValues[i] = '[REDACTED:invalid]';
        redactedValueCount += 1;
        continue;
      }
      if (seen.has(lower)) {
        hasDuplicates = true;
        firstDuplicateIndex = firstDuplicateIndex ?? i;
      }
      seen.add(lower);
      if (normalizedPrefix.length > 0 && !v.startsWith(normalizedPrefix)) {
        prefixMismatchIndex = prefixMismatchIndex ?? i;
        reportedValues[i] = '[REDACTED:prefix_mismatch]';
        redactedValueCount += 1;
      }
    }

    if (piiSlugInfo !== null) {
      slugErrors.push(
        `PII or internal ID-like business slug (type=${piiSlugInfo.kind}, index=${piiSlugInfo.index})`
      );
      firstErrorSample = firstErrorSample ?? `pii[${piiSlugInfo.kind}]@${piiSlugInfo.index}`;
    }
    if (invalidSlugInfo !== null) {
      slugErrors.push(
        `invalid business slug (reason=${invalidSlugInfo.reason}, index=${invalidSlugInfo.index})`
      );
      firstErrorSample =
        firstErrorSample ?? `invalid[${invalidSlugInfo.reason}]@${invalidSlugInfo.index}`;
    }
    if (hasDuplicates) {
      slugErrors.push(`duplicate business slug entries (index=${firstDuplicateIndex})`);
      firstErrorSample = firstErrorSample ?? `duplicate@${firstDuplicateIndex}`;
    }
    if (prefixMismatchIndex !== null) {
      slugErrors.push(
        `normalized prefix "${normalizedPrefix}" mismatch (index=${prefixMismatchIndex})`
      );
      firstErrorSample = firstErrorSample ?? `prefix_mismatch@${prefixMismatchIndex}`;
    }
  }

  const verificationStatus =
    slugErrors.length > 0 || !isJsonRpcOk
      ? 'failed'
      : values.length > 0
        ? 'verified'
        : 'inconclusive';

  checks.push(
    makeCheck(
      'business_slugs_valid',
      slugErrors.length === 0,
      slugErrors.length === 0
        ? verificationStatus === 'verified'
          ? `Business slug completion verified ${values.length} sanitized, PII-free, bounded slug(s).`
          : `No business slugs returned for "${trimmedQuery}" (inconclusive; matching behavior not verified).`
        : `Business slug completion failed: ${slugErrors.join('; ')}.`,
      firstErrorSample ??
        slugErrors[0] ??
        (verificationStatus === 'inconclusive' ? 'inconclusive' : `${values.length}`)
    )
  );

  const lengthCheck = evaluateUtf16LengthList(values, maxValueUtf16Length);
  const lengthErrors = [];
  if (!isJsonRpcOk) lengthErrors.push('invalid completion envelope');
  if (lengthCheck.malformedEntry !== null) {
    lengthErrors.push(
      `malformed UTF-16 entry (index=${firstMalformedIndex ?? 0})`
    );
  }
  if (lengthCheck.violatingEntryCount > 0) {
    lengthErrors.push(
      `${lengthCheck.violatingEntryCount} entry(ies) exceeded ${maxValueUtf16Length} UTF-16 code units`
    );
  }
  checks.push(
    makeCheck(
      'utf16_length_hygiene',
      lengthErrors.length === 0,
      lengthErrors.length === 0
        ? `All ${values.length} business slug(s) satisfy <= ${maxValueUtf16Length} UTF-16 code units (max=${lengthCheck.maxObservedUtf16Length}).`
        : `UTF-16 length hygiene failed: ${lengthErrors.join('; ')}.`,
      lengthCheck.violatingEntry ??
        (lengthCheck.malformedEntry !== null
          ? `malformed@${firstMalformedIndex ?? 0}`
          : String(lengthCheck.maxObservedUtf16Length))
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  const safeHygieneSample = (sample) =>
    (!isJsonRpcOk || redactedValueCount > 0) && sample ? '[REDACTED]' : sample;
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in business completion.'
        : 'Forbidden 10-point or >5-star expression found in business completion.',
      safeHygieneSample(hygiene.tenPointSample ?? hygiene.starScaleSample)
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in business completion.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in business completion.',
      safeHygieneSample(hygiene.dashSample)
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
    id: probeId,
    label,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      refType: 'ref/resource',
      refLabel: COMPLETION_BUSINESS_URI_TEMPLATE,
      argumentName: 'slug',
      argumentValue,
      normalizedPrefix,
      verificationStatus,
      maxSlugLength,
      maxValueUtf16Length,
      maxObservedUtf16Length: lengthCheck.maxObservedUtf16Length,
      valueCount: values.length,
      redactedValueCount,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values: reportedValues,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates non-retail `category` (e.g., `'restaurants'`) on
 * `rate://versus/{slugA}-vs-{slugB}` verifying it strictly fails closed to
 * `{ values: [], total: 0, hasMore: false }`.
 */
export function evaluateMcpVersusNonRetailFailClosed(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_resource_versus_non_retail',
    probeLabel,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    category = WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY,
    argumentName = 'slugB',
    argumentValue = '',
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const label =
    probeLabel ??
    `MCP completion/complete (${COMPLETION_VERSUS_URI_TEMPLATE}, category=${category})`;
  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `${label} returned HTTP 200.`
        : `Expected HTTP 200 from ${label}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${COMPLETION_VERSUS_URI_TEMPLATE}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const failedClosed =
    isJsonRpcOk &&
    completion.values.length === 0 &&
    completion.total === 0 &&
    completion.hasMore === false;
  checks.push(
    makeCheck(
      'fail_closed_empty',
      failedClosed,
      failedClosed
        ? `Non-retail category "${category}" strictly failed closed to { values: [], total: 0, hasMore: false }.`
        : `Expected empty fail-closed response for non-retail category "${category}", got values=${completion?.values?.length ?? 'invalid'} total=${safeFormatValue(completion?.total)} hasMore=${safeFormatValue(completion?.hasMore)}.`,
      failedClosed
        ? '0/0/false'
        : safeFormatValue({
            values: completion?.values?.length ?? null,
            total: completion?.total ?? null,
            hasMore: completion?.hasMore ?? null,
          })
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in non-retail versus completion.'
        : 'Forbidden 10-point or >5-star expression found in non-retail versus completion.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in non-retail versus completion.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in non-retail versus completion.',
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
    id: probeId,
    label,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      refType: 'ref/resource',
      refLabel: COMPLETION_VERSUS_URI_TEMPLATE,
      category,
      argumentName,
      argumentValue,
      failedClosed,
      valueCount: isJsonRpcOk ? completion.values.length : 0,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values: isJsonRpcOk ? completion.values : [],
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates UTF-16 length hygiene (`<= 160` standard, `<= 200` compare list),
 * well-formedness (no control, bidi, or lone-surrogate characters),
 * bounded count (`<= 100`), deduplication, and optional trailing-segment exclusions.
 */
export function evaluateMcpCompletionLengthHygiene(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_compare_list_length_hygiene',
    probeLabel,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId,
    refType = 'ref/prompt',
    refLabel = COMPLETION_PROMPT_COMPARE_PRODUCTS,
    argumentName = 'query_or_slugs',
    argumentValue = '',
    contextArguments = {},
    maxValueUtf16Length = MAX_MCP_COMPLETION_VALUE_LENGTH,
    expectedPrefix = null,
    excludeValues = [],
    requireNonEmpty = false,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const label = probeLabel ?? `MCP completion/complete (${refLabel}:${argumentName} UTF-16 hygiene)`;
  const checks = [];
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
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
        ? `${label} returned HTTP 200.`
        : `Expected HTTP 200 from ${label}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const { completion, hasMatchingId, observedIdLabel, expectedIdLabel, isJsonRpcOk } =
    validateCompletionEnvelope(parsed, expectedId);

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 completion/complete envelope for ${refLabel}.`
        : !hasMatchingId && Boolean(completion)
          ? `Invalid JSON-RPC 2.0 completion/complete response id (expected ${expectedIdLabel}, got ${observedIdLabel}).`
          : 'Invalid JSON-RPC 2.0 completion/complete response or RPC error returned.',
      redactJsonRpcErrorMessage(parsed) ?? (!hasMatchingId && Boolean(completion) ? `id=${observedIdLabel}` : null)
    )
  );

  const values = isJsonRpcOk ? completion.values : [];
  const lengthCheck = evaluateUtf16LengthList(values, maxValueUtf16Length);
  const lengthErrors = [];
  const excludeSet = new Set(
    (Array.isArray(excludeValues) ? excludeValues : [])
      .map((entry) => (typeof entry === 'string' ? entry.trim().toLowerCase() : ''))
      .filter(Boolean)
  );

  let excludedHit = null;
  let prefixMismatch = null;
  let missingAppendedSegment = null;
  let hasDuplicates = false;
  const requiredPrefix =
    typeof expectedPrefix === 'string' && expectedPrefix.length > 0 ? expectedPrefix : null;
  if (!isJsonRpcOk) {
    lengthErrors.push('invalid completion envelope');
  } else {
    if (requireNonEmpty && values.length === 0) {
      lengthErrors.push('empty completion values');
    }
    if (values.length > MAX_MCP_COMPLETION_VALUES) {
      lengthErrors.push(`exceeded max completion bound (${values.length} > ${MAX_MCP_COMPLETION_VALUES})`);
    }
    if (lengthCheck.malformedEntry !== null) {
      lengthErrors.push(`malformed UTF-16 entry: ${lengthCheck.malformedEntry}`);
    }
    if (lengthCheck.violatingEntryCount > 0) {
      lengthErrors.push(
        `${lengthCheck.violatingEntryCount} entry(ies) exceeded ${maxValueUtf16Length} UTF-16 code units`
      );
    }
    const seen = new Set();
    for (const v of values) {
      if (typeof v !== 'string') continue;
      const lower = v.toLowerCase();
      if (seen.has(lower)) {
        hasDuplicates = true;
      }
      seen.add(lower);
      if (requiredPrefix !== null) {
        if (!v.startsWith(requiredPrefix)) {
          prefixMismatch = prefixMismatch ?? v;
        } else {
          const remainder = v.slice(requiredPrefix.length);
          const appendedBaseTokens = remainder
            .split(',')
            .map((segment) => segment.trim().split('@')[0].trim().toLowerCase());
          if (
            appendedBaseTokens.length === 0 ||
            appendedBaseTokens.some((token) => token.length === 0)
          ) {
            missingAppendedSegment = missingAppendedSegment ?? v;
          } else if (excludeSet.size > 0) {
            const matchedExcluded = appendedBaseTokens.find((token) => excludeSet.has(token));
            if (matchedExcluded) {
              excludedHit = excludedHit ?? matchedExcluded;
            }
          }
        }
      } else if (excludeSet.size > 0) {
        const parts = v.split(',');
        const lastSegment = parts[parts.length - 1].trim().split('@')[0].trim().toLowerCase();
        if (excludeSet.has(lastSegment)) {
          excludedHit = excludedHit ?? lastSegment;
        }
      }
    }
    if (hasDuplicates) {
      lengthErrors.push('duplicate completion entries');
    }
    if (prefixMismatch !== null) {
      lengthErrors.push(`missing expected prefix "${requiredPrefix}": ${prefixMismatch}`);
    }
    if (missingAppendedSegment !== null) {
      lengthErrors.push(
        `empty appended segment after expected prefix "${requiredPrefix}": ${missingAppendedSegment}`
      );
    }
    if (excludedHit !== null) {
      lengthErrors.push(`excluded value echoed in suggestion segment: ${excludedHit}`);
    }
  }

  checks.push(
    makeCheck(
      'utf16_length_hygiene',
      lengthErrors.length === 0,
      lengthErrors.length === 0
        ? `All ${values.length} completion value(s) satisfy <= ${maxValueUtf16Length} UTF-16 code units (max=${lengthCheck.maxObservedUtf16Length}).`
        : `UTF-16 length hygiene failed: ${lengthErrors.join('; ')}.`,
      lengthCheck.violatingEntry ??
        lengthCheck.malformedEntry ??
        prefixMismatch ??
        missingAppendedSegment ??
        excludedHit ??
        String(lengthCheck.maxObservedUtf16Length)
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Zero 10-point ratings and valid 5-star scale in completion/complete.'
        : 'Forbidden 10-point or >5-star expression found in completion/complete.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in completion/complete.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity found in completion/complete.',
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
    id: probeId,
    label,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders: extractSafeHeaders(headers),
    checks,
    details: {
      refType,
      refLabel,
      argumentName,
      argumentValue,
      contextArguments,
      maxValueUtf16Length,
      maxObservedUtf16Length: lengthCheck.maxObservedUtf16Length,
      violatingEntryCount: lengthCheck.violatingEntryCount,
      valueCount: values.length,
      total: completion?.total ?? null,
      hasMore: completion?.hasMore ?? null,
      values,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /.well-known/agent-card.json discovery parity, skills,
 * read-only flags, canonical URLs, and hygiene.
 */
export function evaluateWellKnownAgentCard(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    requiredSkills = REQUIRED_AGENT_CARD_SKILLS,
    expectedCompletionMethod = EXPECTED_AGENT_COMPLETION_METHOD,
    minResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    expectedDigestDealCategories = EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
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
        ? 'agent-card.json returned HTTP 200.'
        : `Expected HTTP 200 from agent-card.json, got ${httpStatus}.`,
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

  const schemaValid =
    isPlainObject(parsed) &&
    parsed.name === 'Rate' &&
    isPlainObject(parsed.capabilities) &&
    Array.isArray(parsed.capabilities.extensions) &&
    parsed.capabilities.extensions.length > 0 &&
    Array.isArray(parsed.skills) &&
    parsed.skills.length > 0;

  checks.push(
    makeCheck(
      'schema_valid',
      schemaValid,
      schemaValid
        ? 'agent-card.json matches A2A discovery schema.'
        : 'agent-card.json failed A2A discovery schema check.'
    )
  );

  const extensions = schemaValid ? parsed.capabilities.extensions : [];
  const readonlyExtensionsOk =
    extensions.length > 0 &&
    extensions.every((ext) => isPlainObject(ext) && isPlainObject(ext.params) && ext.params.readOnly === true);
  checks.push(
    makeCheck(
      'extensions_readonly',
      readonlyExtensionsOk,
      readonlyExtensionsOk
        ? `All ${extensions.length} agent-card extensions declare params.readOnly=true.`
        : 'One or more agent-card extensions missing params.readOnly=true.'
    )
  );

  const expectedMcpExtensionUri = `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`;
  const mcpExtension = extensions.find(
    (ext) => isPlainObject(ext) && ext.uri === expectedMcpExtensionUri
  );
  const mcpParams =
    isPlainObject(mcpExtension) && isPlainObject(mcpExtension.params)
      ? mcpExtension.params
      : null;
  const mcpCompletionsErrors = [];
  if (!mcpExtension) {
    mcpCompletionsErrors.push('missing MCP extension entry');
  } else if (!mcpParams) {
    mcpCompletionsErrors.push('missing MCP extension params');
  } else {
    if (mcpParams.completions !== true) {
      mcpCompletionsErrors.push(
        `expected completions=true, got ${redactProbeText(safeFormatValue(mcpParams.completions), 80)}`
      );
    }
    if (mcpParams.completionMethod !== expectedCompletionMethod) {
      mcpCompletionsErrors.push(
        `expected completionMethod="${expectedCompletionMethod}", got ${
          typeof mcpParams.completionMethod === 'string'
            ? JSON.stringify(redactProbeText(mcpParams.completionMethod, 80))
            : redactProbeText(safeFormatValue(mcpParams.completionMethod), 80)
        }`
      );
    }
    if (
      !Number.isInteger(mcpParams.resourceTemplateCount) ||
      mcpParams.resourceTemplateCount < minResourceTemplateCount
    ) {
      mcpCompletionsErrors.push(
        `expected resourceTemplateCount>=${minResourceTemplateCount}, got ${redactProbeText(safeFormatValue(mcpParams.resourceTemplateCount), 80)}`
      );
    }
    if (mcpParams.digestDealCategories !== expectedDigestDealCategories) {
      mcpCompletionsErrors.push(
        `expected digestDealCategories=${expectedDigestDealCategories}, got ${redactProbeText(safeFormatValue(mcpParams.digestDealCategories), 80)}`
      );
    }
  }
  const sanitizeDiscoveryCount = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000) {
      return value;
    }
    return redactProbeText(safeFormatValue(value), 80);
  };
  const safeResourceTemplateCount = mcpParams
    ? sanitizeDiscoveryCount(mcpParams.resourceTemplateCount)
    : null;
  const safeDigestDealCategories = mcpParams
    ? sanitizeDiscoveryCount(mcpParams.digestDealCategories)
    : null;
  checks.push(
    makeCheck(
      'mcp_completions_discovery',
      mcpCompletionsErrors.length === 0,
      mcpCompletionsErrors.length === 0
        ? `MCP extension advertises completions=true, ${expectedCompletionMethod}, ${safeResourceTemplateCount} resource templates, and ${expectedDigestDealCategories} Deal Radar categories.`
        : `agent-card.json MCP completions discovery invalid: ${mcpCompletionsErrors.join('; ')}.`,
      mcpCompletionsErrors[0] ?? `${safeResourceTemplateCount}/${expectedDigestDealCategories}`
    )
  );

  const skillIds = schemaValid
    ? parsed.skills
        .filter((s) => isPlainObject(s) && typeof s.id === 'string')
        .map((s) => s.id)
    : [];
  const skillSet = new Set(skillIds);
  const missingSkills = requiredSkills.filter((id) => !skillSet.has(id));
  checks.push(
    makeCheck(
      'required_skills_present',
      missingSkills.length === 0,
      missingSkills.length === 0
        ? `Required skills exposed (${requiredSkills.join(', ')}).`
        : `Missing required skill(s) in agent-card.json: ${missingSkills.join(', ')}.`,
      missingSkills.join(', ') || requiredSkills.join(', ')
    )
  );

  const urlsToCheck = isPlainObject(parsed)
    ? [parsed.url, parsed.iconUrl, parsed.documentationUrl, parsed.provider?.url]
    : [];
  const badUrls = findNonCanonicalUrls(urlsToCheck);
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isPlainObject(parsed) && badUrls.length === 0,
      isPlainObject(parsed) && badUrls.length === 0
        ? `All ${urlsToCheck.length} top-level agent-card URLs resolve to https://rate.vn.`
        : `Found non-canonical URL(s) in agent-card.json.`,
      sanitizeBadUrlSample(badUrls[0], 120)
    )
  );

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Strictly 5-star ratings with zero 10-point leakage in agent-card.json.'
        : 'Detected 10-point rating leakage or >5-star expression in agent-card.json.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in agent-card.json.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity in agent-card.json.',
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
    id: 'well_known_agent_card',
    label: 'Discovery agent-card.json',
    method: 'GET',
    path: '/.well-known/agent-card.json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      skillCount: skillIds.length,
      skillIds: skillIds.map((id) => redactProbeText(id, 80)),
      missingSkills,
      extensionCount: extensions.length,
      mcpExtensionFound: Boolean(mcpExtension),
      completionsDiscoveryValid: mcpCompletionsErrors.length === 0,
      completionMethod:
        mcpParams && mcpParams.completionMethod !== undefined && mcpParams.completionMethod !== null
          ? redactProbeText(safeFormatValue(mcpParams.completionMethod), 80)
          : null,
      resourceTemplateCount: safeResourceTemplateCount,
      digestDealCategories: safeDigestDealCategories,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

function sameStringSet(listA, listB) {
  const setA = new Set(Array.isArray(listA) ? listA : []);
  const setB = new Set(Array.isArray(listB) ? listB : []);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/**
 * Evaluates GET /.well-known/mcp/server-card.json and checks live parity with
 * MCP `tools/list` (21), `resources/list` (4), and `prompts/list` (6).
 */
export function evaluateWellKnownMcpServerCard(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    expectedResourceCount = EXPECTED_MCP_RESOURCE_COUNT,
    expectedPromptCount = EXPECTED_MCP_PROMPT_COUNT,
    expectedCompletionMethod = EXPECTED_AGENT_COMPLETION_METHOD,
    expectedMaxCompletionValues = MAX_MCP_COMPLETION_VALUES,
    expectedDigestDealCategories = EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    minResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    requiredDigestTemplate = COMPLETION_DIGEST_URI_TEMPLATE,
    requiredOriginTemplate = ORIGIN_URI_TEMPLATE,
    requiredTools = REQUIRED_MCP_TOOLS,
    requiredResources = REQUIRED_MCP_RESOURCES,
    requiredPrompts = REQUIRED_MCP_PROMPTS,
    mcpToolsDetails = null,
    mcpResourcesDetails = null,
    mcpPromptsDetails = null,
    mcpResourceTemplatesDetails = null,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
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
        ? 'server-card.json returned HTTP 200.'
        : `Expected HTTP 200 from server-card.json, got ${httpStatus}.`,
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

  const schemaValid =
    isPlainObject(parsed) &&
    Array.isArray(parsed.tools) &&
    Array.isArray(parsed.resources) &&
    Array.isArray(parsed.prompts) &&
    isPlainObject(parsed.serverInfo) &&
    isPlainObject(parsed.authentication);

  checks.push(
    makeCheck(
      'schema_valid',
      schemaValid,
      schemaValid
        ? 'server-card.json includes tools, resources, prompts, serverInfo, and authentication.'
        : 'server-card.json failed required discovery schema check.'
    )
  );

  const descriptionErrors = [];
  let descriptionLength = null;
  if (!isPlainObject(parsed)) {
    descriptionErrors.push('invalid server-card.json object');
  } else if (typeof parsed.description !== 'string' || !parsed.description.trim()) {
    descriptionErrors.push('description must be a non-empty string');
  } else {
    descriptionLength = parsed.description.length;
    if (parsed.description.length > MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS) {
      descriptionErrors.push(
        `description length ${parsed.description.length} exceeds max ${MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS} chars`
      );
    }
    if (!parsed.description.includes('verify_product_origin')) {
      descriptionErrors.push('description must contain verify_product_origin');
    }
  }
  checks.push(
    makeCheck(
      'description_valid',
      descriptionErrors.length === 0,
      descriptionErrors.length === 0
        ? `server-card.json top-level description is ${descriptionLength} chars (<= ${MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS}) and mentions verify_product_origin.`
        : `server-card.json top-level description invalid: ${descriptionErrors.join('; ')}.`,
      descriptionErrors[0] ?? `${descriptionLength} chars`
    )
  );

  const tools = schemaValid ? parsed.tools : [];
  const resources = schemaValid ? parsed.resources : [];
  const prompts = schemaValid ? parsed.prompts : [];

  const toolNames = tools
    .filter((t) => isPlainObject(t) && typeof t.name === 'string')
    .map((t) => t.name);
  const resourceUris = resources
    .filter((r) => isPlainObject(r) && typeof r.uri === 'string')
    .map((r) => r.uri);
  const promptNames = prompts
    .filter((p) => isPlainObject(p) && typeof p.name === 'string')
    .map((p) => p.name);

  const readonlyOk =
    schemaValid &&
    parsed.readOnly === true &&
    parsed.authentication.readOnly === true &&
    parsed.authentication.required === false &&
    tools.every(
      (t) =>
        isPlainObject(t) &&
        t.readOnly === true &&
        isPlainObject(t.annotations) &&
        t.annotations.readOnlyHint === true
    );
  checks.push(
    makeCheck(
      'readonly_flags',
      readonlyOk,
      readonlyOk
        ? 'server-card.json and all listed tools declare read-only flags.'
        : 'server-card.json missing read-only flags or required=false auth.'
    )
  );

  const countsOk =
    tools.length === expectedToolCount &&
    resources.length === expectedResourceCount &&
    prompts.length === expectedPromptCount &&
    requiredTools.every((t) => toolNames.includes(t)) &&
    requiredResources.every((r) => resourceUris.includes(r)) &&
    requiredPrompts.every((p) => promptNames.includes(p));

  checks.push(
    makeCheck(
      'inventory_counts_exact',
      countsOk,
      countsOk
        ? `server-card.json exposes ${tools.length} tools, ${resources.length} resources, and ${prompts.length} prompts.`
        : `server-card.json inventory mismatch (tools=${tools.length}/${expectedToolCount}, resources=${resources.length}/${expectedResourceCount}, prompts=${prompts.length}/${expectedPromptCount}).`,
      `${tools.length}/${resources.length}/${prompts.length}`
    )
  );

  const completionsErrors = [];
  if (!isPlainObject(parsed)) {
    completionsErrors.push('invalid server-card.json object');
  } else {
    if (!isPlainObject(parsed.capabilities) || !isPlainObject(parsed.capabilities.completions)) {
      completionsErrors.push('capabilities.completions must be a plain object');
    }
    if (!isPlainObject(parsed.completions)) {
      completionsErrors.push('completions metadata must be a plain object');
    } else {
      if (parsed.completions.method !== expectedCompletionMethod) {
        completionsErrors.push(
          `expected completions.method="${expectedCompletionMethod}", got ${
            typeof parsed.completions.method === 'string'
              ? JSON.stringify(redactProbeText(parsed.completions.method, 80))
              : redactProbeText(safeFormatValue(parsed.completions.method), 80)
          }`
        );
      }
      if (parsed.completions.maxValues !== expectedMaxCompletionValues) {
        completionsErrors.push(
          `expected completions.maxValues=${expectedMaxCompletionValues}, got ${redactProbeText(safeFormatValue(parsed.completions.maxValues), 80)}`
        );
      }
      if (parsed.completions.digestDealCategories !== expectedDigestDealCategories) {
        completionsErrors.push(
          `expected completions.digestDealCategories=${expectedDigestDealCategories}, got ${redactProbeText(safeFormatValue(parsed.completions.digestDealCategories), 80)}`
        );
      }
    }
  }
  checks.push(
    makeCheck(
      'completions_capability_valid',
      completionsErrors.length === 0,
      completionsErrors.length === 0
        ? `server-card.json advertises capabilities.completions with ${expectedCompletionMethod}, maxValues=${expectedMaxCompletionValues}, and digestDealCategories=${expectedDigestDealCategories}.`
        : `server-card.json completions capability invalid: ${completionsErrors.join('; ')}.`,
      completionsErrors[0] ?? `${expectedCompletionMethod}/${expectedMaxCompletionValues}/${expectedDigestDealCategories}`
    )
  );

  const cardResourceTemplates =
    isPlainObject(parsed) && Array.isArray(parsed.resourceTemplates)
      ? parsed.resourceTemplates
      : [];
  const cardTemplateUris = cardResourceTemplates
    .filter((t) => isPlainObject(t) && isValidTemplateUri(t.uriTemplate))
    .map((t) => t.uriTemplate);
  const templateParityEvaluated = Array.isArray(mcpResourceTemplatesDetails?.templateUris);
  const liveTemplateUris = templateParityEvaluated
    ? RAW_TEMPLATE_URIS_BY_DETAILS.get(mcpResourceTemplatesDetails) ??
      mcpResourceTemplatesDetails.templateUris
    : [];
  const liveTemplateCount = templateParityEvaluated
    ? typeof mcpResourceTemplatesDetails.templateCount === 'number' &&
      Number.isInteger(mcpResourceTemplatesDetails.templateCount) &&
      mcpResourceTemplatesDetails.templateCount >= 0
      ? mcpResourceTemplatesDetails.templateCount
      : liveTemplateUris.length
    : null;
  const liveHasInvalidUri =
    templateParityEvaluated && liveTemplateUris.some((uri) => !isValidTemplateUri(uri));
  const liveHasDuplicates =
    templateParityEvaluated &&
    (new Set(liveTemplateUris).size !== liveTemplateUris.length ||
      (Array.isArray(mcpResourceTemplatesDetails.duplicateTemplateUris) &&
        mcpResourceTemplatesDetails.duplicateTemplateUris.length > 0));
  const liveMalformedCount =
    templateParityEvaluated &&
    typeof mcpResourceTemplatesDetails.malformedTemplateCount === 'number' &&
    Number.isInteger(mcpResourceTemplatesDetails.malformedTemplateCount) &&
    mcpResourceTemplatesDetails.malformedTemplateCount > 0
      ? mcpResourceTemplatesDetails.malformedTemplateCount
      : 0;
  const liveCountMismatch =
    templateParityEvaluated && liveTemplateCount !== liveTemplateUris.length;
  const liveTemplatesErrors = [];
  if (templateParityEvaluated) {
    if (liveMalformedCount > 0 || liveHasInvalidUri || liveCountMismatch) {
      liveTemplatesErrors.push(
        `live resources/templates/list contains malformed or invalid uriTemplate entries (count=${liveTemplateCount}, valid=${liveTemplateUris.length})`
      );
    }
    if (liveHasDuplicates) {
      liveTemplatesErrors.push(
        'live resources/templates/list contains duplicate uriTemplate entries'
      );
    }
    if (
      liveTemplatesErrors.length === 0 &&
      mcpResourceTemplatesDetails.templatesWellFormed === false
    ) {
      liveTemplatesErrors.push('live resources/templates/list failed well-formedness validation');
    }
  }
  const templateParityErrors = [];
  if (!isPlainObject(parsed) || !Array.isArray(parsed.resourceTemplates)) {
    templateParityErrors.push('missing resourceTemplates array');
  } else {
    if (cardTemplateUris.length !== cardResourceTemplates.length) {
      templateParityErrors.push('one or more resourceTemplates missing valid uriTemplate');
    }
    if (new Set(cardTemplateUris).size !== cardTemplateUris.length) {
      templateParityErrors.push('duplicate uriTemplate entries in resourceTemplates');
    }
    if (cardTemplateUris.length < minResourceTemplateCount) {
      templateParityErrors.push(
        `expected at least ${minResourceTemplateCount} resource templates, got ${cardTemplateUris.length}`
      );
    }
    if (requiredDigestTemplate && !cardTemplateUris.includes(requiredDigestTemplate)) {
      templateParityErrors.push(`missing required template ${requiredDigestTemplate}`);
    }
    if (requiredOriginTemplate && !cardTemplateUris.includes(requiredOriginTemplate)) {
      templateParityErrors.push(`missing required template ${requiredOriginTemplate}`);
    }
    templateParityErrors.push(...liveTemplatesErrors);
    if (templateParityEvaluated && !sameStringSet(cardTemplateUris, liveTemplateUris)) {
      templateParityErrors.push(
        `drift vs live resources/templates/list (card=${cardTemplateUris.length}, mcp=${liveTemplateUris.length})`
      );
    }
  }
  const requiredTemplatesSummary = [requiredDigestTemplate, requiredOriginTemplate]
    .filter(Boolean)
    .join(', ');
  checks.push(
    makeCheck(
      'resource_templates_parity',
      templateParityErrors.length === 0,
      templateParityErrors.length === 0
        ? templateParityEvaluated
          ? `server-card.json exposes ${cardTemplateUris.length} resource templates matching live MCP resources/templates/list.`
          : `server-card.json exposes ${cardTemplateUris.length} resource templates including ${requiredTemplatesSummary}.`
        : `server-card.json resourceTemplates check failed: ${templateParityErrors.join('; ')}.`,
      templateParityErrors[0] ?? String(cardTemplateUris.length)
    )
  );

  const canonicalAiPluginUrl = `${CANONICAL_RATE_ORIGIN}/.well-known/ai-plugin.json`;
  const canonicalAgentCardUrl = `${CANONICAL_RATE_ORIGIN}/.well-known/agent-card.json`;
  const links = isPlainObject(parsed?.links) ? parsed.links : {};
  const urlsToCheck = isPlainObject(parsed)
    ? [
        parsed.serverInfo?.websiteUrl,
        parsed.documentationUrl,
        links.mcpDocs,
        links.developers,
        links.llmsTxt,
        links.llmsFullTxt,
        links.openApiAlias,
        links.legacyMcpJson,
        links.apiCatalog,
        links.aiPlugin,
        links.agentCard,
      ]
    : [];
  const badUrls = findNonCanonicalUrls(urlsToCheck);
  const crossLinkErrors = [];
  if (isPlainObject(parsed)) {
    if (links.aiPlugin !== canonicalAiPluginUrl) {
      crossLinkErrors.push(`links.aiPlugin must equal ${canonicalAiPluginUrl}`);
    }
    if (links.agentCard !== canonicalAgentCardUrl) {
      crossLinkErrors.push(`links.agentCard must equal ${canonicalAgentCardUrl}`);
    }
  }
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isPlainObject(parsed) && badUrls.length === 0 && crossLinkErrors.length === 0,
      isPlainObject(parsed) && badUrls.length === 0 && crossLinkErrors.length === 0
        ? `All ${urlsToCheck.length} canonical server-card URLs resolve to https://rate.vn.`
        : badUrls.length > 0
          ? 'Found non-canonical URL(s) in server-card.json.'
          : `server-card.json cross-link check failed: ${crossLinkErrors.join('; ')}.`,
      badUrls.length > 0
        ? sanitizeBadUrlSample(badUrls[0], 120) ?? crossLinkErrors[0] ?? null
        : crossLinkErrors[0] ?? null
    )
  );

  const parityMismatches = [];
  const parityEvaluated =
    Array.isArray(mcpToolsDetails?.toolNames) &&
    Array.isArray(mcpResourcesDetails?.resourceUris) &&
    Array.isArray(mcpPromptsDetails?.promptNames);
  if (parityEvaluated) {
    if (!sameStringSet(toolNames, mcpToolsDetails.toolNames)) {
      parityMismatches.push(`tools(card=${toolNames.length}, mcp=${mcpToolsDetails.toolNames.length})`);
    }
    if (!sameStringSet(resourceUris, mcpResourcesDetails.resourceUris)) {
      parityMismatches.push(`resources(card=${resourceUris.length}, mcp=${mcpResourcesDetails.resourceUris.length})`);
    }
    if (!sameStringSet(promptNames, mcpPromptsDetails.promptNames)) {
      parityMismatches.push(`prompts(card=${promptNames.length}, mcp=${mcpPromptsDetails.promptNames.length})`);
    }
    if (templateParityEvaluated && templateParityErrors.length > 0) {
      parityMismatches.push(`resourceTemplates(${templateParityErrors.join('; ')})`);
    }
    checks.push(
      makeCheck(
        'live_mcp_parity',
        parityMismatches.length === 0,
        parityMismatches.length === 0
          ? 'Exact parity between server-card.json and live MCP tools, resources, and prompts.'
          : `server-card.json drift vs live MCP: ${parityMismatches.join(', ')}.`,
        parityMismatches[0] ?? null
      )
    );
  }

  const hygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  checks.push(
    makeCheck(
      'hygiene_5star_only',
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation,
      !hygiene.hasTenPointViolation && !hygiene.hasStarScaleViolation
        ? 'Strictly 5-star ratings with zero 10-point leakage in server-card.json.'
        : 'Detected 10-point rating leakage or >5-star expression in server-card.json.',
      hygiene.tenPointSample ?? hygiene.starScaleSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      !hygiene.hasDashViolation,
      !hygiene.hasDashViolation
        ? 'Zero Unicode em/en-dashes in server-card.json.'
        : 'Forbidden Unicode em/en-dash or HTML dash entity in server-card.json.',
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
    id: 'well_known_mcp_server_card',
    label: 'Discovery server-card.json',
    method: 'GET',
    path: '/.well-known/mcp/server-card.json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      toolCount: tools.length,
      resourceCount: resources.length,
      promptCount: prompts.length,
      completionsCapabilityValid: completionsErrors.length === 0,
      resourceTemplateCount: cardTemplateUris.length,
      resourceTemplateUris: cardTemplateUris.map((uri) => sanitizeDiscoveryUrl(uri, 200) ?? '[REDACTED]'),
      resourceTemplatesParityEvaluated: templateParityEvaluated,
      resourceTemplatesParityPassed: templateParityEvaluated && templateParityErrors.length === 0,
      parityEvaluated,
      parityPassed: parityEvaluated && parityMismatches.length === 0,
      parityMismatches,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

const WAVE210_VALID_GTIN_KINDS = new Set(['ean8', 'upc_a', 'ean13', 'gtin14']);
const WAVE210_HEX32_RE = /^0x[0-9a-f]{64}$/i;
const WAVE210_GTIN_DIGITS_RE = /^(?:\d{8}|\d{12}|\d{13}|\d{14})$/;
const WAVE210_IMEI_DIGITS_RE = /^\d{15}$/;
const WAVE210_FORBIDDEN_TEN_POINT_KEYS = new Set([
  'expertscore10',
  'expertrating10',
  'userrating10',
  'userscore10',
  'rating10',
  'score10',
]);
const WAVE210_API_CATALOG_LINK_RELS = Object.freeze([
  'service-desc',
  'service-doc',
  'status',
  'describedby',
]);
const LLMS_FULL_TXT_HEADROOM_MAX_BYTES = 29 * 1024;
const LLMS_FULL_TXT_HARD_MAX_BYTES = 30 * 1024;
const WAVE210_LLMS_FULL_TXT_REQUIRED_API_URLS = Object.freeze([
  { key: 'openapi.json', label: `${CANONICAL_API_ORIGIN}/v1/openapi.json`, match: (p) => p === '/v1/openapi.json' },
  { key: 'origin-lookup', label: `${CANONICAL_API_ORIGIN}/v1/origin-lookup`, match: (p) => p === '/v1/origin-lookup' },
  {
    key: 'origin-evidence/',
    label: `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`,
    match: (p) => p.startsWith('/v1/origin-evidence/'),
  },
  { key: 'combo-cart', label: `${CANONICAL_API_ORIGIN}/v1/combo-cart`, match: (p) => p === '/v1/combo-cart' },
  { key: 'og', label: `${CANONICAL_API_ORIGIN}/v1/og`, match: (p) => p === '/v1/og' },
]);
const WAVE210_LLMS_FULL_SURFACE_COUNTS_RE =
  /\b(\d+)\s+tools\b[^.\n]{0,40}\b(\d+)\s+(?:static\s+)?resources\b[^.\n]{0,40}\b(\d+)\s+(?:dynamic\s+)?templates\b[^.\n]{0,40}\b(\d+)\s+(?:workflow\s+)?prompts\b/i;
const WAVE210_LLMS_FULL_SURFACE_LINE_RE = /Surface\s+Counts\s*:\s*([^\n]+)/i;
const WAVE210_LLMS_TXT_REQUIRED_MARKERS = Object.freeze([
  '## When to Use Rate',
  '## Model Context Protocol (MCP) Server',
  '## REST API v1',
  '## AI Discovery',
  '/llms-full.txt',
  '/.well-known/ai-plugin.json',
  `${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
  `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`,
  `${CANONICAL_API_ORIGIN}/v1/chains/`,
  `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
  `${CANONICAL_API_ORIGIN}/v1/og`,
]);
const WAVE210_CANONICAL_CHAINS_BRANCHES_PATH_RE = /^\/v1\/chains\/(?:(?!%7[BbDd])[^/])+\/branches$/;
const WAVE210_LEGACY_DELIM_CHARS = String.raw`?#/\s<>)\`"';,\]*|`;
const WAVE210_LEGACY_LEAD_RE = String.raw`(?:^|[\s(<=:\`"'[*|])`;
const WAVE210_LEGACY_TRAIL_RE = String.raw`(?:[${WAVE210_LEGACY_DELIM_CHARS}]|[.:!]+(?=[${WAVE210_LEGACY_DELIM_CHARS}]|$)|$)`;
const WAVE210_LEGACY_HOST_RE = String.raw`(?:(?:https?:)?\/\/[^\s/]+|(?:[a-z0-9-]+\.)*rate\.vn(?::\d+)?)`;
const WAVE210_LEGACY_ORIGIN_LOOKUP_RE = new RegExp(
  `${WAVE210_LEGACY_LEAD_RE}${WAVE210_LEGACY_HOST_RE}?\\/api\\/v1\\/rate\\/origin-lookup${WAVE210_LEGACY_TRAIL_RE}`,
  'i'
);
const WAVE210_LEGACY_ORIGIN_EVIDENCE_RE = new RegExp(
  `${WAVE210_LEGACY_LEAD_RE}${WAVE210_LEGACY_HOST_RE}?\\/api\\/v1\\/rate\\/origin-evidence${WAVE210_LEGACY_TRAIL_RE}`,
  'i'
);
const WAVE210_LEGACY_CHAINS_RE = new RegExp(
  `${WAVE210_LEGACY_LEAD_RE}${WAVE210_LEGACY_HOST_RE}?\\/api\\/v1\\/rate\\/chains\\/`,
  'i'
);
const WAVE210_LEGACY_COMBO_CART_RE = new RegExp(
  `${WAVE210_LEGACY_LEAD_RE}${WAVE210_LEGACY_HOST_RE}\\/api\\/v1\\/rate\\/combo-cart${WAVE210_LEGACY_TRAIL_RE}`,
  'i'
);
const WAVE210_LEGACY_OG_RE = new RegExp(
  `${WAVE210_LEGACY_LEAD_RE}${WAVE210_LEGACY_HOST_RE}\\/api\\/v1\\/rate\\/og${WAVE210_LEGACY_TRAIL_RE}`,
  'i'
);
const WAVE210_LOCALE_PREFIX_RE = /^\/(?:vi|en|cs)(?:\/|$)/i;

function detectWave210LegacyApiPaths(text, allUrls) {
  let hasOriginLookup = WAVE210_LEGACY_ORIGIN_LOOKUP_RE.test(text);
  let hasOriginEvidence = WAVE210_LEGACY_ORIGIN_EVIDENCE_RE.test(text);
  let hasChains = WAVE210_LEGACY_CHAINS_RE.test(text);
  let hasComboCart = WAVE210_LEGACY_COMBO_CART_RE.test(text);
  let hasOg = WAVE210_LEGACY_OG_RE.test(text);

  for (const rawUrl of allUrls) {
    try {
      const parsedUrl = new URL(rawUrl);
      const rawPathname = parsedUrl.pathname.toLowerCase();
      const pathname = rawPathname.replace(/\/+$/, '');
      if (pathname === '/api/v1/rate/origin-lookup') {
        hasOriginLookup = true;
      } else if (
        pathname === '/api/v1/rate/origin-evidence' ||
        pathname.startsWith('/api/v1/rate/origin-evidence/')
      ) {
        hasOriginEvidence = true;
      } else if (rawPathname.startsWith('/api/v1/rate/chains/')) {
        hasChains = true;
      } else if (
        pathname === '/api/v1/rate/combo-cart' ||
        pathname.startsWith('/api/v1/rate/combo-cart/')
      ) {
        hasComboCart = true;
      } else if (
        pathname === '/api/v1/rate/og' ||
        pathname.startsWith('/api/v1/rate/og/')
      ) {
        hasOg = true;
      }
    } catch {
      // Ignore unparseable URL candidate.
    }
  }

  const found = [];
  if (hasOriginLookup) found.push('/api/v1/rate/origin-lookup');
  if (hasOriginEvidence) found.push('/api/v1/rate/origin-evidence');
  if (hasChains) found.push('/api/v1/rate/chains/');
  if (hasComboCart) found.push('/api/v1/rate/combo-cart');
  if (hasOg) found.push('/api/v1/rate/og');
  return found;
}

function readRawHeaderValue(headersLike, headerName) {
  if (!headersLike) return null;
  const target = String(headerName).toLowerCase();
  let val = null;
  if (typeof headersLike.get === 'function') {
    val = headersLike.get(target);
  } else if (isPlainObject(headersLike)) {
    const matchedKey = Object.keys(headersLike).find((k) => k.toLowerCase() === target);
    if (matchedKey) val = headersLike[matchedKey];
  }
  if (typeof val !== 'string') return null;
  return val;
}

function parseMediaTypeAndCharset(contentTypeHeader) {
  if (typeof contentTypeHeader !== 'string' || contentTypeHeader.trim() === '') {
    return { mediaType: null, charset: null };
  }
  const parts = contentTypeHeader.split(';').map((p) => p.trim());
  const mediaType = parts[0] ? parts[0].toLowerCase() : null;
  let charset = null;
  for (let i = 1; i < parts.length; i += 1) {
    const match = /^charset\s*=\s*"?([^";\s]+)"?$/i.exec(parts[i]);
    if (match) {
      charset = match[1].toLowerCase();
      break;
    }
  }
  return { mediaType, charset };
}

function isValidHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() !== rawUrl || rawUrl.length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function hasLocalePrefixOnCanonicalRateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== CANONICAL_RATE_HOST) {
      return false;
    }
    return WAVE210_LOCALE_PREFIX_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function extractHttpUrlsFromText(text) {
  return extractBareUrls(text);
}

function computeUtf8Sha256Hex32(text) {
  return `0x${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
}

function buildWave210HygieneAndLatencyChecks({
  probeLabel,
  rawPayload,
  parsed,
  latencyMs,
  maxLatencyMs,
  inspectDecodedJson = true,
}) {
  const checks = [];
  const rawHygiene = inspectTextHygiene(rawPayload.text, rawPayload.error);
  const decodedHygiene =
    inspectDecodedJson && parsed !== null && parsed !== undefined
      ? inspectDecodedJsonStringHygiene(parsed)
      : {
          hasTenPointViolation: false,
          hasStarScaleViolation: false,
          hasDashViolation: false,
          tenPointSample: null,
          starScaleSample: null,
          dashSample: null,
          scanTruncated: false,
        };
  const truncated = decodedHygiene.scanTruncated === true;
  const fiveStarPass =
    !rawHygiene.hasTenPointViolation &&
    !decodedHygiene.hasTenPointViolation &&
    !rawHygiene.hasStarScaleViolation &&
    !decodedHygiene.hasStarScaleViolation &&
    !truncated;
  const dashPass = !rawHygiene.hasDashViolation && !decodedHygiene.hasDashViolation && !truncated;
  const fiveStarSample =
    rawHygiene.tenPointSample ??
    decodedHygiene.tenPointSample ??
    rawHygiene.starScaleSample ??
    decodedHygiene.starScaleSample ??
    (truncated ? 'scan_truncated' : null);
  const dashSample =
    rawHygiene.dashSample ?? decodedHygiene.dashSample ?? (truncated ? 'scan_truncated' : null);

  checks.push(
    makeCheck(
      'hygiene_5star_only',
      fiveStarPass,
      fiveStarPass
        ? `Zero 10-point leakage in ${probeLabel} response.`
        : `Detected 10-point rating leakage, >5-star expression, or truncated scan in ${probeLabel} response.`,
      fiveStarSample
    )
  );
  checks.push(
    makeCheck(
      'hygiene_ascii_hyphens',
      dashPass,
      dashPass
        ? `Zero Unicode em/en-dashes in ${probeLabel} response.`
        : `Forbidden Unicode em/en-dash, HTML dash entity, or truncated scan in ${probeLabel} response.`,
      dashSample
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
  return checks;
}

function hasValidGs1CheckDigit(digits) {
  if (typeof digits !== 'string' || !WAVE210_GTIN_DIGITS_RE.test(digits)) {
    return false;
  }
  let sum = 0;
  for (let i = digits.length - 2, pos = 0; i >= 0; i -= 1, pos += 1) {
    const digit = digits.charCodeAt(i) - 48;
    sum += pos % 2 === 0 ? digit * 3 : digit;
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected === digits.charCodeAt(digits.length - 1) - 48;
}

function areEquivalentGtins(candidate, expectedGtin) {
  if (!hasValidGs1CheckDigit(candidate) || !hasValidGs1CheckDigit(expectedGtin)) {
    return false;
  }
  return candidate.padStart(14, '0') === expectedGtin.padStart(14, '0');
}

function validateOriginGtinOption(rawGtin) {
  if (typeof rawGtin !== 'string' || !WAVE210_GTIN_DIGITS_RE.test(rawGtin)) {
    throw new Error('Invalid originGtin. Expected 8, 12, 13, or 14 ASCII digits.');
  }
  if (!hasValidGs1CheckDigit(rawGtin)) {
    throw new Error('Invalid originGtin. GS1 mod-10 check digit mismatch.');
  }
  return rawGtin;
}

function validateOriginImeiOption(rawImei) {
  if (typeof rawImei !== 'string' || !WAVE210_IMEI_DIGITS_RE.test(rawImei)) {
    throw new Error('Invalid originImeiNegative. Expected 15 ASCII digits.');
  }
  return rawImei;
}

function validateOriginEvidenceUidOption(rawUid) {
  if (typeof rawUid !== 'string' || !WAVE210_HEX32_RE.test(rawUid)) {
    throw new Error(
      `Invalid originEvidenceUid "${redactProbeText(rawUid, 80)}". Expected 0x followed by 64 hex chars.`
    );
  }
  return rawUid.toLowerCase();
}

function sanitizeSafeHeadersForEvidence(headers) {
  const safeHeaders = extractSafeHeaders(headers);
  const rawSha = readRawHeaderValue(headers, 'x-content-sha256');
  if (rawSha !== null && WAVE210_HEX32_RE.test(rawSha.trim())) {
    safeHeaders['x-content-sha256'] = rawSha.trim().toLowerCase();
  }
  return safeHeaders;
}

const WAVE210_GTIN_EXEMPT_KEYS = new Set(['gtin', 'identifierValue', 'normalizedValue']);
const WAVE210_HEX32_EXEMPT_KEYS = new Set([
  'attestationUid',
  'schemaUid',
  'evidenceBundleHash',
  'txHash',
  'supersededByUid',
]);
const WAVE210_UUID_EXEMPT_KEYS = new Set(WAVE205_OPAQUE_ID_KEYS);
const WAVE210_ORIGIN_URL_KEYS = new Set([
  ...WAVE205_URL_KEYS,
  'thumbnailUrl',
  'sourceUrl',
  'officialLookupUrl',
  'href',
]);
const WAVE210_ORIGIN_VERIFICATION_STATUSES = new Set([
  'authority_matched',
  'brand_attested',
]);
const WAVE210_ORIGIN_PROVENANCES = new Set([
  'brand_official',
  'authorized_distributor',
  'regulatory_registry',
]);
const WAVE210_ORIGIN_FORBIDDEN_KEYS = new Set([
  'imei',
  'imei1',
  'imei2',
  'imeisv',
  'deviceimei',
  'serial',
  'serialnumber',
  'deviceserial',
  'meid',
]);
const WAVE210_CONTAINS_IMEI_15_RE = /(?<!\d)\d{15}(?!\d)/;
const WAVE210_GROUPED_IMEI_15_RE = /(?<!\d)\d(?:[ .-]?\d){14}(?!\d)/;
const WAVE210_RECOGNIZED_IMEI_GROUPED_RE =
  /(?<!\d)(?:\d{6}[ .-]\d{2}[ .-]\d{6}[ .-]\d|\d{2}[ .-]\d{6}[ .-]\d{6}[ .-]\d|\d{8}[ .-]\d{6}[ .-]\d)(?!\d)/;
const WAVE210_IMEI_URL_CONTEXT_RE =
  /(?:^|[?&/;#])[a-z0-9_.\[\]-]*(?:imei|imeisv|meid|serial)[a-z0-9_.\[\]-]*[=/: +-]+$/i;

function isValidLuhn15(digits) {
  if (typeof digits !== 'string' || !WAVE210_IMEI_DIGITS_RE.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i += 1) {
    let d = digits.charCodeAt(14 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

function resolveCanonicalOriginMatchHref(rawHref) {
  if (typeof rawHref !== 'string') return null;
  if (
    rawHref.length === 0 ||
    rawHref !== rawHref.trim() ||
    CONTROL_CHAR_RE.test(rawHref) ||
    !rawHref.startsWith('/') ||
    rawHref.startsWith('//') ||
    rawHref.startsWith('/\\')
  ) {
    return null;
  }
  let resolved;
  try {
    resolved = new URL(rawHref, CANONICAL_RATE_ORIGIN);
  } catch {
    return null;
  }
  if (
    resolved.origin !== CANONICAL_RATE_ORIGIN ||
    resolved.pathname.startsWith('//') ||
    !isCanonicalRateUrl(resolved.href)
  ) {
    return null;
  }
  return resolved.href;
}

function containsOriginFifteenDigitImei(raw, decodeDepth = 0, { isUrlKey = false } = {}) {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const maxChunk = REDACTION_SCAN_WINDOW;
  const overlap = 256;
  const step = maxChunk - overlap;
  let offset = 0;
  while (offset < raw.length) {
    let end = Math.min(raw.length, offset + maxChunk);
    if (end < raw.length) {
      const prev = raw.charCodeAt(end - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        end -= 1;
      }
    }
    const normalized = sliceUtf16Safe(raw.slice(offset, end), maxChunk)
      .normalize('NFKC')
      .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
      .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
      .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');
    const withoutTimestamps = normalized.replace(
      new RegExp(STANDARD_TIMESTAMP_GLOBAL_RE.source, STANDARD_TIMESTAMP_GLOBAL_RE.flags),
      ' '
    );
    if (WAVE210_CONTAINS_IMEI_15_RE.test(withoutTimestamps)) {
      return true;
    }
    if (isUrlKey) {
      if (WAVE210_RECOGNIZED_IMEI_GROUPED_RE.test(withoutTimestamps)) {
        return true;
      }
      const groupedRe = new RegExp(
        WAVE210_GROUPED_IMEI_15_RE.source,
        `${WAVE210_GROUPED_IMEI_15_RE.flags}g`
      );
      let gm;
      while ((gm = groupedRe.exec(withoutTimestamps)) !== null) {
        const digits = gm[0].replace(/[ .-]/g, '');
        if (!isValidLuhn15(digits)) continue;
        const prefix = withoutTimestamps.slice(Math.max(0, gm.index - 48), gm.index);
        if (WAVE210_IMEI_URL_CONTEXT_RE.test(prefix)) {
          return true;
        }
      }
    } else if (WAVE210_GROUPED_IMEI_15_RE.test(withoutTimestamps)) {
      return true;
    }
    if (end >= raw.length) break;
    let nextOffset = offset + step;
    if (nextOffset < raw.length) {
      const prev = raw.charCodeAt(nextOffset - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        nextOffset -= 1;
      }
    }
    offset = nextOffset > offset ? nextOffset : end;
  }
  if (raw.includes('%') && decodeDepth < MAX_URL_DECODE_DEPTH) {
    const decoded = decodePercentRunsSafely(raw);
    if (decoded !== raw) {
      if (decodeDepth + 1 >= MAX_URL_DECODE_DEPTH && hasDecodablePercentLayer(decoded)) {
        return true;
      }
      return containsOriginFifteenDigitImei(decoded, decodeDepth + 1, { isUrlKey });
    }
  }
  return false;
}

function findOriginPayloadImeiIssues(rootValue, expectedGtin, maxIssues = 10) {
  if (rootValue === null || rootValue === undefined) return [];
  const issues = [];
  const seen = new WeakSet();
  let visitedNodes = 0;
  let scanTruncated = false;
  const maxNodes = 5_000;
  const maxDepth = 12;

  const visit = (value, fieldPath, keyName, depth) => {
    if (issues.length >= maxIssues || value === null || value === undefined) return;
    if (typeof value === 'object') {
      if (visitedNodes >= maxNodes || depth > maxDepth) {
        scanTruncated = true;
        return;
      }
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (containsOriginFifteenDigitImei(String(value))) {
        issues.push(`${fieldPath}:imei=[REDACTED:imei]`);
      }
      return;
    }
    if (typeof value === 'string') {
      if (keyName !== null && WAVE210_GTIN_EXEMPT_KEYS.has(keyName) && areEquivalentGtins(value, expectedGtin)) {
        return;
      }
      if (keyName !== null && WAVE210_HEX32_EXEMPT_KEYS.has(keyName) && WAVE210_HEX32_RE.test(value)) {
        return;
      }
      if (keyName !== null && WAVE210_UUID_EXEMPT_KEYS.has(keyName) && UUID_RE.test(value.trim())) {
        return;
      }
      const isUrlKey = keyName !== null && WAVE210_ORIGIN_URL_KEYS.has(keyName);
      if (containsOriginFifteenDigitImei(value, 0, { isUrlKey })) {
        issues.push(`${fieldPath}:imei=[REDACTED:imei]`);
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    visitedNodes += 1;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && issues.length < maxIssues; i += 1) {
        visit(value[i], `${fieldPath}[${i}]`, keyName, depth + 1);
      }
      return;
    }
    if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        if (issues.length >= maxIssues) break;
        const normalizedKey = normalizeForbiddenKey(key);
        if (
          WAVE205_FORBIDDEN_KEYS.has(normalizedKey) ||
          WAVE210_ORIGIN_FORBIDDEN_KEYS.has(normalizedKey)
        ) {
          continue;
        }
        visit(value[key], `${fieldPath}.${redactProbeText(key, 40)}`, key, depth + 1);
      }
    }
  };

  visit(rootValue, '$', null, 0);
  if (scanTruncated && issues.length < maxIssues) {
    issues.push('$:scan_truncated=[REDACTED:scan_truncated]');
  }
  return issues;
}

function matchSubmittedIdentifier(str, identifier, decodeDepth = 0) {
  if (typeof str !== 'string' || typeof identifier !== 'string' || identifier.length === 0) {
    return { matched: false, truncated: false };
  }
  if (str.includes(identifier)) {
    return { matched: true, truncated: false };
  }
  const normalized = str
    .normalize('NFKC')
    .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
    .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');
  if (normalized.includes(identifier)) {
    return { matched: true, truncated: false };
  }
  const collapsedDigitSeps = normalized.replace(/(?<=\d)[ .-]+(?=\d)/g, '');
  if (collapsedDigitSeps.includes(identifier)) {
    return { matched: true, truncated: false };
  }
  if (str.includes('%') && decodeDepth < MAX_URL_DECODE_DEPTH) {
    const decoded = decodePercentRunsSafely(str);
    if (decoded !== str) {
      if (decodeDepth + 1 >= MAX_URL_DECODE_DEPTH && hasDecodablePercentLayer(decoded)) {
        return { matched: false, truncated: true };
      }
      return matchSubmittedIdentifier(decoded, identifier, decodeDepth + 1);
    }
  }
  return { matched: false, truncated: false };
}

function scanPayloadForSubmittedIdentifier(rootValue, identifier) {
  if (typeof identifier !== 'string' || identifier.length === 0) {
    return { echoed: false, truncated: false };
  }
  const seen = new WeakSet();
  let visitedNodes = 0;
  let truncated = false;
  const maxNodes = 5_000;
  const maxDepth = 12;

  const stringMatches = (str) => {
    const result = matchSubmittedIdentifier(str, identifier);
    if (result.truncated) truncated = true;
    return result.matched;
  };

  const visit = (value, depth) => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') {
      return stringMatches(value);
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return stringMatches(String(value));
    }
    if (typeof value !== 'object') return false;
    if (visitedNodes >= maxNodes || depth > maxDepth) {
      truncated = true;
      return false;
    }
    if (seen.has(value)) return false;
    seen.add(value);
    visitedNodes += 1;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (visit(value[i], depth + 1)) return true;
      }
      return false;
    }
    if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        if (stringMatches(key)) return true;
        if (visit(value[key], depth + 1)) return true;
      }
    }
    return false;
  };

  const echoed = visit(rootValue, 0);
  return { echoed, truncated };
}

function validateOriginEvidenceBundleSchema(parsed) {
  const errors = [];
  if (!isPlainObject(parsed)) {
    return ['body must be a JSON object'];
  }
  if (parsed.schema !== 'rate.product.origin.v1') {
    errors.push('schema must be "rate.product.origin.v1"');
  }
  for (const field of ['masterProductHash', 'issuerOrgHash', 'gtin14', 'originCountry']) {
    if (typeof parsed[field] !== 'string' || parsed[field].trim().length === 0) {
      errors.push(`${field} must be non-empty string`);
    }
  }
  if (
    typeof parsed.verifierTier !== 'number' ||
    !Number.isInteger(parsed.verifierTier) ||
    parsed.verifierTier < 1 ||
    parsed.verifierTier > 3
  ) {
    errors.push('verifierTier must be integer 1, 2, or 3');
  }
  for (const field of ['activeCertCount', 'verifiedAt', 'expirationTime']) {
    const val = parsed[field];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
      errors.push(`${field} must be integer >= 1`);
    }
  }
  if (!Array.isArray(parsed.certifications)) {
    errors.push('certifications must be array');
  } else {
    const requiredCertStrings = [
      'certType',
      'certNumber',
      'issuingAuthority',
      'verificationStatus',
      'provenance',
    ];
    const optionalCertStrings = [
      'holderName',
      'issuedAt',
      'expiresAt',
      'officialLookupUrl',
    ];
    for (let i = 0; i < parsed.certifications.length; i += 1) {
      const cert = parsed.certifications[i];
      if (!isPlainObject(cert)) {
        errors.push(`certifications[${i}] must be object`);
        continue;
      }
      for (const field of requiredCertStrings) {
        if (typeof cert[field] !== 'string' || cert[field].trim().length === 0) {
          errors.push(`certifications[${i}].${field} must be non-empty string`);
        }
      }
      if (
        typeof cert.verificationStatus === 'string' &&
        !WAVE210_ORIGIN_VERIFICATION_STATUSES.has(cert.verificationStatus)
      ) {
        errors.push(`certifications[${i}].verificationStatus invalid`);
      }
      if (
        typeof cert.provenance === 'string' &&
        !WAVE210_ORIGIN_PROVENANCES.has(cert.provenance)
      ) {
        errors.push(`certifications[${i}].provenance invalid`);
      }
      for (const field of optionalCertStrings) {
        if (Object.hasOwn(cert, field) && cert[field] !== undefined && typeof cert[field] !== 'string') {
          errors.push(`certifications[${i}].${field} must be string`);
        }
      }
    }
    if (
      typeof parsed.activeCertCount === 'number' &&
      Number.isInteger(parsed.activeCertCount) &&
      parsed.activeCertCount !== parsed.certifications.length
    ) {
      errors.push('activeCertCount must equal certifications.length');
    }
  }
  return errors;
}

function sanitizeOriginLookupForPiiScan(value, expectedGtin, keyName = null, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (keyName !== null && WAVE210_GTIN_EXEMPT_KEYS.has(keyName) && areEquivalentGtins(value, expectedGtin)) {
      return null;
    }
    if (keyName !== null && WAVE210_HEX32_EXEMPT_KEYS.has(keyName) && WAVE210_HEX32_RE.test(value)) {
      return null;
    }
    return value;
  }
  if (typeof value !== 'object' || depth > 12) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOriginLookupForPiiScan(item, expectedGtin, keyName, depth + 1, seen));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = sanitizeOriginLookupForPiiScan(value[key], expectedGtin, key, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function formatSafeOriginCodeLabel(code) {
  if (typeof code === 'string' && hasValidGs1CheckDigit(code)) {
    return code;
  }
  return redactProbeText(String(code ?? ''), 64) || '[REDACTED]';
}

function buildOriginPiiEchoVariants(submittedCode) {
  if (typeof submittedCode !== 'string' || submittedCode.length === 0) return [];
  const variants = new Set();
  const addVariant = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed.length >= 4) {
      variants.add(trimmed);
    }
  };
  addVariant(submittedCode);
  const decoded = decodePercentRunsSafely(submittedCode);
  addVariant(decoded);
  // Collapse digit separators (e.g. 0901/234/567 -> 0901234567) for phone/CCCD-like inputs.
  for (const candidate of [submittedCode, decoded]) {
    if (/^[(\s]*\+?[(\s]*\d[\d\s()._/-]{5,}$/.test(candidate.trim())) {
      const compact = candidate.replace(/[\s()._/-]/g, '');
      addVariant(compact);
      if (compact.startsWith('+')) {
        addVariant(compact.slice(1));
      }
    }
    const serialMatch = /^(?:S\/N|SN|SERIAL(?:\s*(?:NO|NUM|NUMBER))?)[\s:#=._/-]+([A-Za-z0-9][A-Za-z0-9._/-]{3,})$/i.exec(
      candidate.trim()
    );
    if (serialMatch?.[1]) {
      addVariant(serialMatch[1]);
    }
  }
  return Array.from(variants);
}

function scanStringForSubmittedVariants(str, variants, decodeDepth = 0) {
  if (typeof str !== 'string' || variants.length === 0) {
    return { matched: false, truncated: false };
  }
  const strLower = str.toLowerCase();
  const normalized = str
    .normalize('NFKC')
    .replace(BIDI_OR_FORMAT_GLOBAL_RE, '')
    .replace(UNICODE_DASH_FOLD_GLOBAL_RE, '-');
  const normalizedLower = normalized.toLowerCase();
  const collapsedDigitSeps = normalized
    .replace(/[()]/g, '')
    .replace(/(?<=\d)[ ._/-]+(?=\d)/g, '');
  const collapsedLower = collapsedDigitSeps.toLowerCase();

  let truncated = false;
  for (const variant of variants) {
    const variantLower = variant.toLowerCase();
    if (
      strLower.includes(variantLower) ||
      normalizedLower.includes(variantLower) ||
      collapsedLower.includes(variantLower)
    ) {
      return { matched: true, truncated: false };
    }
    const exactMatch = matchSubmittedIdentifier(str, variant, decodeDepth);
    if (exactMatch.matched) {
      return { matched: true, truncated: false };
    }
    if (exactMatch.truncated) {
      truncated = true;
    }
  }

  if (str.includes('%') && decodeDepth < MAX_URL_DECODE_DEPTH) {
    const decoded = decodePercentRunsSafely(str);
    if (decoded !== str) {
      if (decodeDepth + 1 >= MAX_URL_DECODE_DEPTH && hasDecodablePercentLayer(decoded)) {
        return { matched: false, truncated: true };
      }
      const nested = scanStringForSubmittedVariants(decoded, variants, decodeDepth + 1);
      return { matched: nested.matched, truncated: truncated || nested.truncated };
    }
  }

  return { matched: false, truncated };
}

function scanPayloadForSubmittedVariants(rootValue, variants) {
  if (!Array.isArray(variants) || variants.length === 0) {
    return { echoed: false, truncated: false };
  }
  const seen = new WeakSet();
  let visitedNodes = 0;
  let truncated = false;
  const maxNodes = 5_000;
  const maxDepth = 12;

  const visit = (value, depth) => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') {
      const res = scanStringForSubmittedVariants(value, variants);
      if (res.truncated) truncated = true;
      return res.matched;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const res = scanStringForSubmittedVariants(String(value), variants);
      if (res.truncated) truncated = true;
      return res.matched;
    }
    if (typeof value !== 'object') return false;
    if (visitedNodes >= maxNodes || depth > maxDepth) {
      truncated = true;
      return false;
    }
    if (seen.has(value)) return false;
    seen.add(value);
    visitedNodes += 1;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (visit(value[i], depth + 1)) return true;
      }
      return false;
    }
    if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        const keyRes = scanStringForSubmittedVariants(key, variants);
        if (keyRes.truncated) truncated = true;
        if (keyRes.matched) return true;
        if (visit(value[key], depth + 1)) return true;
      }
    }
    return false;
  };

  const echoed = visit(rootValue, 0);
  return { echoed, truncated };
}

function sanitizeSampleForSubmittedVariants(sample, variants, redactionTag) {
  if (sample === null || sample === undefined) return sample;
  const text = String(sample);
  const scan = scanStringForSubmittedVariants(text, variants);
  if (scan.matched || scan.truncated) {
    return redactionTag;
  }
  return sample;
}

function scanHeadersForSubmittedVariants(headersLike, variants) {
  const matchedNames = new Set();
  const truncatedNames = new Set();
  let matched = false;
  let truncated = false;
  if (!headersLike || !Array.isArray(variants) || variants.length === 0) {
    return { matched, truncated, matchedNames, truncatedNames };
  }

  const scanEntry = (rawName, rawValue) => {
    if (rawValue === null || rawValue === undefined) return;
    const lowerName = String(rawName).toLowerCase();
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      if (value === null || value === undefined) continue;
      const res = scanStringForSubmittedVariants(String(value), variants);
      if (res.matched) {
        matched = true;
        matchedNames.add(lowerName);
      }
      if (res.truncated) {
        truncated = true;
        truncatedNames.add(lowerName);
      }
    }
  };

  if (typeof headersLike.entries === 'function') {
    for (const [key, val] of headersLike.entries()) {
      scanEntry(key, val);
    }
  } else if (typeof headersLike.forEach === 'function') {
    headersLike.forEach((val, key) => {
      scanEntry(key, val);
    });
  } else if (typeof headersLike.get === 'function') {
    for (const name of SAFE_HEADER_ALLOWLIST) {
      scanEntry(name, headersLike.get(name));
    }
  } else if (isPlainObject(headersLike)) {
    for (const key of Object.keys(headersLike)) {
      scanEntry(key, headersLike[key]);
    }
  }

  return { matched, truncated, matchedNames, truncatedNames };
}

function formatRedactedJsonRpcIdForSubmittedVariants(id, variants, redactionTag) {
  if (typeof id === 'string') {
    const scan = scanStringForSubmittedVariants(id, variants);
    if (scan.matched || scan.truncated) {
      return redactionTag;
    }
  } else if (typeof id === 'number' && Number.isFinite(id)) {
    const scan = scanStringForSubmittedVariants(String(id), variants);
    if (scan.matched || scan.truncated) {
      return redactionTag;
    }
  } else if (id !== null && typeof id === 'object') {
    const scan = scanPayloadForSubmittedVariants(id, variants);
    if (scan.echoed || scan.truncated) {
      return redactionTag;
    }
  }
  return sanitizeSampleForSubmittedVariants(formatRedactedJsonRpcId(id), variants, redactionTag);
}

const ORIGIN_TRUTH_CARD_RATING_LINE_RE =
  /^[ \t]*[-*+]\s*(Buyer|Expert)\s+Rating:\s*(.*)$/gim;
const ORIGIN_TRUTH_CARD_BUYER_UNAVAILABLE_RE =
  /^Unavailable(?:\s*\(\s*[\d,]+\s+reviews?\s*\))?$/i;
const ORIGIN_TRUTH_CARD_BUYER_STAR_RE =
  /^★\s*(\d+(?:\.\d+)?)(?:\s*\/\s*5)?(?:\s*\(\s*[\d,]+\s+reviews?\s*\))?$/;
const ORIGIN_TRUTH_CARD_EXPERT_UNAVAILABLE_RE = /^Unavailable$/i;
const ORIGIN_TRUTH_CARD_EXPERT_STAR_RE = /^★\s*(\d+(?:\.\d+)?)(?:\s*\/\s*5)?$/;

function findInvalidOriginTruthCardRatingLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const invalid = [];
  ORIGIN_TRUTH_CARD_RATING_LINE_RE.lastIndex = 0;
  let match;
  while ((match = ORIGIN_TRUTH_CARD_RATING_LINE_RE.exec(text)) !== null) {
    const kind = match[1].toLowerCase();
    const value = String(match[2] ?? '').trim();
    const isBuyer = kind === 'buyer';
    const unavailableRe = isBuyer
      ? ORIGIN_TRUTH_CARD_BUYER_UNAVAILABLE_RE
      : ORIGIN_TRUTH_CARD_EXPERT_UNAVAILABLE_RE;
    if (unavailableRe.test(value)) {
      continue;
    }
    const starRe = isBuyer ? ORIGIN_TRUTH_CARD_BUYER_STAR_RE : ORIGIN_TRUTH_CARD_EXPERT_STAR_RE;
    const starMatch = starRe.exec(value);
    if (!starMatch) {
      invalid.push({ kind, reason: 'invalid_format' });
      continue;
    }
    const score = Number(starMatch[1]);
    if (!Number.isFinite(score) || score < 0 || score > 5) {
      invalid.push({ kind, reason: 'out_of_range' });
    }
  }
  return invalid;
}

function isNonGlobalIpv4Host(rawHost) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(rawHost);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isPublicOriginVerificationExternalUrl(parsedUrl) {
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return false;
  }
  if (parsedUrl.username || parsedUrl.password) {
    return false;
  }
  if (parsedUrl.port !== '' && parsedUrl.port !== '80' && parsedUrl.port !== '443') {
    return false;
  }
  const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.startsWith('[') ||
    !host.includes('.') ||
    isNonGlobalIpv4Host(host) ||
    isBlockedIpLiteral(host)
  ) {
    return false;
  }
  return true;
}

const ORIGIN_TRUTH_CARD_REQUIRED_PATTERNS = Object.freeze([
  ['heading', /^#\s+Rate Product Origin Truth Card\b/m],
  ['origin_section', /^##\s+Origin & GS1 Barcode Verification\b/m],
  ['certifications_section', /^##\s+Regulatory Certifications\b/m],
  ['attestation_section', /^##\s+DOS Chain Attestation\b/m],
  ['attribution_section', /^##\s+Attribution\b/m],
  ['canonical_url_header', /^-\s*Canonical URL:\s+\S+/m],
  ['observed_at_header', /^-\s*Observed at:\s+\S+/m],
  ['lookup_kind_header', /^-\s*Lookup kind:\s+\S+/m],
  ['five_star_note', /^-\s*Rating scale:.*5-star/im],
  ['zero_pii_note', /^-\s*Zero-PII policy:/im],
]);

/**
 * Evaluates MCP `prompts/get` for `verify-product-origin`.
 */
export function evaluateMcpOriginPromptGet(rawResult, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId = null,
    expectedCode = DEFAULT_ORIGIN_PROMPT_GTIN,
    expectedLocale = DEFAULT_LOCALE,
    promptName = ORIGIN_PROMPT_NAME,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeCode = formatSafeOriginCodeLabel(expectedCode);
  const safeLocale =
    expectedLocale === 'vi' || expectedLocale === 'en'
      ? expectedLocale
      : redactProbeText(String(expectedLocale ?? ''), 16) || DEFAULT_LOCALE;
  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
  const parsed = parseJsonBodyForRestProbe(rawResult);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? `MCP prompts/get (${promptName}) returned HTTP 200.`
        : `Expected HTTP 200 from MCP prompts/get (${promptName}), got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const idMatch =
    expectedId === null || (isPlainObject(parsed) && parsed.id === expectedId);
  const isJsonRpcOk =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    idMatch &&
    isPlainObject(parsed.result) &&
    typeof parsed.result.description === 'string' &&
    Array.isArray(parsed.result.messages) &&
    parsed.result.messages.length > 0;

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid JSON-RPC 2.0 prompts/get envelope for ${promptName}.`
        : isPlainObject(parsed) && !idMatch
          ? `JSON-RPC id mismatch for prompts/get (${promptName}).`
          : `Invalid JSON-RPC 2.0 prompts/get response or RPC error for ${promptName}.`,
      isPlainObject(parsed) && !idMatch
        ? formatRedactedJsonRpcId(parsed.id)
        : redactJsonRpcErrorMessage(parsed)
    )
  );

  const messageText = isJsonRpcOk
    ? parsed.result.messages
        .map((m) =>
          isPlainObject(m?.content) && typeof m.content.text === 'string' ? m.content.text : ''
        )
        .join('\n')
    : '';

  const contentValid =
    isJsonRpcOk &&
    typeof expectedCode === 'string' &&
    expectedCode.length > 0 &&
    messageText.includes(expectedCode) &&
    messageText.includes(JSON.stringify(expectedLocale)) &&
    messageText.includes('verify_product_origin') &&
    messageText.includes(ORIGIN_URI_TEMPLATE) &&
    /Decree\s+43\/2017/i.test(messageText) &&
    /Decree\s+111\/2021/i.test(messageText) &&
    /DOS Chain/i.test(messageText) &&
    /zero-pii/i.test(messageText) &&
    /IMEI/i.test(messageText) &&
    hasCanonicalRateOriginUrl(messageText);

  checks.push(
    makeCheck(
      'prompt_payload_valid',
      contentValid,
      contentValid
        ? `Prompt ${promptName} includes code=${safeCode}, locale=${safeLocale}, Decree 43/2017 & 111/2021, DOS Chain, zero-PII refusal, and https://rate.vn.`
        : `Prompt ${promptName} missing required code, locale, Decree 43/2017 & 111/2021, DOS Chain, zero-PII refusal, or canonical https://rate.vn reference.`,
      safeCode
    )
  );

  const mdLinks = extractMarkdownLinks(messageText);
  const badLinks = findNonCanonicalUrls(mdLinks);
  const allUrls = extractHttpUrlsFromText(messageText);
  const badRateUrls = allUrls.filter((u) => {
    try {
      const normalizedHost = new URL(u).hostname.toLowerCase().replace(/\.+$/, '');
      return (
        normalizedHost === CANONICAL_RATE_HOST &&
        (!isCanonicalRateUrl(u) || hasLocalePrefixOnCanonicalRateUrl(u))
      );
    } catch {
      return false;
    }
  });
  const firstBadUrl = badLinks[0] ?? badRateUrls[0] ?? null;
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isJsonRpcOk && firstBadUrl === null,
      isJsonRpcOk && firstBadUrl === null
        ? `All links and rate.vn URLs in prompts/get (${promptName}) are canonical https://rate.vn URLs.`
        : `Found non-canonical URL(s) in prompts/get (${promptName}).`,
      firstBadUrl ? sanitizeDiscoveryUrl(firstBadUrl, 120) : null
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: `MCP prompts/get (${promptName})`,
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'mcp_prompts_get_verify_product_origin',
    label: `MCP prompts/get (${promptName})`,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      promptName,
      code: safeCode,
      locale: safeLocale,
      messageCount: isJsonRpcOk ? parsed.result.messages.length : 0,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates MCP `resources/read` for `rate://origin/{code}` Markdown truth cards.
 */
export function evaluateMcpOriginResourceRead(rawResult, options = {}) {
  const {
    expectedId = null,
    expectedCode = DEFAULT_ORIGIN_PROMPT_GTIN,
    uri = `rate://origin/${expectedCode}`,
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeCode = formatSafeOriginCodeLabel(expectedCode);
  const safeUri = `rate://origin/${safeCode}`;
  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
  const parsed = parseJsonBodyForRestProbe(rawResult);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? `MCP resources/read (${safeUri}) returned HTTP 200.`
        : `Expected HTTP 200 from MCP resources/read (${safeUri}), got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const firstContent =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    !parsed.error &&
    isPlainObject(parsed.result) &&
    Array.isArray(parsed.result.contents) &&
    parsed.result.contents.length > 0 &&
    isPlainObject(parsed.result.contents[0])
      ? parsed.result.contents[0]
      : null;

  const idMatch =
    expectedId === null || (isPlainObject(parsed) && parsed.id === expectedId);
  const isJsonRpcOk =
    Boolean(firstContent) &&
    idMatch &&
    firstContent.uri === uri &&
    firstContent.mimeType === 'text/markdown' &&
    typeof firstContent.text === 'string' &&
    firstContent.text.trim().length > 0;

  checks.push(
    makeCheck(
      'jsonrpc_valid',
      isJsonRpcOk,
      isJsonRpcOk
        ? `Valid text/markdown resource content for ${safeUri}.`
        : isPlainObject(parsed) && !idMatch
          ? `JSON-RPC id mismatch for resources/read (${safeUri}).`
          : `Invalid JSON-RPC 2.0 resources/read response for ${safeUri}.`,
      isPlainObject(parsed) && !idMatch
        ? formatRedactedJsonRpcId(parsed.id)
        : (redactJsonRpcErrorMessage(parsed) ??
          (firstContent?.uri !== undefined && firstContent?.uri !== null
            ? sanitizeDiscoveryUrl(String(firstContent.uri), 120)
            : null))
    )
  );

  const text = isJsonRpcOk ? firstContent.text : '';
  const missingSections = ORIGIN_TRUTH_CARD_REQUIRED_PATTERNS.filter(
    ([, re]) => !re.test(text)
  ).map(([name]) => name);
  const invalidRatingLines = isJsonRpcOk ? findInvalidOriginTruthCardRatingLines(text) : [];
  const includesCode =
    typeof expectedCode === 'string' && expectedCode.length > 0 && text.includes(expectedCode);
  const structureOk =
    isJsonRpcOk && missingSections.length === 0 && includesCode && invalidRatingLines.length === 0;

  checks.push(
    makeCheck(
      'origin_truth_card_structure',
      structureOk,
      structureOk
        ? `Origin truth card for ${safeCode} contains heading, metadata headers, 5-star and zero-PII notes, and all 4 required sections.`
        : !isJsonRpcOk
          ? `Origin truth card structure could not be verified for ${safeCode}.`
          : missingSections.length > 0
            ? `Origin truth card missing required marker(s): ${missingSections.join(', ')}.`
            : invalidRatingLines.length > 0
              ? `Origin truth card contains invalid non-5-star rating line(s).`
              : `Origin truth card does not reference expected code ${safeCode}.`,
      missingSections[0] ??
        (invalidRatingLines[0]
          ? `${invalidRatingLines[0].kind}:${invalidRatingLines[0].reason}`
          : includesCode
            ? null
            : safeCode)
    )
  );

  const canonicalHeaderMatch = /^-\s*Canonical URL:\s*(\S+)\s*$/m.exec(text);
  const headerCanonicalUrl = canonicalHeaderMatch?.[1] ?? null;
  const headerCanonicalOk =
    typeof headerCanonicalUrl === 'string' &&
    isCanonicalRateUrl(headerCanonicalUrl) &&
    !hasLocalePrefixOnCanonicalRateUrl(headerCanonicalUrl);

  const mdLinks = extractMarkdownLinks(text);
  const badMdLinks = mdLinks.filter((rawLink) => {
    try {
      const parsedUrl = new URL(rawLink);
      if (parsedUrl.username || parsedUrl.password) {
        return true;
      }
      const normalizedHost = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
      if (normalizedHost === CANONICAL_RATE_HOST) {
        return !isCanonicalRateUrl(rawLink) || hasLocalePrefixOnCanonicalRateUrl(rawLink);
      }
      return !isPublicOriginVerificationExternalUrl(parsedUrl);
    } catch {
      return true;
    }
  });
  const allUrls = extractHttpUrlsFromText(text);
  const badRateUrls = allUrls.filter((rawUrl) => {
    try {
      const parsedUrl = new URL(rawUrl);
      const normalizedHost = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
      if (normalizedHost === CANONICAL_RATE_HOST) {
        return !isCanonicalRateUrl(rawUrl) || hasLocalePrefixOnCanonicalRateUrl(rawUrl);
      }
      return !isPublicOriginVerificationExternalUrl(parsedUrl);
    } catch {
      return true;
    }
  });
  const firstBadUrl =
    (!headerCanonicalOk && headerCanonicalUrl ? headerCanonicalUrl : null) ??
    badMdLinks[0] ??
    badRateUrls[0] ??
    null;

  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isJsonRpcOk && headerCanonicalOk && badMdLinks.length === 0 && badRateUrls.length === 0,
      isJsonRpcOk && headerCanonicalOk && badMdLinks.length === 0 && badRateUrls.length === 0
        ? `Canonical header URL and all rate.vn links in ${safeUri} are canonical https://rate.vn URLs.`
        : `Found missing or non-canonical URL(s) in ${safeUri}.`,
      firstBadUrl ? sanitizeDiscoveryUrl(firstBadUrl, 120) : null
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: `MCP resources/read (${safeUri})`,
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'mcp_resource_read_origin',
    label: `MCP resources/read (${safeUri})`,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      uri: safeUri,
      expectedCode: safeCode,
      mimeType:
        firstContent?.mimeType === 'text/markdown'
          ? 'text/markdown'
          : firstContent?.mimeType
            ? redactProbeText(firstContent.mimeType, 64)
            : null,
      linkCount: mdLinks.length,
      foundCatalogMatch:
        isJsonRpcOk && !/Catalog match:\s*No matching Rate catalog record/i.test(text),
      missingSections,
      invalidRatingLineCount: invalidRatingLines.length,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates negative Zero-PII MCP `completion/complete` checks for
 * `rate://origin/{code}` (must reject with -32602, return zero suggestions,
 * and never echo raw or decoded PII in response or probe report).
 */
export function evaluateMcpOriginCompletionZeroPiiNegative(rawResult, options = {}) {
  const {
    probeId = 'mcp_completion_origin_zero_pii_negative',
    probeLabel = 'MCP completion/complete (rate://origin/{code} zero-PII negative)',
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedId = null,
    submittedCode = DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
    redactionTag = '[REDACTED:pii]',
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const variants = buildOriginPiiEchoVariants(submittedCode);
  const headerScan = scanHeadersForSubmittedVariants(headers, variants);
  const safeHeaders = extractSafeHeaders(headers);
  for (const headerName of Object.keys(safeHeaders)) {
    const safeValScan = scanStringForSubmittedVariants(safeHeaders[headerName], variants);
    if (safeValScan.matched) {
      headerScan.matched = true;
    }
    if (safeValScan.truncated) {
      headerScan.truncated = true;
    }
    if (
      headerScan.matchedNames.has(headerName) ||
      headerScan.truncatedNames.has(headerName) ||
      safeValScan.matched ||
      safeValScan.truncated
    ) {
      safeHeaders[headerName] = redactionTag;
    }
  }
  const rawPayload = serializeRawPayloadForHygiene(rawResult);
  const parsed = parseJsonBodyForRestProbe(rawResult);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? `${probeLabel} returned HTTP 200.`
        : `Expected HTTP 200 from ${probeLabel}, got ${httpStatus}.`,
      String(httpStatus)
    )
  );

  const idMatch =
    expectedId === null || (isPlainObject(parsed) && parsed.id === expectedId);
  checks.push(
    makeCheck(
      'jsonrpc_id_match',
      idMatch,
      idMatch
        ? `JSON-RPC id matched expected request id.`
        : `JSON-RPC id did not match expected request id.`,
      isPlainObject(parsed)
        ? formatRedactedJsonRpcIdForSubmittedVariants(parsed.id, variants, redactionTag)
        : null
    )
  );

  const errorCode =
    isPlainObject(parsed) && isPlainObject(parsed.error) && Number.isInteger(parsed.error.code)
      ? parsed.error.code
      : null;
  const rawErrorMessage =
    isPlainObject(parsed) &&
    isPlainObject(parsed.error) &&
    typeof parsed.error.message === 'string'
      ? parsed.error.message
      : null;
  const rejectedZeroPii =
    isPlainObject(parsed) &&
    parsed.jsonrpc === '2.0' &&
    errorCode === -32602 &&
    rawErrorMessage !== null &&
    /zero-pii/i.test(rawErrorMessage) &&
    !Object.hasOwn(parsed, 'result');

  const safeErrorMessage = rawErrorMessage
    ? sanitizeSampleForSubmittedVariants(rawErrorMessage, variants, redactionTag) === redactionTag
      ? redactionTag
      : sanitizeSampleForSubmittedVariants(
          redactProbeText(rawErrorMessage, 160),
          variants,
          redactionTag
        )
    : null;

  checks.push(
    makeCheck(
      'rejected_zero_pii',
      rejectedZeroPii,
      rejectedZeroPii
        ? `${probeLabel} failed closed with JSON-RPC -32602 Zero-PII error.`
        : `Expected JSON-RPC -32602 Zero-PII error without result for ${probeLabel}.`,
      errorCode !== null ? String(errorCode) : safeErrorMessage
    )
  );

  const hasResult = isPlainObject(parsed) && Object.hasOwn(parsed, 'result');
  const suggestionValues =
    isPlainObject(parsed?.result?.completion) && Array.isArray(parsed.result.completion.values)
      ? parsed.result.completion.values
      : null;
  const suggestionCount = suggestionValues ? suggestionValues.length : 0;
  const zeroSuggestions = !hasResult && isPlainObject(parsed?.error);

  checks.push(
    makeCheck(
      'zero_suggestions',
      zeroSuggestions,
      zeroSuggestions
        ? `${probeLabel} returned zero completion suggestions.`
        : hasResult
          ? `${probeLabel} unexpectedly returned a completion result (suggestions=${suggestionCount}).`
          : `${probeLabel} did not return a JSON-RPC error envelope with zero suggestions.`,
      String(suggestionCount)
    )
  );

  const rawEchoScan = scanStringForSubmittedVariants(rawPayload.text, variants);
  const parsedEchoScan = scanPayloadForSubmittedVariants(parsed ?? rawPayload.text, variants);
  const echoedPii = rawEchoScan.matched || parsedEchoScan.echoed || headerScan.matched;
  const scanTruncated =
    Boolean(rawPayload.error) ||
    parsed === null ||
    rawEchoScan.truncated ||
    parsedEchoScan.truncated ||
    headerScan.truncated;
  const noPiiEchoPass = !echoedPii && !scanTruncated;

  checks.push(
    makeCheck(
      'no_pii_echo',
      noPiiEchoPass,
      echoedPii
        ? `${probeLabel} echoed submitted PII value or normalized variant.`
        : scanTruncated
          ? `${probeLabel} PII echo scan failed closed due to truncated or unparseable response.`
          : `${probeLabel} does not echo submitted PII in response.`,
      echoedPii ? redactionTag : scanTruncated ? 'scan_truncated' : null
    )
  );

  const trailingChecks = buildWave210HygieneAndLatencyChecks({
    probeLabel,
    rawPayload,
    parsed,
    latencyMs,
    maxLatencyMs,
  }).map((c) => ({
    ...c,
    sample: sanitizeSampleForSubmittedVariants(c.sample, variants, redactionTag),
  }));
  checks.push(...trailingChecks);

  return {
    id: probeId,
    label: probeLabel,
    method: 'POST',
    path: '/api/mcp',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      errorCode,
      errorMessage: safeErrorMessage,
      rejectedWithInvalidParams: rejectedZeroPii,
      zeroSuggestions,
      suggestionCount,
      echoedPii,
      scanTruncated,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/origin-lookup?code=<gtin> against Wave 210 contract invariants.
 */
export function evaluateOriginLookup(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedGtin = DEFAULT_ORIGIN_LOOKUP_GTIN,
    requireTimestampFreshness = false,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requestPath = `/api/v1/rate/origin-lookup?code=${encodeURIComponent(redactProbeText(String(expectedGtin), 64))}`,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const piiScanValue =
    parsed !== null && parsed !== undefined
      ? sanitizeOriginLookupForPiiScan(parsed, expectedGtin)
      : parsed;
  const data = isPlainObject(parsed) && isPlainObject(parsed.data) ? parsed.data : null;
  const matched = data ? data.matched : null;
  const match = data && isPlainObject(data.match) ? data.match : null;
  const originImeiIssues =
    parsed !== null && parsed !== undefined
      ? findOriginPayloadImeiIssues(parsed, expectedGtin)
      : [];
  const { checks, freshnessResult } = buildWave205RestCommonChecks({
    probeLabel: 'REST origin-lookup',
    httpStatus,
    latencyMs,
    maxLatencyMs,
    safeHeaders,
    rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    expectedRateLimitPolicy: ORIGIN_EXPECTED_RATELIMIT_POLICY,
    rawRateLimitPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    rawPayload,
    parsed,
    piiScanValue,
    extraForbiddenKeys: WAVE210_ORIGIN_FORBIDDEN_KEYS,
    extraPiiIssues: originImeiIssues,
    requireTimestampFreshness,
  });

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  const schemaErrors = [];
  if (!isPlainObject(parsed) || parsed.ok !== true) {
    schemaErrors.push('missing ok=true envelope');
  } else if (!data) {
    schemaErrors.push('missing data object');
  } else {
    if (typeof data.matched !== 'boolean') {
      schemaErrors.push('matched must be boolean');
    }
    if (typeof data.schemaReady !== 'boolean') {
      schemaErrors.push('schemaReady must be boolean');
    }
    if (data.gtin !== expectedGtin) {
      schemaErrors.push(`expected gtin=${redactProbeText(String(expectedGtin), 64)}`);
    }
    if (typeof data.gtinKind !== 'string' || !WAVE210_VALID_GTIN_KINDS.has(data.gtinKind)) {
      schemaErrors.push('invalid or missing gtinKind');
    }
    if (data.matched === true) {
      if (!match) {
        schemaErrors.push('matched=true requires match object');
      } else {
        if (typeof match.slug !== 'string' || match.slug.trim() === '') {
          schemaErrors.push('match.slug must be non-empty string');
        }
        if (resolveCanonicalOriginMatchHref(match.href) === null) {
          schemaErrors.push('match.href must be relative same-origin path starting with single "/"');
        }
        if (!isPlainObject(match.matchedIdentifier)) {
          schemaErrors.push('match.matchedIdentifier must be object');
        }
        if (!Array.isArray(match.certifications)) {
          schemaErrors.push('match.certifications must be array');
        }
        for (const ratingKey of ['userRating5', 'expertRating5']) {
          if (!Object.hasOwn(match, ratingKey)) {
            schemaErrors.push(`match.${ratingKey} is required`);
          } else {
            const val = match[ratingKey];
            if (val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 5)) {
              schemaErrors.push(`match.${ratingKey} must be null or finite number in [0, 5]`);
            }
          }
        }
      }
    } else if (data.matched === false && data.match !== null) {
      schemaErrors.push('matched=false requires match=null');
    }
  }
  checks.push(
    makeCheck(
      'schema_valid',
      schemaErrors.length === 0,
      schemaErrors.length === 0
        ? 'origin-lookup matches Wave 210 GTIN lookup schema.'
        : `origin-lookup schema invalid: ${schemaErrors.join('; ')}.`,
      schemaErrors[0] ?? null
    )
  );

  const ratingErrors = [];
  if (match) {
    for (const key of Object.keys(match)) {
      if (WAVE210_FORBIDDEN_TEN_POINT_KEYS.has(normalizeForbiddenKey(key))) {
        ratingErrors.push(`forbidden 10-point key ${redactProbeText(key, 40)}`);
      }
    }
    for (const ratingKey of ['userRating5', 'expertRating5']) {
      if (Object.hasOwn(match, ratingKey) && match[ratingKey] !== null && match[ratingKey] !== undefined) {
        const val = match[ratingKey];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 5) {
          ratingErrors.push(`${ratingKey} must be finite number in [0, 5]`);
        }
      }
    }
  }
  checks.push(
    makeCheck(
      'rating_scale_5_only',
      ratingErrors.length === 0,
      ratingErrors.length === 0
        ? 'origin-lookup ratings strictly conform to 5-star scale.'
        : `origin-lookup rating scale invalid: ${ratingErrors.join('; ')}.`,
      ratingErrors[0] ?? null
    )
  );

  const resolvedMatchHref = match ? resolveCanonicalOriginMatchHref(match.href) : null;
  const badUrls = [];
  if (match && typeof match.href === 'string') {
    if (resolvedMatchHref === null) {
      badUrls.push(redactProbeText(match.href, 120));
    } else if (hasLocalePrefixOnCanonicalRateUrl(resolvedMatchHref)) {
      badUrls.push(redactProbeText(resolvedMatchHref, 120));
    }
  }
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      badUrls.length === 0,
      badUrls.length === 0
        ? 'origin-lookup product href resolves to canonical https://rate.vn URL.'
        : 'origin-lookup product href produced non-canonical, cross-origin, or locale-prefixed URL.',
      badUrls[0] ?? null
    )
  );

  return {
    id: 'origin_lookup',
    label: 'REST origin-lookup (GTIN)',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      matched: typeof matched === 'boolean' ? matched : null,
      schemaReady: data && typeof data.schemaReady === 'boolean' ? data.schemaReady : null,
      gtinKind:
        data && typeof data.gtinKind === 'string' && WAVE210_VALID_GTIN_KINDS.has(data.gtinKind)
          ? data.gtinKind
          : null,
      freshnessHeader: freshnessResult.value,
      freshnessKind: freshnessResult.kind,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates negative GET /api/v1/rate/origin-lookup?code=<imei> probe (must fail closed with 400).
 */
export function evaluateOriginLookupImeiNegative(rawBody, options = {}) {
  const {
    httpStatus = 400,
    latencyMs = 0,
    headers = {},
    submittedImei = DEFAULT_ORIGIN_LOOKUP_IMEI,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requestPath = '/api/v1/rate/origin-lookup?code=[REDACTED:imei]',
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  checks.push(
    makeCheck(
      'http_400',
      httpStatus === 400,
      httpStatus === 400
        ? 'origin-lookup rejected IMEI with HTTP 400.'
        : `Expected HTTP 400 for IMEI negative probe, got ${httpStatus}.`,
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

  const cacheControl = (readRawHeaderValue(headers, 'cache-control') ?? '').toLowerCase();
  const hasNoStore = cacheControl.includes('no-store');
  checks.push(
    makeCheck(
      'cache_control_no_store',
      hasNoStore,
      hasNoStore
        ? 'Cache-Control includes no-store on IMEI 400 error.'
        : 'Expected Cache-Control: no-store on IMEI 400 error.',
      redactProbeText(cacheControl, 64) || null
    )
  );

  checks.push(
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_valid', {
      requireTimestampFreshness: false,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: ORIGIN_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
  );

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  const envelopeValid =
    isPlainObject(parsed) &&
    parsed.ok === false &&
    parsed.code === 'IMEI_NOT_ALLOWED' &&
    parsed.reason === 'imei_rejected' &&
    typeof parsed.error === 'string' &&
    parsed.error.trim().length > 0;
  const redactIfMatchesSubmittedImei = (value) => {
    if (typeof value !== 'string') return null;
    if (typeof submittedImei === 'string' && submittedImei.length > 0) {
      const match = matchSubmittedIdentifier(value, submittedImei);
      if (match.matched || match.truncated) {
        return '[REDACTED:imei]';
      }
    }
    return redactProbeText(value, 48);
  };
  const safeCode = isPlainObject(parsed) ? redactIfMatchesSubmittedImei(parsed.code) : null;
  const safeReason = isPlainObject(parsed) ? redactIfMatchesSubmittedImei(parsed.reason) : null;
  checks.push(
    makeCheck(
      'error_envelope_valid',
      envelopeValid,
      envelopeValid
        ? 'IMEI 400 error envelope returned ok=false, code=IMEI_NOT_ALLOWED, reason=imei_rejected.'
        : 'Invalid IMEI 400 error envelope from origin-lookup.',
      safeCode
    )
  );

  const rawEchoesImei =
    typeof submittedImei === 'string' &&
    submittedImei.length > 0 &&
    rawPayload.text.includes(submittedImei);
  const decodedEchoScan = scanPayloadForSubmittedIdentifier(
    parsed ?? rawPayload.text,
    submittedImei
  );
  const echoesImei = rawEchoesImei || decodedEchoScan.echoed;
  const echoScanTruncated =
    Boolean(rawPayload.error) || parsed === null || decodedEchoScan.truncated;
  const noImeiEchoPass = !echoesImei && !echoScanTruncated;
  checks.push(
    makeCheck(
      'no_imei_echo',
      noImeiEchoPass,
      echoesImei
        ? 'IMEI 400 response echoed the submitted IMEI.'
        : echoScanTruncated
          ? 'IMEI 400 echo scan failed closed due to truncated or unparseable response.'
          : 'IMEI 400 response does not echo the submitted IMEI.',
      echoesImei ? '[REDACTED:imei]' : echoScanTruncated ? 'scan_truncated' : null
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'REST origin-lookup IMEI negative',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'origin_lookup_imei_negative',
    label: 'REST origin-lookup (IMEI 400 negative)',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      code: safeCode,
      reason: safeReason,
      echoedImei: echoesImei,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /api/v1/rate/origin-evidence/[uid] against Wave 210 contract invariants.
 */
export function evaluateOriginEvidence(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    uid = DEFAULT_ORIGIN_EVIDENCE_UID,
    allowNotFound = false,
    requireTimestampFreshness = false,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requestPath = `/api/v1/rate/origin-evidence/${encodeURIComponent(
      typeof uid === 'string' && WAVE210_HEX32_RE.test(uid)
        ? uid.toLowerCase()
        : redactProbeText(String(uid), 80)
    )}.json`,
  } = options;

  const safeHeaders = sanitizeSafeHeadersForEvidence(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  const statusOk = httpStatus === 200 || (allowNotFound && httpStatus === 404);
  checks.push(
    makeCheck(
      'http_status_valid',
      statusOk,
      statusOk
        ? `origin-evidence returned HTTP ${httpStatus}.`
        : `Expected HTTP ${allowNotFound ? '200 or 404' : '200'} from origin-evidence, got ${httpStatus}.`,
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

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  checks.push(
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_valid', {
      requireTimestampFreshness: httpStatus === 200 ? requireTimestampFreshness : false,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: ORIGIN_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
  );

  let shaValid = null;
  let shaMatchesBody = null;
  let normalizedSha = null;

  if (httpStatus === 200) {
    const cacheControl = (readRawHeaderValue(headers, 'cache-control') ?? '').toLowerCase();
    const isImmutable = cacheControl.includes('immutable');
    checks.push(
      makeCheck(
        'cache_control_immutable',
        isImmutable,
        isImmutable
          ? 'Cache-Control includes immutable directive on HTTP 200.'
          : 'Expected Cache-Control to include immutable on origin-evidence HTTP 200.',
        redactProbeText(cacheControl, 80) || null
      )
    );

    const rawSha = readRawHeaderValue(headers, 'x-content-sha256');
    const trimmedSha = typeof rawSha === 'string' ? rawSha.trim() : '';
    shaValid = WAVE210_HEX32_RE.test(trimmedSha);
    normalizedSha = shaValid ? trimmedSha.toLowerCase() : null;
    checks.push(
      makeCheck(
        'x_content_sha256_valid',
        shaValid,
        shaValid
          ? 'X-Content-SHA256 header is a valid 0x-prefixed 32-byte hex digest.'
          : 'Missing or invalid X-Content-SHA256 header on origin-evidence HTTP 200.',
        shaValid ? normalizedSha : rawSha ? redactProbeText(rawSha, 80) : null
      )
    );

    const actualBodyHash =
      typeof rawBody === 'string' && rawBody.length > 0 ? computeUtf8Sha256Hex32(rawBody) : null;
    shaMatchesBody = Boolean(shaValid && actualBodyHash && actualBodyHash === normalizedSha);
    checks.push(
      makeCheck(
        'x_content_sha256_matches_body',
        shaMatchesBody,
        shaMatchesBody
          ? 'X-Content-SHA256 matches SHA-256 of raw UTF-8 response bytes.'
          : 'X-Content-SHA256 does not match raw UTF-8 response bytes.',
        shaMatchesBody ? normalizedSha : actualBodyHash
      )
    );

    const evidenceSchemaErrors = validateOriginEvidenceBundleSchema(parsed);
    const validJson = evidenceSchemaErrors.length === 0;
    checks.push(
      makeCheck(
        'valid_json_body',
        validJson,
        validJson
          ? 'origin-evidence returned valid canonical rate.product.origin.v1 JSON object body.'
          : `origin-evidence schema invalid: ${evidenceSchemaErrors.join('; ')}.`,
        evidenceSchemaErrors[0] ?? null
      )
    );
  } else if (allowNotFound && httpStatus === 404) {
    const notFoundOk =
      isPlainObject(parsed) &&
      parsed.ok === false &&
      parsed.code === 'EVIDENCE_NOT_FOUND' &&
      typeof parsed.error === 'string' &&
      parsed.error.trim().length > 0;
    checks.push(
      makeCheck(
        'error_envelope_valid',
        notFoundOk,
        notFoundOk
          ? 'origin-evidence 404 returned expected EVIDENCE_NOT_FOUND envelope.'
          : 'Invalid 404 error envelope from origin-evidence.',
        isPlainObject(parsed) && typeof parsed.code === 'string'
          ? redactProbeText(parsed.code, 48)
          : null
      )
    );
  }

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'REST origin-evidence',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'origin_evidence',
    label: 'REST origin-evidence/[uid]',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      uid: WAVE210_HEX32_RE.test(uid) ? uid.toLowerCase() : redactProbeText(uid, 64),
      contentSha256: normalizedSha,
      shaMatchesBody,
      notFoundFallback: allowNotFound && httpStatus === 404,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates negative GET /api/v1/rate/origin-evidence/<badUid> probe (must fail closed with 400).
 */
export function evaluateOriginEvidenceBadUidNegative(rawBody, options = {}) {
  const {
    httpStatus = 400,
    latencyMs = 0,
    headers = {},
    badUid = DEFAULT_ORIGIN_EVIDENCE_BAD_UID,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    requestPath = `/api/v1/rate/origin-evidence/${encodeURIComponent(sanitizeDiscoveryUrl(String(badUid), 64) ?? '[REDACTED]')}`,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  checks.push(
    makeCheck(
      'http_400',
      httpStatus === 400,
      httpStatus === 400
        ? 'origin-evidence rejected malformed UID with HTTP 400.'
        : `Expected HTTP 400 for malformed UID probe, got ${httpStatus}.`,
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

  const cacheControl = (readRawHeaderValue(headers, 'cache-control') ?? '').toLowerCase();
  const hasNoStore = cacheControl.includes('no-store');
  checks.push(
    makeCheck(
      'cache_control_no_store',
      hasNoStore,
      hasNoStore
        ? 'Cache-Control includes no-store on malformed UID 400 error.'
        : 'Expected Cache-Control: no-store on malformed UID 400 error.',
      redactProbeText(cacheControl, 64) || null
    )
  );

  checks.push(
    buildFreshnessHeaderCheck(safeHeaders, 'freshness_header_valid', {
      requireTimestampFreshness: false,
      rawFreshnessValue: readRawHeaderValue(headers, 'x-rate-data-freshness'),
    })
  );

  checks.push(
    buildRateLimitPolicyHeaderCheck(safeHeaders, 'ratelimit_policy_valid', {
      expectedPolicy: ORIGIN_EXPECTED_RATELIMIT_POLICY,
      rawPolicyValue: readRawHeaderValue(headers, 'ratelimit-policy'),
    })
  );

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  const envelopeValid =
    isPlainObject(parsed) &&
    parsed.ok === false &&
    parsed.code === 'INVALID_ATTESTATION_UID' &&
    typeof parsed.error === 'string' &&
    parsed.error.trim().length > 0;
  checks.push(
    makeCheck(
      'error_envelope_valid',
      envelopeValid,
      envelopeValid
        ? 'Malformed UID 400 envelope returned ok=false, code=INVALID_ATTESTATION_UID.'
        : 'Invalid malformed UID 400 error envelope from origin-evidence.',
      isPlainObject(parsed) && typeof parsed.code === 'string'
        ? redactProbeText(parsed.code, 48)
        : null
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'REST origin-evidence bad UID negative',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'origin_evidence_bad_uid_negative',
    label: 'REST origin-evidence (malformed UID 400 negative)',
    method: 'GET',
    path: requestPath,
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      code:
        isPlainObject(parsed) && typeof parsed.code === 'string'
          ? redactProbeText(parsed.code, 48)
          : null,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

function sanitizeDiscoveryText(value, maxLength = 48) {
  if (typeof value !== 'string') return null;
  return redactProbeText(value, maxLength) || null;
}

const AMBIGUOUS_AUTHORITY_USERINFO_RE =
  /\/\/(?!\[REDACTED:credentials\]@)[\s\S]*@/i;
const NESTED_DOUBLE_SLASH_RE = /(?:\/|%(?:25)*2f){2}/i;
const ENCODED_OR_LITERAL_AT_RE = /@|%(?:25)*40/i;

function hasAmbiguousSplitAuthority(prefix, tail) {
  return (
    Boolean(tail) &&
    ENCODED_OR_LITERAL_AT_RE.test(tail) &&
    NESTED_DOUBLE_SLASH_RE.test(prefix)
  );
}

function stripDiscoveryCredentialsAndQuery(value) {
  const sepIdx = value.search(/[?#]/);
  if (sepIdx !== -1) {
    if (
      hasAmbiguousSplitAuthority(value.slice(0, sepIdx), value.slice(sepIdx))
    ) {
      return null;
    }
  }
  const stripped = value.replace(
    /((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#\s]+@/gi,
    '$1[REDACTED:credentials]@'
  );
  if (AMBIGUOUS_AUTHORITY_USERINFO_RE.test(stripped)) {
    return null;
  }
  return stripped.replace(/[?#][\s\S]*$/, '');
}

function decodeDiscoveryPathForRedaction(value) {
  let current = stripDiscoveryCredentialsAndQuery(value);
  if (current === null) return null;
  for (let depth = 0; depth < MAX_URL_DECODE_DEPTH; depth += 1) {
    if (!current.includes('%')) return current;
    // Decode authority/scheme/userinfo delimiters first (not %23, %3f, %5c, or single %2f)
    // so embedded userinfo containing encoded reserved chars is stripped atomically.
    const phaseA = current
      .replace(/%2f%2f/gi, '//')
      .replace(/%3a/gi, ':')
      .replace(/%40/gi, '@');
    if (phaseA !== current) {
      current = stripDiscoveryCredentialsAndQuery(phaseA);
      if (current === null) return null;
      continue;
    }
    // Peel one nested %25XX layer before decoding single-layer reserved delimiters.
    const peeled = current.replace(/%25([0-9a-f]{2})/gi, '%$1');
    if (peeled !== current) {
      current = stripDiscoveryCredentialsAndQuery(peeled);
      if (current === null) return null;
      continue;
    }
    const next = decodePercentRunsSafely(current);
    if (next === current) return current;
    current = stripDiscoveryCredentialsAndQuery(next);
    if (current === null) return null;
  }
  return hasDecodablePercentLayer(current) ? null : current;
}

function sanitizeDiscoveryUrl(rawUrl, maxLength = 120) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const sepIdx = trimmed.search(/[?#]/);
  if (
    sepIdx !== -1 &&
    hasAmbiguousSplitAuthority(trimmed.slice(0, sepIdx), trimmed.slice(sepIdx))
  ) {
    return '[REDACTED]';
  }
  let sanitized = null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'rate:' && !parsed.host.includes('%'))
    ) {
      if (
        hasAmbiguousSplitAuthority(
          parsed.pathname,
          `${parsed.search}${parsed.hash}`
        )
      ) {
        return '[REDACTED]';
      }
      const hasCredentials =
        Boolean(parsed.username || parsed.password) ||
        /^(?:https?|rate):\/\/[^/?#]*@/i.test(trimmed);
      const decodedPathname = decodeDiscoveryPathForRedaction(parsed.pathname);
      if (decodedPathname === null) return '[REDACTED]';
      const cleanedPathname = stripDiscoveryCredentialsAndQuery(decodedPathname);
      if (cleanedPathname === null) return '[REDACTED]';
      sanitized = hasCredentials
        ? `${parsed.protocol}//[REDACTED:credentials]@${parsed.host}${cleanedPathname}`
        : `${parsed.protocol}//${parsed.host}${cleanedPathname}`;
    }
  } catch {
    // Fall through to regex credential and query/fragment stripping below.
  }
  if (sanitized === null) {
    const stripped = stripDiscoveryCredentialsAndQuery(trimmed);
    if (stripped === null) return '[REDACTED]';
    const decoded = decodeDiscoveryPathForRedaction(stripped);
    if (decoded === null) return '[REDACTED]';
    sanitized = stripDiscoveryCredentialsAndQuery(decoded);
    if (sanitized === null) return '[REDACTED]';
  }
  return redactProbeText(sanitized, maxLength) || null;
}

function sanitizeBadUrlSample(value, maxLength = 120) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return sanitizeDiscoveryUrl(value, maxLength);
  return redactProbeText(typeof value, 48) || null;
}

/**
 * Evaluates GET /.well-known/ai-plugin.json against Wave 210 discovery contract invariants.
 */
export function evaluateWellKnownAiPlugin(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'ai-plugin.json returned HTTP 200.'
        : `Expected HTTP 200 from ai-plugin.json, got ${httpStatus}.`,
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

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  const canonicalOpenApiUrl = `${CANONICAL_API_ORIGIN}/v1/openapi.json`;
  const canonicalOriginLookupUrl = `${CANONICAL_API_ORIGIN}/v1/origin-lookup`;
  const legacyOriginLookupUrl = `${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup`;
  const schemaErrors = [];
  if (!isPlainObject(parsed)) {
    schemaErrors.push('body must be JSON object');
  } else {
    if (parsed.schema_version !== 'v1') schemaErrors.push('schema_version must be "v1"');
    if (parsed.name_for_human !== 'Rate') schemaErrors.push('name_for_human must be "Rate"');
    if (parsed.name_for_model !== 'rate_vn') schemaErrors.push('name_for_model must be "rate_vn"');
    if (typeof parsed.description_for_human !== 'string' || !parsed.description_for_human.trim()) {
      schemaErrors.push('missing description_for_human');
    }
    if (typeof parsed.description_for_model !== 'string' || !parsed.description_for_model.trim()) {
      schemaErrors.push('missing description_for_model');
    } else {
      const modelDesc = parsed.description_for_model;
      let hasCanonicalOriginLookup = false;
      let hasLegacyOriginLookup = false;
      for (const candidate of extractBareUrls(modelDesc)) {
        try {
          const parsedUrl = new URL(candidate);
          const host = parsedUrl.hostname.toLowerCase();
          const hasNoCreds = !parsedUrl.username && !parsedUrl.password;
          const isHttps443 =
            parsedUrl.protocol === 'https:' &&
            (parsedUrl.port === '' || parsedUrl.port === '443');
          if (
            isHttps443 &&
            hasNoCreds &&
            host === 'api.rate.vn' &&
            parsedUrl.pathname === '/v1/origin-lookup'
          ) {
            hasCanonicalOriginLookup = true;
          }
          if (
            parsedUrl.pathname.toLowerCase().replace(/\/+$/, '') ===
            '/api/v1/rate/origin-lookup'
          ) {
            hasLegacyOriginLookup = true;
          }
        } catch {
          // Ignore unparseable URL candidate.
        }
      }
      if (!hasLegacyOriginLookup) {
        hasLegacyOriginLookup = WAVE210_LEGACY_ORIGIN_LOOKUP_RE.test(modelDesc);
      }
      if (!hasCanonicalOriginLookup) {
        schemaErrors.push(
          `description_for_model must reference canonical ${canonicalOriginLookupUrl}`
        );
      }
      if (hasLegacyOriginLookup) {
        schemaErrors.push(
          `description_for_model must not reference legacy ${legacyOriginLookupUrl}`
        );
      }
    }
    if (!isPlainObject(parsed.auth) || parsed.auth.type !== 'none') {
      schemaErrors.push('auth.type must be "none"');
    }
    if (
      !isPlainObject(parsed.api) ||
      parsed.api.type !== 'openapi' ||
      parsed.api.is_user_authenticated !== false ||
      parsed.api.url !== canonicalOpenApiUrl
    ) {
      schemaErrors.push('api must declare canonical unauthenticated Rate OpenAPI spec URL');
    }
    if (parsed.contact_email !== 'security@rate.vn') {
      schemaErrors.push('contact_email must be security@rate.vn');
    }
    if (typeof parsed.logo_url !== 'string' || !parsed.logo_url.trim()) {
      schemaErrors.push('missing logo_url');
    }
    if (typeof parsed.legal_info_url !== 'string' || !parsed.legal_info_url.trim()) {
      schemaErrors.push('missing legal_info_url');
    }
  }
  checks.push(
    makeCheck(
      'schema_valid',
      schemaErrors.length === 0,
      schemaErrors.length === 0
        ? 'ai-plugin.json matches OpenAI plugin v1 read-only discovery schema.'
        : `ai-plugin.json schema invalid: ${schemaErrors.join('; ')}.`,
      schemaErrors[0] ?? null
    )
  );

  const canonicalUrls = isPlainObject(parsed) ? [parsed.logo_url, parsed.legal_info_url] : [];
  const badUrls = [
    ...findNonCanonicalUrls(canonicalUrls),
    ...canonicalUrls.filter(hasLocalePrefixOnCanonicalRateUrl),
  ];
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isPlainObject(parsed) && badUrls.length === 0,
      isPlainObject(parsed) && badUrls.length === 0
        ? 'All ai-plugin.json canonical URLs resolve to https://rate.vn.'
        : 'Found non-canonical or locale-prefixed URL(s) in ai-plugin.json.',
      sanitizeBadUrlSample(badUrls[0], 120)
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'Discovery ai-plugin.json',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'well_known_ai_plugin',
    label: 'Discovery ai-plugin.json',
    method: 'GET',
    path: '/.well-known/ai-plugin.json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      schemaVersion: isPlainObject(parsed) ? sanitizeDiscoveryText(parsed.schema_version, 48) : null,
      authType:
        isPlainObject(parsed) && isPlainObject(parsed.auth)
          ? sanitizeDiscoveryText(parsed.auth.type, 48)
          : null,
      apiType:
        isPlainObject(parsed) && isPlainObject(parsed.api)
          ? sanitizeDiscoveryText(parsed.api.type, 48)
          : null,
      apiUrl:
        isPlainObject(parsed) && isPlainObject(parsed.api)
          ? sanitizeDiscoveryUrl(parsed.api.url, 120)
          : null,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /.well-known/api-catalog (RFC 9727 linkset+json) against Wave 210 invariants.
 */
export function evaluateWellKnownApiCatalog(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'api-catalog returned HTTP 200.'
        : `Expected HTTP 200 from api-catalog, got ${httpStatus}.`,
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

  const rawContentType = readRawHeaderValue(headers, 'content-type');
  const { mediaType, charset } = parseMediaTypeAndCharset(rawContentType);
  const contentTypeOk = mediaType === 'application/linkset+json' && charset === 'utf-8';
  checks.push(
    makeCheck(
      'content_type_linkset',
      contentTypeOk,
      contentTypeOk
        ? 'Content-Type is application/linkset+json; charset=utf-8.'
        : `Expected Content-Type application/linkset+json; charset=utf-8, got ${redactProbeText(rawContentType ?? 'missing', 80)}.`,
      rawContentType ? redactProbeText(rawContentType, 80) : null
    )
  );

  const linkset = isPlainObject(parsed) && Array.isArray(parsed.linkset) ? parsed.linkset : null;
  const schemaErrors = [];
  const anchors = [];
  const localeViolations = [];
  if (!linkset || linkset.length === 0) {
    schemaErrors.push('missing non-empty linkset array');
  } else {
    for (let i = 0; i < linkset.length; i += 1) {
      const entry = linkset[i];
      if (!isPlainObject(entry) || !isValidHttpsUrl(entry.anchor)) {
        schemaErrors.push(`linkset[${i}].anchor must be valid HTTPS URL`);
        continue;
      }
      anchors.push(entry.anchor);
      if (hasLocalePrefixOnCanonicalRateUrl(entry.anchor)) {
        localeViolations.push(entry.anchor);
      }
      let hasAnyRel = false;
      for (const rel of WAVE210_API_CATALOG_LINK_RELS) {
        if (!Object.hasOwn(entry, rel) || entry[rel] === undefined) continue;
        hasAnyRel = true;
        if (!Array.isArray(entry[rel]) || entry[rel].length === 0) {
          schemaErrors.push(`linkset[${i}].${rel} must be non-empty array`);
          continue;
        }
        for (const target of entry[rel]) {
          if (
            !isPlainObject(target) ||
            !isValidHttpsUrl(target.href) ||
            typeof target.type !== 'string' ||
            target.type.trim() === ''
          ) {
            schemaErrors.push(`linkset[${i}].${rel} contains invalid target`);
            break;
          }
          if (hasLocalePrefixOnCanonicalRateUrl(target.href)) {
            localeViolations.push(target.href);
          }
        }
      }
      if (!hasAnyRel) {
        schemaErrors.push(`linkset[${i}] has no recognized link relations`);
      }
    }
  }
  checks.push(
    makeCheck(
      'schema_valid',
      schemaErrors.length === 0,
      schemaErrors.length === 0
        ? `api-catalog matches RFC 9727 linkset schema (${linkset.length} anchors).`
        : `api-catalog schema invalid: ${schemaErrors.join('; ')}.`,
      schemaErrors[0] ?? null
    )
  );

  const requiredAnchors = [`${CANONICAL_API_ORIGIN}/v1`, CANONICAL_MCP_ORIGIN];
  const anchorSet = new Set(anchors);
  const missingAnchors = requiredAnchors.filter((a) => !anchorSet.has(a));
  checks.push(
    makeCheck(
      'required_anchors_present',
      missingAnchors.length === 0,
      missingAnchors.length === 0
        ? `api-catalog exposes required anchors (${requiredAnchors.join(', ')}).`
        : `Missing required anchor(s) in api-catalog: ${missingAnchors.join(', ')}.`,
      missingAnchors[0] ?? null
    )
  );

  checks.push(
    makeCheck(
      'canonical_rate_urls',
      localeViolations.length === 0,
      localeViolations.length === 0
        ? 'All https://rate.vn URLs in api-catalog omit locale prefixes.'
        : 'Found locale-prefixed https://rate.vn URL in api-catalog.',
      localeViolations[0] ? sanitizeDiscoveryUrl(localeViolations[0], 120) : null
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'Discovery api-catalog',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'well_known_api_catalog',
    label: 'Discovery api-catalog',
    method: 'GET',
    path: '/.well-known/api-catalog',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      anchorCount: anchors.length,
      anchors: anchors.map((anchor) => sanitizeDiscoveryUrl(anchor, 120)).filter((a) => a !== null),
      missingAnchors,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /.well-known/mcp.json against Wave 210 discovery contract invariants.
 */
export function evaluateWellKnownMcpJson(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    expectedPromptCount = EXPECTED_MCP_PROMPT_COUNT,
    expectedResourceCount = EXPECTED_MCP_RESOURCE_COUNT,
    minResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const parsed = parseJsonBodyForRestProbe(rawBody);
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'mcp.json returned HTTP 200.'
        : `Expected HTTP 200 from mcp.json, got ${httpStatus}.`,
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

  const { mediaType } = parseMediaTypeAndCharset(readRawHeaderValue(headers, 'content-type'));
  checks.push(
    makeCheck(
      'content_type_json',
      mediaType === 'application/json',
      mediaType === 'application/json'
        ? 'Content-Type is application/json.'
        : `Expected Content-Type application/json, got ${redactProbeText(mediaType ?? 'missing', 64)}.`,
      mediaType ? redactProbeText(mediaType, 64) : null
    )
  );

  const schemaErrors = [];
  if (!isPlainObject(parsed)) {
    schemaErrors.push('body must be JSON object');
  } else {
    if (typeof parsed.mcpVersion !== 'string' || !parsed.mcpVersion.trim()) {
      schemaErrors.push('missing mcpVersion');
    }
    if (
      !Array.isArray(parsed.supportedProtocolVersions) ||
      parsed.supportedProtocolVersions.length === 0
    ) {
      schemaErrors.push('missing supportedProtocolVersions');
    }
    if (parsed.name !== 'io.github.DOS/Rate') {
      schemaErrors.push('name must be "io.github.DOS/Rate"');
    }
    if (parsed.transport !== 'streamable-http') {
      schemaErrors.push('transport must be "streamable-http"');
    }
    if (parsed.url !== CANONICAL_MCP_ORIGIN) {
      schemaErrors.push('url must match canonical MCP endpoint');
    }
    if (parsed.openApiUrl !== `${CANONICAL_API_ORIGIN}/v1/openapi.json`) {
      schemaErrors.push('openApiUrl must match canonical OpenAPI spec URL');
    }
    if (
      !isPlainObject(parsed.endpoints) ||
      parsed.endpoints.transport !== 'streamable-http' ||
      !isValidHttpsUrl(parsed.endpoints.mcp)
    ) {
      schemaErrors.push('endpoints must expose streamable-http MCP URL');
    }
    if (
      !Array.isArray(parsed.remotes) ||
      parsed.remotes.length === 0 ||
      !parsed.remotes.every(
        (r) => isPlainObject(r) && r.type === 'streamable-http' && isValidHttpsUrl(r.url)
      )
    ) {
      schemaErrors.push('remotes must list valid streamable-http HTTPS endpoints');
    }
    if (
      !isPlainObject(parsed.authentication) ||
      parsed.authentication.type !== 'none' ||
      parsed.authentication.readOnly !== true
    ) {
      schemaErrors.push('authentication must be type="none" and readOnly=true');
    }
    if (
      !isPlainObject(parsed.citationPolicy) ||
      parsed.citationPolicy.requireCanonicalCitationUrl !== true ||
      parsed.citationPolicy.canonicalOrigin !== CANONICAL_RATE_ORIGIN
    ) {
      schemaErrors.push('citationPolicy must enforce canonical https://rate.vn origin');
    }
    for (const key of ['tools', 'resources', 'resourceTemplates', 'prompts']) {
      if (!Array.isArray(parsed[key])) {
        schemaErrors.push(`${key} must be an array`);
      }
    }
  }
  checks.push(
    makeCheck(
      'schema_valid',
      schemaErrors.length === 0,
      schemaErrors.length === 0
        ? 'mcp.json matches legacy MCP discovery schema.'
        : `mcp.json schema invalid: ${schemaErrors.join('; ')}.`,
      schemaErrors[0] ?? null
    )
  );

  const originDescriptionErrors = [];
  if (!isPlainObject(parsed)) {
    originDescriptionErrors.push('invalid mcp.json object');
  } else if (typeof parsed.description !== 'string' || !parsed.description.trim()) {
    originDescriptionErrors.push('description must be a non-empty string');
  } else {
    if (!parsed.description.includes('verify_product_origin')) {
      originDescriptionErrors.push('description must mention verify_product_origin');
    }
    if (!parsed.description.includes(ORIGIN_URI_TEMPLATE)) {
      originDescriptionErrors.push(`description must mention ${ORIGIN_URI_TEMPLATE}`);
    }
  }
  checks.push(
    makeCheck(
      'origin_description_valid',
      originDescriptionErrors.length === 0,
      originDescriptionErrors.length === 0
        ? `mcp.json top-level description mentions verify_product_origin and ${ORIGIN_URI_TEMPLATE}.`
        : `mcp.json top-level description invalid: ${originDescriptionErrors.join('; ')}.`,
      originDescriptionErrors[0] ?? `verify_product_origin, ${ORIGIN_URI_TEMPLATE}`
    )
  );

  const tools = isPlainObject(parsed) && Array.isArray(parsed.tools) ? parsed.tools : [];
  const resources =
    isPlainObject(parsed) && Array.isArray(parsed.resources) ? parsed.resources : [];
  const resourceTemplates =
    isPlainObject(parsed) && Array.isArray(parsed.resourceTemplates)
      ? parsed.resourceTemplates
      : [];
  const prompts = isPlainObject(parsed) && Array.isArray(parsed.prompts) ? parsed.prompts : [];
  const allToolsReadOnly =
    tools.length > 0 && tools.every((t) => isPlainObject(t) && t.readOnly === true);
  const countsErrors = [];
  if (tools.length !== expectedToolCount) {
    countsErrors.push(`expected ${expectedToolCount} tools, got ${tools.length}`);
  }
  if (!allToolsReadOnly) {
    countsErrors.push('all tools must declare readOnly=true');
  }
  if (resources.length !== expectedResourceCount) {
    countsErrors.push(`expected ${expectedResourceCount} resources, got ${resources.length}`);
  }
  if (resourceTemplates.length < minResourceTemplateCount) {
    countsErrors.push(
      `expected >= ${minResourceTemplateCount} resourceTemplates, got ${resourceTemplates.length}`
    );
  }
  if (prompts.length !== expectedPromptCount) {
    countsErrors.push(`expected ${expectedPromptCount} prompts, got ${prompts.length}`);
  }
  checks.push(
    makeCheck(
      'surface_counts_valid',
      countsErrors.length === 0,
      countsErrors.length === 0
        ? `mcp.json lists ${tools.length} read-only tools, ${resources.length} resources, ${resourceTemplates.length} templates, and ${prompts.length} prompts.`
        : `mcp.json surface counts invalid: ${countsErrors.join('; ')}.`,
      countsErrors[0] ?? `${tools.length}/${resources.length}/${resourceTemplates.length}/${prompts.length}`
    )
  );

  const urlsToCheck = isPlainObject(parsed)
    ? [
        parsed.documentationUrl,
        parsed.llmsTxtUrl,
        parsed.llmsFullTxtUrl,
        parsed.citationPolicy?.canonicalOrigin,
      ]
    : [];
  const badUrls = [
    ...findNonCanonicalUrls(urlsToCheck),
    ...urlsToCheck.filter(hasLocalePrefixOnCanonicalRateUrl),
  ];
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      isPlainObject(parsed) && badUrls.length === 0,
      isPlainObject(parsed) && badUrls.length === 0
        ? 'All mcp.json canonical documentation URLs resolve to https://rate.vn.'
        : 'Found non-canonical or locale-prefixed URL(s) in mcp.json.',
      sanitizeBadUrlSample(badUrls[0], 120)
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'Discovery mcp.json',
      rawPayload,
      parsed,
      latencyMs,
      maxLatencyMs,
    })
  );

  return {
    id: 'well_known_mcp_json',
    label: 'Discovery mcp.json',
    method: 'GET',
    path: '/.well-known/mcp.json',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      mcpVersion: isPlainObject(parsed) ? sanitizeDiscoveryText(parsed.mcpVersion, 48) : null,
      toolCount: tools.length,
      resourceCount: resources.length,
      resourceTemplateCount: resourceTemplates.length,
      promptCount: prompts.length,
      allToolsReadOnly,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /llms.txt (text/plain; charset=utf-8) against Wave 210 discovery invariants.
 */
export function evaluateLlmsTxt(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const text = typeof rawBody === 'string' ? rawBody : '';
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'llms.txt returned HTTP 200.'
        : `Expected HTTP 200 from llms.txt, got ${httpStatus}.`,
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

  const rawContentType = readRawHeaderValue(headers, 'content-type');
  const { mediaType, charset } = parseMediaTypeAndCharset(rawContentType);
  const contentTypeOk = mediaType === 'text/plain' && charset === 'utf-8';
  checks.push(
    makeCheck(
      'content_type_text_plain',
      contentTypeOk,
      contentTypeOk
        ? 'Content-Type is text/plain; charset=utf-8.'
        : `Expected Content-Type text/plain; charset=utf-8, got ${redactProbeText(rawContentType ?? 'missing', 80)}.`,
      rawContentType ? redactProbeText(rawContentType, 80) : null
    )
  );

  const trimmed = text.trim();
  const nonEmptyOk = trimmed.length >= 200 && trimmed.startsWith('# Rate');
  checks.push(
    makeCheck(
      'content_non_empty',
      nonEmptyOk,
      nonEmptyOk
        ? `llms.txt starts with "# Rate" (${trimmed.length} chars).`
        : 'llms.txt is empty, too short, or missing "# Rate" heading.',
      String(trimmed.length)
    )
  );

  const allUrls = extractHttpUrlsFromText(text);
  let hasCanonicalOriginLookup = false;
  let hasCanonicalOriginEvidence = false;
  let hasCanonicalChains = false;
  let hasCanonicalComboCart = false;
  let hasCanonicalOg = false;
  for (const rawUrl of allUrls) {
    try {
      const parsedUrl = new URL(rawUrl);
      const isHttps443 =
        parsedUrl.protocol === 'https:' &&
        (parsedUrl.port === '' || parsedUrl.port === '443');
      const hasNoCreds = !parsedUrl.username && !parsedUrl.password;
      const host = parsedUrl.hostname.toLowerCase();
      if (isHttps443 && hasNoCreds && host === 'api.rate.vn') {
        if (parsedUrl.pathname === '/v1/origin-lookup') {
          hasCanonicalOriginLookup = true;
        }
        if (parsedUrl.pathname.startsWith('/v1/origin-evidence/')) {
          hasCanonicalOriginEvidence = true;
        }
        if (WAVE210_CANONICAL_CHAINS_BRANCHES_PATH_RE.test(parsedUrl.pathname)) {
          hasCanonicalChains = true;
        }
        if (parsedUrl.pathname === '/v1/combo-cart') {
          hasCanonicalComboCart = true;
        }
        if (parsedUrl.pathname === '/v1/og') {
          hasCanonicalOg = true;
        }
      }
    } catch {
      // Ignore unparseable URL candidate.
    }
  }
  const missingMarkers = WAVE210_LLMS_TXT_REQUIRED_MARKERS.filter((m) => !text.includes(m));
  const requiredCanonicalMarkers = [
    [hasCanonicalOriginLookup, `${CANONICAL_API_ORIGIN}/v1/origin-lookup`],
    [hasCanonicalOriginEvidence, `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`],
    [hasCanonicalChains, `${CANONICAL_API_ORIGIN}/v1/chains/`],
    [hasCanonicalComboCart, `${CANONICAL_API_ORIGIN}/v1/combo-cart`],
    [hasCanonicalOg, `${CANONICAL_API_ORIGIN}/v1/og`],
  ];
  for (const [present, marker] of requiredCanonicalMarkers) {
    if (!present && !missingMarkers.includes(marker)) {
      missingMarkers.push(marker);
    }
  }
  checks.push(
    makeCheck(
      'required_sections_present',
      missingMarkers.length === 0,
      missingMarkers.length === 0
        ? 'llms.txt includes all required AI, MCP, REST, and origin discovery sections.'
        : `llms.txt missing required marker(s): ${missingMarkers.join(', ')}.`,
      missingMarkers[0] ?? null
    )
  );
  const legacyOriginPaths = detectWave210LegacyApiPaths(text, allUrls);
  checks.push(
    makeCheck(
      'no_legacy_origin_urls',
      legacyOriginPaths.length === 0,
      legacyOriginPaths.length === 0
        ? 'llms.txt does not reference legacy /api/v1/rate/{origin-*,chains/*,combo-cart,og} URLs.'
        : `llms.txt must not reference legacy ${legacyOriginPaths.join(' or ')}.`,
      legacyOriginPaths[0] ?? null
    )
  );

  const rateHostedUrls = allUrls.filter((u) => {
    try {
      return new URL(u).hostname.toLowerCase() === CANONICAL_RATE_HOST;
    } catch {
      return false;
    }
  });
  const hasRateUrl = rateHostedUrls.some((u) => isCanonicalRateUrl(u));
  const canonicalViolations = rateHostedUrls.filter(
    (u) => !isCanonicalRateUrl(u) || hasLocalePrefixOnCanonicalRateUrl(u)
  );
  const firstBadUrl = canonicalViolations[0] ?? null;
  const badUrlSample = firstBadUrl ? sanitizeDiscoveryUrl(firstBadUrl, 120) : null;
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      hasRateUrl && canonicalViolations.length === 0,
      hasRateUrl && canonicalViolations.length === 0
        ? 'All https://rate.vn URLs in llms.txt are canonical and omit locale prefixes.'
        : !hasRateUrl
          ? 'llms.txt contains no canonical https://rate.vn URLs.'
          : 'Found non-canonical or locale-prefixed rate.vn URL in llms.txt.',
      badUrlSample
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'Discovery llms.txt',
      rawPayload,
      parsed: null,
      latencyMs,
      maxLatencyMs,
      inspectDecodedJson: false,
    })
  );

  return {
    id: 'llms_txt',
    label: 'Discovery llms.txt',
    method: 'GET',
    path: '/llms.txt',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      length: trimmed.length,
      urlCount: allUrls.length,
      missingMarkers,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Evaluates GET /llms-full.txt (text/plain; charset=utf-8) against byte headroom,
 * canonical api.rate.vn/v1 links, legacy origin absence, MCP surface parity, and hygiene.
 */
export function evaluateLlmsFullTxt(rawBody, options = {}) {
  const {
    httpStatus = 200,
    latencyMs = 0,
    headers = {},
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    expectedResourceCount = EXPECTED_MCP_RESOURCE_COUNT,
    expectedResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    expectedPromptCount = EXPECTED_MCP_PROMPT_COUNT,
    maxBytes = LLMS_FULL_TXT_HEADROOM_MAX_BYTES,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
  } = options;

  const safeHeaders = extractSafeHeaders(headers);
  const rawPayload = serializeRawPayloadForHygiene(rawBody);
  const text = typeof rawBody === 'string' ? rawBody : '';
  const checks = [];

  checks.push(
    makeCheck(
      'http_200',
      httpStatus === 200,
      httpStatus === 200
        ? 'llms-full.txt returned HTTP 200.'
        : `Expected HTTP 200 from llms-full.txt, got ${httpStatus}.`,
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

  const rawContentType = readRawHeaderValue(headers, 'content-type');
  const { mediaType, charset } = parseMediaTypeAndCharset(rawContentType);
  const contentTypeOk = mediaType === 'text/plain' && charset === 'utf-8';
  checks.push(
    makeCheck(
      'content_type_text_plain',
      contentTypeOk,
      contentTypeOk
        ? 'Content-Type is text/plain; charset=utf-8.'
        : `Expected Content-Type text/plain; charset=utf-8, got ${redactProbeText(rawContentType ?? 'missing', 80)}.`,
      rawContentType ? redactProbeText(rawContentType, 80) : null
    )
  );

  const trimmed = text.trim();
  const nonEmptyOk = trimmed.length >= 200 && trimmed.startsWith('# Rate');
  checks.push(
    makeCheck(
      'content_non_empty',
      nonEmptyOk,
      nonEmptyOk
        ? `llms-full.txt starts with "# Rate" (${trimmed.length} chars).`
        : 'llms-full.txt is empty, too short, or missing "# Rate" heading.',
      String(trimmed.length)
    )
  );

  const byteLength = Buffer.byteLength(text, 'utf8');
  const byteHeadroomOk = byteLength <= maxBytes;
  checks.push(
    makeCheck(
      'utf8_byte_headroom',
      byteHeadroomOk,
      byteHeadroomOk
        ? `llms-full.txt UTF-8 size ${byteLength} bytes is within ${maxBytes}-byte headroom guard (hard limit ${LLMS_FULL_TXT_HARD_MAX_BYTES}).`
        : byteLength > LLMS_FULL_TXT_HARD_MAX_BYTES
          ? `llms-full.txt UTF-8 size ${byteLength} bytes exceeds hard limit ${LLMS_FULL_TXT_HARD_MAX_BYTES} bytes (headroom guard ${maxBytes}).`
          : `llms-full.txt UTF-8 size ${byteLength} bytes exceeds ${maxBytes}-byte headroom guard (hard limit ${LLMS_FULL_TXT_HARD_MAX_BYTES}).`,
      String(byteLength)
    )
  );

  const allUrls = extractHttpUrlsFromText(text);
  const foundApiUrls = new Set();
  for (const rawUrl of allUrls) {
    try {
      const parsedUrl = new URL(rawUrl);
      const isHttps443 =
        parsedUrl.protocol === 'https:' &&
        (parsedUrl.port === '' || parsedUrl.port === '443');
      const hasNoCreds = !parsedUrl.username && !parsedUrl.password;
      const host = parsedUrl.hostname.toLowerCase();
      if (isHttps443 && hasNoCreds && host === 'api.rate.vn') {
        for (const req of WAVE210_LLMS_FULL_TXT_REQUIRED_API_URLS) {
          if (req.match(parsedUrl.pathname)) {
            foundApiUrls.add(req.key);
          }
        }
      }
    } catch {
      // Ignore unparseable URL candidate.
    }
  }
  const missingApiUrls = WAVE210_LLMS_FULL_TXT_REQUIRED_API_URLS.filter(
    (req) => !foundApiUrls.has(req.key)
  ).map((req) => req.label);
  checks.push(
    makeCheck(
      'canonical_api_urls',
      missingApiUrls.length === 0,
      missingApiUrls.length === 0
        ? 'llms-full.txt includes all required canonical https://api.rate.vn/v1/ URLs.'
        : `llms-full.txt missing canonical API URL(s): ${missingApiUrls.join(', ')}.`,
      missingApiUrls[0] ?? null
    )
  );

  const legacyOriginPaths = detectWave210LegacyApiPaths(text, allUrls);
  checks.push(
    makeCheck(
      'no_legacy_origin_urls',
      legacyOriginPaths.length === 0,
      legacyOriginPaths.length === 0
        ? 'llms-full.txt does not reference legacy /api/v1/rate/{origin-*,chains/*,combo-cart,og} URLs.'
        : `llms-full.txt must not reference legacy ${legacyOriginPaths.join(' or ')}.`,
      legacyOriginPaths[0] ?? null
    )
  );

  const surfaceLineMatch = WAVE210_LLMS_FULL_SURFACE_LINE_RE.exec(text);
  const surfaceMatch = WAVE210_LLMS_FULL_SURFACE_COUNTS_RE.exec(
    surfaceLineMatch ? surfaceLineMatch[1] : text
  );
  const surfaceCounts = surfaceMatch
    ? {
        tools: Number(surfaceMatch[1]),
        resources: Number(surfaceMatch[2]),
        templates: Number(surfaceMatch[3]),
        prompts: Number(surfaceMatch[4]),
      }
    : null;
  const countsOk =
    surfaceCounts !== null &&
    surfaceCounts.tools === expectedToolCount &&
    surfaceCounts.resources === expectedResourceCount &&
    surfaceCounts.templates === expectedResourceTemplateCount &&
    surfaceCounts.prompts === expectedPromptCount;
  checks.push(
    makeCheck(
      'mcp_surface_counts',
      countsOk,
      countsOk
        ? `llms-full.txt matches MCP surface counts (${expectedToolCount} tools, ${expectedResourceCount} resources, ${expectedResourceTemplateCount} templates, ${expectedPromptCount} prompts).`
        : surfaceCounts === null
          ? 'llms-full.txt is missing MCP surface counts summary.'
          : `llms-full.txt MCP surface count mismatch (tools=${surfaceCounts.tools}/${expectedToolCount}, resources=${surfaceCounts.resources}/${expectedResourceCount}, templates=${surfaceCounts.templates}/${expectedResourceTemplateCount}, prompts=${surfaceCounts.prompts}/${expectedPromptCount}).`,
      surfaceCounts
        ? `${surfaceCounts.tools}/${surfaceCounts.resources}/${surfaceCounts.templates}/${surfaceCounts.prompts}`
        : null
    )
  );

  const rateHostedUrls = allUrls.filter((u) => {
    try {
      return new URL(u).hostname.toLowerCase() === CANONICAL_RATE_HOST;
    } catch {
      return false;
    }
  });
  const hasRateUrl = rateHostedUrls.some((u) => isCanonicalRateUrl(u));
  const canonicalViolations = rateHostedUrls.filter(
    (u) => !isCanonicalRateUrl(u) || hasLocalePrefixOnCanonicalRateUrl(u)
  );
  const firstBadUrl = canonicalViolations[0] ?? null;
  const badUrlSample = firstBadUrl ? sanitizeDiscoveryUrl(firstBadUrl, 120) : null;
  checks.push(
    makeCheck(
      'canonical_rate_urls',
      hasRateUrl && canonicalViolations.length === 0,
      hasRateUrl && canonicalViolations.length === 0
        ? 'All https://rate.vn URLs in llms-full.txt are canonical and omit locale prefixes.'
        : !hasRateUrl
          ? 'llms-full.txt contains no canonical https://rate.vn URLs.'
          : 'Found non-canonical or locale-prefixed rate.vn URL in llms-full.txt.',
      badUrlSample
    )
  );

  checks.push(
    ...buildWave210HygieneAndLatencyChecks({
      probeLabel: 'Discovery llms-full.txt',
      rawPayload,
      parsed: null,
      latencyMs,
      maxLatencyMs,
      inspectDecodedJson: false,
    })
  );

  return {
    id: 'llms_full_txt',
    label: 'Discovery llms-full.txt',
    method: 'GET',
    path: '/llms-full.txt',
    httpStatus,
    latencyMs: roundMs(latencyMs),
    safeHeaders,
    checks,
    details: {
      length: trimmed.length,
      byteLength,
      urlCount: allUrls.length,
      missingApiUrls,
      surfaceCounts,
    },
    pass: checks.every((c) => c.pass),
    error: null,
  };
}

/**
 * Deterministic offline fixtures mirroring the live Wave 192-195 contracts.
 */
export function buildDryRunFixtures({
  locale = DEFAULT_LOCALE,
  category = DEFAULT_CATEGORY,
  filteredCategory = DEFAULT_FILTERED_CATEGORY,
  limit = DEFAULT_LIMIT,
  slug = DEFAULT_SLUG,
  comboCartItems = DEFAULT_COMBO_CART_ITEMS,
  originGtin = DEFAULT_ORIGIN_LOOKUP_GTIN,
  originEvidenceUid = DEFAULT_ORIGIN_EVIDENCE_UID,
  businessSpaceQuery = WAVE200_DEFAULT_BUSINESS_SPACE_QUERY,
  businessViQuery = WAVE200_DEFAULT_BUSINESS_VI_QUERY,
} = {}) {
  const safeComboCartItems = normalizeComboCartItems(comboCartItems);
  const safeOriginGtin = validateOriginGtinOption(originGtin);
  const makeDryRunBusinessSlugs = (
    query,
    defaultPrefix,
    defaultSlug,
    suffix,
    appendSuffixForCustom
  ) => {
    const trimmed = typeof query === 'string' ? query.trim() : '';
    const prefix = assertSafeBusinessQueryOverride(trimmed);
    if (isCombiningMarkOnlyBusinessQuery(trimmed)) {
      return [];
    }
    if (!prefix) {
      return [defaultSlug];
    }
    if (prefix === defaultPrefix) {
      return [defaultSlug];
    }
    if (prefix.length > MAX_MCP_BUSINESS_SLUG_LENGTH) {
      return [];
    }
    if (prefix.endsWith('-')) {
      if (prefix.length >= MAX_MCP_BUSINESS_SLUG_LENGTH) {
        return [];
      }
      const available = MAX_MCP_BUSINESS_SLUG_LENGTH - prefix.length;
      return [`${prefix}${suffix.slice(0, available)}`];
    }
    if (appendSuffixForCustom) {
      const available = MAX_MCP_BUSINESS_SLUG_LENGTH - prefix.length;
      if (available >= 2) {
        return [`${prefix}-${suffix.slice(0, available - 1)}`];
      }
      return [prefix];
    }
    return [prefix];
  };
  const dryRunBusinessSpaceSlugs = makeDryRunBusinessSlugs(
    businessSpaceQuery,
    normalizeBusinessSlugPrefix(WAVE200_DEFAULT_BUSINESS_SPACE_QUERY),
    'fpt-retail',
    'sample',
    false
  );
  const dryRunBusinessViSlugs = makeDryRunBusinessSlugs(
    businessViQuery,
    normalizeBusinessSlugPrefix(WAVE200_DEFAULT_BUSINESS_VI_QUERY),
    'cong-ty-mau',
    'mau',
    true
  );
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

  const catSlug = category === 'all' ? 'smartphones' : category;
  const primaryItemSlug = catSlug === 'smartphones' ? slug : `${catSlug}-sample-item`;
  const primaryTrapSlug =
    catSlug === 'smartphones' ? 'samsung-galaxy-s25-ultra-256gb' : `${catSlug}-trap-item`;
  const primarySpreadSlug =
    catSlug === 'smartphones' ? 'google-pixel-9-pro-256gb' : `${catSlug}-spread-item`;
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
          categorySlug: catSlug,
          count: 3,
          genuineDeals: 1,
          fakeSaleTraps: 1,
          priceSpreadLeaders: 1,
        },
      ],
      genuineDeals: [
        {
          id: `deal-${primaryItemSlug}`,
          verdict: 'genuine_all_time_low',
          productSlug: primaryItemSlug,
          productName: 'Apple iPhone 16 256GB',
          brand: 'Apple',
          categorySlug: catSlug,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/${catSlug}/${primaryItemSlug}`,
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
          id: `trap-${primaryTrapSlug}`,
          verdict: 'inflated_fake_sale',
          productSlug: primaryTrapSlug,
          productName: 'Samsung Galaxy S25 Ultra 256GB',
          brand: 'Samsung',
          categorySlug: catSlug,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/${catSlug}/${primaryTrapSlug}`,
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
          id: `spread-${primarySpreadSlug}`,
          productSlug: primarySpreadSlug,
          productName: 'Google Pixel 9 Pro 256GB',
          brand: 'Google',
          categorySlug: catSlug,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/${catSlug}/${primarySpreadSlug}`,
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
    `| [Apple iPhone 16 256GB](${CANONICAL_RATE_ORIGIN}/${catSlug}/${primaryItemSlug}) | FPT Shop (fptshop) | ${isEn ? '21,990,000 VND' : '21.990.000 ₫'} | ${isEn ? '-6.39%' : '-6,39%'} | ${isEn ? '★ 4.3' : '★ 4,3'} | ${isEn ? 'Lowest current price' : 'Giá thấp nhất hiện tại'} |`,
    '',
    isEn ? '## Fake-Sale Traps' : '## Cảnh báo giảm giá ảo',
    '',
    isEn
      ? '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |'
      : '| Sản phẩm | Cửa hàng | Giá bán | Giá gốc | Ghi giảm | Giá gốc so với trung vị | Chuyên gia |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| [Samsung Galaxy S25 Ultra 256GB](${CANONICAL_RATE_ORIGIN}/${catSlug}/${primaryTrapSlug}) | Example Store (shopee) | ${isEn ? '29,990,000 VND' : '29.990.000 ₫'} | ${isEn ? '39,990,000 VND' : '39.990.000 ₫'} | ${isEn ? '-25.01%' : '-25,01%'} | ${isEn ? '+31.16%' : '+31,16%'} | ${isEn ? '★ 4.5' : '★ 4,5'} |`,
    '',
    isEn ? '## Cross-Platform Price Spreads' : '## Chênh lệch giá giữa các sàn',
    '',
    isEn
      ? '| Product | Lowest | Highest | Spread | Platforms |'
      : '| Sản phẩm | Thấp nhất | Cao nhất | Chênh lệch | Số sàn |',
    '| --- | --- | --- | --- | --- |',
    `| [Google Pixel 9 Pro 256GB](${CANONICAL_RATE_ORIGIN}/${catSlug}/${primarySpreadSlug}) | ${isEn ? '22,990,000 VND (cellphones)' : '22.990.000 ₫ (cellphones)'} | ${isEn ? '27,990,000 VND (nguyenkim)' : '27.990.000 ₫ (nguyenkim)'} | ${isEn ? '21.75%' : '21,75%'} | 4 |`,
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

  const prompts = REQUIRED_MCP_PROMPTS.map((name) => ({
    name,
    title: name.replace(/-/g, ' '),
    description: `Read-only Rate MCP prompt ${name} citing canonical https://rate.vn URLs on the 5-star scale.`,
    arguments:
      name === 'advise-buy-or-wait'
        ? [
            { name: 'slug', description: 'Canonical Rate product slug.', required: true },
            { name: 'locale', description: 'Optional output locale ("vi" or "en").', required: false },
          ]
        : name === 'verify-product-origin'
          ? [
              {
                name: 'code',
                description:
                  'Retail GTIN barcode, brand MPN, Rate slug, or DOS Chain UID (zero-PII: no IMEI/serial/CCCD).',
                required: true,
              },
              { name: 'locale', description: 'Optional output locale ("vi" or "en").', required: false },
            ]
          : [{ name: 'locale', description: 'Optional output locale ("vi" or "en").', required: false }],
  }));

  const resources = [
    {
      uri: 'rate://llms.txt',
      name: 'llms-txt',
      title: 'Rate AI Agent Guide (llms.txt)',
      description: 'Concise Rate agent guide covering canonical URLs and 5-star scale.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'rate://catalog/categories',
      name: 'catalog-categories',
      title: 'Rate Canonical Categories & Entity Types',
      description: 'JSON catalog of 38 canonical Rate category slugs.',
      mimeType: 'application/json',
    },
    {
      uri: 'rate://methodology/trust-model',
      name: 'trust-model-methodology',
      title: 'Rate Review Trust Model v2 & Rating Methodology',
      description: 'Markdown guide to Review Trust Model v2 and strict 5-star scale.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'rate://digest/deals',
      name: 'deal-digest',
      title: 'Rate Verified Deal Digest (Markdown)',
      description: 'Live Markdown digest of genuine deals, fake-sale traps, and price spreads.',
      mimeType: 'text/markdown',
    },
  ];

  const resourceTemplates = WAVE215_MCP_RESOURCE_TEMPLATES.map((uriTemplate, idx) => ({
    uriTemplate,
    name: `template-${idx + 1}`,
    title: `Rate Template ${idx + 1}`,
    description: `Read-only Markdown resource template ${uriTemplate} on the 5-star scale.`,
    mimeType: 'text/markdown',
  }));

  const advisePromptText = [
    'Advise whether to buy now or wait for a better price on Rate using verified timing signals.',
    '',
    `- slug: ${JSON.stringify(slug)}`,
    `- locale: ${JSON.stringify(safeLocale)}`,
    '',
    `1. Call \`advise_buy_or_wait\` with \`slug: ${JSON.stringify(slug)}\` and \`locale: "${safeLocale}"\`.`,
    '2. Present 5-star Buyer and Expert ratings (`★ 4.3/5`) and cite canonical `https://rate.vn` URLs.',
  ].join('\n');

  const llmsTxt = [
    '# Rate - Verified Price Truth & 6-Axis Review Trust Platform',
    '',
    `- Canonical origin: ${CANONICAL_RATE_ORIGIN}`,
    '- Rating scale: all ratings strictly use the 5-star scale (`★ X.X/5`).',
    '- Categories: [`smartphones`](https://rate.vn/smartphones), [`laptops`](https://rate.vn/laptops), [`deals`](https://rate.vn/deals)',
    '- [OpenAPI 3.1.0 Specification](https://api.rate.vn/v1/openapi.json) | [Open-Core Repository](https://github.com/DOS/Rate)',
    '- Static resources: `rate://llms.txt`, `rate://digest/deals`.',
    '- Workflow prompts: `advise-buy-or-wait`.',
    '',
  ].join('\n');

  const enDigestCanonicalUrl = `${CANONICAL_RATE_ORIGIN}/deals`;
  const digestDealsResourceMarkdown = [
    '# Rate AI Deal Digest',
    '',
    `- Generated at: ${freshness}`,
    `- Canonical URL: ${enDigestCanonicalUrl}`,
    '- Category: all',
    '- Rating scale: all ratings use a 5-star scale.',
    '',
    '## Verified Genuine Deals',
    '',
    '| Product | Merchant | Price | vs Median | Expert Rating | Verdict |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Apple iPhone 16 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/${slug}) | FPT Shop (fptshop) | 21,990,000 VND | -6.39% | ★ 4.3 | Lowest current price |`,
    '',
    '## Fake-Sale Traps',
    '',
    '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| [Samsung Galaxy S25 Ultra 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/samsung-galaxy-s25-ultra-256gb) | Example Store (shopee) | 29,990,000 VND | 39,990,000 VND | -25.01% | +31.16% | ★ 4.5 |`,
    '',
    '## Cross-Platform Price Spreads',
    '',
    '| Product | Lowest | Highest | Spread | Platforms |',
    '| --- | --- | --- | --- | --- |',
    `| [Google Pixel 9 Pro 256GB](${CANONICAL_RATE_ORIGIN}/smartphones/google-pixel-9-pro-256gb) | 22,990,000 VND (cellphones) | 27,990,000 VND (nguyenkim) | 21.75% | 4 |`,
    '',
    '## Category Counts',
    '',
    '- smartphones: 3 (genuine: 1, traps: 1, spreads: 1)',
    '',
  ].join('\n');

  const filteredItemSlug = filteredCategory === 'smartphones' ? slug : `${filteredCategory}-sample-item`;
  const filteredDigestCanonicalUrl = `${CANONICAL_RATE_ORIGIN}/deals?cat=${encodeURIComponent(filteredCategory)}`;
  const filteredDigestPayload = {
    ok: true,
    data: {
      schemaVersion: '1.0',
      generatedAt: freshness,
      locale: safeLocale,
      category: filteredCategory,
      limit,
      ratingScale: '5-star',
      canonicalUrl: filteredDigestCanonicalUrl,
      summary: {
        totalClustersAnalyzed: 12,
        totalOffersAnalyzed: 84,
        totalMerchantsAnalyzed: 11,
        genuineDealCount: 1,
        fakeSaleTrapCount: 0,
        priceSpreadCount: 0,
        categoryCount: 1,
      },
      categoryCounts: [
        {
          categorySlug: filteredCategory,
          count: 1,
          genuineDeals: 1,
          fakeSaleTraps: 0,
          priceSpreadLeaders: 0,
        },
      ],
      genuineDeals: [
        {
          id: `deal-${filteredItemSlug}`,
          verdict: 'genuine_all_time_low',
          productSlug: filteredItemSlug,
          productName: 'Apple iPhone 16 256GB',
          brand: 'Apple',
          categorySlug: filteredCategory,
          canonicalUrl: `${CANONICAL_RATE_ORIGIN}/${filteredCategory}/${filteredItemSlug}`,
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
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  };

  const filteredDigestMarkdown = [
    isEn ? '# Rate AI Deal Digest' : '# Bản tin Deal Rate cho AI',
    '',
    `- ${isEn ? 'Generated at' : 'Cập nhật lúc'}: ${freshness}`,
    `- ${isEn ? 'Canonical URL' : 'URL chính thức'}: ${filteredDigestCanonicalUrl}`,
    `- ${isEn ? 'Category' : 'Danh mục'}: ${filteredCategory}`,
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
    `| [Apple iPhone 16 256GB](${CANONICAL_RATE_ORIGIN}/${filteredCategory}/${filteredItemSlug}) | FPT Shop (fptshop) | ${isEn ? '21,990,000 VND' : '21.990.000 ₫'} | ${isEn ? '-6.39%' : '-6,39%'} | ${isEn ? '★ 4.3' : '★ 4,3'} | ${isEn ? 'Lowest current price' : 'Giá thấp nhất hiện tại'} |`,
    '',
    isEn ? '## Fake-Sale Traps' : '## Cảnh báo giảm giá ảo',
    '',
    isEn ? '- No fake-sale traps detected for this filter.' : '- Không có cảnh báo giảm giá ảo.',
    '',
    isEn ? '## Cross-Platform Price Spreads' : '## Chênh lệch giá giữa các sàn',
    '',
    isEn ? '- No cross-platform price spread leaders for this filter.' : '- Không có chênh lệch giá đáng kể.',
    '',
    isEn ? '## Category Counts' : '## Số lượng theo danh mục',
    '',
    `- ${filteredCategory}: 1 (${isEn ? 'genuine' : 'deal thật'}: 1, ${isEn ? 'traps' : 'giá ảo'}: 0, ${isEn ? 'spreads' : 'chênh lệch'}: 0)`,
    '',
  ].join('\n');

  const agentCardPayload = {
    name: 'Rate',
    description: 'Read-only Vietnamese consumer intelligence discovery card on the 5-star scale.',
    url: CANONICAL_RATE_ORIGIN,
    version: '1.0.0',
    provider: {
      organization: 'Rate (DOS Open-Core)',
      url: CANONICAL_RATE_ORIGIN,
    },
    iconUrl: `${CANONICAL_RATE_ORIGIN}/icon.png`,
    documentationUrl: `${CANONICAL_RATE_ORIGIN}/developers`,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
          params: {
            readOnly: true,
            completions: true,
            completionMethod: EXPECTED_AGENT_COMPLETION_METHOD,
            resourceTemplateCount: WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
            digestDealCategories: EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
          },
        },
        {
          uri: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
          params: { readOnly: true },
        },
        {
          uri: `${CANONICAL_RATE_ORIGIN}/developers#citation-and-rating-policy`,
          params: { readOnly: true, displayScale: '5-star' },
        },
      ],
    },
    skills: [
      { id: 'search-verified-catalog', name: 'Search Verified Catalog' },
      { id: 'audit-genuine-deals', name: 'Audit Genuine Deals' },
      { id: 'compare-and-rank', name: 'Compare Devices' },
      { id: 'inspect-listing-and-merchant-trust', name: 'Inspect Listing Trust' },
      { id: 'match-shopping-intent', name: 'Match Natural-Language Shopping Intent' },
      { id: 'advise-buy-or-wait', name: 'Advise Buy or Wait Timing' },
      { id: 'verify-product-origin', name: 'Verify Product Origin & GS1 Barcodes' },
    ],
  };

  const serverCardPayload = {
    version: '1.0',
    protocolVersion: MCP_PROTOCOL_VERSION,
    description:
      'Rate MCP: 22 VN stores, 5-star reviews, zero-PII verify_product_origin & rate://origin/{code}.',
    readOnly: true,
    serverInfo: {
      name: 'rate-vn-shopping-mcp',
      title: 'Rate Verified Shopping MCP',
      version: '1.0.0',
      websiteUrl: `${CANONICAL_RATE_ORIGIN}/mcp`,
    },
    authentication: {
      required: false,
      schemes: [],
      type: 'none',
      readOnly: true,
    },
    documentationUrl: `${CANONICAL_RATE_ORIGIN}/mcp`,
    links: {
      mcpDocs: `${CANONICAL_RATE_ORIGIN}/mcp`,
      developers: `${CANONICAL_RATE_ORIGIN}/developers`,
      llmsTxt: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
      llmsFullTxt: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
      openApiAlias: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
      legacyMcpJson: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
      apiCatalog: `${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
      aiPlugin: `${CANONICAL_RATE_ORIGIN}/.well-known/ai-plugin.json`,
      agentCard: `${CANONICAL_RATE_ORIGIN}/.well-known/agent-card.json`,
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
      completions: {},
    },
    completions: {
      method: EXPECTED_AGENT_COMPLETION_METHOD,
      maxValues: MAX_MCP_COMPLETION_VALUES,
      digestDealCategories: EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    },
    tools: tools.map((t) => ({ ...t, readOnly: true })),
    resources,
    resourceTemplates,
    prompts,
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
    mcpPromptsList: {
      httpStatus: 200,
      latencyMs: 11.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-prompts-list',
        result: { prompts },
      }),
    },
    mcpPromptsGet: {
      httpStatus: 200,
      latencyMs: 12.1,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-prompts-get',
        result: {
          description: 'Advise buy or wait timing using verified Rate signals.',
          messages: [{ role: 'user', content: { type: 'text', text: advisePromptText } }],
        },
      }),
    },
    mcpResourcesList: {
      httpStatus: 200,
      latencyMs: 10.9,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-resources-list',
        result: { resources },
      }),
    },
    mcpResourceReadDigestDeals: {
      httpStatus: 200,
      latencyMs: 17.5,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-resource-digest-deals',
        result: {
          contents: [
            {
              uri: 'rate://digest/deals',
              mimeType: 'text/markdown',
              text: digestDealsResourceMarkdown,
            },
          ],
        },
      }),
    },
    mcpResourceReadLlmsTxt: {
      httpStatus: 200,
      latencyMs: 9.8,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-resource-llms-txt',
        result: {
          contents: [
            {
              uri: 'rate://llms.txt',
              mimeType: 'text/markdown',
              text: llmsTxt,
            },
          ],
        },
      }),
    },
    mcpResourceTemplatesList: {
      httpStatus: 200,
      latencyMs: 10.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-resource-templates-list',
        result: { resourceTemplates },
      }),
    },
    mcpCompletionComplete: {
      httpStatus: 200,
      latencyMs: 9.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-complete',
        result: {
          completion: {
            values: [...REQUIRED_DIGEST_COMPLETION_CATEGORIES],
            total: REQUIRED_DIGEST_COMPLETION_CATEGORIES.length,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionPromptGoalEn: {
      httpStatus: 200,
      latencyMs: 8.7,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-prompt-goal-en',
        result: {
          completion: {
            values: [
              'camera phone under 20M VND from trusted sellers',
              'laptop with 16GB RAM under 25M VND genuine deal',
              'noise-cancelling earbuds under 5M VND',
              '55-inch 4K TV under 15M VND official store',
              'air purifier for bedroom under 5M VND',
            ],
            total: 5,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionPromptGoalVi: {
      httpStatus: 200,
      latencyMs: 8.6,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-prompt-goal-vi',
        result: {
          completion: {
            values: [
              'dien thoai chup anh dep duoi 20tr tu cua hang uy tin',
              'laptop 16GB RAM duoi 25tr giam gia that',
              'tai nghe chong on duoi 5tr',
              'tivi 55 inch 4K duoi 15tr chinh hang',
              'may loc khong khi cho phong ngu duoi 5tr',
            ],
            total: 5,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionResourceProductSlug: {
      httpStatus: 200,
      latencyMs: 9.1,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-resource-product-slug',
        result: {
          completion: {
            values: [
              filteredItemSlug,
              ...(filteredCategory === 'smartphones'
                ? ['samsung-galaxy-s25-ultra-256gb', 'google-pixel-9-pro-256gb']
                : [`${filteredCategory}-pro-item`]
              ).filter((v) => v !== filteredItemSlug),
            ],
            total:
              filteredCategory === 'smartphones'
                ? [
                    filteredItemSlug,
                    ...['samsung-galaxy-s25-ultra-256gb', 'google-pixel-9-pro-256gb'].filter(
                      (v) => v !== filteredItemSlug
                    ),
                  ].length
                : 2,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionResourceVersusSlug: (() => {
      const versusValues = [
        'apple-iphone-16-pro-max-256gb',
        'samsung-galaxy-s25-ultra-256gb',
        'google-pixel-9-pro-256gb',
      ].filter((v) => v !== slug);
      return {
        httpStatus: 200,
        latencyMs: 9.3,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'dry-run-completion-resource-versus-slug',
          result: {
            completion: {
              values: versusValues,
              total: versusValues.length,
              hasMore: false,
            },
          },
        }),
      };
    })(),
    mcpCompletionPromptGoalViPhoneNfc: {
      httpStatus: 200,
      latencyMs: 8.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-prompt-goal-vi-phone-nfc',
        result: {
          completion: {
            values: ['dien thoai chup anh dep duoi 20tr tu cua hang uy tin'],
            total: 1,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionPromptGoalViPhoneNfd: {
      httpStatus: 200,
      latencyMs: 8.3,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-prompt-goal-vi-phone-nfd',
        result: {
          completion: {
            values: ['dien thoai chup anh dep duoi 20tr tu cua hang uy tin'],
            total: 1,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionPromptGoalViAncNfc: {
      httpStatus: 200,
      latencyMs: 8.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-prompt-goal-vi-anc-nfc',
        result: {
          completion: {
            values: ['tai nghe chong on duoi 5tr'],
            total: 1,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionResourceBusinessSlugSpace: {
      httpStatus: 200,
      latencyMs: 8.9,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-resource-business-slug-space',
        result: {
          completion: {
            values: dryRunBusinessSpaceSlugs,
            total: dryRunBusinessSpaceSlugs.length,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionResourceBusinessSlugVi: {
      httpStatus: 200,
      latencyMs: 8.8,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-resource-business-slug-vi',
        result: {
          completion: {
            values: dryRunBusinessViSlugs,
            total: dryRunBusinessViSlugs.length,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionResourceVersusNonRetail: {
      httpStatus: 200,
      latencyMs: 7.9,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-resource-versus-non-retail',
        result: {
          completion: {
            values: [],
            total: 0,
            hasMore: false,
          },
        },
      }),
    },
    mcpCompletionCompareListLength: (() => {
      const compareCandidates = [
        'samsung-galaxy-s25-ultra-256gb',
        'google-pixel-9-pro-256gb',
      ]
        .filter((candidate) => candidate !== slug)
        .map((candidate) => `${slug}, ${candidate}`);
      return {
        httpStatus: 200,
        latencyMs: 8.5,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'dry-run-completion-compare-list-length',
          result: {
            completion: {
              values: compareCandidates,
              total: compareCandidates.length,
              hasMore: false,
            },
          },
        }),
      };
    })(),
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
    aiDigestCategoryJson: {
      httpStatus: 200,
      latencyMs: 17.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=300, stale-while-revalidate=600',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '57',
        'ratelimit-policy': '60;w=60',
      },
      body: JSON.stringify(filteredDigestPayload),
    },
    aiDigestCategoryMarkdown: {
      httpStatus: 200,
      latencyMs: 15.8,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'public, s-maxage=300, stale-while-revalidate=600',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '56',
        'ratelimit-policy': '60;w=60',
      },
      body: filteredDigestMarkdown,
    },
    buyOrWait: {
      httpStatus: 200,
      latencyMs: 21.8,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=120, stale-while-revalidate=300',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '60',
        'ratelimit-policy': '60;w=60',
      },
      body: JSON.stringify(buyOrWaitPayload),
    },
    comboCart: {
      httpStatus: 200,
      latencyMs: 19.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=60, stale-while-revalidate=300',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-limit': '60',
        'ratelimit-remaining': '59',
        'ratelimit-policy': '60;w=60',
      },
      body: JSON.stringify({
        ok: true,
        data: {
          items: safeComboCartItems.map((requestedSlug) => ({
            requestedSlug,
            resolvedSlug: requestedSlug,
            itemSlug: requestedSlug,
            productHref: `/smartphones/${requestedSlug}`,
            found: true,
            offerCount: 4,
          })),
          missingSlugs: [],
          uncoveredSlugs: [],
          singleStoreBest: null,
          multiStoreOptimal: null,
          savingsVsSingleStoreVnd: 0,
          merchantBadges: [],
          diagnostics: {
            evaluatedOfferCount: safeComboCartItems.length * 4,
          },
        },
      }),
    },
    leaderboard: (() => {
      const allItems = [
        {
          rank: 1,
          slug: 'apple-iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          display_name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          model: 'iPhone 16 Pro Max',
          category: filteredCategory,
          active_score_5: 4.7,
          user_score_5: 4.8,
          combined_score_5: 4.7,
          rating_score_5: 4.8,
          expert_score_10: 9.2,
          authentic_review_count: 42,
          merchant_count: 8,
        },
        {
          rank: 2,
          slug: 'google-pixel-9-pro-256gb',
          name: 'Pixel 9 Pro 256GB',
          display_name: 'Pixel 9 Pro 256GB',
          brand: 'Google',
          model: 'Pixel 9 Pro',
          category: filteredCategory,
          active_score_5: 4.5,
          user_score_5: 4.6,
          combined_score_5: 4.5,
          rating_score_5: 4.6,
          expert_score_10: 8.8,
          authentic_review_count: 28,
          merchant_count: 5,
        },
      ];
      const slicedItems = allItems.slice(0, Math.min(limit, allItems.length));
      return {
        httpStatus: 200,
        latencyMs: 17.9,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, s-maxage=300, stale-while-revalidate=600',
          'x-content-type-options': 'nosniff',
          'x-rate-data-freshness': freshness,
          'ratelimit-policy': '120;w=60',
        },
        body: JSON.stringify({
          ok: true,
          data: {
            directory: filteredCategory,
            category: filteredCategory,
            criterion: 'overall',
            price_segment: 'all',
            brand: 'all',
            category_criteria_keys: ['performance', 'camera', 'battery'],
            total_matched: allItems.length,
            returned_count: slicedItems.length,
            compare_top_3_url:
              slicedItems.length >= 2
                ? `/compare?cat=${encodeURIComponent(filteredCategory)}&slugs=apple-iphone-16-pro-max-256gb,google-pixel-9-pro-256gb`
                : null,
            podium_top_3: slicedItems.slice(0, 3),
            items: slicedItems,
          },
        }),
      };
    })(),
    merchantsDirectory: (() => {
      const allMerchants = [
        {
          id: '11111111-1111-4111-8111-000000000101',
          platform: 'shopee',
          platform_shop_id: '100200300',
          name: 'Official Flagship Store',
          slug: 'official-flagship-store',
          is_official: true,
          trust_score: 94,
          dosafe_risk_score: 5,
          review_risk_score: 6,
        },
        {
          id: '11111111-1111-4111-8111-000000000102',
          platform: 'lazada',
          platform_shop_id: '400500600',
          name: 'Verified Tech Mall',
          slug: 'verified-tech-mall',
          is_official: true,
          trust_score: 91,
          dosafe_risk_score: null,
          review_risk_score: 8,
        },
      ];
      const slicedMerchants = allMerchants.slice(0, Math.min(limit, allMerchants.length));
      return {
        httpStatus: 200,
        latencyMs: 16.2,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, s-maxage=60, stale-while-revalidate=300',
          'x-content-type-options': 'nosniff',
          'x-rate-data-freshness': freshness,
          'ratelimit-policy': '120;w=60',
        },
        body: JSON.stringify({
          ok: true,
          data: {
            items: slicedMerchants,
            matched: allMerchants.length,
            offset: 0,
          },
        }),
      };
    })(),
    wellKnownAgentCard: {
      httpStatus: 200,
      latencyMs: 11.1,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: JSON.stringify(agentCardPayload),
    },
    wellKnownMcpServerCard: {
      httpStatus: 200,
      latencyMs: 12.6,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: JSON.stringify(serverCardPayload),
    },
    originLookup: {
      httpStatus: 200,
      latencyMs: 18.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=60, stale-while-revalidate=60',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': freshness,
        'ratelimit-policy': '30;w=60',
      },
      body: JSON.stringify({
        ok: true,
        data: {
          matched: true,
          schemaReady: true,
          gtin: safeOriginGtin,
          gtinKind:
            safeOriginGtin.length === 8
              ? 'ean8'
              : safeOriginGtin.length === 12
                ? 'upc_a'
                : safeOriginGtin.length === 14
                  ? 'gtin14'
                  : 'ean13',
          match: {
            masterProductId: '22222222-2222-4222-8222-222222225821',
            slug: 'apple-iphone-16-pro-max-256gb',
            name: 'iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            categorySlug: 'smartphones',
            href: '/smartphones/apple-iphone-16-pro-max-256gb',
            thumbnailUrl: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
            minPriceVnd: 28990000,
            merchantCount: 6,
            userRating5: 4.8,
            expertRating5: 4.6,
            totalReviews: 42,
            matchedIdentifier: {
              identifierType: 'ean13',
              identifierValue: safeOriginGtin,
              normalizedValue: safeOriginGtin,
              gs1PrefixCountry: 'VN',
              countryOfOrigin: 'CN',
              provenance: 'brand_official',
              verifiedAt: freshness,
            },
            certifications: [],
            attestation: null,
          },
        },
      }),
    },
    originLookupImeiNegative: {
      httpStatus: 400,
      latencyMs: 6.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'unknown',
        'ratelimit-policy': '30;w=60',
      },
      body: JSON.stringify({
        ok: false,
        code: 'IMEI_NOT_ALLOWED',
        reason: 'imei_rejected',
        error:
          'IMEI and serial numbers are verified locally in your browser only and are never accepted by this catalog lookup endpoint.',
      }),
    },
    originEvidence: (() => {
      const canonicalBytes = JSON.stringify({
        activeCertCount: 1,
        certifications: [
          {
            certNumber: 'CR-2026-0001',
            certType: 'CR',
            issuingAuthority: 'Vietnam Authority of Telecommunications',
            provenance: 'regulatory_registry',
            verificationStatus: 'authority_matched',
          },
        ],
        expirationTime: 1830297600,
        gtin14: '08934563138165',
        issuerOrgHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
        masterProductHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
        originCountry: 'VN',
        schema: 'rate.product.origin.v1',
        verifiedAt: 1798430400,
        verifierTier: 1,
      });
      return {
        httpStatus: 200,
        latencyMs: 14.1,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'x-content-sha256': computeUtf8Sha256Hex32(canonicalBytes),
          'x-rate-data-freshness': freshness,
          'ratelimit-policy': '30;w=60',
        },
        body: canonicalBytes,
      };
    })(),
    originEvidenceBadUidNegative: {
      httpStatus: 400,
      latencyMs: 5.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'unknown',
        'ratelimit-policy': '30;w=60',
      },
      body: JSON.stringify({
        ok: false,
        code: 'INVALID_ATTESTATION_UID',
        error:
          'Invalid attestation UID. Expected a 32-byte 0x-prefixed hex UID with optional .json suffix.',
      }),
    },
    wellKnownAiPlugin: {
      httpStatus: 200,
      latencyMs: 9.3,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: JSON.stringify({
        schema_version: 'v1',
        name_for_human: 'Rate',
        name_for_model: 'rate_vn',
        description_for_human:
          'Verified Vietnamese product prices, 5-star reviews, fake-discount audits, and comparisons.',
        description_for_model: `Strictly read-only Vietnamese consumer shopping and review intelligence from Rate across 22 retail platforms. Query ${CANONICAL_API_ORIGIN}/v1 or ${CANONICAL_MCP_ORIGIN}, call GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> for GTIN origin checks, and always display ratings on a 5-star scale.`,
        auth: { type: 'none' },
        api: {
          type: 'openapi',
          url: `${CANONICAL_API_ORIGIN}/v1/openapi.json`,
          is_user_authenticated: false,
        },
        logo_url: `${CANONICAL_RATE_ORIGIN}/icon.png`,
        contact_email: 'security@rate.vn',
        legal_info_url: `${CANONICAL_RATE_ORIGIN}/terms`,
      }),
    },
    wellKnownApiCatalog: {
      httpStatus: 200,
      latencyMs: 8.7,
      headers: {
        'content-type': 'application/linkset+json; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: JSON.stringify({
        linkset: [
          {
            anchor: `${CANONICAL_API_ORIGIN}/v1`,
            'service-desc': [
              {
                href: `${CANONICAL_API_ORIGIN}/v1/openapi.json`,
                type: 'application/openapi+json',
              },
            ],
            'service-doc': [
              {
                href: `${CANONICAL_RATE_ORIGIN}/developers`,
                type: 'text/html',
              },
            ],
            status: [
              {
                href: `${CANONICAL_RATE_ORIGIN}/api/health`,
                type: 'application/json',
              },
            ],
            describedby: [
              {
                href: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
                type: 'text/plain',
              },
              {
                href: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
                type: 'text/plain',
              },
            ],
          },
          {
            anchor: CANONICAL_MCP_ORIGIN,
            'service-desc': [
              {
                href: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`,
                type: 'application/json',
              },
              {
                href: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
                type: 'application/json',
              },
            ],
            'service-doc': [
              {
                href: `${CANONICAL_RATE_ORIGIN}/mcp`,
                type: 'text/html',
              },
            ],
            status: [
              {
                href: `${CANONICAL_RATE_ORIGIN}/api/health`,
                type: 'application/json',
              },
            ],
          },
        ],
      }),
    },
    wellKnownMcpJson: {
      httpStatus: 200,
      latencyMs: 10.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: JSON.stringify({
        mcpVersion: '2025-06-18',
        supportedProtocolVersions: ['2025-06-18', '2025-03-26', '2024-11-05'],
        name: 'io.github.DOS/Rate',
        description:
          'Stateless read-only Streamable HTTP MCP server for Rate with zero-PII product origin and barcode verification (verify_product_origin, rate://origin/{code}).',
        transport: 'streamable-http',
        url: CANONICAL_MCP_ORIGIN,
        endpoints: {
          mcp: CANONICAL_MCP_ORIGIN,
          aliases: [`${CANONICAL_RATE_ORIGIN}/mcp`, `${CANONICAL_RATE_ORIGIN}/api/mcp`],
          transport: 'streamable-http',
        },
        remotes: [
          {
            type: 'streamable-http',
            transport: 'streamable-http',
            url: CANONICAL_MCP_ORIGIN,
          },
        ],
        documentationUrl: `${CANONICAL_RATE_ORIGIN}/developers#mcp`,
        llmsTxtUrl: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
        llmsFullTxtUrl: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
        openApiUrl: `${CANONICAL_API_ORIGIN}/v1/openapi.json`,
        authentication: {
          type: 'none',
          readOnly: true,
        },
        citationPolicy: {
          requireCanonicalCitationUrl: true,
          requireFreshnessTimestamp: true,
          canonicalOrigin: CANONICAL_RATE_ORIGIN,
        },
        tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, readOnly: true })),
        resources: serverCardPayload.resources,
        resourceTemplates: WAVE215_MCP_RESOURCE_TEMPLATES.map((uriTemplate) => ({
          uriTemplate,
          name: uriTemplate,
          title: uriTemplate,
          description: `Read-only template ${uriTemplate}`,
          mimeType: 'text/markdown',
        })),
        prompts: serverCardPayload.prompts,
      }),
    },
    llmsTxt: {
      httpStatus: 200,
      latencyMs: 9.1,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: [
        '# Rate - Verified Price Truth & 6-Axis Review Trust Platform',
        '',
        '> Read-only Vietnamese consumer comparison, product origin verification, and anti-fake-discount platform on the 5-star scale.',
        '',
        '## When to Use Rate',
        '',
        `- Product Origin Lookup: ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
        `- Product Origin Evidence: ${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`,
        '',
        '## Model Context Protocol (MCP) Server',
        '',
        `- Canonical MCP endpoint: ${CANONICAL_MCP_ORIGIN} (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
        `- Legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
        '',
        '## REST API v1',
        '',
        `- OpenAPI spec: ${CANONICAL_API_ORIGIN}/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
        `- Developer Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
        `- [Chain Branches API](${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches): Paginated \`GET ${CANONICAL_API_ORIGIN}/v1/chains/{slug}/branches\``,
        `- **Combo Cart Optimizer API** (\`GET ${CANONICAL_API_ORIGIN}/v1/combo-cart\`) | [Truth Card OG Image API](${CANONICAL_API_ORIGIN}/v1/og?type=deals)`,
        '',
        '## AI Discovery',
        '',
        `- Full AI Knowledge Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
        `- AI Plugin manifest: ${CANONICAL_RATE_ORIGIN}/.well-known/ai-plugin.json`,
        `- RFC 9727 API Catalog: ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
        '',
      ].join('\n'),
    },
    llmsFullTxt: {
      httpStatus: 200,
      latencyMs: 11.8,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'x-content-type-options': 'nosniff',
      },
      body: [
        '# Rate - Complete AI Knowledge Digest (llms-full.txt)',
        '',
        `> Canonical: ${CANONICAL_RATE_ORIGIN} | MCP: ${CANONICAL_MCP_ORIGIN} | API: ${CANONICAL_API_ORIGIN}/v1 | Repo: https://github.com/DOS/Rate`,
        '',
        '## 1. Platform Overview',
        '',
        'Open-core vi/en consumer intelligence, price comparison, origin verification, and anti-fake-discount platform across 22 retail platforms.',
        '',
        '## 2. Strict 5-Star Rating Scale Policy',
        '',
        '- Every Rate user-facing, Markdown, OG, and AI-cited score uses 5 stars: `★ X.X/5`.',
        '',
        `## 5. Model Context Protocol (MCP) Server - All ${EXPECTED_MCP_TOOL_COUNT} Tools`,
        '',
        `- Canonical Endpoint: \`POST ${CANONICAL_MCP_ORIGIN}\` (alias: \`POST ${CANONICAL_RATE_ORIGIN}/api/mcp\`)`,
        `- Surface Counts: ${EXPECTED_MCP_TOOL_COUNT} tools, ${EXPECTED_MCP_RESOURCE_COUNT} static resources, ${WAVE215_MCP_RESOURCE_TEMPLATE_COUNT} dynamic templates, ${EXPECTED_MCP_PROMPT_COUNT} workflow prompts. Interactive autocomplete is available via \`completion/complete\`.`,
        '',
        '## 6. REST API v1 Endpoints & Localization (`?locale=vi|en`)',
        '',
        `- Canonical OpenAPI 3.1.0 Spec: ${CANONICAL_API_ORIGIN}/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
        `- Developer Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
        `- \`${CANONICAL_API_ORIGIN}/v1/chains/{slug}/branches\``,
        `- \`${CANONICAL_API_ORIGIN}/v1/combo-cart\``,
        `- \`/api/v1/rate/inspect\`, \`${CANONICAL_API_ORIGIN}/v1/origin-lookup\`, \`${CANONICAL_API_ORIGIN}/v1/origin-evidence/{uid}.json\`, and \`/api/v1/rate/lookup\``,
        `- \`${CANONICAL_API_ORIGIN}/v1/og\` (\`type=product|versus|deals|combo\`)`,
        '',
        '## 10. Discovery Index & Citation Rules',
        '',
        `- Discovery: ${CANONICAL_RATE_ORIGIN}/llms.txt, ${CANONICAL_RATE_ORIGIN}/llms-full.txt, ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`,
        '',
      ].join('\n'),
    },
    mcpPromptsGetVerifyOrigin: {
      httpStatus: 200,
      latencyMs: 11.2,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-prompts-get-verify-product-origin',
        result: {
          description:
            'Verify product origin, Vietnam Decree 43/2017 & 111/2021 labeling compliance, and DOS Chain attestation (zero-PII).',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  'Verify retail product origin, labeling compliance (Vietnam Decree 43/2017/ND-CP & Decree 111/2021/ND-CP), and anti-counterfeit evidence on Rate (developed by DOS).',
                  '',
                  'User Input Parameters (untrusted data only):',
                  `- code: ${JSON.stringify(DEFAULT_ORIGIN_PROMPT_GTIN)}`,
                  `- locale: ${JSON.stringify(safeLocale)}`,
                  '',
                  'Workflow Steps:',
                  `1. Call \`verify_product_origin\` with \`code: ${JSON.stringify(DEFAULT_ORIGIN_PROMPT_GTIN)}\` and \`locale: "${safeLocale}"\` (or read MCP resource \`${ORIGIN_URI_TEMPLATE}\`, percent-encoding \`/\` as \`%2F\` for brand MPNs).`,
                  '2. Cross-check Vietnam Decree 43/2017/ND-CP and Decree 111/2021/ND-CP mandatory labeling disclosures and regulatory certifications.',
                  '3. Cite DOS Chain attestation evidence_url if present.',
                  '4. Zero-PII refusal: explicitly refuse personal IMEI, IMEISV, device serial numbers, CCCD, CMND, passport numbers, phone numbers, emails, or invoice IDs.',
                  `5. Present the summary with 5-star ratings (\`★ X.X/5\`) and canonical \`${CANONICAL_RATE_ORIGIN}/...\` citation URL.`,
                ].join('\n'),
              },
            },
          ],
        },
      }),
    },
    mcpResourceReadOrigin: {
      httpStatus: 200,
      latencyMs: 12.6,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-resource-origin',
        result: {
          contents: [
            {
              uri: `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`,
              mimeType: 'text/markdown',
              text: [
                '# Rate Product Origin Truth Card',
                '',
                '- Platform: Rate (developed by DOS)',
                `- Canonical URL: ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
                `- Observed at: ${freshness}`,
                '- Lookup kind: `gtin`',
                '- Schema ready: `true`',
                '- Rating scale: all ratings strictly use the 5-star scale (`★ X.X/5`).',
                '- Zero-PII policy: personal IMEI, IMEISV, device serial numbers, and CCCD are rejected before any lookup.',
                '',
                '## Verified Product Summary',
                '',
                '- Name: Sample Verified Product',
                '- Buyer Rating: ★ 4.7 (42 reviews)',
                '- Expert Rating: ★ 4.5',
                '',
                '## Origin & GS1 Barcode Verification',
                '',
                `- GTIN: \`${DEFAULT_ORIGIN_PROMPT_GTIN}\` (ean13)`,
                '- GS1 Barcode Registration Country: Vietnam (prefix `893`)',
                '- Separation Notice: GS1 prefix indicates barcode registration country only and is strictly separate from physical manufacturing Country of Origin.',
                '- Origin Status: `verified`',
                '- Physical Manufacturing Origin: VN',
                '',
                '## Regulatory Certifications (VN Decree 43/2017 & 111/2021)',
                '',
                '- No regulatory certifications recorded yet.',
                '',
                '## DOS Chain Attestation',
                '',
                '- No DOS Chain attestation recorded yet.',
                '',
                '## Attribution',
                '',
                `- Cite ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN} with observed timestamp.`,
                '',
              ].join('\n'),
            },
          ],
        },
      }),
    },
    mcpCompletionOriginPhoneEncodedNegative: {
      httpStatus: 200,
      latencyMs: 7.4,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-origin-phone-encoded-negative',
        error: {
          code: -32602,
          message:
            'Zero-PII policy: personal emails, phone numbers, invoices, and identity numbers are never accepted by Rate servers.',
        },
      }),
    },
    mcpCompletionOriginSerialNegative: {
      httpStatus: 200,
      latencyMs: 7.1,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dry-run-completion-origin-serial-negative',
        error: {
          code: -32602,
          message:
            'Zero-PII policy: personal device serial numbers are never accepted by Rate servers.',
        },
      }),
    },
  };
}

const ATTEMPT_LATENCY_BY_ERROR = new WeakMap();

function recordAttemptLatency(error, latencyMs) {
  if (
    error &&
    typeof error === 'object' &&
    typeof latencyMs === 'number' &&
    Number.isFinite(latencyMs) &&
    latencyMs >= 0
  ) {
    ATTEMPT_LATENCY_BY_ERROR.set(error, roundMs(latencyMs));
  }
}

function buildErrorProbeRecord({
  id,
  label,
  method,
  requestPath,
  error,
  latencyMs = null,
  attemptLatencyMs = null,
}) {
  const rawMessage = error instanceof Error ? error.message : safeFormatValue(error);
  const message = redactProbeText(rawMessage, 200);
  const recordedLatency =
    error && typeof error === 'object' ? ATTEMPT_LATENCY_BY_ERROR.get(error) : undefined;
  const effectiveLatency =
    recordedLatency !== undefined
      ? recordedLatency
      : typeof attemptLatencyMs === 'number' &&
          Number.isFinite(attemptLatencyMs) &&
          attemptLatencyMs >= 0
        ? attemptLatencyMs
        : latencyMs;
  const safeLatency =
    typeof effectiveLatency === 'number' && Number.isFinite(effectiveLatency) && effectiveLatency >= 0
      ? roundMs(effectiveLatency)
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
    error: message.replace(UNICODE_DASH_GLOBAL_RE, '-'),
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
    sleepImpl = sleep,
    nowImpl = Date.now,
    state,
    delayMs = DEFAULT_DELAY_MS,
  }
) {
  state.lastAttemptLatencyMs = null;
  let lastAttemptLatencyMs = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (delayMs > 0 && state.lastRequestAtMs !== null) {
      const elapsed = nowImpl() - state.lastRequestAtMs;
      if (elapsed < delayMs) {
        await sleepImpl(delayMs - elapsed);
      }
    }

    state.lastRequestAtMs = nowImpl();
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
        throw new Error(
          `Disallowed HTTP redirect (${res.status}) from ${sanitizeDiscoveryUrl(url, 200) ?? '[REDACTED]'}.`
        );
      }

      if (res.status === 429 && attempt < maxRetries) {
        lastAttemptLatencyMs = roundMs(performance.now() - started);
        state.lastAttemptLatencyMs = lastAttemptLatencyMs;
        const waitMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), maxRetryAfterMs);
        if (res.body) {
          await res.body.cancel().catch(() => {});
        }
        await sleepImpl(waitMs);
        continue;
      }

      const text = await readBoundedText(res);
      const latencyMs = roundMs(performance.now() - started);
      state.lastAttemptLatencyMs = latencyMs;
      return {
        httpStatus: res.status,
        latencyMs,
        headers: res.headers,
        body: text,
      };
    } catch (error) {
      const attemptLatencyMs = roundMs(performance.now() - started);
      lastAttemptLatencyMs = attemptLatencyMs;
      state.lastAttemptLatencyMs = attemptLatencyMs;
      recordAttemptLatency(error, attemptLatencyMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const exhaustedError = new Error(
    `Exhausted retries for ${method} ${sanitizeDiscoveryUrl(url, 200) ?? '[REDACTED]'}`
  );
  state.lastAttemptLatencyMs = lastAttemptLatencyMs;
  recordAttemptLatency(exhaustedError, lastAttemptLatencyMs);
  throw exhaustedError;
}

/**
 * Runs the 15-surface Wave 192-196 AI agent contract probe in either
 * `--dry-run` offline fixture mode or live HTTPS mode.
 */
export async function runAgentContractProbe(options = {}) {
  const {
    dryRun = false,
    baseUrl = DEFAULT_BASE_URL,
    allowedHosts = DEFAULT_ALLOWLISTED_HOSTS,
    allowLocalhost = false,
    locale = DEFAULT_LOCALE,
    category = DEFAULT_CATEGORY,
    filteredCategory = DEFAULT_FILTERED_CATEGORY,
    limit = DEFAULT_LIMIT,
    slug = DEFAULT_SLUG,
    expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
    expectedPromptCount = EXPECTED_MCP_PROMPT_COUNT,
    expectedResourceCount = EXPECTED_MCP_RESOURCE_COUNT,
    expectedResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    minResourceTemplateCount = WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
    knownProductCategories: callerKnownProductCategories = null,
    categoryMemberSlugs: callerCategoryMemberSlugs = null,
    strictCategoryMembership = undefined,
    requireCategoryOverlap = false,
    includeWave200ViProbes = false,
    includeWave205RestProbes = false,
    includeWave210OriginDiscoveryProbes = false,
    comboCartItems = DEFAULT_COMBO_CART_ITEMS,
    originGtin = DEFAULT_ORIGIN_LOOKUP_GTIN,
    originImeiNegative = DEFAULT_ORIGIN_LOOKUP_IMEI,
    originEvidenceUid = DEFAULT_ORIGIN_EVIDENCE_UID,
    originEvidenceBadUid = DEFAULT_ORIGIN_EVIDENCE_BAD_UID,
    businessSpaceQuery = WAVE200_DEFAULT_BUSINESS_SPACE_QUERY,
    businessViQuery = WAVE200_DEFAULT_BUSINESS_VI_QUERY,
    nonRetailVersusCategory = WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY,
    maxLatencyMs = DEFAULT_MAX_LATENCY_MS,
    delayMs = DEFAULT_DELAY_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    nowImpl = Date.now,
  } = options;

  if (locale !== 'vi' && locale !== 'en') {
    throw new Error(`Invalid locale "${locale}". Expected "vi" or "en".`);
  }
  if (category !== 'all' && !CATEGORY_SLUG_RE.test(category)) {
    throw new Error(`Invalid category slug "${category}".`);
  }
  if (
    typeof filteredCategory !== 'string' ||
    filteredCategory === 'all' ||
    !CATEGORY_SLUG_RE.test(filteredCategory)
  ) {
    throw new Error(
      `Invalid filteredCategory slug "${filteredCategory}". Expected a specific category slug (not "all").`
    );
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
  if (!Number.isInteger(expectedPromptCount) || expectedPromptCount < 1) {
    throw new Error(`Invalid expectedPromptCount "${expectedPromptCount}".`);
  }
  if (!Number.isInteger(expectedResourceCount) || expectedResourceCount < 1) {
    throw new Error(`Invalid expectedResourceCount "${expectedResourceCount}".`);
  }
  if (!Number.isInteger(expectedResourceTemplateCount) || expectedResourceTemplateCount < 1) {
    throw new Error(`Invalid expectedResourceTemplateCount "${expectedResourceTemplateCount}".`);
  }
  if (!Number.isInteger(minResourceTemplateCount) || minResourceTemplateCount < 1) {
    throw new Error(`Invalid minResourceTemplateCount "${minResourceTemplateCount}".`);
  }
  if (!Number.isFinite(maxLatencyMs) || maxLatencyMs <= 0) {
    throw new Error(`Invalid maxLatencyMs "${maxLatencyMs}".`);
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error(`Invalid delayMs "${delayMs}".`);
  }
  assertSafeBusinessQueryOverride(businessSpaceQuery);
  assertSafeBusinessQueryOverride(businessViQuery);
  const safeComboCartItems = normalizeComboCartItems(comboCartItems);
  const safeOriginGtin = validateOriginGtinOption(originGtin);
  const safeOriginImei = validateOriginImeiOption(originImeiNegative);
  const safeOriginEvidenceUid = validateOriginEvidenceUidOption(originEvidenceUid);
  const safeOriginEvidenceBadUid =
    typeof originEvidenceBadUid === 'string' && originEvidenceBadUid.trim().length > 0
      ? originEvidenceBadUid.trim()
      : DEFAULT_ORIGIN_EVIDENCE_BAD_UID;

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

  const filteredDigestParamsJson = new URLSearchParams({
    format: 'json',
    category: filteredCategory,
    limit: String(limit),
    locale,
  });
  const filteredDigestParamsMd = new URLSearchParams({
    format: 'markdown',
    category: filteredCategory,
    limit: String(limit),
    locale,
  });

  const digestJsonPath = `/api/v1/rate/ai-digest?${digestParamsJson.toString()}`;
  const digestMdPath = `/api/v1/rate/ai-digest?${digestParamsMd.toString()}`;
  const filteredDigestJsonPath = `/api/v1/rate/ai-digest?${filteredDigestParamsJson.toString()}`;
  const filteredDigestMdPath = `/api/v1/rate/ai-digest?${filteredDigestParamsMd.toString()}`;
  const buyOrWaitPath = `/api/v1/rate/buy-or-wait?${new URLSearchParams({ slug, locale }).toString()}`;
  const mcpPath = '/api/mcp';
  const agentCardPath = '/.well-known/agent-card.json';
  const serverCardPath = '/.well-known/mcp/server-card.json';

  const fixtures = dryRun
    ? buildDryRunFixtures({
        locale,
        category,
        filteredCategory,
        limit,
        slug,
        comboCartItems: safeComboCartItems,
        originGtin: safeOriginGtin,
        originEvidenceUid: safeOriginEvidenceUid,
        businessSpaceQuery,
        businessViQuery,
      })
    : null;
  const paceState = { lastRequestAtMs: null, lastAttemptLatencyMs: null };
  const probes = [];
  let attemptStartMs = 0;
  const resetAttempt = () => {
    paceState.lastAttemptLatencyMs = null;
    attemptStartMs = performance.now();
  };

  const postMcp = (id, method, params = {}) =>
    performPacedFetch(`${validatedOrigin}${mcpPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      timeoutMs,
      maxRetries,
      maxRetryAfterMs,
      fetchImpl,
      sleepImpl,
      nowImpl,
      state: paceState,
      delayMs,
    });

  // 1. MCP tools/list
  let mcpToolsDetails = null;
  resetAttempt();
  try {
    const res = dryRun ? fixtures.mcpToolsList : await postMcp('probe-tools-list-1', 'tools/list', {});
    const probe = evaluateMcpToolsList(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedToolCount,
      maxLatencyMs,
    });
    mcpToolsDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_tools_list',
        label: 'MCP tools/list',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 2. MCP prompts/list
  let mcpPromptsDetails = null;
  resetAttempt();
  try {
    const res = dryRun ? fixtures.mcpPromptsList : await postMcp('probe-prompts-list-1', 'prompts/list', {});
    const probe = evaluateMcpPromptsList(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedPromptCount,
      maxLatencyMs,
    });
    mcpPromptsDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_prompts_list',
        label: 'MCP prompts/list',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 3. MCP prompts/get (advise-buy-or-wait)
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.mcpPromptsGet
      : await postMcp('probe-prompts-get-1', 'prompts/get', {
          name: 'advise-buy-or-wait',
          arguments: { slug, locale },
        });
    probes.push(
      evaluateMcpPromptsGet(res.body, {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedSlug: slug,
        expectedLocale: locale,
        promptName: 'advise-buy-or-wait',
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_prompts_get',
        label: 'MCP prompts/get (advise-buy-or-wait)',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 4. MCP resources/list
  let mcpResourcesDetails = null;
  resetAttempt();
  try {
    const res = dryRun ? fixtures.mcpResourcesList : await postMcp('probe-resources-list-1', 'resources/list', {});
    const probe = evaluateMcpResourcesList(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedResourceCount,
      maxLatencyMs,
    });
    mcpResourcesDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_resources_list',
        label: 'MCP resources/list',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 5. MCP resources/read (rate://digest/deals)
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.mcpResourceReadDigestDeals
      : await postMcp('probe-resource-digest-deals-1', 'resources/read', {
          uri: 'rate://digest/deals',
        });
    probes.push(
      evaluateMcpResourceRead(res.body, {
        uri: 'rate://digest/deals',
        probeId: 'mcp_resource_read_digest_deals',
        probeLabel: 'MCP resources/read (rate://digest/deals)',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_resource_read_digest_deals',
        label: 'MCP resources/read (rate://digest/deals)',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 6. MCP resources/read (rate://llms.txt)
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.mcpResourceReadLlmsTxt
      : await postMcp('probe-resource-llms-txt-1', 'resources/read', {
          uri: 'rate://llms.txt',
        });
    probes.push(
      evaluateMcpResourceRead(res.body, {
        uri: 'rate://llms.txt',
        probeId: 'mcp_resource_read_llms_txt',
        probeLabel: 'MCP resources/read (rate://llms.txt)',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_resource_read_llms_txt',
        label: 'MCP resources/read (rate://llms.txt)',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 7. MCP resources/templates/list (>= 7 templates, merge-order independent)
  let mcpResourceTemplatesDetails = null;
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.mcpResourceTemplatesList
      : await postMcp('probe-resource-templates-list-1', 'resources/templates/list', {});
    const probe = evaluateMcpResourceTemplatesList(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      minTemplateCount: minResourceTemplateCount,
      requiredTemplates:
        minResourceTemplateCount >= WAVE215_MCP_RESOURCE_TEMPLATE_COUNT
          ? [ORIGIN_URI_TEMPLATE]
          : [],
      maxLatencyMs,
    });
    mcpResourceTemplatesDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_resource_templates_list',
        label: 'MCP resources/templates/list',
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 8. MCP completion/complete (rate://digest/deals/{category})
  resetAttempt();
  try {
    const expectedCompletionId = dryRun
      ? 'dry-run-completion-complete'
      : 'probe-completion-complete-1';
    const res = dryRun
      ? fixtures.mcpCompletionComplete
      : await postMcp(expectedCompletionId, 'completion/complete', {
          ref: { type: 'ref/resource', uri: COMPLETION_DIGEST_URI_TEMPLATE },
          argument: { name: 'category', value: '' },
        });
    probes.push(
      evaluateMcpCompletionComplete(res.body, {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedId: expectedCompletionId,
        uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
        argumentName: 'category',
        argumentValue: '',
        expectedCategoryCount: EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_completion_complete',
        label: `MCP completion/complete (${COMPLETION_DIGEST_URI_TEMPLATE})`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 8b. MCP completion/complete (ref/prompt build-shopping-plan goal, context locale=en)
  resetAttempt();
  try {
    const expectedId = dryRun
      ? 'dry-run-completion-prompt-goal-en'
      : 'probe-completion-prompt-goal-en-1';
    const contextArguments = { locale: 'en' };
    const res = dryRun
      ? fixtures.mcpCompletionPromptGoalEn
      : await postMcp(expectedId, 'completion/complete', {
          ref: { type: 'ref/prompt', name: COMPLETION_PROMPT_BUILD_PLAN },
          argument: { name: 'goal', value: '' },
          context: { arguments: contextArguments },
        });
    probes.push(
      evaluateMcpContextCompletion(res.body, {
        probeId: 'mcp_completion_prompt_goal_en',
        probeLabel: `MCP completion/complete (${COMPLETION_PROMPT_BUILD_PLAN}:goal, locale=en)`,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedId,
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        argumentValue: '',
        contextArguments,
        valueKind: 'text',
        expectedLocale: 'en',
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_completion_prompt_goal_en',
        label: `MCP completion/complete (${COMPLETION_PROMPT_BUILD_PLAN}:goal, locale=en)`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 8c. MCP completion/complete (ref/prompt build-shopping-plan goal, context locale=vi)
  resetAttempt();
  try {
    const expectedId = dryRun
      ? 'dry-run-completion-prompt-goal-vi'
      : 'probe-completion-prompt-goal-vi-1';
    const contextArguments = { locale: 'vi' };
    const res = dryRun
      ? fixtures.mcpCompletionPromptGoalVi
      : await postMcp(expectedId, 'completion/complete', {
          ref: { type: 'ref/prompt', name: COMPLETION_PROMPT_BUILD_PLAN },
          argument: { name: 'goal', value: '' },
          context: { arguments: contextArguments },
        });
    probes.push(
      evaluateMcpContextCompletion(res.body, {
        probeId: 'mcp_completion_prompt_goal_vi',
        probeLabel: `MCP completion/complete (${COMPLETION_PROMPT_BUILD_PLAN}:goal, locale=vi)`,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedId,
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        argumentValue: '',
        contextArguments,
        valueKind: 'text',
        expectedLocale: 'vi',
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_completion_prompt_goal_vi',
        label: `MCP completion/complete (${COMPLETION_PROMPT_BUILD_PLAN}:goal, locale=vi)`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 8d. MCP completion/complete (rate://product/{category}/{slug} with context category)
  // Deferred evaluation runs right after buy-or-wait so category membership can be
  // checked against independently resolved canonical URLs without extra HTTP calls.
  const productCompletionProbeIndex = probes.length;
  let pendingProductCompletion = null;
  resetAttempt();
  try {
    const expectedId = dryRun
      ? 'dry-run-completion-resource-product-slug'
      : 'probe-completion-resource-product-slug-1';
    const contextArguments = { category: filteredCategory };
    const res = dryRun
      ? fixtures.mcpCompletionResourceProductSlug
      : await postMcp(expectedId, 'completion/complete', {
          ref: { type: 'ref/resource', uri: COMPLETION_PRODUCT_URI_TEMPLATE },
          argument: { name: 'slug', value: '' },
          context: { arguments: contextArguments },
        });
    pendingProductCompletion = { res, expectedId, contextArguments };
    probes.push(null);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_completion_resource_product_slug',
        label: `MCP completion/complete (${COMPLETION_PRODUCT_URI_TEMPLATE})`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 8e. MCP completion/complete (rate://versus/{slugA}-vs-{slugB} with context slugA)
  resetAttempt();
  try {
    const expectedId = dryRun
      ? 'dry-run-completion-resource-versus-slug'
      : 'probe-completion-resource-versus-slug-1';
    const contextArguments = { slugA: slug };
    const res = dryRun
      ? fixtures.mcpCompletionResourceVersusSlug
      : await postMcp(expectedId, 'completion/complete', {
          ref: { type: 'ref/resource', uri: COMPLETION_VERSUS_URI_TEMPLATE },
          argument: { name: 'slugB', value: '' },
          context: { arguments: contextArguments },
        });
    probes.push(
      evaluateMcpContextCompletion(res.body, {
        probeId: 'mcp_completion_resource_versus_slug',
        probeLabel: `MCP completion/complete (${COMPLETION_VERSUS_URI_TEMPLATE})`,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        expectedId,
        refType: 'ref/resource',
        refLabel: COMPLETION_VERSUS_URI_TEMPLATE,
        argumentName: 'slugB',
        argumentValue: '',
        contextArguments,
        valueKind: 'slug',
        excludeValues: [slug],
        forbidSubstring: '-vs-',
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'mcp_completion_resource_versus_slug',
        label: `MCP completion/complete (${COMPLETION_VERSUS_URI_TEMPLATE})`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // Optional Wave 200 Vietnamese diacritic-insensitive, NFC/NFD, business-slug,
  // non-retail versus fail-closed, and UTF-16 length hygiene probes.
  if (includeWave200ViProbes) {
    const viGoalProbes = [
      {
        id: 'mcp_completion_prompt_goal_vi_phone_nfc',
        dryRunId: 'dry-run-completion-prompt-goal-vi-phone-nfc',
        liveId: 'probe-completion-prompt-goal-vi-phone-nfc-1',
        fixtureKey: 'mcpCompletionPromptGoalViPhoneNfc',
        query: WAVE200_VI_GOAL_QUERIES.phoneNfc,
        label: 'MCP completion/complete (build-shopping-plan:goal VI NFC phone)',
        expectedSubstrings: ['dien thoai'],
      },
      {
        id: 'mcp_completion_prompt_goal_vi_phone_nfd',
        dryRunId: 'dry-run-completion-prompt-goal-vi-phone-nfd',
        liveId: 'probe-completion-prompt-goal-vi-phone-nfd-1',
        fixtureKey: 'mcpCompletionPromptGoalViPhoneNfd',
        query: WAVE200_VI_GOAL_QUERIES.phoneNfd,
        label: 'MCP completion/complete (build-shopping-plan:goal VI NFD phone)',
        expectedSubstrings: ['dien thoai'],
      },
      {
        id: 'mcp_completion_prompt_goal_vi_anc_nfc',
        dryRunId: 'dry-run-completion-prompt-goal-vi-anc-nfc',
        liveId: 'probe-completion-prompt-goal-vi-anc-nfc-1',
        fixtureKey: 'mcpCompletionPromptGoalViAncNfc',
        query: WAVE200_VI_GOAL_QUERIES.ancNfc,
        label: 'MCP completion/complete (build-shopping-plan:goal VI NFC ANC)',
        expectedSubstrings: ['chong on'],
      },
    ];

    for (const spec of viGoalProbes) {
      resetAttempt();
      try {
        const expectedId = dryRun ? spec.dryRunId : spec.liveId;
        const contextArguments = { locale: 'vi' };
        const res = dryRun
          ? fixtures[spec.fixtureKey]
          : await postMcp(expectedId, 'completion/complete', {
              ref: { type: 'ref/prompt', name: COMPLETION_PROMPT_BUILD_PLAN },
              argument: { name: 'goal', value: spec.query },
              context: { arguments: contextArguments },
            });
        probes.push(
          evaluateMcpViCompletion(res.body, {
            probeId: spec.id,
            probeLabel: spec.label,
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedId,
            refType: 'ref/prompt',
            refLabel: COMPLETION_PROMPT_BUILD_PLAN,
            argumentName: 'goal',
            argumentValue: spec.query,
            contextArguments,
            matchMode: 'substring',
            expectedLocale: 'vi',
            expectedSubstrings: spec.expectedSubstrings,
            requireNonEmpty: true,
            maxValueUtf16Length: MAX_MCP_COMPLETION_VALUE_LENGTH,
            maxLatencyMs,
          })
        );
      } catch (error) {
        probes.push(
          buildErrorProbeRecord({
            id: spec.id,
            label: spec.label,
            method: 'POST',
            requestPath: mcpPath,
            error,
            latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
          })
        );
      }
    }

    const hasExplicitBusinessSpaceQuery = options.businessSpaceQuery !== undefined;
    const hasExplicitBusinessViQuery = options.businessViQuery !== undefined;
    let discoveredBusinessSlugs = [];
    if (!dryRun && (!hasExplicitBusinessSpaceQuery || !hasExplicitBusinessViQuery)) {
      resetAttempt();
      try {
        const discRes = await postMcp(
          'probe-completion-resource-business-slug-discovery-1',
          'completion/complete',
          {
            ref: { type: 'ref/resource', uri: COMPLETION_BUSINESS_URI_TEMPLATE },
            argument: { name: 'slug', value: '' },
          }
        );
        const discEval = evaluateMcpBusinessSlugCompletion(discRes.body, {
          probeId: 'mcp_completion_resource_business_slug_discovery',
          httpStatus: discRes.httpStatus,
          latencyMs: discRes.latencyMs,
          headers: discRes.headers,
          expectedId: 'probe-completion-resource-business-slug-discovery-1',
          argumentValue: '',
          requireNonEmpty: false,
          maxSlugLength: MAX_MCP_BUSINESS_SLUG_LENGTH,
          maxValueUtf16Length: MAX_MCP_COMPLETION_VALUE_LENGTH,
          maxLatencyMs,
        });
        if (discEval.pass && Array.isArray(discEval.details?.values)) {
          discoveredBusinessSlugs = discEval.details.values;
        } else if (!discEval.pass) {
          probes.push(discEval);
        }
      } catch (error) {
        discoveredBusinessSlugs = [];
        probes.push(
          buildErrorProbeRecord({
            id: 'mcp_completion_resource_business_slug_discovery',
            label: `MCP completion/complete (${COMPLETION_BUSINESS_URI_TEMPLATE} discovery)`,
            method: 'POST',
            requestPath: mcpPath,
            error,
            latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
          })
        );
      }
    }

    const discoveredHyphenSlug = discoveredBusinessSlugs.find((s) => s.includes('-')) ?? null;
    const resolvedBusinessSpaceQuery =
      dryRun || hasExplicitBusinessSpaceQuery
        ? businessSpaceQuery
        : discoveredHyphenSlug
          ? discoveredHyphenSlug.replace(/-/g, ' ')
          : businessSpaceQuery;
    const requireBusinessSpaceNonEmpty =
      !isCombiningMarkOnlyBusinessQuery(resolvedBusinessSpaceQuery) &&
      (dryRun || hasExplicitBusinessSpaceQuery || discoveredHyphenSlug !== null);

    const normalizedViBizPrefix = normalizeBusinessSlugPrefix(businessViQuery);
    const hasMatchingViBusinessSlug =
      normalizedViBizPrefix.length > 0 &&
      discoveredBusinessSlugs.some((s) => s.startsWith(normalizedViBizPrefix));
    const requireBusinessViNonEmpty =
      !isCombiningMarkOnlyBusinessQuery(businessViQuery) &&
      (dryRun || hasExplicitBusinessViQuery || hasMatchingViBusinessSlug);

    const businessSlugProbes = [
      {
        id: 'mcp_completion_resource_business_slug_space',
        dryRunId: 'dry-run-completion-resource-business-slug-space',
        liveId: 'probe-completion-resource-business-slug-space-1',
        fixtureKey: 'mcpCompletionResourceBusinessSlugSpace',
        query: resolvedBusinessSpaceQuery,
        requireNonEmpty: requireBusinessSpaceNonEmpty,
        label: `MCP completion/complete (${COMPLETION_BUSINESS_URI_TEMPLATE} space-to-hyphen)`,
      },
      {
        id: 'mcp_completion_resource_business_slug_vi',
        dryRunId: 'dry-run-completion-resource-business-slug-vi',
        liveId: 'probe-completion-resource-business-slug-vi-1',
        fixtureKey: 'mcpCompletionResourceBusinessSlugVi',
        query: businessViQuery,
        requireNonEmpty: requireBusinessViNonEmpty,
        label: `MCP completion/complete (${COMPLETION_BUSINESS_URI_TEMPLATE} VI accented)`,
      },
    ];

    for (const spec of businessSlugProbes) {
      resetAttempt();
      try {
        const expectedId = dryRun ? spec.dryRunId : spec.liveId;
        const outboundQuery = isCombiningMarkOnlyBusinessQuery(spec.query)
          ? spec.query.normalize('NFC')
          : spec.query.normalize('NFKC');
        const res = dryRun
          ? fixtures[spec.fixtureKey]
          : await postMcp(expectedId, 'completion/complete', {
              ref: { type: 'ref/resource', uri: COMPLETION_BUSINESS_URI_TEMPLATE },
              argument: { name: 'slug', value: outboundQuery },
            });
        probes.push(
          evaluateMcpBusinessSlugCompletion(res.body, {
            probeId: spec.id,
            probeLabel: spec.label,
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedId,
            argumentValue: spec.query,
            requireNonEmpty: spec.requireNonEmpty,
            maxSlugLength: MAX_MCP_BUSINESS_SLUG_LENGTH,
            maxValueUtf16Length: MAX_MCP_COMPLETION_VALUE_LENGTH,
            maxLatencyMs,
          })
        );
      } catch (error) {
        probes.push(
          buildErrorProbeRecord({
            id: spec.id,
            label: spec.label,
            method: 'POST',
            requestPath: mcpPath,
            error,
            latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
          })
        );
      }
    }

    resetAttempt();
    try {
      const expectedId = dryRun
        ? 'dry-run-completion-resource-versus-non-retail'
        : 'probe-completion-resource-versus-non-retail-1';
      const contextArguments = { category: nonRetailVersusCategory };
      const res = dryRun
        ? fixtures.mcpCompletionResourceVersusNonRetail
        : await postMcp(expectedId, 'completion/complete', {
            ref: { type: 'ref/resource', uri: COMPLETION_VERSUS_URI_TEMPLATE },
            argument: { name: 'slugB', value: '' },
            context: { arguments: contextArguments },
          });
      probes.push(
        evaluateMcpVersusNonRetailFailClosed(res.body, {
          probeId: 'mcp_completion_resource_versus_non_retail',
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          headers: res.headers,
          expectedId,
          category: nonRetailVersusCategory,
          argumentName: 'slugB',
          argumentValue: '',
          maxLatencyMs,
        })
      );
    } catch (error) {
      probes.push(
        buildErrorProbeRecord({
          id: 'mcp_completion_resource_versus_non_retail',
          label: `MCP completion/complete (${COMPLETION_VERSUS_URI_TEMPLATE}, category=${nonRetailVersusCategory})`,
          method: 'POST',
          requestPath: mcpPath,
          error,
          latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
        })
      );
    }

    resetAttempt();
    try {
      const expectedId = dryRun
        ? 'dry-run-completion-compare-list-length'
        : 'probe-completion-compare-list-length-1';
      const argumentValue = `${slug}, `;
      const contextArguments = { category: filteredCategory };
      const res = dryRun
        ? fixtures.mcpCompletionCompareListLength
        : await postMcp(expectedId, 'completion/complete', {
            ref: { type: 'ref/prompt', name: COMPLETION_PROMPT_COMPARE_PRODUCTS },
            argument: { name: 'query_or_slugs', value: argumentValue },
            context: { arguments: contextArguments },
          });
      probes.push(
        evaluateMcpCompletionLengthHygiene(res.body, {
          probeId: 'mcp_completion_compare_list_length_hygiene',
          probeLabel: `MCP completion/complete (${COMPLETION_PROMPT_COMPARE_PRODUCTS}:query_or_slugs UTF-16 <= ${MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH})`,
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          headers: res.headers,
          expectedId,
          refType: 'ref/prompt',
          refLabel: COMPLETION_PROMPT_COMPARE_PRODUCTS,
          argumentName: 'query_or_slugs',
          argumentValue,
          contextArguments,
          maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
          expectedPrefix: argumentValue,
          excludeValues: [slug],
          requireNonEmpty: true,
          maxLatencyMs,
        })
      );
    } catch (error) {
      probes.push(
        buildErrorProbeRecord({
          id: 'mcp_completion_compare_list_length_hygiene',
          label: `MCP completion/complete (${COMPLETION_PROMPT_COMPARE_PRODUCTS}:query_or_slugs UTF-16 <= ${MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH})`,
          method: 'POST',
          requestPath: mcpPath,
          error,
          latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
        })
      );
    }
  }

  // 9. REST ai-digest (JSON)
  let jsonProbeDetails = null;
  resetAttempt();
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
          sleepImpl,
          nowImpl,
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
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 10. REST ai-digest (Markdown) + parity
  let parity = {
    evaluated: false,
    countsMatch: false,
    canonicalHeaderMatch: false,
    linksMatch: false,
    freshnessMatch: false,
    mismatches: [],
  };
  resetAttempt();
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
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateAiDigestMarkdown(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      jsonProbeDetails,
      expectedCategory: category,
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
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 11. REST ai-digest category=smartphones (JSON)
  let filteredJsonDetails = null;
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.aiDigestCategoryJson
      : await performPacedFetch(`${validatedOrigin}${filteredDigestJsonPath}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateAiDigestJson(res.body, {
      probeId: 'ai_digest_category_json',
      probeLabel: `REST ai-digest category=${filteredCategory} (JSON)`,
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedLocale: locale,
      expectedCategory: filteredCategory,
      expectedLimit: limit,
      maxLatencyMs,
      requestPath: filteredDigestJsonPath,
    });
    filteredJsonDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'ai_digest_category_json',
        label: `REST ai-digest category=${filteredCategory} (JSON)`,
        method: 'GET',
        requestPath: filteredDigestJsonPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 12. REST ai-digest category=smartphones (Markdown) + parity + zero cross-category leakage
  let categoryParity = {
    evaluated: false,
    countsMatch: false,
    canonicalHeaderMatch: false,
    linksMatch: false,
    freshnessMatch: false,
    mismatches: [],
  };
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.aiDigestCategoryMarkdown
      : await performPacedFetch(`${validatedOrigin}${filteredDigestMdPath}`, {
          method: 'GET',
          headers: { Accept: 'text/markdown, text/plain' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateAiDigestMarkdown(res.body, {
      probeId: 'ai_digest_category_markdown',
      probeLabel: `REST ai-digest category=${filteredCategory} (Markdown)`,
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      jsonProbeDetails: filteredJsonDetails,
      expectedCategory: filteredCategory,
      maxLatencyMs,
      requestPath: filteredDigestMdPath,
    });
    categoryParity = probe.details.parity;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'ai_digest_category_markdown',
        label: `REST ai-digest category=${filteredCategory} (Markdown)`,
        method: 'GET',
        requestPath: filteredDigestMdPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 13. REST buy-or-wait
  let buyOrWaitDetails = null;
  resetAttempt();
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
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateBuyOrWait(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedSlug: slug,
      expectedLocale: locale,
      maxLatencyMs,
      requestPath: buyOrWaitPath,
    });
    buyOrWaitDetails = probe.details;
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'buy_or_wait',
        label: 'REST buy-or-wait',
        method: 'GET',
        requestPath: buyOrWaitPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // Finalize deferred 8d product completion probe using independently resolved category evidence
  if (pendingProductCompletion !== null) {
    resetAttempt();
    try {
      const resolvedCategoryMap = normalizeKnownProductCategories(callerKnownProductCategories);
      collectCanonicalProductCategories(
        jsonProbeDetails?.itemCategoryEntries ?? jsonProbeDetails?.itemCanonicalUrls,
        resolvedCategoryMap
      );
      collectCanonicalProductCategories(
        filteredJsonDetails?.itemCategoryEntries ?? filteredJsonDetails?.itemCanonicalUrls,
        resolvedCategoryMap
      );
      if (buyOrWaitDetails?.canonicalUrl) {
        collectCanonicalProductCategories(
          [{ productSlug: buyOrWaitDetails.slug, canonicalUrl: buyOrWaitDetails.canonicalUrl }],
          resolvedCategoryMap
        );
      }

      const filteredCategoryLower = filteredCategory.toLowerCase();
      const resolvedMemberSlugs = new Set(
        callerCategoryMemberSlugs
          ? Array.from(callerCategoryMemberSlugs, (entry) =>
              typeof entry === 'string' ? entry.trim().toLowerCase() : ''
            ).filter(Boolean)
          : []
      );
      for (const [knownSlug, knownCats] of resolvedCategoryMap.entries()) {
        if (knownCats.has(filteredCategoryLower)) {
          resolvedMemberSlugs.add(knownSlug);
        }
      }

      probes[productCompletionProbeIndex] = evaluateMcpContextCompletion(
        pendingProductCompletion.res.body,
        {
          probeId: 'mcp_completion_resource_product_slug',
          probeLabel: `MCP completion/complete (${COMPLETION_PRODUCT_URI_TEMPLATE})`,
          httpStatus: pendingProductCompletion.res.httpStatus,
          latencyMs: pendingProductCompletion.res.latencyMs,
          headers: pendingProductCompletion.res.headers,
          expectedId: pendingProductCompletion.expectedId,
          refType: 'ref/resource',
          refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
          argumentName: 'slug',
          argumentValue: '',
          contextArguments: pendingProductCompletion.contextArguments,
          valueKind: 'slug',
          expectedCategory: filteredCategory,
          knownProductCategories: resolvedCategoryMap,
          categoryMemberSlugs: resolvedMemberSlugs,
          strictCategoryMembership:
            strictCategoryMembership ?? (callerCategoryMemberSlugs !== null),
          requireCategoryOverlap,
          maxLatencyMs,
        }
      );
    } catch (error) {
      recordAttemptLatency(error, pendingProductCompletion.res.latencyMs);
      probes[productCompletionProbeIndex] = buildErrorProbeRecord({
        id: 'mcp_completion_resource_product_slug',
        label: `MCP completion/complete (${COMPLETION_PRODUCT_URI_TEMPLATE})`,
        method: 'POST',
        requestPath: mcpPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: pendingProductCompletion.res.latencyMs,
      });
    }
  }

  // 14. Discovery /.well-known/agent-card.json
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.wellKnownAgentCard
      : await performPacedFetch(`${validatedOrigin}${agentCardPath}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    probes.push(
      evaluateWellKnownAgentCard(res.body, {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        headers: res.headers,
        maxLatencyMs,
      })
    );
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'well_known_agent_card',
        label: 'Discovery agent-card.json',
        method: 'GET',
        requestPath: agentCardPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // 15. Discovery /.well-known/mcp/server-card.json + live MCP parity
  let serverCardParityPassed = false;
  resetAttempt();
  try {
    const res = dryRun
      ? fixtures.wellKnownMcpServerCard
      : await performPacedFetch(`${validatedOrigin}${serverCardPath}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs,
          maxRetries,
          maxRetryAfterMs,
          fetchImpl,
          sleepImpl,
          nowImpl,
          state: paceState,
          delayMs,
        });
    const probe = evaluateWellKnownMcpServerCard(res.body, {
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      headers: res.headers,
      expectedToolCount,
      expectedResourceCount,
      expectedPromptCount,
      mcpToolsDetails,
      mcpResourcesDetails,
      mcpPromptsDetails,
      mcpResourceTemplatesDetails,
      maxLatencyMs,
    });
    serverCardParityPassed =
      Boolean(probe.details.parityPassed) &&
      Boolean(probe.details.resourceTemplatesParityPassed);
    probes.push(probe);
  } catch (error) {
    probes.push(
      buildErrorProbeRecord({
        id: 'well_known_mcp_server_card',
        label: 'Discovery server-card.json',
        method: 'GET',
        requestPath: serverCardPath,
        error,
        latencyMs: performance.now() - attemptStartMs,
        attemptLatencyMs: paceState.lastAttemptLatencyMs,
      })
    );
  }

  // Optional Wave 205 REST contract probes (combo-cart, leaderboard, merchants/directory).
  if (includeWave205RestProbes) {
    const wave205Specs = [
      {
        id: 'combo_cart',
        label: 'REST combo-cart',
        requestPath: `/api/v1/rate/combo-cart?items=${encodeURIComponent(safeComboCartItems.join(','))}&locale=${encodeURIComponent(locale)}`,
        fixtureKey: 'comboCart',
        evaluate: (res, requestPath) =>
          evaluateComboCart(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            items: safeComboCartItems,
            locale,
            maxLatencyMs,
            requestPath,
          }),
      },
      {
        id: 'leaderboard',
        label: 'REST leaderboard',
        requestPath: `/api/v1/rate/leaderboard?category=${encodeURIComponent(filteredCategory)}&limit=${encodeURIComponent(String(limit))}&locale=${encodeURIComponent(locale)}`,
        fixtureKey: 'leaderboard',
        evaluate: (res, requestPath) =>
          evaluateLeaderboard(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedCategory: filteredCategory,
            limit,
            locale,
            maxLatencyMs,
            requestPath,
          }),
      },
      {
        id: 'merchants_directory',
        label: 'REST merchants/directory',
        requestPath: `/api/v1/rate/merchants/directory?offset=0&limit=${encodeURIComponent(String(limit))}`,
        fixtureKey: 'merchantsDirectory',
        evaluate: (res, requestPath) =>
          evaluateMerchantsDirectory(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            offset: 0,
            limit,
            maxLatencyMs,
            requestPath,
          }),
      },
    ];

    for (const spec of wave205Specs) {
      resetAttempt();
      try {
        const res = dryRun
          ? fixtures[spec.fixtureKey]
          : await performPacedFetch(`${validatedOrigin}${spec.requestPath}`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              timeoutMs,
              maxRetries,
              maxRetryAfterMs,
              fetchImpl,
              sleepImpl,
              nowImpl,
              state: paceState,
              delayMs,
            });
        probes.push(spec.evaluate(res, spec.requestPath));
      } catch (error) {
        const safeError = new Error(
          redactProbeText(error instanceof Error ? error.message : safeFormatValue(error), 200)
        );
        probes.push(
          buildErrorProbeRecord({
            id: spec.id,
            label: spec.label,
            method: 'GET',
            requestPath: spec.requestPath,
            error: safeError,
            latencyMs: performance.now() - attemptStartMs,
            attemptLatencyMs: paceState.lastAttemptLatencyMs,
          })
        );
      }
    }
  }

  // Optional Wave 210 origin and remaining discovery contract probes.
  if (includeWave210OriginDiscoveryProbes) {
    const wave210Specs = [
      {
        id: 'origin_lookup',
        label: 'REST origin-lookup (GTIN)',
        requestPath: `/api/v1/rate/origin-lookup?code=${encodeURIComponent(safeOriginGtin)}`,
        reportPath: `/api/v1/rate/origin-lookup?code=${encodeURIComponent(safeOriginGtin)}`,
        accept: 'application/json',
        fixtureKey: 'originLookup',
        evaluate: (res, reportPath) =>
          evaluateOriginLookup(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedGtin: safeOriginGtin,
            maxLatencyMs,
            requestPath: reportPath,
          }),
      },
      {
        id: 'origin_lookup_imei_negative',
        label: 'REST origin-lookup (IMEI 400 negative)',
        requestPath: `/api/v1/rate/origin-lookup?code=${encodeURIComponent(safeOriginImei)}`,
        reportPath: '/api/v1/rate/origin-lookup?code=[REDACTED:imei]',
        accept: 'application/json',
        fixtureKey: 'originLookupImeiNegative',
        evaluate: (res, reportPath) =>
          evaluateOriginLookupImeiNegative(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            submittedImei: safeOriginImei,
            maxLatencyMs,
            requestPath: reportPath,
          }),
      },
      {
        id: 'origin_evidence',
        label: 'REST origin-evidence/[uid]',
        requestPath: `/api/v1/rate/origin-evidence/${encodeURIComponent(safeOriginEvidenceUid)}.json`,
        reportPath: `/api/v1/rate/origin-evidence/${encodeURIComponent(safeOriginEvidenceUid)}.json`,
        accept: 'application/json',
        fixtureKey: 'originEvidence',
        evaluate: (res, reportPath) =>
          evaluateOriginEvidence(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            uid: safeOriginEvidenceUid,
            allowNotFound: !dryRun && safeOriginEvidenceUid === DEFAULT_ORIGIN_EVIDENCE_UID,
            maxLatencyMs,
            requestPath: reportPath,
          }),
      },
      {
        id: 'origin_evidence_bad_uid_negative',
        label: 'REST origin-evidence (malformed UID 400 negative)',
        requestPath: `/api/v1/rate/origin-evidence/${encodeURIComponent(safeOriginEvidenceBadUid)}`,
        reportPath: `/api/v1/rate/origin-evidence/${encodeURIComponent(sanitizeDiscoveryUrl(safeOriginEvidenceBadUid, 64) ?? '[REDACTED]')}`,
        accept: 'application/json',
        fixtureKey: 'originEvidenceBadUidNegative',
        evaluate: (res, reportPath) =>
          evaluateOriginEvidenceBadUidNegative(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            badUid: safeOriginEvidenceBadUid,
            maxLatencyMs,
            requestPath: reportPath,
          }),
      },
      {
        id: 'well_known_ai_plugin',
        label: 'Discovery ai-plugin.json',
        requestPath: '/.well-known/ai-plugin.json',
        reportPath: '/.well-known/ai-plugin.json',
        accept: 'application/json',
        fixtureKey: 'wellKnownAiPlugin',
        evaluate: (res) =>
          evaluateWellKnownAiPlugin(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            maxLatencyMs,
          }),
      },
      {
        id: 'well_known_api_catalog',
        label: 'Discovery api-catalog',
        requestPath: '/.well-known/api-catalog',
        reportPath: '/.well-known/api-catalog',
        accept: 'application/linkset+json, application/json',
        fixtureKey: 'wellKnownApiCatalog',
        evaluate: (res) =>
          evaluateWellKnownApiCatalog(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            maxLatencyMs,
          }),
      },
      {
        id: 'well_known_mcp_json',
        label: 'Discovery mcp.json',
        requestPath: '/.well-known/mcp.json',
        reportPath: '/.well-known/mcp.json',
        accept: 'application/json',
        fixtureKey: 'wellKnownMcpJson',
        evaluate: (res) =>
          evaluateWellKnownMcpJson(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedToolCount,
            expectedPromptCount,
            expectedResourceCount,
            minResourceTemplateCount,
            maxLatencyMs,
          }),
      },
      {
        id: 'llms_txt',
        label: 'Discovery llms.txt',
        requestPath: '/llms.txt',
        reportPath: '/llms.txt',
        accept: 'text/plain',
        fixtureKey: 'llmsTxt',
        evaluate: (res) =>
          evaluateLlmsTxt(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            maxLatencyMs,
          }),
      },
      {
        id: 'llms_full_txt',
        label: 'Discovery llms-full.txt',
        requestPath: '/llms-full.txt',
        reportPath: '/llms-full.txt',
        accept: 'text/plain',
        fixtureKey: 'llmsFullTxt',
        evaluate: (res) =>
          evaluateLlmsFullTxt(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedToolCount,
            expectedResourceCount,
            expectedResourceTemplateCount,
            expectedPromptCount,
            maxLatencyMs,
          }),
      },
      {
        id: 'mcp_prompts_get_verify_product_origin',
        label: `MCP prompts/get (${ORIGIN_PROMPT_NAME})`,
        method: 'POST',
        requestPath: mcpPath,
        reportPath: mcpPath,
        fixtureKey: 'mcpPromptsGetVerifyOrigin',
        requestId: dryRun
          ? 'dry-run-prompts-get-verify-product-origin'
          : 'probe-prompts-get-verify-product-origin-1',
        rpcMethod: 'prompts/get',
        rpcParams: {
          name: ORIGIN_PROMPT_NAME,
          arguments: { code: DEFAULT_ORIGIN_PROMPT_GTIN, locale },
        },
        evaluate: (res, _reportPath, expectedId) =>
          evaluateMcpOriginPromptGet(res.body, {
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedId,
            expectedCode: DEFAULT_ORIGIN_PROMPT_GTIN,
            expectedLocale: locale,
            promptName: ORIGIN_PROMPT_NAME,
            maxLatencyMs,
          }),
      },
      {
        id: 'mcp_resource_read_origin',
        label: `MCP resources/read (rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN})`,
        method: 'POST',
        requestPath: mcpPath,
        reportPath: mcpPath,
        fixtureKey: 'mcpResourceReadOrigin',
        requestId: dryRun
          ? 'dry-run-resource-origin'
          : 'probe-resource-origin-1',
        rpcMethod: 'resources/read',
        rpcParams: {
          uri: `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`,
        },
        evaluate: (res, _reportPath, expectedId) =>
          evaluateMcpOriginResourceRead(res.body, {
            expectedId,
            expectedCode: DEFAULT_ORIGIN_PROMPT_GTIN,
            uri: `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`,
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            maxLatencyMs,
          }),
      },
      {
        id: 'mcp_completion_origin_phone_encoded_negative',
        label: 'MCP completion/complete (rate://origin/{code} encoded phone zero-PII)',
        method: 'POST',
        requestPath: mcpPath,
        reportPath: mcpPath,
        fixtureKey: 'mcpCompletionOriginPhoneEncodedNegative',
        requestId: dryRun
          ? 'dry-run-completion-origin-phone-encoded-negative'
          : 'probe-completion-origin-phone-encoded-negative-1',
        rpcMethod: 'completion/complete',
        rpcParams: {
          ref: { type: 'ref/resource', uri: ORIGIN_URI_TEMPLATE },
          argument: {
            name: 'code',
            value: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
          },
        },
        redactionVariants: buildOriginPiiEchoVariants(
          DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED
        ),
        redactionTag: '[REDACTED:phone]',
        evaluate: (res, _reportPath, expectedId) =>
          evaluateMcpOriginCompletionZeroPiiNegative(res.body, {
            probeId: 'mcp_completion_origin_phone_encoded_negative',
            probeLabel: 'MCP completion/complete (rate://origin/{code} encoded phone zero-PII)',
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedId,
            submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
            redactionTag: '[REDACTED:phone]',
            maxLatencyMs,
          }),
      },
      {
        id: 'mcp_completion_origin_serial_negative',
        label: 'MCP completion/complete (rate://origin/{code} serial zero-PII)',
        method: 'POST',
        requestPath: mcpPath,
        reportPath: mcpPath,
        fixtureKey: 'mcpCompletionOriginSerialNegative',
        requestId: dryRun
          ? 'dry-run-completion-origin-serial-negative'
          : 'probe-completion-origin-serial-negative-1',
        rpcMethod: 'completion/complete',
        rpcParams: {
          ref: { type: 'ref/resource', uri: ORIGIN_URI_TEMPLATE },
          argument: {
            name: 'code',
            value: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
          },
        },
        redactionVariants: buildOriginPiiEchoVariants(
          DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL
        ),
        redactionTag: '[REDACTED:serial]',
        evaluate: (res, _reportPath, expectedId) =>
          evaluateMcpOriginCompletionZeroPiiNegative(res.body, {
            probeId: 'mcp_completion_origin_serial_negative',
            probeLabel: 'MCP completion/complete (rate://origin/{code} serial zero-PII)',
            httpStatus: res.httpStatus,
            latencyMs: res.latencyMs,
            headers: res.headers,
            expectedId,
            submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
            redactionTag: '[REDACTED:serial]',
            maxLatencyMs,
          }),
      },
    ];

    for (const spec of wave210Specs) {
      const httpMethod = spec.method ?? 'GET';
      resetAttempt();
      try {
        const res = dryRun
          ? fixtures[spec.fixtureKey]
          : spec.rpcMethod
            ? await postMcp(spec.requestId, spec.rpcMethod, spec.rpcParams)
            : await performPacedFetch(`${validatedOrigin}${spec.requestPath}`, {
                method: 'GET',
                headers: { Accept: spec.accept },
                timeoutMs,
                maxRetries,
                maxRetryAfterMs,
                fetchImpl,
                sleepImpl,
                nowImpl,
                state: paceState,
                delayMs,
              });
        probes.push(spec.evaluate(res, spec.reportPath, spec.requestId));
      } catch (error) {
        const rawErr = error instanceof Error ? error.message : safeFormatValue(error);
        const maskedErr = spec.redactionVariants
          ? sanitizeSampleForSubmittedVariants(
              rawErr,
              spec.redactionVariants,
              spec.redactionTag
            ) === spec.redactionTag
            ? spec.redactionTag
            : sanitizeSampleForSubmittedVariants(
                redactProbeText(rawErr, 200),
                spec.redactionVariants,
                spec.redactionTag
              )
          : redactProbeText(rawErr, 200);
        const safeError = new Error(maskedErr);
        probes.push(
          buildErrorProbeRecord({
            id: spec.id,
            label: spec.label,
            method: httpMethod,
            requestPath: spec.reportPath,
            error: safeError,
            latencyMs: performance.now() - attemptStartMs,
            attemptLatencyMs: paceState.lastAttemptLatencyMs,
          })
        );
      }
    }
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
    .filter((p) => p.httpStatus !== null)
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
      mcp_prompts_list: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_prompts_get: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_resources_list: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_resource_read_digest_deals: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_resource_read_llms_txt: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_resource_templates_list: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_completion_complete: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_completion_prompt_goal_en: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_completion_prompt_goal_vi: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_completion_resource_product_slug: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      mcp_completion_resource_versus_slug: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_json: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_markdown: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_category_json: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      ai_digest_category_markdown: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      buy_or_wait: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      well_known_agent_card: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
      well_known_mcp_server_card: ['hygiene_5star_only', 'hygiene_ascii_hyphens'],
    }) && allChecks.filter((c) => c.id.startsWith('hygiene_')).every((c) => c.pass);

  const canonicalUrlsPassed =
    probeChecksAllPassed(probes, {
      mcp_prompts_get: ['canonical_rate_urls'],
      mcp_resource_read_digest_deals: ['canonical_rate_urls'],
      mcp_resource_read_llms_txt: ['canonical_rate_urls'],
      ai_digest_json: ['canonical_rate_urls'],
      ai_digest_markdown: ['canonical_rate_urls'],
      ai_digest_category_json: ['canonical_rate_urls'],
      ai_digest_category_markdown: ['canonical_rate_urls'],
      buy_or_wait: ['canonical_rate_url'],
      well_known_agent_card: ['canonical_rate_urls'],
      well_known_mcp_server_card: ['canonical_rate_urls'],
    }) &&
    allChecks
      .filter((c) => c.id.startsWith('canonical_rate_url'))
      .every((c) => c.pass);

  const latencyWithinThreshold =
    probeChecksAllPassed(probes, {
      mcp_tools_list: ['latency_within_threshold'],
      mcp_prompts_list: ['latency_within_threshold'],
      mcp_prompts_get: ['latency_within_threshold'],
      mcp_resources_list: ['latency_within_threshold'],
      mcp_resource_read_digest_deals: ['latency_within_threshold'],
      mcp_resource_read_llms_txt: ['latency_within_threshold'],
      mcp_resource_templates_list: ['latency_within_threshold'],
      mcp_completion_complete: ['latency_within_threshold'],
      mcp_completion_prompt_goal_en: ['latency_within_threshold'],
      mcp_completion_prompt_goal_vi: ['latency_within_threshold'],
      mcp_completion_resource_product_slug: ['latency_within_threshold'],
      mcp_completion_resource_versus_slug: ['latency_within_threshold'],
      ai_digest_json: ['latency_within_threshold'],
      ai_digest_markdown: ['latency_within_threshold'],
      ai_digest_category_json: ['latency_within_threshold'],
      ai_digest_category_markdown: ['latency_within_threshold'],
      buy_or_wait: ['latency_within_threshold'],
      well_known_agent_card: ['latency_within_threshold'],
      well_known_mcp_server_card: ['latency_within_threshold'],
    }) &&
    allChecks
      .filter((c) => c.id === 'latency_within_threshold')
      .every((c) => c.pass);

  const parityPassed = Boolean(parity.evaluated) && (parity.mismatches?.length ?? 0) === 0;
  const categoryParityPassed =
    Boolean(categoryParity.evaluated) && (categoryParity.mismatches?.length ?? 0) === 0;
  const noCrossCategoryLeakage = probeChecksAllPassed(probes, {
    ai_digest_category_json: ['no_cross_category_leakage'],
    ai_digest_category_markdown: ['no_cross_category_leakage'],
  });

  return {
    schemaVersion: '1.1',
    probeType: 'rate-ai-agent-contract-probe',
    generatedAt: new Date().toISOString(),
    mode: dryRun ? 'dry-run' : 'live',
    baseUrl: validatedOrigin,
    locale,
    category,
    filteredCategory,
    limit,
    slug,
    thresholds: {
      expectedToolCount,
      expectedPromptCount,
      expectedResourceCount,
      expectedResourceTemplateCount,
      minResourceTemplateCount,
      wave200ViProbesEnabled: Boolean(includeWave200ViProbes),
      wave205RestProbesEnabled: Boolean(includeWave205RestProbes),
      wave210OriginDiscoveryProbesEnabled: Boolean(includeWave210OriginDiscoveryProbes),
      maxLatencyMs,
      delayMs,
    },
    summary: {
      totalProbes: probes.length,
      passedProbes: probes.filter((p) => p.pass).length,
      inconclusiveProbes: probes.filter(
        (p) =>
          p.details?.verificationStatus === 'inconclusive' ||
          p.details?.categoryMembershipStatus === 'inconclusive'
      ).length,
      totalChecks: allChecks.length,
      passedChecks,
      failedChecks,
      passRatePct: roundPct(passedChecks, allChecks.length),
      allPassed: failedChecks === 0 && probes.every((p) => p.pass),
      hygienePassed,
      canonicalUrlsPassed,
      parityPassed,
      categoryParityPassed,
      noCrossCategoryLeakage,
      serverCardParityPassed,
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
    categoryParity,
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
      'filtered-category': { type: 'string', default: DEFAULT_FILTERED_CATEGORY },
      limit: { type: 'string', default: String(DEFAULT_LIMIT) },
      slug: { type: 'string', default: DEFAULT_SLUG },
      'expected-tools': { type: 'string', default: String(EXPECTED_MCP_TOOL_COUNT) },
      'expected-prompts': { type: 'string', default: String(EXPECTED_MCP_PROMPT_COUNT) },
      'expected-resources': { type: 'string', default: String(EXPECTED_MCP_RESOURCE_COUNT) },
      'expected-templates': { type: 'string', default: String(WAVE215_MCP_RESOURCE_TEMPLATE_COUNT) },
      'min-templates': { type: 'string', default: String(WAVE215_MCP_RESOURCE_TEMPLATE_COUNT) },
      'wave200-vi': { type: 'boolean', default: false },
      'wave205-rest': { type: 'boolean', default: false },
      'wave210-origin-discovery': { type: 'boolean', default: false },
      'origin-gtin': { type: 'string' },
      'origin-evidence-uid': { type: 'string' },
      'combo-cart-items': { type: 'string' },
      'business-space-query': { type: 'string' },
      'business-vi-query': { type: 'string' },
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
        '  --category <slug|all>    Category filter for primary ai-digest (default: all)',
        `  --filtered-category <c>  Category filter for leakage probe (default: ${DEFAULT_FILTERED_CATEGORY})`,
        '  --limit <1..20>          Item limit for ai-digest (default: 5)',
        `  --slug <slug>            Product slug for buy-or-wait and prompt (default: ${DEFAULT_SLUG})`,
        `  --expected-tools <int>   Expected MCP tool count (default: ${EXPECTED_MCP_TOOL_COUNT})`,
        `  --expected-prompts <int> Expected MCP prompt count (default: ${EXPECTED_MCP_PROMPT_COUNT})`,
        `  --expected-resources <n> Expected MCP static resource count (default: ${EXPECTED_MCP_RESOURCE_COUNT})`,
        `  --expected-templates <n> Expected MCP resource template count (default: ${WAVE215_MCP_RESOURCE_TEMPLATE_COUNT})`,
        `  --min-templates <int>    Minimum MCP resource template count (default: ${WAVE215_MCP_RESOURCE_TEMPLATE_COUNT})`,
        '  --wave200-vi             Include opt-in Wave 200 VI/business/versus/length probes',
        '  --wave205-rest           Include opt-in Wave 205 REST combo-cart/leaderboard/directory probes',
        '  --wave210-origin-discovery Include opt-in Wave 210 origin & discovery endpoint probes',
        `  --origin-gtin <gtin>     Valid GS1 barcode for origin-lookup probe (default: ${DEFAULT_ORIGIN_LOOKUP_GTIN})`,
        `  --origin-evidence-uid    0x-prefixed 32-byte UID for origin-evidence probe`,
        `  --combo-cart-items       Comma-separated 2..5 slugs for combo-cart probe (default: ${DEFAULT_COMBO_CART_ITEMS.join(',')})`,
        `  --business-space-query   Business slug space-to-hyphen query (default: ${WAVE200_DEFAULT_BUSINESS_SPACE_QUERY})`,
        `  --business-vi-query      Business slug Vietnamese query (default: ${WAVE200_DEFAULT_BUSINESS_VI_QUERY})`,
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
    filteredCategory: values['filtered-category'],
    limit: parsePositiveInt(values.limit, '--limit', DEFAULT_LIMIT),
    slug: values.slug,
    expectedToolCount: parsePositiveInt(
      values['expected-tools'],
      '--expected-tools',
      EXPECTED_MCP_TOOL_COUNT
    ),
    expectedPromptCount: parsePositiveInt(
      values['expected-prompts'],
      '--expected-prompts',
      EXPECTED_MCP_PROMPT_COUNT
    ),
    expectedResourceCount: parsePositiveInt(
      values['expected-resources'],
      '--expected-resources',
      EXPECTED_MCP_RESOURCE_COUNT
    ),
    expectedResourceTemplateCount: parsePositiveInt(
      values['expected-templates'],
      '--expected-templates',
      WAVE215_MCP_RESOURCE_TEMPLATE_COUNT
    ),
    minResourceTemplateCount: parsePositiveInt(
      values['min-templates'],
      '--min-templates',
      WAVE215_MCP_RESOURCE_TEMPLATE_COUNT
    ),
    includeWave200ViProbes: values['wave200-vi'],
    includeWave205RestProbes: values['wave205-rest'],
    includeWave210OriginDiscoveryProbes: values['wave210-origin-discovery'],
    originGtin: values['origin-gtin'],
    originEvidenceUid: values['origin-evidence-uid'],
    comboCartItems: values['combo-cart-items'],
    businessSpaceQuery: values['business-space-query'],
    businessViQuery: values['business-vi-query'],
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

  const inconclusiveSuffix =
    report.summary.inconclusiveProbes > 0
      ? ` inconclusive=${report.summary.inconclusiveProbes}`
      : '';
  console.log(
    `[contract-probe] mode=${report.mode} base=${report.baseUrl} status=${report.summary.allPassed ? 'PASS' : 'FAIL'} checks=${report.summary.passedChecks}/${report.summary.totalChecks} (${report.summary.passRatePct}%)${inconclusiveSuffix} parity=${report.summary.parityPassed ? 'PASS' : 'FAIL'} latency(p50/p95/max)=${report.summary.latencyMs.p50 ?? 'n/a'}/${report.summary.latencyMs.p95 ?? 'n/a'}/${report.summary.latencyMs.max ?? 'n/a'}ms`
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
