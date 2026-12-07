#!/usr/bin/env node
// Checks every URL a site's sitemap hands to crawlers (DOS/Rate#2921): it must
// answer 200 without a redirect, carry a <link rel="canonical"> equal to the
// listed URL, and not be noindex. Also reports duplicate <loc>s, a missing or
// future <lastmod>, and pages that share a <title>.
//
//   node scripts/ops/sitemap-audit.mjs --base-url https://rate.vn
//     [--concurrency 4] [--timeout 30] [--json out.json]
//
// Read-only and polite like warm-sitemap.mjs: plain GETs without credentials,
// only to sitemap URLs on the --base-url origin, at most 4 at a time, redirects
// not followed. Only the <head> of each page is read. Exit 1 when any group
// below has a member, 0 when the sitemap is clean, 2 on bad arguments.

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fail, isMain } from './lib.mjs';
import {
  isSitemapIndex,
  mapPool,
  MAX_CONCURRENCY,
  readSitemap,
} from './warm-sitemap.mjs';

const USER_AGENT = 'Mozilla/5.0 (compatible; RateQA/1.0; sitemap audit)';
const MAX_HEAD_BYTES = 400_000;
const MAX_HEAD_SCAN_CHARS = 2_000_000;
const MAX_XML_CHARS = 5_000_000;
const MAX_TIMEOUT_S = 120;
const MAX_TIMEOUT_MS = MAX_TIMEOUT_S * 1000;
const DEFAULT_TIMEOUT_S = 30;
const MAX_LOG_CHARS = 512;
const CANONICAL_UINT_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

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

function hasControlOrLoneSurrogate(str) {
  return CONTROL_CHAR_RE.test(str) || hasLoneSurrogate(str);
}

function sanitizeText(value, maxLen = MAX_LOG_CHARS) {
  if (typeof value !== 'string' || maxLen <= 0) return '';
  const cleaned = stripLoneSurrogates(value).replace(
    CONTROL_CHAR_GLOBAL_RE,
    ''
  );
  if (cleaned.length <= maxLen) return cleaned;
  let end = maxLen;
  const last = cleaned.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return cleaned.slice(0, end);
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
 * Parses a canonical integer in [min, max]; rejects -0, leading zeros,
 * non-safe integers, NaN, Infinity, and non-numeric values.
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

/** Validates an http/https URL with no credentials, control chars, or lone surrogates. */
export function parseHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw || hasControlOrLoneSurrogate(raw)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.origin === 'null') return null;
  if (hasControlOrLoneSurrogate(url.href)) return null;
  return url;
}

/** Validates --base-url: strict https, no credentials, control chars, or lone surrogates. */
export function parseBaseUrl(raw) {
  const url = parseHttpUrl(raw);
  if (!url || url.protocol !== 'https:') return null;
  return url;
}

/** `https://rate.vn` and `https://rate.vn/` are the same URL. */
const sameUrl = (a, b) => {
  const ua = parseHttpUrl(a);
  const ub = parseHttpUrl(b);
  return ua !== null && ub !== null && ua.href === ub.href;
};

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

const MAX_TAG_LENGTH = 4000;

/**
 * The `<name ...>` tags of `html` (lowercase `name`), found with indexOf so the
 * work stays linear on a hostile head (a regex over `[^>]*` rescans to the end
 * of the input from every unclosed `<meta`).
 */
function* tags(html, lower, name) {
  const open = `<${name}`;
  let from = 0;
  while (true) {
    const start = lower.indexOf(open, from);
    if (start < 0) return;
    const end = lower.indexOf('>', start);
    if (end < 0) return;
    from = end + 1;
    const next = lower.charCodeAt(start + open.length);
    // `<link` but not `<linkage`: the name ends at a space, `/` or `>`.
    if (next !== 32 && next !== 47 && next !== 62 && !(next >= 9 && next <= 13))
      continue;
    if (end - start < MAX_TAG_LENGTH) yield html.slice(start, end + 1);
  }
}

const attr = (tag, name) =>
  tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i'))?.[1] ?? null;

/** The canonical href, robots meta content and title of an HTML head. */
export function readHead(html) {
  if (typeof html !== 'string' || !html) {
    return { canonical: null, robots: null, title: null };
  }
  const safeHtml =
    html.length > MAX_HEAD_SCAN_CHARS
      ? html.slice(0, MAX_HEAD_SCAN_CHARS)
      : html;
  const lower = safeHtml.toLowerCase();
  let canonical = null;
  for (const t of tags(safeHtml, lower, 'link')) {
    if (attr(t, 'rel')?.toLowerCase() === 'canonical') {
      canonical = attr(t, 'href');
      break;
    }
  }
  let robots = null;
  for (const t of tags(safeHtml, lower, 'meta')) {
    if (attr(t, 'name')?.toLowerCase() === 'robots') {
      robots = attr(t, 'content');
      break;
    }
  }
  let title = null;
  const t0 = lower.indexOf('<title');
  if (t0 >= 0) {
    const open = lower.indexOf('>', t0);
    const close = open < 0 ? -1 : lower.indexOf('</title>', open);
    if (close >= 0) title = safeHtml.slice(open + 1, close).trim();
  }
  let safeCanonical = null;
  if (canonical !== null) {
    const trimmed = canonical.trim();
    if (!hasControlOrLoneSurrogate(trimmed)) {
      const decoded = decodeEntities(trimmed).trim();
      if (decoded && !hasControlOrLoneSurrogate(decoded)) {
        safeCanonical = decoded;
      }
    }
  }
  const safeRobots =
    robots === null
      ? null
      : sanitizeText(decodeEntities(robots, { invalidReplacement: '' }), 500);
  const safeTitle =
    title === null
      ? null
      : sanitizeText(
          decodeEntities(title, { invalidReplacement: '' }),
          1000
        ).trim();
  return {
    canonical: safeCanonical,
    robots: safeRobots,
    title: safeTitle,
  };
}

/** `<url>` entries of the sitemap: { loc, lastmod }, in order, duplicates kept. */
export function sitemapEntries(xml) {
  if (typeof xml !== 'string' || !xml) return [];
  const safeXml =
    xml.length > MAX_XML_CHARS ? xml.slice(0, MAX_XML_CHARS) : xml;
  const entries = [];
  const tag = (s, name) => {
    const open = s.indexOf(`<${name}>`);
    if (open < 0) return null;
    const close = s.indexOf(`</${name}>`, open);
    return close < 0 ? null : s.slice(open + name.length + 2, close).trim();
  };
  let from = 0;
  while (true) {
    const start = safeXml.indexOf('<url>', from);
    if (start < 0) break;
    const end = safeXml.indexOf('</url>', start);
    if (end < 0) break;
    const body = safeXml.slice(start + 5, end);
    from = end + 6;
    const rawLoc = tag(body, 'loc');
    if (!rawLoc || hasControlOrLoneSurrogate(rawLoc)) continue;
    const decodedLoc = decodeEntities(rawLoc).trim();
    if (!decodedLoc || hasControlOrLoneSurrogate(decodedLoc)) continue;
    const rawLastmod = tag(body, 'lastmod');
    const lastmod =
      rawLastmod && !hasControlOrLoneSurrogate(rawLastmod) ? rawLastmod : null;
    entries.push({ loc: decodedLoc, lastmod });
  }
  return entries;
}

/**
 * The problem groups of one run. `pages` is [{ url, lastmod, status, location,
 * canonical, robots, xrobots, title, error }] and `now` a Date.
 */
export function findings(pages, now = new Date()) {
  const out = {
    notOk: [],
    redirect: [],
    noCanonical: [],
    canonicalMismatch: [],
    noindex: [],
    duplicateLoc: [],
    noLastmod: [],
    futureLastmod: [],
    sharedTitle: [],
  };
  let nowMs = Date.now();
  if (now !== undefined) {
    try {
      const ms = Date.prototype.getTime.call(now);
      if (Number.isFinite(ms)) nowMs = ms;
    } catch {
      // fall back to Date.now()
    }
  }
  const seen = new Set();
  const titles = new Map();
  const len = safeArrayLength(pages);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(pages, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const p = entry.value;
    const rawUrl = safeOwnGet(p, 'url');
    if (typeof rawUrl !== 'string' || !rawUrl) continue;
    const url = sanitizeText(rawUrl, MAX_LOG_CHARS);
    if (!url) continue;

    if (seen.has(url)) out.duplicateLoc.push(url);
    seen.add(url);

    const lastmod = safeOwnGet(p, 'lastmod');
    if (typeof lastmod !== 'string' || !lastmod) {
      out.noLastmod.push(url);
    } else {
      const parsedMs = Date.parse(lastmod);
      if (Number.isFinite(parsedMs) && parsedMs > nowMs + 60_000) {
        out.futureLastmod.push(url);
      }
    }

    const error = safeOwnGet(p, 'error');
    if (error) {
      out.notOk.push(
        `${url} (${sanitizeText(safeString(error, 'error'), MAX_LOG_CHARS) || 'error'})`
      );
      continue;
    }

    const status = safeOwnGet(p, 'status');
    const location = safeOwnGet(p, 'location');
    if (
      typeof status === 'number' &&
      Number.isFinite(status) &&
      status >= 300 &&
      status < 400
    ) {
      const safeLoc =
        typeof location === 'string' && location
          ? sanitizeText(location, MAX_LOG_CHARS) || '?'
          : '?';
      out.redirect.push(`${url} -> ${safeLoc} (${status})`);
      continue;
    }
    if (status !== 200) {
      out.notOk.push(`${url} (${safeString(status, '0')})`);
      continue;
    }

    const canonical = safeOwnGet(p, 'canonical');
    if (typeof canonical !== 'string' || !canonical) {
      out.noCanonical.push(url);
    } else if (!sameUrl(canonical, url)) {
      out.canonicalMismatch.push(
        `${url} -> ${sanitizeText(canonical, MAX_LOG_CHARS)}`
      );
    }

    const robots = safeOwnGet(p, 'robots');
    const xrobots = safeOwnGet(p, 'xrobots');
    if (
      (typeof robots === 'string' && /noindex/i.test(robots)) ||
      (typeof xrobots === 'string' && /noindex/i.test(xrobots))
    ) {
      out.noindex.push(url);
    }

    const title = safeOwnGet(p, 'title');
    if (typeof title === 'string' && title) {
      const safeTitle = sanitizeText(title, 1000);
      if (safeTitle) {
        const list = titles.get(safeTitle) ?? [];
        list.push(url);
        titles.set(safeTitle, list);
      }
    }
  }
  for (const [title, urls] of titles) {
    if (urls.length > 1) out.sharedTitle.push({ title, urls });
  }
  return out;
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

/** One page: status, redirect target, and the head's canonical, robots and title. */
export async function auditPage(entry, opts) {
  const rawLoc = safeOwnGet(entry, 'loc');
  const rawLastmod = safeOwnGet(entry, 'lastmod');
  const lastmod =
    typeof rawLastmod === 'string' && !hasControlOrLoneSurrogate(rawLastmod)
      ? rawLastmod
      : null;
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'));
  const rawFetch = safeOwnGet(opts, 'fetchImpl');
  const fetchImpl = typeof rawFetch === 'function' ? rawFetch : fetch;

  const parsedLoc = parseHttpUrl(rawLoc);
  if (!parsedLoc) {
    return {
      url: sanitizeText(safeString(rawLoc), MAX_LOG_CHARS),
      lastmod,
      error: 'invalid url',
    };
  }
  const base = { url: parsedLoc.href, lastmod };
  try {
    const res = await fetchImpl(parsedLoc.href, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!isObjectLike(res)) {
      return { ...base, error: 'invalid response' };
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
    const body = safePropGet(res, 'body');
    const page = {
      ...base,
      status,
      location: safeReadHeader(headers, 'location'),
      xrobots: safeReadHeader(headers, 'x-robots-tag'),
    };
    if (status !== 200 || !isObjectLike(body)) {
      await safeCancelBody(body);
      return page;
    }
    const iterFn = safePropGet(body, Symbol.asyncIterator);
    if (typeof iterFn !== 'function') {
      await safeCancelBody(body);
      return page;
    }
    const decoder = new TextDecoder();
    let html = '';
    for await (const chunk of body) {
      if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk)) {
        html += decoder.decode(chunk, { stream: true });
      } else if (typeof chunk === 'string') {
        html += chunk;
      }
      if (/<\/head>/i.test(html) || html.length > MAX_HEAD_BYTES) break;
    }
    html += decoder.decode();
    await safeCancelBody(body);
    return { ...page, ...readHead(html) };
  } catch (err) {
    let name = '';
    let message = '';
    try {
      name = typeof err?.name === 'string' ? err.name : '';
      message =
        typeof err?.message === 'string'
          ? err.message
          : safeString(err, 'error');
    } catch {
      message = 'error';
    }
    return {
      ...base,
      error:
        name === 'TimeoutError'
          ? 'timeout'
          : sanitizeText(message, MAX_LOG_CHARS) || 'error',
    };
  }
}

const GROUP_TITLES = Object.assign(Object.create(null), {
  notOk: 'non-200',
  redirect: 'redirects',
  noCanonical: 'no canonical',
  canonicalMismatch: 'canonical differs from the listed URL',
  noindex: 'noindex pages in the sitemap',
  duplicateLoc: 'duplicate <loc>',
  noLastmod: 'no <lastmod>',
  futureLastmod: '<lastmod> in the future',
  sharedTitle: 'pages sharing a <title>',
});

const GROUP_KEYS = Object.keys(GROUP_TITLES);

/** The printable report: one line per group with its count and 3 examples. */
export function report(f, total) {
  const safeTotal =
    parseBoundedInt(total, 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const lines = [`${safeTotal} URLs audited`];
  for (const key of GROUP_KEYS) {
    const title = GROUP_TITLES[key];
    const items = safeOwnGet(f, key);
    const len = safeArrayLength(items);
    const count = len > 0 ? len : 0;
    const sample = [];
    for (let i = 0; i < Math.min(count, 3); i += 1) {
      const entry = safeArrayOwnGet(items, i);
      if (!entry.exists) continue;
      const x = entry.value;
      if (typeof x === 'string') {
        sample.push(sanitizeText(x, MAX_LOG_CHARS));
      } else if (isObjectLike(x)) {
        const t = sanitizeText(safeString(safeOwnGet(x, 'title')), MAX_LOG_CHARS);
        const uLen = safeArrayLength(safeOwnGet(x, 'urls'));
        sample.push(`${t} (${uLen > 0 ? uLen : 0})`);
      }
    }
    lines.push(
      `${String(count).padStart(5)}  ${title}${sample.length ? `: ${sample.join('; ')}` : ''}`
    );
  }
  return lines.join('\n');
}

/** Problem groups that fail the run (a shared title is a data hint only). */
export const failing = (f) => {
  if (!isObjectLike(f)) return false;
  for (const key of GROUP_KEYS) {
    if (key === 'sharedTitle' || key === 'noLastmod') continue;
    const items = safeOwnGet(f, key);
    if (safeArrayLength(items) > 0) return true;
  }
  return false;
};

function usage(message) {
  console.error(sanitizeText(safeString(message), MAX_LOG_CHARS));
  console.error(
    'usage: node scripts/ops/sitemap-audit.mjs --base-url https://rate.vn [--concurrency 4] [--timeout 30] [--json out.json]'
  );
  process.exit(2);
}

/** Parses and validates CLI arguments; returns `{ error }` on bad input. */
export function parseCliArgs(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'base-url': { type: 'string' },
        concurrency: { type: 'string', default: String(MAX_CONCURRENCY) },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
        json: { type: 'string' },
      },
    }));
  } catch (err) {
    return {
      error: sanitizeText(safeString(err?.message ?? err), MAX_LOG_CHARS),
    };
  }
  if (!values['base-url']) return { error: '--base-url is required' };
  const base = parseBaseUrl(values['base-url']);
  if (!base) {
    return {
      error: `--base-url must be a valid https URL without credentials: ${sanitizeText(values['base-url'], MAX_LOG_CHARS)}`,
    };
  }
  const concurrency = parseBoundedInt(values.concurrency, 1, MAX_CONCURRENCY);
  if (concurrency === null) {
    return { error: `--concurrency must be 1 to ${MAX_CONCURRENCY}` };
  }
  const timeoutS = parseBoundedInt(values.timeout, 1, MAX_TIMEOUT_S);
  if (timeoutS === null) {
    return {
      error: `--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`,
    };
  }
  if (values.json !== undefined) {
    if (!values.json || hasControlOrLoneSurrogate(values.json)) {
      return { error: '--json path is invalid' };
    }
  }
  return {
    base,
    concurrency,
    timeoutS,
    json: values.json,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) usage(parsed.error);
  const { base, concurrency, timeoutS, json } = parsed;
  const opts = { timeoutMs: timeoutS * 1000 };

  const sitemapUrl = new URL('/sitemap.xml', base.origin).href;
  const sitemap = await readSitemap(sitemapUrl, opts);
  if (sitemap.error) fail(sanitizeText(sitemap.error, MAX_LOG_CHARS));
  if (isSitemapIndex(sitemap.xml)) fail(`${sitemapUrl} is a sitemap index`);
  const origin = base.origin;
  const entries = sitemapEntries(sitemap.xml).filter((e) => {
    const u = parseHttpUrl(e.loc);
    return u !== null && u.protocol === base.protocol && u.origin === origin;
  });
  if (entries.length === 0) fail(`no page URL on ${origin} in ${sitemapUrl}`);
  console.log(
    `Auditing ${entries.length} URLs from ${sitemapUrl}, ${concurrency} at a time`
  );
  const pages = await mapPool(entries, concurrency, (e) => auditPage(e, opts));
  const f = findings(pages);
  console.log(report(f, pages.length));
  if (json)
    writeFileSync(json, JSON.stringify({ pages, findings: f }, null, 1));
  process.exit(failing(f) ? 1 : 0);
}

if (isMain(import.meta.url)) await main();
