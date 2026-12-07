#!/usr/bin/env node
// Warms the pages in a site's sitemap after a promote, so visitors do not pay
// the cold render: Vercel keeps ISR per deployment, so every page is cold after
// a promote and a product page MISS takes 5-6 s (DOS/Rate#1344, #1352).
// Optional step after verify-live, Docs/Resources/RELEASE.md step 7.
//
//   node scripts/ops/warm-sitemap.mjs --base-url https://rate.vn
//     [--concurrency 4] [--timeout 30] [--check]
//
// Read-only: plain GETs without credentials or cookies, only to sitemap URLs
// on the --base-url origin and without a query string, at most 4 at a time;
// redirects are not followed, so no request leaves that origin. A request that
// fails (timeout, network error, 5xx) is retried once; the sitemap itself too,
// since it renders cold like any page. Prints one line per URL (status,
// X-Vercel-Cache, time to first byte, and x-vercel-mitigated when Vercel
// challenged the request) and a summary. --check reads every URL once more
// and lists those not cached yet.
//
// Exit 1 only on a real error: a URL still failing after its retry, a 4xx, or
// a sitemap that cannot be read. A 5xx or timeout on the first (cold) request
// that the retry answers is expected and only counted. Exit 2 on bad arguments.

import { parseArgs } from 'node:util';
import { fail, isMain } from './lib.mjs';

export const MAX_CONCURRENCY = 4;
export const MAX_TIMEOUT_S = 120;
export const MAX_TIMEOUT_MS = MAX_TIMEOUT_S * 1000;
export const MAX_SITEMAP_URLS = 5000;
const DEFAULT_TIMEOUT_S = 30;
const MAX_XML_CHARS = 5_000_000;
const MAX_HEADER_CHARS = 200;
const USER_AGENT = 'rate-warm-sitemap (+https://github.com/DOS/Rate)';
// X-Vercel-Cache values of a page served from the cache.
const CACHED = /^(HIT|STALE|PRERENDER|REVALIDATED)$/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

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

function sanitizeText(value, maxLen = MAX_HEADER_CHARS) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value)
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .slice(0, maxLen);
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

/** Parses a strict positive integer in [min, max]; returns null if invalid. */
export function parseBoundedInt(raw, min, max) {
  if (typeof raw === 'string') {
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) return null;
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

/** Bounds concurrency to [1, MAX_CONCURRENCY]. */
export function normalizeConcurrency(raw, fallback = 1) {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    raw < 1
  ) {
    return fallback;
  }
  return Math.min(Math.floor(raw), MAX_CONCURRENCY);
}

/** Validates --base-url: https (or http on a local host), no credentials or control chars. */
export function parseBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw || hasControlOrLoneSurrogate(raw)) {
    return null;
  }
  let base;
  try {
    base = new URL(raw);
  } catch {
    return null;
  }
  if (base.username || base.password) return null;
  const local = LOCAL_HOSTS.has(base.hostname);
  if (base.protocol !== 'https:' && !(local && base.protocol === 'http:')) {
    return null;
  }
  return base;
}

const decodeCodePoint = (cp) => {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return '\u0000';
  if (cp >= 0xd800 && cp <= 0xdfff) return '\u0000';
  return String.fromCodePoint(cp);
};

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => decodeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => decodeCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** Whether the XML is a sitemap index (its <loc>s are other sitemaps, not pages). */
export const isSitemapIndex = (xml) => {
  if (typeof xml !== 'string' || !xml) return false;
  const sample = xml.length > MAX_XML_CHARS ? xml.slice(0, MAX_XML_CHARS) : xml;
  return /<sitemapindex[\s>]/i.test(sample);
};

/** The sitemap's page URLs on `baseUrl`'s origin, without query strings, deduplicated. */
export function sitemapUrls(xml, baseUrl, options) {
  if (typeof xml !== 'string' || !xml) return [];
  const base = parseBaseUrl(baseUrl);
  if (!base) return [];
  const rawMax = safeOwnGet(options, 'maxUrls');
  const maxUrls =
    rawMax === undefined
      ? MAX_SITEMAP_URLS
      : (parseBoundedInt(rawMax, 1, MAX_SITEMAP_URLS) ?? MAX_SITEMAP_URLS);
  const safeXml = xml.length > MAX_XML_CHARS ? xml.slice(0, MAX_XML_CHARS) : xml;
  const local = LOCAL_HOSTS.has(base.hostname);
  const urls = new Set();
  for (const m of safeXml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    const rawLoc = m[1];
    if (!rawLoc || hasControlOrLoneSurrogate(rawLoc)) continue;
    const decoded = decodeEntities(rawLoc);
    if (!decoded || hasControlOrLoneSurrogate(decoded)) continue;
    let url;
    try {
      url = new URL(decoded);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
      continue;
    }
    if (
      url.protocol !== base.protocol ||
      url.origin !== base.origin ||
      url.search ||
      url.username ||
      url.password
    ) {
      continue;
    }
    url.hash = '';
    if (hasControlOrLoneSurrogate(url.href)) continue;
    urls.add(url.href);
    if (urls.size >= maxUrls) break;
  }
  return [...urls];
}

/**
 * The outcome of one URL from its attempts ({ status } or { error }):
 * 'ok' (2xx/3xx first time), 'cold' (first attempt failed with a 5xx,
 * a timeout or a network error, the retry succeeded), 'error' otherwise.
 */
export function classify(attempts) {
  const len = safeArrayLength(attempts);
  if (len <= 0) return 'error';
  const okStatus = (a) => {
    const status = safeOwnGet(a, 'status');
    return typeof status === 'number' && Number.isFinite(status) && status >= 200 && status < 400;
  };
  const firstEntry = safeArrayOwnGet(attempts, 0);
  const secondEntry = len > 1 ? safeArrayOwnGet(attempts, 1) : { exists: false, value: undefined };
  const first = firstEntry.exists ? firstEntry.value : undefined;
  const second = secondEntry.exists ? secondEntry.value : undefined;
  if (first && okStatus(first)) return 'ok';
  const firstStatus = safeOwnGet(first, 'status');
  if (
    typeof firstStatus === 'number' &&
    Number.isFinite(firstStatus) &&
    firstStatus >= 400 &&
    firstStatus < 500
  ) {
    return 'error';
  }
  return second && okStatus(second) ? 'cold' : 'error';
}

/** Should a first attempt be retried: a timeout, a network error or a 5xx. */
export const retryable = (attempt) => {
  const error = safeOwnGet(attempt, 'error');
  if (error) return true;
  const status = safeOwnGet(attempt, 'status');
  return typeof status === 'number' && Number.isFinite(status) && status >= 500;
};

/** Runs `fn` over `items`, at most `limit` at a time, keeping the input order. */
export async function mapPool(items, limit, fn) {
  const len = safeArrayLength(items);
  if (len <= 0 || typeof fn !== 'function') return [];
  const boundedLimit = normalizeConcurrency(limit, 1);
  const results = new Array(len);
  let next = 0;
  const worker = async () => {
    while (next < len) {
      const i = next++;
      const entry = safeArrayOwnGet(items, i);
      if (!entry.exists) continue;
      results[i] = await fn(entry.value, i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(boundedLimit, len) }, worker)
  );
  return results;
}

/**
 * One GET: status, X-Vercel-Cache, x-vercel-mitigated and time to first byte
 * (and the body when `keepBody`), or the error. Redirects are not followed.
 */
export async function getOnce(url, opts) {
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'));
  const rawFetch = safeOwnGet(opts, 'fetchImpl');
  const fetchImpl = typeof rawFetch === 'function' ? rawFetch : fetch;
  const rawNow = safeOwnGet(opts, 'now');
  const now = typeof rawNow === 'function' ? rawNow : () => performance.now();
  const keepBody = Boolean(safeOwnGet(opts, 'keepBody'));

  if (typeof url !== 'string' || !parseBaseUrl(url)) {
    return { error: 'invalid url' };
  }

  const start = now();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawElapsed = now() - start;
    const ttfbMs = Number.isFinite(rawElapsed) && rawElapsed >= 0
      ? Math.round(rawElapsed)
      : 0;
    // Read the body so the render completes and is cached.
    const body = keepBody
      ? await res.text()
      : (await res.arrayBuffer(), undefined);
    const getHeader = (name) => {
      try {
        const val = res?.headers?.get?.(name);
        return typeof val === 'string' ? sanitizeText(val) : null;
      } catch {
        return null;
      }
    };
    const mitigated = getHeader('x-vercel-mitigated');
    const cache = getHeader('x-vercel-cache');
    return {
      status: typeof res?.status === 'number' ? res.status : 0,
      cache: cache || '-',
      ttfbMs,
      ...(mitigated ? { mitigated } : {}),
      ...(keepBody ? { body } : {}),
    };
  } catch (err) {
    let name = '';
    let message = '';
    try {
      name = typeof err?.name === 'string' ? err.name : '';
      message =
        typeof err?.message === 'string' ? err.message : String(err ?? 'error');
    } catch {
      message = 'error';
    }
    return {
      error: name === 'TimeoutError' ? 'timeout' : sanitizeText(message) || 'error',
    };
  }
}

/** GET with one retry on a timeout, a network error or a 5xx. */
export async function warmUrl(url, opts) {
  const attempts = [await getOnce(url, opts)];
  if (retryable(attempts[0])) attempts.push(await getOnce(url, opts));
  return { url, attempts, outcome: classify(attempts) };
}

const describe = (a) => {
  const error = safeOwnGet(a, 'error');
  if (error) return sanitizeText(String(error)) || 'error';
  const status = safeOwnGet(a, 'status') ?? 0;
  const cache = sanitizeText(String(safeOwnGet(a, 'cache') ?? '-')) || '-';
  const ttfbMs = safeOwnGet(a, 'ttfbMs') ?? 0;
  const mitigated = safeOwnGet(a, 'mitigated');
  const mitigatedPart =
    typeof mitigated === 'string' && mitigated
      ? ` (x-vercel-mitigated: ${sanitizeText(mitigated)})`
      : '';
  return `${status} ${cache} ${ttfbMs} ms${mitigatedPart}`;
};

/** One printed line per URL. */
export const formatResult = (r) => {
  const rawOutcome = safeOwnGet(r, 'outcome');
  const outcome =
    rawOutcome === 'ok' || rawOutcome === 'cold' || rawOutcome === 'error'
      ? rawOutcome
      : 'error';
  const rawAttempts = safeOwnGet(r, 'attempts');
  const len = safeArrayLength(rawAttempts);
  const parts = [];
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(rawAttempts, i);
    if (entry.exists) parts.push(describe(entry.value));
  }
  const url = sanitizeText(String(safeOwnGet(r, 'url') ?? ''), 512);
  return `${outcome.padEnd(5)} ${parts.join(' -> ')}  ${url}`;
};

/** Counts per outcome. */
export function summarize(results) {
  const count = { ok: 0, cold: 0, error: 0 };
  const len = safeArrayLength(results);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(results, i);
    if (!entry.exists) continue;
    const outcome = safeOwnGet(entry.value, 'outcome');
    if (outcome === 'ok' || outcome === 'cold' || outcome === 'error') {
      count[outcome] += 1;
    }
  }
  return count;
}

/** A check that failed: an error, or a 4xx/5xx whatever its cache header. */
const checkFailed = (c) => {
  if (safeOwnGet(c, 'error')) return true;
  const status = safeOwnGet(c, 'status');
  return !(
    typeof status === 'number' &&
    Number.isFinite(status) &&
    status >= 200 &&
    status < 400
  );
};

/** The URLs a check pass found failing (they make the run exit 1). */
export const checkErrors = (checks) => {
  const len = safeArrayLength(checks);
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(checks, i);
    if (!entry.exists) continue;
    if (!checkFailed(entry.value)) continue;
    const url = safeOwnGet(entry.value, 'url');
    if (typeof url === 'string') out.push(url);
  }
  return out;
};

/** The URLs a check pass found answering but not served from the cache yet. */
export const notCached = (checks) => {
  const len = safeArrayLength(checks);
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(checks, i);
    if (!entry.exists) continue;
    if (checkFailed(entry.value)) continue;
    const cache = safeOwnGet(entry.value, 'cache');
    if (typeof cache === 'string' && CACHED.test(cache)) continue;
    const url = safeOwnGet(entry.value, 'url');
    if (typeof url === 'string') out.push(url);
  }
  return out;
};

/**
 * The sitemap's XML, read with the same single retry as a page; an error
 * message instead when it cannot be read.
 */
export async function readSitemap(url, opts) {
  const safeOpts = {
    timeoutMs: normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs')),
    fetchImpl: safeOwnGet(opts, 'fetchImpl'),
    now: safeOwnGet(opts, 'now'),
    keepBody: true,
  };
  const { attempts, outcome } = await warmUrl(url, safeOpts);
  const last = attempts[attempts.length - 1];
  if (outcome === 'error' || safeOwnGet(last, 'status') !== 200) {
    return {
      error: `cannot read ${url}: ${attempts.map(describe).join(' -> ')}`,
    };
  }
  return { xml: typeof last.body === 'string' ? last.body : '' };
}

function usage(message) {
  console.error(message);
  console.error(
    'usage: node scripts/ops/warm-sitemap.mjs --base-url https://rate.vn [--concurrency 4] [--timeout 30] [--check]'
  );
  process.exit(2);
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        'base-url': { type: 'string' },
        concurrency: { type: 'string', default: String(MAX_CONCURRENCY) },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
        check: { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    usage(err?.message ?? String(err));
  }
  if (!values['base-url'])
    usage('--base-url is required (the host is never assumed)');
  const base = parseBaseUrl(values['base-url']);
  if (!base) {
    usage(
      `--base-url must be a valid https URL (or a local http host) without credentials: ${sanitizeText(values['base-url'])}`
    );
  }
  const concurrency = parseBoundedInt(values.concurrency, 1, MAX_CONCURRENCY);
  if (concurrency === null) {
    usage(`--concurrency must be 1 to ${MAX_CONCURRENCY}`);
  }
  const timeoutS = parseBoundedInt(values.timeout, 1, MAX_TIMEOUT_S);
  if (timeoutS === null) {
    usage(`--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`);
  }
  const opts = { timeoutMs: timeoutS * 1000 };

  const sitemapUrl = new URL('/sitemap.xml', base.origin).href;
  const sitemap = await readSitemap(sitemapUrl, opts);
  if (sitemap.error) fail(sitemap.error);
  if (isSitemapIndex(sitemap.xml)) {
    fail(
      `${sitemapUrl} is a sitemap index; pass the site whose sitemap lists pages`
    );
  }
  const urls = sitemapUrls(sitemap.xml, base.origin);
  if (urls.length === 0) fail(`no page URL on ${base.origin} in ${sitemapUrl}`);
  console.log(
    `Warming ${urls.length} URLs from ${sitemapUrl}, ${concurrency} at a time`
  );
  const started = Date.now();
  const results = await mapPool(urls, concurrency, async (url) => {
    const r = await warmUrl(url, opts);
    console.log(formatResult(r));
    return r;
  });
  const count = summarize(results);
  console.log(
    `Summary: ${urls.length} URLs in ${Math.round((Date.now() - started) / 1000)} s: ${count.ok} ok, ${count.cold} cold (5xx or timeout, then ok), ${count.error} error`
  );

  if (values.check) {
    const checks = await mapPool(urls, concurrency, async (url) => ({
      url,
      ...(await getOnce(url, opts)),
    }));
    const failed = checkErrors(checks);
    const pending = notCached(checks);
    const cached = urls.length - failed.length - pending.length;
    console.log(
      `Check: ${cached}/${urls.length} served from the cache${pending.length ? `; not yet: ${pending.join(' ')}` : ''}${failed.length ? `; failing: ${failed.join(' ')}` : ''}`
    );
    count.error += failed.length;
  }
  // exitCode, not exit(): let piped stdout flush.
  process.exitCode = count.error > 0 ? 1 : 0;
}

if (isMain(import.meta.url)) {
  await main();
}
