#!/usr/bin/env node
// Weekly and on-demand Lighthouse, PageSpeed Insights v5, and live HTML/SEO
// benchmark for rate.vn (DOS/Rate#3875).
//
//   node scripts/ops/lighthouse-seo-benchmark.mjs [--base-url https://rate.vn]
//     [--use-psi] [--json report.json] [--summary summary.md]
//     [--min-seo 90] [--timeout 120] [--fail-on-error]
//
// Read-only: audits core routes (/, /smartphones, /leaderboard, /deals) plus
// one auto-discovered live product URL from /smartphones HTML. Runs Mobile and
// Desktop Lighthouse via headless Chromium (Playwright Chromium via CHROME_PATH)
// or optional Google PageSpeed Insights API v5 when --use-psi and
// PAGESPEED_API_KEY are set. Checks HTTP 200, metadata, canonical, OG/Twitter
// tags, JSON-LD @graph, and strict 5-star rating hygiene (no bestRating: 10 or
// /10 in JSON-LD). Exit 0 when clean (or without --fail-on-error), 1 on
// benchmark failure with --fail-on-error, 2 on bad CLI arguments.

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './lib.mjs';

export const DEFAULT_BASE_URL = 'https://rate.vn';
export const DEFAULT_CORE_ROUTES = Object.freeze([
  '/',
  '/smartphones',
  '/leaderboard',
  '/deals',
]);
export const FORM_FACTORS = Object.freeze(['mobile', 'desktop']);
export const DEFAULT_MIN_SEO = 90;
export const CLS_DIAGNOSTIC_THRESHOLD = 0.05;
export const A11Y_DIAGNOSTIC_THRESHOLD = 100;
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 300;
export const MAX_TIMEOUT_MS = MAX_TIMEOUT_S * 1000;
export const PSI_ENDPOINT =
  'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
export const LIGHTHOUSE_PACKAGE = 'lighthouse@13.8.0';

const USER_AGENT =
  'Mozilla/5.0 (compatible; RateQA/1.0; lighthouse seo benchmark)';
const MAX_BODY_CHARS = 2_000_000;
const MAX_TAG_LENGTH = 8_000;
const MAX_LOG_CHARS = 512;
const MAX_JSON_DEPTH = 32;
const CANONICAL_UINT_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PRODUCT_PATH_RE = /^\/smartphones\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const RESERVED_PRODUCT_SLUGS = new Set([
  'compare',
  'deals',
  'leaderboard',
  'search',
]);
const TEN_SCALE_LITERAL_RE =
  /(?<![\w/.,-])(?:10(?:[.,]0+)?|[0-9](?:[.,]\d+)?)\s?\/\s?10(?:\.0)?(?![\w/.,-])/;
const TEN_SCALE_BARE_RE = /(?:^|\s)\/\s?10(?:\.0)?(?![\w/.,-])/;
const TEN_SCALE_PHRASE_RE = /\bout of 10\b|\bthang (?:điểm )?10\b/i;

const NAMED_ENTITIES = Object.assign(Object.create(null), {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
});

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += str[i];
    }
  }
  return out;
}

export function hasControlOrLoneSurrogate(str) {
  return (
    typeof str !== 'string' ||
    CONTROL_CHAR_RE.test(str) ||
    hasLoneSurrogate(str)
  );
}

export function sanitizeText(value, maxLen = MAX_LOG_CHARS) {
  if (typeof value !== 'string' || maxLen <= 0) return '';
  const cleaned = stripLoneSurrogates(value).replace(
    CONTROL_CHAR_GLOBAL_RE,
    ''
  );
  if (cleaned.length <= maxLen) return cleaned;
  return Array.from(cleaned).slice(0, maxLen).join('');
}

function isObjectLike(value) {
  try {
    return value !== null && typeof value === 'object';
  } catch {
    return false;
  }
}

function safeOwnGet(obj, key) {
  if (!isObjectLike(obj)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safePropGet(obj, key) {
  if (!isObjectLike(obj)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeArrayLength(arr) {
  try {
    if (!Array.isArray(arr)) return -1;
    const len = arr.length;
    return Number.isInteger(len) && len >= 0 ? len : -1;
  } catch {
    return -1;
  }
}

function safeArrayOwnGet(arr, index) {
  try {
    if (!Object.prototype.hasOwnProperty.call(arr, index)) {
      return { exists: false, value: undefined };
    }
    return { exists: true, value: arr[index] };
  } catch {
    return { exists: false, value: undefined };
  }
}

function safeString(value, fallback = '') {
  if (typeof value === 'string') return value;
  try {
    return String(value ?? fallback);
  } catch {
    return fallback;
  }
}

/**
 * Lowercases ASCII letters only so output length always equals input length
 * (avoids UTF-16 offset drift from characters like U+0130).
 */
function asciiLower(str) {
  return str.replace(/[A-Z]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) + 32)
  );
}

/**
 * Parses JSON safely, rejecting NUL bytes and lone surrogates (both raw and
 * JSON-escaped), and stripping prototype-pollution keys (__proto__,
 * constructor, prototype).
 */
export function parseSafeJson(text) {
  if (
    typeof text !== 'string' ||
    !text ||
    text.includes('\u0000') ||
    hasLoneSurrogate(text)
  ) {
    throw new SyntaxError('malformed JSON payload');
  }
  return JSON.parse(text, (key, value) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) return undefined;
    if (key.includes('\u0000') || hasLoneSurrogate(key)) {
      throw new SyntaxError('malformed JSON key');
    }
    if (
      typeof value === 'string' &&
      (value.includes('\u0000') || hasLoneSurrogate(value))
    ) {
      throw new SyntaxError('malformed JSON string value');
    }
    return value;
  });
}

/**
 * Parses a canonical unsigned integer in [min, max]; rejects -0, leading
 * zeros, non-safe integers, NaN, Infinity, and non-numeric strings.
 */
export function parseBoundedInt(raw, min, max) {
  if (typeof raw === 'string') {
    if (!CANONICAL_UINT_RE.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || Object.is(n, -0) || n < min || n > max) {
      return null;
    }
    return n;
  }
  if (typeof raw === 'number') {
    if (
      !Number.isSafeInteger(raw) ||
      Object.is(raw, -0) ||
      raw < min ||
      raw > max
    ) {
      return null;
    }
    return raw;
  }
  return null;
}

/** Bounds a numeric timeout in milliseconds to [1, MAX_TIMEOUT_MS]. */
export function normalizeTimeoutMs(raw, fallback = DEFAULT_TIMEOUT_S * 1000) {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    raw <= 0
  ) {
    return fallback;
  }
  const floored = Math.floor(raw);
  if (floored < 1) return fallback;
  return Math.min(floored, MAX_TIMEOUT_MS);
}

function isIpLiteralOrPrivateHost(hostname) {
  const lower = hostname.toLowerCase();
  if (!lower || lower.endsWith('.')) return true;
  if (lower.startsWith('[') || lower.includes(':')) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.arpa')
  ) {
    return true;
  }
  // Reject IPv4 dotted literals and numeric IPv4 encodings (decimal/octal/hex).
  if (/^\d+(?:\.\d+){0,3}$/.test(lower)) return true;
  if (/^0x[0-9a-f]+$/i.test(lower)) return true;
  const labels = lower.split('.');
  if (labels.length < 2) return true;
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) return true;
  }
  // Reject all-numeric TLD (classic IPv4 obfuscation).
  if (/^\d+$/.test(labels[labels.length - 1])) return true;
  return false;
}

/**
 * Checks whether a hostname is a valid public domain matching the allowlist.
 * Default allowlist accepts `rate.vn` and `*.rate.vn`.
 */
export function isAllowedHostname(hostname, allowedHosts = null) {
  if (typeof hostname !== 'string' || !hostname) return false;
  if (hasControlOrLoneSurrogate(hostname)) return false;
  const lower = hostname.toLowerCase();
  if (isIpLiteralOrPrivateHost(lower)) return false;

  if (allowedHosts === null || allowedHosts === undefined) {
    return lower === 'rate.vn' || lower.endsWith('.rate.vn');
  }

  const list = Array.isArray(allowedHosts) ? allowedHosts : [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = safeArrayOwnGet(list, i);
    if (!entry.exists || typeof entry.value !== 'string') continue;
    const pattern = entry.value.trim().toLowerCase();
    if (!pattern || hasControlOrLoneSurrogate(pattern)) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (
        suffix.length > 2 &&
        !isIpLiteralOrPrivateHost(suffix.slice(1)) &&
        lower.endsWith(suffix)
      ) {
        return true;
      }
    } else if (!isIpLiteralOrPrivateHost(pattern) && lower === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Validates --base-url: strict https, no credentials, no non-default port,
 * no control chars or lone surrogates, SSRF/IP rejection, and hostname
 * allowlist verification.
 */
export function parseBaseUrl(raw, allowedHosts = null) {
  if (typeof raw !== 'string' || !raw || hasControlOrLoneSurrogate(raw)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.origin === 'null') return null;
  if (url.port && url.port !== '443') return null;
  if (!isAllowedHostname(url.hostname, allowedHosts)) return null;
  if (hasControlOrLoneSurrogate(url.href)) return null;
  return new URL(url.origin);
}

/** Validates a same-origin https target URL against an approved base URL. */
export function validateSameOriginUrl(raw, baseUrl) {
  if (!(baseUrl instanceof URL)) return null;
  if (typeof raw !== 'string' || !raw || hasControlOrLoneSurrogate(raw)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw, baseUrl.href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.origin !== baseUrl.origin) return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  if (hasControlOrLoneSurrogate(url.href)) return null;
  return url;
}

const decodeCodePoint = (cp, invalidReplacement) => {
  if (!Number.isSafeInteger(cp) || cp < 0 || cp > 0x10ffff) {
    return invalidReplacement;
  }
  if (cp >= 0xd800 && cp <= 0xdfff) return invalidReplacement;
  return String.fromCodePoint(cp);
};

const decodeEntities = (s, { invalidReplacement = '\u0000' } = {}) => {
  if (typeof s !== 'string' || !s) return '';
  return s.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|(quot|apos|lt|gt|amp));/gi,
    (match, hex, dec, named) => {
      if (hex !== undefined) {
        return decodeCodePoint(parseInt(hex, 16), invalidReplacement);
      }
      if (dec !== undefined) {
        return decodeCodePoint(Number(dec), invalidReplacement);
      }
      const key = named.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key)
        ? NAMED_ENTITIES[key]
        : match;
    }
  );
};

function* scanTags(html, lower, name) {
  const open = `<${name}`;
  let from = 0;
  while (true) {
    const start = lower.indexOf(open, from);
    if (start < 0) return;
    const end = lower.indexOf('>', start);
    if (end < 0) return;
    from = end + 1;
    const next = lower.charCodeAt(start + open.length);
    if (next !== 32 && next !== 47 && next !== 62 && !(next >= 9 && next <= 13))
      continue;
    if (end - start <= MAX_TAG_LENGTH) yield html.slice(start, end + 1);
  }
}

function readAttr(tag, name) {
  const m = tag.match(
    new RegExp(
      `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>=\`]+))`,
      'i'
    )
  );
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? null;
}

/**
 * Discovers the first valid same-origin live product URL under
 * `/smartphones/<slug>` from `/smartphones` HTML. Strictly validates protocol,
 * origin, credentials, and slug format to prevent SSRF.
 */
export function discoverProductUrl(html, baseUrl) {
  const base =
    baseUrl instanceof URL ? baseUrl : parseBaseUrl(safeString(baseUrl));
  if (!base || typeof html !== 'string' || !html) return null;
  const safeHtml =
    html.length > MAX_BODY_CHARS ? html.slice(0, MAX_BODY_CHARS) : html;
  const lower = asciiLower(safeHtml);

  for (const tag of scanTags(safeHtml, lower, 'a')) {
    const rawHref = readAttr(tag, 'href');
    if (rawHref === null) continue;
    const trimmed = rawHref.trim();
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      hasControlOrLoneSurrogate(trimmed)
    )
      continue;
    if (
      /^(?:mailto|tel|javascript|data|sms|blob|vbscript|file|ftp):/i.test(
        trimmed
      )
    )
      continue;
    const decoded = decodeEntities(trimmed).trim();
    if (!decoded || hasControlOrLoneSurrogate(decoded)) continue;
    const resolved = validateSameOriginUrl(decoded, base);
    if (!resolved) continue;
    const m = PRODUCT_PATH_RE.exec(resolved.pathname);
    if (!m) continue;
    const slug = m[1];
    if (RESERVED_PRODUCT_SLUGS.has(slug)) continue;
    resolved.search = '';
    resolved.hash = '';
    return {
      path: resolved.pathname,
      url: resolved.href,
    };
  }
  return null;
}

/** Extracts all `<script type="application/ld+json">` raw text blocks linearly. */
export function extractJsonLdScripts(html) {
  if (typeof html !== 'string' || !html) return [];
  const safeHtml =
    html.length > MAX_BODY_CHARS ? html.slice(0, MAX_BODY_CHARS) : html;
  const lower = asciiLower(safeHtml);
  const blocks = [];
  let from = 0;

  while (true) {
    const start = lower.indexOf('<script', from);
    if (start < 0) break;
    const next = lower.charCodeAt(start + '<script'.length);
    if (next !== 32 && next !== 62 && !(next >= 9 && next <= 13)) {
      from = start + '<script'.length;
      continue;
    }
    const openEnd = lower.indexOf('>', start);
    if (openEnd < 0) break;
    const closeStart = lower.indexOf('</script>', openEnd + 1);
    if (closeStart < 0) break;
    from = closeStart + '</script>'.length;

    if (openEnd - start > MAX_TAG_LENGTH) continue;

    const openTag = safeHtml.slice(start, openEnd + 1);
    const typeAttr = readAttr(openTag, 'type');
    if (!typeAttr) continue;
    const mime = typeAttr.split(';')[0]?.trim().toLowerCase();
    if (mime !== 'application/ld+json') continue;

    blocks.push(safeHtml.slice(openEnd + 1, closeStart).trim());
  }
  return blocks;
}

function collectJsonLdNodes(value, out, depth = 0) {
  if (depth > MAX_JSON_DEPTH || !isObjectLike(value)) return;
  if (Array.isArray(value)) {
    const len = safeArrayLength(value);
    for (let i = 0; i < len; i += 1) {
      const entry = safeArrayOwnGet(value, i);
      if (entry.exists) collectJsonLdNodes(entry.value, out, depth + 1);
    }
    return;
  }
  out.push(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_JSON_KEYS.has(k)) continue;
    collectJsonLdNodes(safeOwnGet(value, k), out, depth + 1);
  }
}

function scanValueForFiveStarViolations(value, path, violations, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return;
  if (typeof value === 'string') {
    if (
      TEN_SCALE_LITERAL_RE.test(value) ||
      TEN_SCALE_BARE_RE.test(value) ||
      TEN_SCALE_PHRASE_RE.test(value)
    ) {
      violations.push(
        `10-point rating text in ${path}: ${sanitizeText(value, 120)}`
      );
    }
    return;
  }
  if (!isObjectLike(value)) return;
  if (Array.isArray(value)) {
    const len = safeArrayLength(value);
    for (let i = 0; i < len; i += 1) {
      const entry = safeArrayOwnGet(value, i);
      if (entry.exists) {
        scanValueForFiveStarViolations(
          entry.value,
          `${path}[${i}]`,
          violations,
          depth + 1
        );
      }
    }
    return;
  }

  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_JSON_KEYS.has(k)) continue;
    const v = safeOwnGet(value, k);
    const childPath = `${path}.${k}`;
    if (k === 'bestRating') {
      const num =
        typeof v === 'number'
          ? v
          : Number(safeString(v).trim().replace(',', '.'));
      if (Number.isFinite(num) && num > 5) {
        violations.push(`bestRating=${num} in ${childPath} (must be <= 5)`);
      }
    } else if (k === 'ratingValue') {
      const num =
        typeof v === 'number'
          ? v
          : Number(safeString(v).trim().replace(',', '.'));
      if (Number.isFinite(num) && num > 5) {
        violations.push(
          `ratingValue=${num} in ${childPath} (exceeds 5-star scale)`
        );
      }
    }
    scanValueForFiveStarViolations(v, childPath, violations, depth + 1);
  }
}

/**
 * Validates extracted JSON-LD script blocks for valid JSON, `@graph` presence,
 * and strict 5-star rating compliance (zero `bestRating: 10` or `/10` text).
 */
export function validateJsonLd(rawScripts) {
  const parseErrors = [];
  const types = new Set();
  const fiveStarViolations = [];
  let validBlockCount = 0;
  let hasGraph = false;

  const len = safeArrayLength(rawScripts);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(rawScripts, i);
    if (!entry.exists || typeof entry.value !== 'string') continue;
    const raw = entry.value;
    if (!raw) {
      parseErrors.push(`script[${i}] is empty`);
      continue;
    }
    let parsed;
    try {
      parsed = parseSafeJson(raw);
    } catch (err) {
      parseErrors.push(
        `script[${i}] invalid JSON: ${sanitizeText(safeString(err?.message ?? err), 120)}`
      );
      continue;
    }
    if (!isObjectLike(parsed)) {
      parseErrors.push(`script[${i}] JSON-LD root must be an object or array`);
      continue;
    }
    validBlockCount += 1;

    const graph = safeOwnGet(parsed, '@graph');
    if (Array.isArray(graph) && safeArrayLength(graph) > 0) {
      hasGraph = true;
    }

    const nodes = [];
    collectJsonLdNodes(parsed, nodes);
    for (const node of nodes) {
      const t = safeOwnGet(node, '@type');
      if (typeof t === 'string' && t.trim()) {
        types.add(sanitizeText(t.trim(), 64));
      } else if (Array.isArray(t)) {
        const tLen = safeArrayLength(t);
        for (let j = 0; j < tLen; j += 1) {
          const item = safeArrayOwnGet(t, j);
          if (
            item.exists &&
            typeof item.value === 'string' &&
            item.value.trim()
          ) {
            types.add(sanitizeText(item.value.trim(), 64));
          }
        }
      }
    }

    scanValueForFiveStarViolations(parsed, `jsonld[${i}]`, fiveStarViolations);
  }

  return {
    scriptCount: len > 0 ? len : 0,
    validBlockCount,
    hasGraph,
    types: [...types],
    parseErrors,
    fiveStarViolations,
    fiveStarOk: fiveStarViolations.length === 0,
  };
}

/**
 * Audits live HTML for HTTP 200, title, description, canonical, OpenGraph,
 * Twitter Card metadata, JSON-LD `@graph`, and strict 5-star JSON-LD hygiene.
 */
export function analyzeHtmlSeo(html, pageUrl, status = 200) {
  const issues = [];
  const httpOk = status === 200;
  if (!httpOk) {
    issues.push(`HTTP ${safeString(status, '0')}`);
  }

  const safeHtml =
    typeof html === 'string'
      ? html.length > MAX_BODY_CHARS
        ? html.slice(0, MAX_BODY_CHARS)
        : html
      : '';
  const lower = asciiLower(safeHtml);

  let title = null;
  let titleFrom = 0;
  while (true) {
    const titleStart = lower.indexOf('<title', titleFrom);
    if (titleStart < 0) break;
    const next = lower.charCodeAt(titleStart + '<title'.length);
    if (next !== 32 && next !== 62 && !(next >= 9 && next <= 13)) {
      titleFrom = titleStart + '<title'.length;
      continue;
    }
    const titleOpenEnd = lower.indexOf('>', titleStart);
    const titleClose =
      titleOpenEnd < 0 ? -1 : lower.indexOf('</title>', titleOpenEnd);
    if (titleClose >= 0) {
      const rawTitle = safeHtml.slice(titleOpenEnd + 1, titleClose).trim();
      const cleaned = sanitizeText(
        decodeEntities(rawTitle, { invalidReplacement: '' }),
        500
      ).trim();
      if (cleaned) title = cleaned;
    }
    break;
  }

  let description = null;
  let canonical = null;
  const og = Object.create(null);
  const twitter = Object.create(null);

  for (const tag of scanTags(safeHtml, lower, 'link')) {
    const rel = readAttr(tag, 'rel');
    if (rel && rel.trim().toLowerCase() === 'canonical') {
      const href = readAttr(tag, 'href');
      if (href !== null) {
        const trimmed = href.trim();
        if (trimmed && !hasControlOrLoneSurrogate(trimmed)) {
          const decoded = decodeEntities(trimmed).trim();
          if (decoded && !hasControlOrLoneSurrogate(decoded)) {
            canonical = decoded;
            break;
          }
        }
      }
    }
  }

  for (const tag of scanTags(safeHtml, lower, 'meta')) {
    const nameAttr = readAttr(tag, 'name')?.trim().toLowerCase() ?? '';
    const propAttr = readAttr(tag, 'property')?.trim().toLowerCase() ?? '';
    const contentRaw = readAttr(tag, 'content');
    if (contentRaw === null) continue;
    const content = sanitizeText(
      decodeEntities(contentRaw, { invalidReplacement: '' }),
      1000
    ).trim();
    if (!content) continue;

    if (nameAttr === 'description' && description === null) {
      description = content;
    }
    const key = propAttr || nameAttr;
    if (key.startsWith('og:') && og[key] === undefined) {
      og[key] = content;
    }
    if (key.startsWith('twitter:') && twitter[key] === undefined) {
      twitter[key] = content;
    }
  }

  const rawJsonLd = extractJsonLdScripts(safeHtml);
  const jsonLd = validateJsonLd(rawJsonLd);

  if (httpOk) {
    if (!title) issues.push('missing <title>');
    if (!description) issues.push('missing meta description');
    if (!canonical) {
      issues.push('missing canonical');
    } else {
      let pageOrigin = null;
      if (typeof pageUrl === 'string' && !hasControlOrLoneSurrogate(pageUrl)) {
        try {
          const parsed = new URL(pageUrl);
          if (parsed.protocol === 'https:' && parsed.origin !== 'null') {
            pageOrigin = new URL(parsed.origin);
          }
        } catch {
          pageOrigin = null;
        }
      }
      let canonicalValid = false;
      if (pageOrigin && /^https:\/\//i.test(canonical)) {
        const parsedCanonical = validateSameOriginUrl(canonical, pageOrigin);
        canonicalValid = parsedCanonical !== null;
      }
      if (!canonicalValid) {
        issues.push('canonical off-origin or invalid');
      }
    }
    if (!og['og:title'] || !og['og:description']) {
      issues.push('missing OpenGraph tags');
    }
    if (!twitter['twitter:card'] || !twitter['twitter:title']) {
      issues.push('missing Twitter tags');
    }
    if (jsonLd.parseErrors.length > 0) {
      issues.push('invalid JSON-LD');
    }
    if (!jsonLd.hasGraph) {
      issues.push('missing JSON-LD @graph');
    }
    if (!jsonLd.fiveStarOk) {
      issues.push('JSON-LD 5-star violation');
    }
  }

  return {
    status,
    httpOk,
    title,
    description,
    canonical,
    og: {
      title: og['og:title'] ?? null,
      description: og['og:description'] ?? null,
      image: og['og:image'] ?? null,
      url: og['og:url'] ?? null,
      type: og['og:type'] ?? null,
      ok: Boolean(og['og:title'] && og['og:description']),
    },
    twitter: {
      card: twitter['twitter:card'] ?? null,
      title: twitter['twitter:title'] ?? null,
      description: twitter['twitter:description'] ?? null,
      image: twitter['twitter:image'] ?? null,
      ok: Boolean(twitter['twitter:card'] && twitter['twitter:title']),
    },
    jsonLd,
    issues,
    ok: issues.length === 0,
  };
}

function safeReadHeader(headers, name) {
  if (!isObjectLike(headers)) return null;
  try {
    const getFn = headers.get;
    if (typeof getFn !== 'function') return null;
    const val = getFn.call(headers, name);
    return typeof val === 'string' ? sanitizeText(val, MAX_LOG_CHARS) : null;
  } catch {
    return null;
  }
}

async function safeCancelBody(body) {
  if (!isObjectLike(body)) return;
  try {
    const cancel = body.cancel;
    if (typeof cancel === 'function') {
      await cancel.call(body);
    }
  } catch {
    // ignore cancel errors
  }
}

/** Fetches a validated https URL with manual redirect handling and bounded body reads. */
export async function fetchHtml(url, opts = {}) {
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'), 30_000);
  const rawFetch = safeOwnGet(opts, 'fetchImpl');
  const fetchImpl = typeof rawFetch === 'function' ? rawFetch : fetch;

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,*/*',
      },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!isObjectLike(res)) {
      return { status: 0, html: '', location: null, error: 'invalid response' };
    }
    const rawStatus = safePropGet(res, 'status');
    const status =
      typeof rawStatus === 'number' &&
      Number.isInteger(rawStatus) &&
      rawStatus >= 100 &&
      rawStatus <= 599
        ? rawStatus
        : 0;
    const headers = safePropGet(res, 'headers');
    const location = safeReadHeader(headers, 'location');
    const body = safePropGet(res, 'body');

    if (status !== 200) {
      await safeCancelBody(body);
      return { status, html: '', location, error: null };
    }

    let html = '';
    const iterFn = isObjectLike(body)
      ? safePropGet(body, Symbol.asyncIterator)
      : null;
    if (typeof iterFn === 'function') {
      const decoder = new TextDecoder();
      for await (const chunk of body) {
        if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk)) {
          html += decoder.decode(chunk, { stream: true });
        } else if (typeof chunk === 'string') {
          html += chunk;
        }
        if (html.length > MAX_BODY_CHARS) break;
      }
      html += decoder.decode();
      await safeCancelBody(body);
    } else if (typeof safePropGet(res, 'text') === 'function') {
      const text = await res.text();
      html =
        typeof text === 'string' && text.length > MAX_BODY_CHARS
          ? text.slice(0, MAX_BODY_CHARS)
          : safeString(text);
    }
    return { status, html, location, error: null };
  } catch (err) {
    const name = typeof err?.name === 'string' ? err.name : '';
    const msg =
      name === 'TimeoutError'
        ? 'timeout'
        : sanitizeText(safeString(err?.message ?? err, 'fetch error'));
    return { status: 0, html: '', location: null, error: msg || 'fetch error' };
  }
}

/** Strips an API key and any `key=...` query param from log/error text. */
export function redactApiKey(text, apiKey = '') {
  let out = safeString(text);
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    out = out.split(apiKey).join('[REDACTED]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return sanitizeText(out, MAX_LOG_CHARS);
}

function sanitizeDiagnosticString(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return sanitizeText(value.replace(/[\r\n\t]+/g, ' '), maxLen)
    .replace(/[\u2013\u2014]/g, '-')
    .trim();
}

function readDiagnosticNode(rawNode) {
  if (!isObjectLike(rawNode)) return null;
  const nodeType = safeOwnGet(rawNode, 'type');
  if (typeof nodeType === 'string' && nodeType !== 'node') return null;
  const selector =
    sanitizeDiagnosticString(safeOwnGet(rawNode, 'selector'), 160) ||
    sanitizeDiagnosticString(safeOwnGet(rawNode, 'path'), 160);
  const snippet = sanitizeDiagnosticString(safeOwnGet(rawNode, 'snippet'), 160);
  const nodeLabel = sanitizeDiagnosticString(
    safeOwnGet(rawNode, 'nodeLabel'),
    120
  );
  if (!selector && !snippet && !nodeLabel) return null;
  return {
    selector: selector || null,
    snippet: snippet || null,
    nodeLabel: nodeLabel || null,
  };
}

function diagnosticNodeDedupKey(node) {
  if (node.selector || node.snippet) {
    return `${node.selector ?? ''}\u0000${node.snippet ?? ''}`;
  }
  return `\u0000label\u0000${node.nodeLabel ?? ''}`;
}

function collectLayoutShiftRows(rawItems, out) {
  const len = safeArrayLength(rawItems);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(rawItems, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const item = entry.value;
    const rawScore = safeOwnGet(item, 'score');
    const score =
      typeof rawScore === 'number' && Number.isFinite(rawScore) && rawScore >= 0
        ? rawScore
        : null;
    const node = readDiagnosticNode(safeOwnGet(item, 'node'));
    if (node) {
      out.push({
        score,
        selector: node.selector,
        snippet: node.snippet,
        nodeLabel: node.nodeLabel,
      });
    }
  }
}

/**
 * Extracts top layout-shift culprit elements from a Lighthouse Result (LHR).
 * Supports legacy `layout-shift-elements`, Lighthouse 13+ `layout-shifts`,
 * and `cls-culprits-insight` nested tables without double-counting.
 */
export function extractClsDiagnostics(lhr, maxItems = 5) {
  if (!isObjectLike(lhr)) return [];
  const cap = parseBoundedInt(maxItems, 1, 20) ?? 5;
  const audits = safeOwnGet(lhr, 'audits');
  if (!isObjectLike(audits)) return [];

  const rows = [];
  for (const auditId of ['layout-shift-elements', 'layout-shifts']) {
    const audit = safeOwnGet(audits, auditId);
    const details = safeOwnGet(audit, 'details');
    const items = safeOwnGet(details, 'items');
    collectLayoutShiftRows(items, rows);
    if (rows.length > 0) break;
  }

  if (rows.length === 0) {
    const insight = safeOwnGet(audits, 'cls-culprits-insight');
    const details = safeOwnGet(insight, 'details');
    const sections = safeOwnGet(details, 'items');
    const secLen = safeArrayLength(sections);
    for (let i = 0; i < secLen; i += 1) {
      const sEntry = safeArrayOwnGet(sections, i);
      if (!sEntry.exists || !isObjectLike(sEntry.value)) continue;
      const sectionItems = safeOwnGet(sEntry.value, 'items');
      collectLayoutShiftRows(sectionItems, rows);
    }
    if (rows.length === 0) {
      collectLayoutShiftRows(sections, rows);
    }
  }

  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  const seen = new Set();
  const deduped = [];
  for (const row of rows) {
    const key = diagnosticNodeDedupKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(row);
    if (deduped.length >= cap) break;
  }
  return deduped;
}

/**
 * Extracts failing accessibility audit IDs and top offending DOM snippets
 * from a Lighthouse Result (LHR) when accessibility is below 100.
 */
export function extractAccessibilityDiagnostics(
  lhr,
  maxAudits = 10,
  maxNodesPerAudit = 5
) {
  if (!isObjectLike(lhr)) return [];
  const auditCap = parseBoundedInt(maxAudits, 1, 50) ?? 10;
  const nodeCap = parseBoundedInt(maxNodesPerAudit, 1, 20) ?? 5;
  const categories = safeOwnGet(lhr, 'categories');
  const a11yCat = safeOwnGet(categories, 'accessibility');
  const auditRefs = safeOwnGet(a11yCat, 'auditRefs');
  const audits = safeOwnGet(lhr, 'audits');
  const refLen = safeArrayLength(auditRefs);
  if (refLen <= 0 || !isObjectLike(audits)) return [];

  const failing = [];
  const seenAuditIds = new Set();
  for (let i = 0; i < refLen; i += 1) {
    const refEntry = safeArrayOwnGet(auditRefs, i);
    if (!refEntry.exists || !isObjectLike(refEntry.value)) continue;
    const rawId = safeOwnGet(refEntry.value, 'id');
    const id = sanitizeDiagnosticString(rawId, 80);
    if (!id || seenAuditIds.has(id)) continue;

    const audit = safeOwnGet(audits, id);
    if (!isObjectLike(audit)) continue;
    const mode = safeOwnGet(audit, 'scoreDisplayMode');
    if (
      mode === 'notApplicable' ||
      mode === 'manual' ||
      mode === 'informative'
    ) {
      continue;
    }
    const rawScore = safeOwnGet(audit, 'score');
    if (
      typeof rawScore !== 'number' ||
      !Number.isFinite(rawScore) ||
      rawScore < 0 ||
      rawScore >= 1
    ) {
      continue;
    }

    seenAuditIds.add(id);
    const rawWeight = safeOwnGet(refEntry.value, 'weight');
    const weight =
      typeof rawWeight === 'number' &&
      Number.isFinite(rawWeight) &&
      rawWeight >= 0
        ? rawWeight
        : 0;
    const title = sanitizeDiagnosticString(safeOwnGet(audit, 'title'), 160);
    const details = safeOwnGet(audit, 'details');
    const detailItems = safeOwnGet(details, 'items');
    const itemLen = safeArrayLength(detailItems);
    const items = [];
    const seenNodes = new Set();

    for (let j = 0; j < itemLen; j += 1) {
      const dEntry = safeArrayOwnGet(detailItems, j);
      if (!dEntry.exists || !isObjectLike(dEntry.value)) continue;
      const rawItem = dEntry.value;
      const nodeObj = safeOwnGet(rawItem, 'node') ?? rawItem;
      const node = readDiagnosticNode(nodeObj);
      if (!node) continue;
      const explanation =
        sanitizeDiagnosticString(safeOwnGet(nodeObj, 'explanation'), 260) ||
        sanitizeDiagnosticString(safeOwnGet(rawItem, 'explanation'), 260);
      const nodeKey = diagnosticNodeDedupKey(node);
      if (seenNodes.has(nodeKey)) continue;
      seenNodes.add(nodeKey);
      items.push({
        selector: node.selector,
        snippet: node.snippet,
        nodeLabel: node.nodeLabel,
        explanation: explanation || null,
      });
      if (items.length >= nodeCap) break;
    }

    failing.push({
      id,
      title: title || id,
      weight,
      score: rawScore,
      items,
    });
  }

  failing.sort((a, b) =>
    b.weight !== a.weight ? b.weight - a.weight : a.id.localeCompare(b.id)
  );
  return failing.slice(0, auditCap);
}

/** Parses a Lighthouse Result (LHR) object from local Lighthouse or PSI v5. */
export function parseLighthouseReport(lhr) {
  if (!isObjectLike(lhr)) {
    return {
      scores: {
        performance: null,
        accessibility: null,
        bestPractices: null,
        seo: null,
      },
      metrics: {
        lcpMs: null,
        tbtMs: null,
        cls: null,
        fcpMs: null,
        speedIndexMs: null,
      },
      diagnostics: {
        layoutShiftElements: [],
        failingAccessibilityAudits: [],
      },
      runtimeError: 'missing lighthouseResult payload',
    };
  }

  const runtimeErr = safeOwnGet(lhr, 'runtimeError');
  const runtimeErrCode = isObjectLike(runtimeErr)
    ? sanitizeText(safeString(safeOwnGet(runtimeErr, 'code')), 64)
    : '';
  const runtimeErrMsg =
    isObjectLike(runtimeErr) && runtimeErrCode !== 'NO_ERROR'
      ? sanitizeText(safeString(safeOwnGet(runtimeErr, 'message')), 200) ||
        runtimeErrCode
      : null;

  const categories = safeOwnGet(lhr, 'categories');
  const readScore = (key) => {
    const cat = safeOwnGet(categories, key);
    const raw = safeOwnGet(cat, 'score');
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      raw < 0 ||
      raw > 1
    ) {
      return null;
    }
    return Math.round(raw * 100);
  };

  const audits = safeOwnGet(lhr, 'audits');
  const readMetric = (key) => {
    const audit = safeOwnGet(audits, key);
    const raw = safeOwnGet(audit, 'numericValue');
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      return null;
    }
    return raw;
  };

  const accessibilityScore = readScore('accessibility');
  const cls = readMetric('cumulative-layout-shift');
  const layoutShiftElements =
    cls !== null && cls > CLS_DIAGNOSTIC_THRESHOLD
      ? extractClsDiagnostics(lhr)
      : [];
  const failingAccessibilityAudits =
    accessibilityScore !== null &&
    accessibilityScore < A11Y_DIAGNOSTIC_THRESHOLD
      ? extractAccessibilityDiagnostics(lhr)
      : [];

  return {
    scores: {
      performance: readScore('performance'),
      accessibility: accessibilityScore,
      bestPractices: readScore('best-practices'),
      seo: readScore('seo'),
    },
    metrics: {
      lcpMs: readMetric('largest-contentful-paint'),
      tbtMs: readMetric('total-blocking-time'),
      cls,
      fcpMs: readMetric('first-contentful-paint'),
      speedIndexMs: readMetric('speed-index'),
    },
    diagnostics: {
      layoutShiftElements,
      failingAccessibilityAudits,
    },
    runtimeError: runtimeErrMsg || null,
  };
}

/** Parses a Google PageSpeed Insights v5 JSON response. */
export function parsePsiResponse(payload) {
  if (!isObjectLike(payload)) {
    return {
      ...parseLighthouseReport(null),
      fieldCategory: null,
    };
  }
  const apiError = safeOwnGet(payload, 'error');
  if (isObjectLike(apiError)) {
    const msg = sanitizeText(
      safeString(safeOwnGet(apiError, 'message'), 'PSI API error'),
      200
    );
    return {
      ...parseLighthouseReport(null),
      runtimeError: msg || 'PSI API error',
      fieldCategory: null,
    };
  }
  const parsed = parseLighthouseReport(safeOwnGet(payload, 'lighthouseResult'));
  const loadingExp = safeOwnGet(payload, 'loadingExperience');
  const rawCat = safeOwnGet(loadingExp, 'overall_category');
  const fieldCategory =
    typeof rawCat === 'string' && rawCat.trim()
      ? sanitizeText(rawCat.trim(), 32)
      : null;
  return {
    ...parsed,
    fieldCategory,
  };
}

/** Builds argument array for `npx --yes lighthouse@<pinned>` (no shell interpolation). */
export function buildLighthouseArgs(url, formFactor, outputPath) {
  if (typeof url !== 'string' || !url || hasControlOrLoneSurrogate(url)) {
    throw new TypeError('invalid Lighthouse target URL');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError('invalid Lighthouse target URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.origin === 'null'
  ) {
    throw new TypeError(
      'Lighthouse target URL must be https without credentials'
    );
  }
  if (formFactor !== 'mobile' && formFactor !== 'desktop') {
    throw new TypeError(`unsupported formFactor: ${safeString(formFactor)}`);
  }
  if (
    typeof outputPath !== 'string' ||
    !outputPath ||
    hasControlOrLoneSurrogate(outputPath)
  ) {
    throw new TypeError('invalid Lighthouse output path');
  }
  const args = [
    '--yes',
    LIGHTHOUSE_PACKAGE,
    parsed.href,
    '--output=json',
    `--output-path=${outputPath}`,
    '--only-categories=performance,accessibility,best-practices,seo',
    '--chrome-flags=--headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu',
    '--quiet',
  ];
  if (formFactor === 'desktop') {
    args.push('--preset=desktop');
  }
  return args;
}

/** Resolves Playwright Chromium or CHROME_PATH executable without shelling out. */
export async function resolveChromePath(env = process.env, opts = {}) {
  const existsFn =
    typeof safeOwnGet(opts, 'existsSyncFn') === 'function'
      ? opts.existsSyncFn
      : existsSync;
  const rawEnvPath = safeOwnGet(env, 'CHROME_PATH');
  if (
    typeof rawEnvPath === 'string' &&
    rawEnvPath.trim() &&
    !hasControlOrLoneSurrogate(rawEnvPath)
  ) {
    const candidate = rawEnvPath.trim();
    if (existsFn(candidate)) return candidate;
  }

  const loader =
    typeof safeOwnGet(opts, 'playwrightLoader') === 'function'
      ? opts.playwrightLoader
      : () => import('playwright');
  try {
    const pw = await loader();
    const execPath = pw?.chromium?.executablePath?.();
    if (
      typeof execPath === 'string' &&
      execPath.trim() &&
      !hasControlOrLoneSurrogate(execPath) &&
      existsFn(execPath)
    ) {
      return execPath;
    }
  } catch {
    // Playwright unavailable or Chromium not installed.
  }
  return null;
}

/** Executes local Lighthouse via execFileSync with array args and CHROME_PATH. */
export function runLocalLighthouse(url, formFactor, opts = {}) {
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'));
  const chromePath = safeOwnGet(opts, 'chromePath');
  const execFn =
    typeof safeOwnGet(opts, 'execFileSyncFn') === 'function'
      ? opts.execFileSyncFn
      : execFileSync;

  const tmpDir = mkdtempSync(join(tmpdir(), 'rate-lighthouse-'));
  const outPath = join(tmpDir, `${formFactor}.json`);
  const envApiKey = safeOwnGet(process.env, 'PAGESPEED_API_KEY') ?? '';
  try {
    const args = buildLighthouseArgs(url, formFactor, outPath);
    const childEnv = { ...process.env };
    delete childEnv.PAGESPEED_API_KEY;
    if (
      typeof chromePath === 'string' &&
      chromePath &&
      !hasControlOrLoneSurrogate(chromePath)
    ) {
      childEnv.CHROME_PATH = chromePath;
    }
    execFn('npx', args, {
      env: childEnv,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const raw = readFileSync(outPath, 'utf8');
    const lhr = parseSafeJson(raw);
    const parsed = parseLighthouseReport(lhr);
    return {
      engine: 'lighthouse',
      formFactor,
      ...parsed,
      error: parsed.runtimeError
        ? redactApiKey(parsed.runtimeError, envApiKey)
        : null,
    };
  } catch (err) {
    const stderr = redactApiKey(safeString(err?.stderr), envApiKey).slice(
      0,
      300
    );
    const msg = redactApiKey(
      safeString(err?.message ?? err, 'lighthouse error'),
      envApiKey
    );
    return {
      engine: 'lighthouse',
      formFactor,
      ...parseLighthouseReport(null),
      error: stderr ? `${msg}: ${stderr}` : msg,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Builds a Google PageSpeed Insights v5 request URL safely. */
export function buildPsiUrl(targetUrl, formFactor, apiKey) {
  if (
    typeof targetUrl !== 'string' ||
    !targetUrl ||
    hasControlOrLoneSurrogate(targetUrl)
  ) {
    throw new TypeError('invalid PSI target URL');
  }
  if (formFactor !== 'mobile' && formFactor !== 'desktop') {
    throw new TypeError(`unsupported PSI strategy: ${safeString(formFactor)}`);
  }
  if (
    typeof apiKey !== 'string' ||
    !apiKey ||
    hasControlOrLoneSurrogate(apiKey)
  ) {
    throw new TypeError('invalid PSI API key');
  }
  const u = new URL(PSI_ENDPOINT);
  u.searchParams.set('url', targetUrl);
  u.searchParams.set('strategy', formFactor);
  u.searchParams.append('category', 'performance');
  u.searchParams.append('category', 'accessibility');
  u.searchParams.append('category', 'best-practices');
  u.searchParams.append('category', 'seo');
  u.searchParams.set('key', apiKey);
  return u.href;
}

/** Calls Google PageSpeed Insights API v5 without ever exposing apiKey in errors/logs. */
export async function runPsiAudit(targetUrl, formFactor, apiKey, opts = {}) {
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'));
  const rawFetch = safeOwnGet(opts, 'fetchImpl');
  const fetchImpl = typeof rawFetch === 'function' ? rawFetch : fetch;

  let psiUrl;
  try {
    psiUrl = buildPsiUrl(targetUrl, formFactor, apiKey);
  } catch (err) {
    return {
      engine: 'psi',
      formFactor,
      ...parseLighthouseReport(null),
      fieldCategory: null,
      error: redactApiKey(err?.message ?? err, apiKey),
    };
  }

  try {
    const res = await fetchImpl(psiUrl, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!isObjectLike(res)) {
      return {
        engine: 'psi',
        formFactor,
        ...parseLighthouseReport(null),
        fieldCategory: null,
        error: 'invalid PSI response',
      };
    }
    const status = safePropGet(res, 'status');
    const rawText =
      typeof safePropGet(res, 'text') === 'function' ? await res.text() : '';
    let payload = null;
    try {
      payload = rawText ? parseSafeJson(rawText) : null;
    } catch {
      payload = null;
    }
    if (status !== 200) {
      const apiMsg = safeOwnGet(safeOwnGet(payload, 'error'), 'message');
      const detail = apiMsg
        ? redactApiKey(apiMsg, apiKey)
        : `PSI HTTP ${safeString(status, '0')}`;
      return {
        engine: 'psi',
        formFactor,
        ...parseLighthouseReport(null),
        fieldCategory: null,
        error: detail,
      };
    }
    const parsed = parsePsiResponse(payload);
    return {
      engine: 'psi',
      formFactor,
      ...parsed,
      error: parsed.runtimeError
        ? redactApiKey(parsed.runtimeError, apiKey)
        : null,
    };
  } catch (err) {
    const name = typeof err?.name === 'string' ? err.name : '';
    const msg =
      name === 'TimeoutError'
        ? 'PSI timeout'
        : redactApiKey(err?.message ?? err, apiKey) || 'PSI error';
    return {
      engine: 'psi',
      formFactor,
      ...parseLighthouseReport(null),
      fieldCategory: null,
      error: msg,
    };
  }
}

export function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatCls(cls) {
  if (typeof cls !== 'number' || !Number.isFinite(cls) || cls < 0) return '-';
  return cls.toFixed(3);
}

export function formatScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '-';
  return String(Math.round(score));
}

export function escapeMarkdownCell(value, maxLen = 120) {
  const normalized = safeString(value).replace(/[\r\n\t]+/g, ' ');
  return sanitizeText(normalized, maxLen)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\u2013\u2014]/g, '-')
    .trim();
}

function formatSeoCell(seoAudit) {
  if (!isObjectLike(seoAudit)) return 'FAIL (no data)';
  const issues = safeOwnGet(seoAudit, 'issues');
  const len = safeArrayLength(issues);
  if (len === 0) {
    return 'PASS (@graph, 5-star)';
  }
  const parts = [];
  for (let i = 0; i < Math.min(len, 3); i += 1) {
    const entry = safeArrayOwnGet(issues, i);
    if (entry.exists && typeof entry.value === 'string') {
      parts.push(entry.value);
    }
  }
  const suffix = len > 3 ? ` (+${len - 3})` : '';
  return `FAIL: ${parts.join(', ')}${suffix}`;
}

/** Evaluates benchmark results against SEO threshold and HTML/JSON-LD health. */
export function evaluateBenchmark(report, opts = {}) {
  const minSeo =
    parseBoundedInt(safeOwnGet(opts, 'minSeo'), 0, 100) ?? DEFAULT_MIN_SEO;
  const failures = [];
  const routes = safeOwnGet(report, 'routes');
  const routeLen = safeArrayLength(routes);

  if (routeLen <= 0) {
    failures.push('no routes audited');
    return { passed: false, minSeo, failures };
  }

  for (let i = 0; i < routeLen; i += 1) {
    const entry = safeArrayOwnGet(routes, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const route = entry.value;
    const routePath = sanitizeText(
      safeString(safeOwnGet(route, 'path'), '?'),
      200
    );
    const seoAudit = safeOwnGet(route, 'seoAudit');
    const seoIssues = safeOwnGet(seoAudit, 'issues');
    const issueLen = safeArrayLength(seoIssues);
    if (issueLen > 0) {
      for (let j = 0; j < issueLen; j += 1) {
        const item = safeArrayOwnGet(seoIssues, j);
        if (item.exists && typeof item.value === 'string') {
          failures.push(`${routePath} [SEO/HTML]: ${item.value}`);
        }
      }
    }

    const runs = safeOwnGet(route, 'runs');
    const runLen = safeArrayLength(runs);
    if (runLen <= 0) {
      failures.push(`${routePath}: no Lighthouse/PSI runs recorded`);
      continue;
    }
    for (let j = 0; j < runLen; j += 1) {
      const rEntry = safeArrayOwnGet(runs, j);
      if (!rEntry.exists || !isObjectLike(rEntry.value)) continue;
      const run = rEntry.value;
      const ff = sanitizeText(
        safeString(safeOwnGet(run, 'formFactor'), '?'),
        32
      );
      const err = safeOwnGet(run, 'error');
      if (typeof err === 'string' && err) {
        failures.push(`${routePath} [${ff}]: ${err}`);
        continue;
      }
      const seoScore = safeOwnGet(safeOwnGet(run, 'scores'), 'seo');
      if (typeof seoScore !== 'number' || !Number.isFinite(seoScore)) {
        failures.push(`${routePath} [${ff}]: missing SEO score`);
      } else if (seoScore < minSeo) {
        failures.push(
          `${routePath} [${ff}]: SEO score ${seoScore} is below minimum ${minSeo}`
        );
      }
    }
  }

  return {
    passed: failures.length === 0,
    minSeo,
    failures,
  };
}

function formatInlineCode(value, maxLen = 140) {
  return sanitizeDiagnosticString(safeString(value), maxLen).replace(/`/g, "'");
}

function collectDiagnosticLines(report) {
  const out = [];
  const routes = safeOwnGet(report, 'routes');
  const routeLen = safeArrayLength(routes);
  for (let i = 0; i < routeLen; i += 1) {
    const entry = safeArrayOwnGet(routes, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const route = entry.value;
    const routePath = formatInlineCode(safeOwnGet(route, 'path') ?? '?', 200);
    const runs = safeOwnGet(route, 'runs');
    const runLen = safeArrayLength(runs);
    for (let j = 0; j < runLen; j += 1) {
      const rEntry = safeArrayOwnGet(runs, j);
      if (!rEntry.exists || !isObjectLike(rEntry.value)) continue;
      const run = rEntry.value;
      const ff =
        sanitizeDiagnosticString(
          safeString(safeOwnGet(run, 'formFactor') ?? '-'),
          32
        ).replace(/[[\]`]/g, '') || '-';
      const scores = safeOwnGet(run, 'scores');
      const metrics = safeOwnGet(run, 'metrics');
      const diagnostics = safeOwnGet(run, 'diagnostics');
      const cls = safeOwnGet(metrics, 'cls');
      const a11y = safeOwnGet(scores, 'accessibility');

      if (
        typeof cls === 'number' &&
        Number.isFinite(cls) &&
        cls > CLS_DIAGNOSTIC_THRESHOLD
      ) {
        const shifts = safeOwnGet(diagnostics, 'layoutShiftElements');
        const shiftLen = safeArrayLength(shifts);
        const shiftParts = [];
        for (let k = 0; k < shiftLen && shiftParts.length < 5; k += 1) {
          const sEntry = safeArrayOwnGet(shifts, k);
          if (!sEntry.exists || !isObjectLike(sEntry.value)) continue;
          const s = sEntry.value;
          const sScore = formatCls(safeOwnGet(s, 'score'));
          const selector = formatInlineCode(
            safeOwnGet(s, 'selector') ?? '',
            120
          );
          const snippet = formatInlineCode(safeOwnGet(s, 'snippet') ?? '', 120);
          const nodeLabel = formatInlineCode(
            safeOwnGet(s, 'nodeLabel') ?? '',
            100
          );
          const target =
            selector && snippet
              ? `\`${selector}\` (\`${snippet}\`)`
              : selector
                ? `\`${selector}\``
                : snippet
                  ? `\`${snippet}\``
                  : nodeLabel
                    ? `\`${nodeLabel}\``
                    : 'unknown element';
          shiftParts.push(`${sScore} ${target}`);
        }
        const detail =
          shiftParts.length > 0
            ? shiftParts.join('; ')
            : 'no layout-shift elements reported';
        out.push(
          `- \`${routePath}\` [${ff}] CLS \`${formatCls(cls)}\` (> ${CLS_DIAGNOSTIC_THRESHOLD}): ${detail}`
        );
      }

      if (
        typeof a11y === 'number' &&
        Number.isFinite(a11y) &&
        Math.round(a11y) < A11Y_DIAGNOSTIC_THRESHOLD
      ) {
        const failingAudits = safeOwnGet(
          diagnostics,
          'failingAccessibilityAudits'
        );
        const failLen = safeArrayLength(failingAudits);
        if (failLen > 0) {
          const auditParts = [];
          for (let k = 0; k < failLen && auditParts.length < 5; k += 1) {
            const fEntry = safeArrayOwnGet(failingAudits, k);
            if (!fEntry.exists || !isObjectLike(fEntry.value)) continue;
            const audit = fEntry.value;
            const auditId = formatInlineCode(
              safeOwnGet(audit, 'id') ?? 'unknown',
              80
            );
            const items = safeOwnGet(audit, 'items');
            const itemLen = safeArrayLength(items);
            const sampleParts = [];
            let validNodeCount = 0;
            for (let m = 0; m < itemLen; m += 1) {
              const nEntry = safeArrayOwnGet(items, m);
              if (!nEntry.exists || !isObjectLike(nEntry.value)) continue;
              const node = nEntry.value;
              const snippet = formatInlineCode(
                safeOwnGet(node, 'snippet') ?? '',
                120
              );
              const selector = formatInlineCode(
                safeOwnGet(node, 'selector') ?? '',
                120
              );
              const nodeLabel = formatInlineCode(
                safeOwnGet(node, 'nodeLabel') ?? '',
                100
              );
              if (!snippet && !selector && !nodeLabel) continue;
              validNodeCount += 1;
              if (sampleParts.length < 2) {
                if (snippet && selector) {
                  sampleParts.push(`\`${snippet}\` at \`${selector}\``);
                } else if (snippet) {
                  sampleParts.push(`\`${snippet}\``);
                } else if (selector) {
                  sampleParts.push(`\`${selector}\``);
                } else {
                  sampleParts.push(`\`${nodeLabel}\``);
                }
              }
            }
            const extra =
              validNodeCount > 2 ? ` (+${validNodeCount - 2} more)` : '';
            auditParts.push(
              sampleParts.length > 0
                ? `\`${auditId}\` (${sampleParts.join(', ')}${extra})`
                : `\`${auditId}\``
            );
          }
          if (auditParts.length > 0) {
            out.push(
              `- \`${routePath}\` [${ff}] Accessibility \`${formatScore(a11y)}\` (< ${A11Y_DIAGNOSTIC_THRESHOLD}): ${auditParts.join('; ')}`
            );
          }
        }
      }
    }
  }
  return out;
}

/** Formats a Markdown summary table suitable for $GITHUB_STEP_SUMMARY. */
export function formatMarkdownSummary(report, evaluation) {
  const baseUrl = escapeMarkdownCell(
    safeOwnGet(report, 'baseUrl') ?? DEFAULT_BASE_URL
  );
  const generatedAt = escapeMarkdownCell(
    safeOwnGet(report, 'generatedAt') ?? new Date().toISOString()
  );
  const engine = escapeMarkdownCell(
    safeOwnGet(report, 'engine') ?? 'lighthouse'
  );
  const evalResult = evaluation ?? evaluateBenchmark(report);
  const statusBadge = evalResult.passed ? 'PASS' : 'FAIL';

  const lines = [
    `## Weekly Lighthouse & SEO Benchmark (${statusBadge})`,
    '',
    `- **Target:** \`${baseUrl}\``,
    `- **Engine:** \`${engine}\``,
    `- **Timestamp:** \`${generatedAt}\``,
    `- **Min SEO Score:** \`${evalResult.minSeo}\``,
    '',
    '| Route | Form Factor | Perf | A11y | BP | SEO | LCP | TBT | CLS | JSON-LD / Meta |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];

  const routes = safeOwnGet(report, 'routes');
  const routeLen = safeArrayLength(routes);
  for (let i = 0; i < routeLen; i += 1) {
    const entry = safeArrayOwnGet(routes, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const route = entry.value;
    const routePath = escapeMarkdownCell(safeOwnGet(route, 'path') ?? '?');
    const seoCell = escapeMarkdownCell(
      formatSeoCell(safeOwnGet(route, 'seoAudit'))
    );
    const runs = safeOwnGet(route, 'runs');
    const runLen = safeArrayLength(runs);
    if (runLen <= 0) {
      lines.push(
        `| \`${routePath}\` | - | - | - | - | - | - | - | - | ${seoCell} |`
      );
      continue;
    }
    for (let j = 0; j < runLen; j += 1) {
      const rEntry = safeArrayOwnGet(runs, j);
      if (!rEntry.exists || !isObjectLike(rEntry.value)) continue;
      const run = rEntry.value;
      const ff = escapeMarkdownCell(safeOwnGet(run, 'formFactor') ?? '-');
      const scores = safeOwnGet(run, 'scores');
      const metrics = safeOwnGet(run, 'metrics');
      const err = safeOwnGet(run, 'error');
      const cellMeta =
        typeof err === 'string' && err
          ? escapeMarkdownCell(`ERROR: ${err}`)
          : seoCell;
      lines.push(
        `| \`${routePath}\` | ${ff} | ${formatScore(safeOwnGet(scores, 'performance'))} | ${formatScore(safeOwnGet(scores, 'accessibility'))} | ${formatScore(safeOwnGet(scores, 'bestPractices'))} | ${formatScore(safeOwnGet(scores, 'seo'))} | ${formatMs(safeOwnGet(metrics, 'lcpMs'))} | ${formatMs(safeOwnGet(metrics, 'tbtMs'))} | ${formatCls(safeOwnGet(metrics, 'cls'))} | ${cellMeta} |`
      );
    }
  }

  const diagnosticLines = collectDiagnosticLines(report);
  if (diagnosticLines.length > 0) {
    lines.push('', '### Diagnostics', '');
    for (const d of diagnosticLines) {
      lines.push(d);
    }
  }

  const warnings = safeOwnGet(report, 'warnings');
  const warnLen = safeArrayLength(warnings);
  if (warnLen > 0) {
    lines.push('', '### Warnings', '');
    for (let i = 0; i < warnLen; i += 1) {
      const w = safeArrayOwnGet(warnings, i);
      if (w.exists && typeof w.value === 'string') {
        lines.push(`- ${escapeMarkdownCell(w.value, 300)}`);
      }
    }
  }

  if (evalResult.failures.length > 0) {
    lines.push('', '### Findings', '');
    for (const f of evalResult.failures) {
      lines.push(`- ${escapeMarkdownCell(f, 300)}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/** Parses and validates CLI arguments; returns `{ error }` on invalid input. */
export function parseCliArgs(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'base-url': { type: 'string', default: DEFAULT_BASE_URL },
        'allowed-hosts': { type: 'string' },
        'use-psi': { type: 'boolean', default: false },
        json: { type: 'string' },
        summary: { type: 'string' },
        'min-seo': { type: 'string', default: String(DEFAULT_MIN_SEO) },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
        'fail-on-error': { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    return {
      error: sanitizeText(safeString(err?.message ?? err), MAX_LOG_CHARS),
    };
  }

  let allowedHosts = null;
  if (values['allowed-hosts'] !== undefined) {
    if (
      !values['allowed-hosts'].trim() ||
      hasControlOrLoneSurrogate(values['allowed-hosts'])
    ) {
      return { error: '--allowed-hosts is invalid' };
    }
    allowedHosts = values['allowed-hosts']
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (allowedHosts.length === 0) {
      return { error: '--allowed-hosts must contain at least one hostname' };
    }
  }

  const base = parseBaseUrl(values['base-url'], allowedHosts);
  if (!base) {
    return {
      error: `--base-url must be an allowed https origin without credentials or private IPs: ${sanitizeText(values['base-url'], MAX_LOG_CHARS)}`,
    };
  }

  const minSeo = parseBoundedInt(values['min-seo'], 0, 100);
  if (minSeo === null) {
    return { error: '--min-seo must be a whole number from 0 to 100' };
  }

  const timeoutS = parseBoundedInt(values.timeout, 1, MAX_TIMEOUT_S);
  if (timeoutS === null) {
    return {
      error: `--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`,
    };
  }

  if (values.json !== undefined) {
    if (!values.json.trim() || hasControlOrLoneSurrogate(values.json)) {
      return { error: '--json path is invalid' };
    }
  }

  if (values.summary !== undefined) {
    if (!values.summary.trim() || hasControlOrLoneSurrogate(values.summary)) {
      return { error: '--summary path is invalid' };
    }
  }

  return {
    base,
    allowedHosts,
    usePsi: Boolean(values['use-psi']),
    json: values.json?.trim(),
    summary: values.summary?.trim(),
    minSeo,
    timeoutS,
    failOnError: Boolean(values['fail-on-error']),
  };
}

/** Runs the full benchmark suite across core routes + 1 live discovered product route. */
export async function runBenchmark(config, deps = {}) {
  const base = config.base;
  const timeoutMs = normalizeTimeoutMs(config.timeoutS * 1000);
  const fetchHtmlFn =
    typeof safeOwnGet(deps, 'fetchHtmlFn') === 'function'
      ? deps.fetchHtmlFn
      : fetchHtml;
  const runLocalFn =
    typeof safeOwnGet(deps, 'runLocalLighthouseFn') === 'function'
      ? deps.runLocalLighthouseFn
      : runLocalLighthouse;
  const runPsiFn =
    typeof safeOwnGet(deps, 'runPsiAuditFn') === 'function'
      ? deps.runPsiAuditFn
      : runPsiAudit;
  const resolveChromeFn =
    typeof safeOwnGet(deps, 'resolveChromePathFn') === 'function'
      ? deps.resolveChromePathFn
      : resolveChromePath;
  const env = isObjectLike(safeOwnGet(deps, 'env')) ? deps.env : process.env;
  const nowIso =
    typeof safeOwnGet(deps, 'nowIso') === 'string'
      ? deps.nowIso
      : new Date().toISOString();

  const rawApiKey = safeOwnGet(env, 'PAGESPEED_API_KEY');
  const apiKey =
    typeof rawApiKey === 'string' &&
    rawApiKey.trim() &&
    !hasControlOrLoneSurrogate(rawApiKey)
      ? rawApiKey.trim()
      : '';

  const warnings = [];
  const activeEngine = config.usePsi && apiKey ? 'psi' : 'lighthouse';
  if (config.usePsi && !apiKey) {
    warnings.push(
      'PAGESPEED_API_KEY is not set; falling back to local Chromium Lighthouse.'
    );
  }

  let chromePath = null;
  if (activeEngine === 'lighthouse') {
    chromePath = await resolveChromeFn(env);
  }

  const routePaths = [...DEFAULT_CORE_ROUTES];
  const htmlCache = new Map();

  // Fetch /smartphones first so we can auto-discover one live product route.
  const smartphonesUrl = validateSameOriginUrl('/smartphones', base);
  if (smartphonesUrl) {
    const res = await fetchHtmlFn(smartphonesUrl.href, { timeoutMs });
    htmlCache.set('/smartphones', res);
    if (res.status === 200 && res.html) {
      const discovered = discoverProductUrl(res.html, base);
      if (discovered) {
        routePaths.push(discovered.path);
      } else {
        warnings.push(
          'Could not auto-discover a live /smartphones/<slug> product URL from /smartphones HTML.'
        );
      }
    }
  }

  const routes = [];
  for (const path of routePaths) {
    const resolved = validateSameOriginUrl(path, base);
    if (!resolved) continue;
    const fetched = htmlCache.has(path)
      ? htmlCache.get(path)
      : await fetchHtmlFn(resolved.href, { timeoutMs });
    const seoAudit = fetched.error
      ? {
          ...analyzeHtmlSeo('', resolved.href, 0),
          issues: [`fetch error: ${sanitizeText(fetched.error, 200)}`],
          ok: false,
        }
      : analyzeHtmlSeo(fetched.html, resolved.href, fetched.status);

    const runs = [];
    for (const formFactor of FORM_FACTORS) {
      if (activeEngine === 'psi') {
        runs.push(
          await runPsiFn(resolved.href, formFactor, apiKey, { timeoutMs })
        );
      } else {
        runs.push(
          await runLocalFn(resolved.href, formFactor, {
            timeoutMs,
            chromePath,
          })
        );
      }
    }

    routes.push({
      path,
      url: resolved.href,
      seoAudit,
      runs,
    });
  }

  return {
    baseUrl: base.origin,
    engine: activeEngine,
    generatedAt: nowIso,
    warnings,
    routes,
  };
}

function usage(message) {
  console.error(sanitizeText(safeString(message), MAX_LOG_CHARS));
  console.error(
    'usage: node scripts/ops/lighthouse-seo-benchmark.mjs [--base-url https://rate.vn] [--use-psi] [--json report.json] [--summary summary.md] [--min-seo 90] [--timeout 120] [--fail-on-error]'
  );
  process.exit(2);
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) usage(parsed.error);

  const report = await runBenchmark(parsed);
  const evaluation = evaluateBenchmark(report, { minSeo: parsed.minSeo });
  const markdown = formatMarkdownSummary(report, evaluation);

  process.stdout.write(markdown);

  if (parsed.json) {
    mkdirSync(dirname(parsed.json), { recursive: true });
    writeFileSync(
      parsed.json,
      JSON.stringify({ ...report, evaluation }, null, 2) + '\n',
      'utf8'
    );
  }

  const summaryPath = parsed.summary || process.env.GITHUB_STEP_SUMMARY;
  if (
    typeof summaryPath === 'string' &&
    summaryPath.trim() &&
    !hasControlOrLoneSurrogate(summaryPath)
  ) {
    mkdirSync(dirname(summaryPath), { recursive: true });
    if (parsed.summary && parsed.summary !== process.env.GITHUB_STEP_SUMMARY) {
      writeFileSync(summaryPath, markdown, 'utf8');
    } else {
      appendFileSync(summaryPath, markdown, 'utf8');
    }
  }

  if (parsed.failOnError && !evaluation.passed) {
    process.exit(1);
  }
}

if (isMain(import.meta.url)) await main();
