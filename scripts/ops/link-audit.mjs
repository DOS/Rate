#!/usr/bin/env node
// Checks the internal links inside rate.vn pages (DOS/Rate#2938): each same-origin
// <a href> must answer 200 in at most one hop, keep the visitor's locale, not point
// at a noindex page, and be written in a clean form (no raw space, no unencoded
// Vietnamese letter, no /vi /en /cs prefix). The sitemap audit (#2921) covers the
// sitemap URLs; this one follows the links the pages themselves print.
//
//   node scripts/ops/link-audit.mjs --base-url https://rate.vn
//     [--locales vi,en,cs] [--cap 3000] [--depth 1] [--concurrency 4]
//     [--timeout 30] [--seed /path ...] [--json out.json]
//
// Locale is a cookie on rate.vn (URLs carry no locale slug), so each locale is
// crawled with `Cookie: NEXT_LOCALE=<locale>` and nothing else.
// Read-only: GETs only (a page body is needed for noindex, <html lang> and the
// links of the next level), redirects followed by hand and only on --base-url's
// origin, at most 4 requests in flight, at most --cap distinct (locale, URL)
// checks. Exit 1 when a failing group has a member, 0 when clean, 2 on bad args.

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fail, isMain } from './lib.mjs';
import {
  isSitemapIndex,
  mapPool,
  MAX_CONCURRENCY,
  readSitemap,
} from './warm-sitemap.mjs';

const USER_AGENT = 'Mozilla/5.0 (compatible; RateQA/1.0; link audit)';
const MAX_BODY_CHARS = 2_000_000;
const MAX_XML_CHARS = 5_000_000;
const MAX_HOPS = 5;
const MAX_CAP = 3000;
const MAX_DEPTH = 1;
const MAX_TIMEOUT_S = 120;
const MAX_TIMEOUT_MS = MAX_TIMEOUT_S * 1000;
const DEFAULT_TIMEOUT_S = 30;
const MAX_LOG_CHARS = 512;
const LOCALES = ['vi', 'en', 'cs'];
const LOCALE_SET = new Set(LOCALES);
const LOCALE_PREFIX_RE = /^\/(?:vi|en|cs)(?:[/?#]|$)/i;
const LOCALE_TOKEN_RE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i;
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

const ISSUE_TO_GROUP = Object.assign(Object.create(null), {
  space: 'rawHref',
  unencoded: 'rawHref',
  localePrefix: 'localePrefix',
  doubleSlash: 'doubleSlash',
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

const MAX_TAG_LENGTH = 8000;

/**
 * The raw `href` of every `<a ...>` tag in `html`, in order. Found with indexOf so
 * the work stays linear on a hostile page.
 */
export function anchorHrefs(html) {
  if (typeof html !== 'string' || !html) return [];
  const safeHtml =
    html.length > MAX_BODY_CHARS ? html.slice(0, MAX_BODY_CHARS) : html;
  const lower = safeHtml.toLowerCase();
  const out = [];
  let from = 0;
  while (true) {
    const start = lower.indexOf('<a', from);
    if (start < 0) break;
    const end = lower.indexOf('>', start);
    if (end < 0) break;
    from = end + 1;
    const next = lower.charCodeAt(start + 2);
    if (next !== 32 && !(next >= 9 && next <= 13)) continue;
    if (end - start > MAX_TAG_LENGTH) continue;
    const tag = safeHtml.slice(start, end + 1);
    const m = tag.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/i);
    const raw = m?.[1] ?? m?.[2] ?? m?.[3];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (hasControlOrLoneSurrogate(trimmed)) continue;
    const decoded = decodeEntities(trimmed).trim();
    if (hasControlOrLoneSurrogate(decoded)) continue;
    out.push(decoded);
  }
  return out;
}

/** The `lang` of `<html>` (lowercase) or null. */
export function htmlLang(html) {
  if (typeof html !== 'string' || !html) return null;
  const safeHtml =
    html.length > MAX_BODY_CHARS ? html.slice(0, MAX_BODY_CHARS) : html;
  const start = safeHtml.toLowerCase().indexOf('<html');
  if (start < 0) return null;
  const end = safeHtml.indexOf('>', start);
  if (end < 0 || end - start > MAX_TAG_LENGTH) return null;
  const raw =
    safeHtml.slice(start, end + 1).match(/\slang\s*=\s*"([^"]*)"/i)?.[1] ??
    null;
  if (raw === null) return null;
  const clean = sanitizeText(raw, 64).trim().toLowerCase();
  return clean || null;
}

/** The robots meta content of the page, or null. */
export function robotsMeta(html) {
  if (typeof html !== 'string' || !html) return null;
  const safeHtml =
    html.length > MAX_BODY_CHARS ? html.slice(0, MAX_BODY_CHARS) : html;
  const lower = safeHtml.toLowerCase();
  let from = 0;
  while (true) {
    const start = lower.indexOf('<meta', from);
    if (start < 0) return null;
    const end = lower.indexOf('>', start);
    if (end < 0) return null;
    from = end + 1;
    if (end - start > MAX_TAG_LENGTH) continue;
    const tag = safeHtml.slice(start, end + 1);
    if (/\sname\s*=\s*"robots"/i.test(tag)) {
      const content = tag.match(/\scontent\s*=\s*"([^"]*)"/i)?.[1] ?? '';
      return sanitizeText(
        decodeEntities(content, { invalidReplacement: '' }),
        500
      );
    }
  }
}

/**
 * The same-origin links of a page as { raw, url }: relative hrefs resolved against
 * `pageUrl`, fragments cut, mailto/tel/javascript and other origins skipped.
 */
export function internalLinks(html, pageUrl) {
  const base = parseHttpUrl(pageUrl);
  if (!base) return [];
  const out = [];
  for (const raw of anchorHrefs(html)) {
    if (!raw || raw.startsWith('#') || hasControlOrLoneSurrogate(raw)) continue;
    if (/^(?:mailto|tel|javascript|data|sms|blob|vbscript|file|ftp):/i.test(raw))
      continue;
    let url;
    try {
      url = new URL(raw, base.href);
    } catch {
      continue;
    }
    if (url.protocol !== base.protocol || url.origin !== base.origin) continue;
    if (url.username || url.password) continue;
    url.hash = '';
    if (hasControlOrLoneSurrogate(url.href)) continue;
    out.push({ raw, url: url.href });
  }
  return out;
}

/** Ways the href text itself is not clean. */
export function rawIssues(raw) {
  if (typeof raw !== 'string') return [];
  const issues = [];
  let path = raw;
  try {
    path = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? new URL(raw).pathname : raw;
  } catch {
    // keep raw
  }
  if (/\s/u.test(raw)) issues.push('space');
  if (/[^\x00-\x7f]/u.test(raw)) issues.push('unencoded');
  if (LOCALE_PREFIX_RE.test(path)) issues.push('localePrefix');
  if (/^\/\//.test(raw) === false && /\/\/+/.test(path.split(/[?#]/)[0] ?? ''))
    issues.push('doubleSlash');
  return issues;
}

function safeReadHeader(headers, name) {
  if (!isObjectLike(headers)) return null;
  try {
    const getFn = headers.get;
    if (typeof getFn !== 'function') return null;
    const val = getFn.call(headers, name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeReadSetCookies(headers) {
  if (!isObjectLike(headers)) return [];
  try {
    const getSetCookie = headers.getSetCookie;
    if (typeof getSetCookie === 'function') {
      const list = getSetCookie.call(headers);
      const len = safeArrayLength(list);
      if (len >= 0) {
        const out = [];
        for (let i = 0; i < len; i += 1) {
          const entry = safeArrayOwnGet(list, i);
          if (entry.exists && typeof entry.value === 'string') {
            out.push(entry.value);
          }
        }
        return out;
      }
    }
  } catch {
    // fall through to single header
  }
  const single = safeReadHeader(headers, 'set-cookie');
  return single ? [single] : [];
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

/**
 * One URL followed by hand: [{ url, status, location }] per hop, the last
 * response's body read for a 200 HTML page. Returns { hops, finalUrl, status,
 * html, lang, robots, xrobots, cookieLocale, error }.
 */
export async function fetchChain(url, locale, opts) {
  const timeoutMs = normalizeTimeoutMs(safeOwnGet(opts, 'timeoutMs'));
  const rawFetch = safeOwnGet(opts, 'fetchImpl');
  const fetchImpl = typeof rawFetch === 'function' ? rawFetch : fetch;

  const startUrl = parseHttpUrl(url);
  if (!startUrl) {
    return {
      hops: [],
      finalUrl: sanitizeText(safeString(url), MAX_LOG_CHARS),
      status: 0,
      error: 'invalid url',
      cookieLocale: null,
    };
  }
  if (
    typeof locale !== 'string' ||
    !LOCALE_TOKEN_RE.test(locale) ||
    hasControlOrLoneSurrogate(locale)
  ) {
    return {
      hops: [],
      finalUrl: startUrl.href,
      status: 0,
      error: 'invalid locale',
      cookieLocale: null,
    };
  }

  const origin = startUrl.origin;
  const protocol = startUrl.protocol;
  const hops = [];
  let current = startUrl.href;
  let cookieLocale = null;
  try {
    for (let i = 0; i <= MAX_HOPS; i += 1) {
      const res = await fetchImpl(current, {
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,*/*',
          cookie: `NEXT_LOCALE=${locale}`,
        },
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!isObjectLike(res)) {
        return {
          hops,
          finalUrl: current,
          status: 0,
          error: 'invalid response',
          cookieLocale,
        };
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

      for (const c of safeReadSetCookies(headers)) {
        const m = c.match(/NEXT_LOCALE=([a-z-]+)/i);
        if (m) cookieLocale = sanitizeText(m[1], 32).toLowerCase();
      }
      const rawLocation = safeReadHeader(headers, 'location');
      const location =
        rawLocation === null ? null : sanitizeText(rawLocation, MAX_LOG_CHARS);
      hops.push({ url: current, status, location });

      if (status >= 300 && status < 400 && rawLocation) {
        await safeCancelBody(body);
        if (hasControlOrLoneSurrogate(rawLocation)) {
          return {
            hops,
            finalUrl: current,
            status: 0,
            error: 'invalid redirect location',
            cookieLocale,
          };
        }
        let next;
        try {
          next = new URL(rawLocation, current);
        } catch {
          return {
            hops,
            finalUrl: current,
            status: 0,
            error: 'invalid redirect location',
            cookieLocale,
          };
        }
        if (
          (next.protocol !== 'https:' && next.protocol !== 'http:') ||
          next.protocol !== protocol ||
          next.origin !== origin ||
          next.username ||
          next.password ||
          hasControlOrLoneSurrogate(next.href)
        ) {
          return {
            hops,
            finalUrl: sanitizeText(next.href, MAX_LOG_CHARS),
            status,
            offOrigin: true,
            cookieLocale,
          };
        }
        current = next.href;
        continue;
      }

      const rawXrobots = safeReadHeader(headers, 'x-robots-tag');
      const xrobots =
        rawXrobots === null ? null : sanitizeText(rawXrobots, MAX_LOG_CHARS);
      const type = safeReadHeader(headers, 'content-type') ?? '';
      const done = {
        hops,
        finalUrl: current,
        status,
        xrobots,
        cookieLocale,
      };
      if (status !== 200 || !isObjectLike(body) || !/html/i.test(type)) {
        await safeCancelBody(body);
        return done;
      }
      const iterFn = safePropGet(body, Symbol.asyncIterator);
      if (typeof iterFn !== 'function') {
        await safeCancelBody(body);
        return done;
      }
      const decoder = new TextDecoder();
      let html = '';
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
      return {
        ...done,
        html,
        lang: htmlLang(html),
        robots: robotsMeta(html),
      };
    }
    return {
      hops,
      finalUrl: current,
      status: 0,
      error: 'too many redirects',
      cookieLocale,
    };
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
      hops,
      finalUrl: current,
      status: 0,
      error:
        name === 'TimeoutError'
          ? 'timeout'
          : sanitizeText(message, MAX_LOG_CHARS) || 'error',
      cookieLocale,
    };
  }
}

const GROUPS = Object.assign(Object.create(null), {
  http: 'link target is not 200 (4xx, 5xx, error, or a redirect that never lands)',
  chain: 'redirect chain longer than one hop',
  localePrefix: 'href starts with /vi, /en or /cs',
  localeSwitch:
    'following the link switches the locale (cookie or <html lang>)',
  noindex: 'link points at a noindex page',
  rawHref: 'href has a raw space or an unencoded non-ASCII character',
  doubleSlash: 'href path has a double slash',
  oneHop: 'redirect of exactly one hop (informational)',
});

const GROUP_KEYS = Object.keys(GROUPS);

/** Groups that fail the run; oneHop is informational. */
export const failing = (f) => {
  if (!isObjectLike(f)) return false;
  for (const k of GROUP_KEYS) {
    if (k === 'oneHop') continue;
    const items = safeOwnGet(f, k);
    if (safeArrayLength(items) > 0) return true;
  }
  return false;
};

function safeMapGet(map, key) {
  if (!isObjectLike(map)) return undefined;
  try {
    if (map instanceof Map) return map.get(key);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Problem groups. `edges` is [{ locale, source, raw, url }], `results` maps
 * `${locale} ${url}` to a fetchChain result. Each item is { locale, source, raw,
 * url, detail }.
 */
export function findings(edges, results) {
  const out = {};
  for (const k of GROUP_KEYS) out[k] = [];
  const seen = new Set();
  const add = (group, e, detail) => {
    if (!Object.prototype.hasOwnProperty.call(GROUPS, group)) return;
    const key = `${group}\0${e.locale}\0${e.source}\0${e.raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    out[group].push({ ...e, detail });
  };
  const edgeLen = safeArrayLength(edges);
  for (let i = 0; i < edgeLen; i += 1) {
    const entry = safeArrayOwnGet(edges, i);
    if (!entry.exists || !isObjectLike(entry.value)) continue;
    const locale = safeOwnGet(entry.value, 'locale');
    const source = safeOwnGet(entry.value, 'source');
    const raw = safeOwnGet(entry.value, 'raw');
    const url = safeOwnGet(entry.value, 'url');
    if (
      typeof locale !== 'string' ||
      typeof source !== 'string' ||
      typeof raw !== 'string' ||
      typeof url !== 'string'
    ) {
      continue;
    }
    const e = { locale, source, raw, url };
    for (const issue of rawIssues(e.raw)) {
      const group = ISSUE_TO_GROUP[issue];
      if (group) add(group, e, e.raw);
    }
    const r = safeMapGet(results, `${e.locale} ${e.url}`);
    if (!isObjectLike(r)) continue;
    const rawHops = safeOwnGet(r, 'hops');
    const hopsLen = safeArrayLength(rawHops);
    const hopStatuses = [];
    let redirects = 0;
    for (let j = 0; j < hopsLen; j += 1) {
      const hopEntry = safeArrayOwnGet(rawHops, j);
      if (!hopEntry.exists) continue;
      const st = safeOwnGet(hopEntry.value, 'status');
      if (typeof st === 'number' && Number.isFinite(st)) {
        hopStatuses.push(st);
        if (st >= 300 && st < 400) redirects += 1;
      }
    }
    const rError = safeOwnGet(r, 'error');
    const rOffOrigin = Boolean(safeOwnGet(r, 'offOrigin'));
    const rStatus = safeOwnGet(r, 'status');
    const rFinalUrl = safeOwnGet(r, 'finalUrl');
    const finalUrlStr = typeof rFinalUrl === 'string' ? rFinalUrl : '';
    if (rError || rOffOrigin || rStatus !== 200) {
      add(
        'http',
        e,
        typeof rError === 'string' && rError
          ? rError
          : rOffOrigin
            ? `leaves the origin: ${finalUrlStr}`
            : safeString(rStatus, '0')
      );
    }
    if (redirects > 1) {
      add('chain', e, hopStatuses.join(' > '));
    } else if (redirects === 1 && hopStatuses.length > 0) {
      add('oneHop', e, `${hopStatuses[0]} -> ${finalUrlStr}`);
    }
    const rCookieLocale = safeOwnGet(r, 'cookieLocale');
    const rLang = safeOwnGet(r, 'lang');
    if (typeof rCookieLocale === 'string' && rCookieLocale && rCookieLocale !== e.locale) {
      add('localeSwitch', e, `cookie NEXT_LOCALE=${rCookieLocale}`);
    } else if (
      typeof rLang === 'string' &&
      rLang &&
      rLang.slice(0, 2) !== e.locale
    ) {
      add('localeSwitch', e, `<html lang="${rLang}">`);
    }
    const rRobots = safeOwnGet(r, 'robots');
    const rXrobots = safeOwnGet(r, 'xrobots');
    if (
      (typeof rRobots === 'string' && /noindex/i.test(rRobots)) ||
      (typeof rXrobots === 'string' && /noindex/i.test(rXrobots))
    ) {
      add('noindex', e, finalUrlStr);
    }
  }
  return out;
}

/** The printable report: one line per group, count and 3 examples. */
export function report(f, counts) {
  const pages = parseBoundedInt(safeOwnGet(counts, 'pages'), 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const links = parseBoundedInt(safeOwnGet(counts, 'links'), 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const targets = parseBoundedInt(safeOwnGet(counts, 'targets'), 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const lines = [
    `${pages} pages read, ${links} links, ${targets} (locale, URL) checks`,
  ];
  for (const key of GROUP_KEYS) {
    const title = GROUPS[key];
    const items = safeOwnGet(f, key);
    const len = safeArrayLength(items);
    const count = len > 0 ? len : 0;
    const sample = [];
    for (let i = 0; i < Math.min(count, 3); i += 1) {
      const entry = safeArrayOwnGet(items, i);
      if (!entry.exists || !isObjectLike(entry.value)) continue;
      const source = sanitizeText(safeString(safeOwnGet(entry.value, 'source')), MAX_LOG_CHARS);
      const raw = sanitizeText(safeString(safeOwnGet(entry.value, 'raw')), MAX_LOG_CHARS);
      const locale = sanitizeText(safeString(safeOwnGet(entry.value, 'locale')), 32);
      const detail = sanitizeText(safeString(safeOwnGet(entry.value, 'detail')), MAX_LOG_CHARS);
      sample.push(`${source} -> ${raw} [${locale}] (${detail})`);
    }
    lines.push(
      `${String(count).padStart(5)}  ${title}${sample.length ? `:\n         ${sample.join('\n         ')}` : ''}`
    );
  }
  return lines.join('\n');
}

/**
 * Breadth-first crawl: the seeds' links, then (depth 1) the links on the pages
 * those reached, until `cap` distinct (locale, URL) checks are made.
 * Returns { edges, results, pages }.
 */
export async function crawl(config) {
  const results = new Map();
  const edges = [];
  const rawSeeds = safeOwnGet(config, 'seeds');
  const rawLocales = safeOwnGet(config, 'locales');
  const cap = parseBoundedInt(safeOwnGet(config, 'cap'), 1, MAX_CAP);
  const depth = parseBoundedInt(safeOwnGet(config, 'depth'), 0, MAX_DEPTH);
  const concurrency = normalizeConcurrency(safeOwnGet(config, 'concurrency'), 1);
  const opts = safeOwnGet(config, 'opts');

  const seedLen = safeArrayLength(rawSeeds);
  const localeLen = safeArrayLength(rawLocales);
  if (cap === null || depth === null || seedLen <= 0 || localeLen <= 0) {
    return { edges, results, pages: 0 };
  }

  const seeds = [];
  for (let i = 0; i < seedLen; i += 1) {
    const entry = safeArrayOwnGet(rawSeeds, i);
    if (!entry.exists) continue;
    const parsed = parseHttpUrl(entry.value);
    if (parsed) seeds.push(parsed.href);
  }
  const locales = [];
  for (let i = 0; i < localeLen; i += 1) {
    const entry = safeArrayOwnGet(rawLocales, i);
    if (
      entry.exists &&
      typeof entry.value === 'string' &&
      LOCALE_TOKEN_RE.test(entry.value) &&
      !hasControlOrLoneSurrogate(entry.value)
    ) {
      locales.push(entry.value);
    }
  }
  if (seeds.length === 0 || locales.length === 0) {
    return { edges, results, pages: 0 };
  }

  const edgeSeen = new Set();
  const key = (l, u) => `${l} ${u}`;
  let pages = 0;
  const addEdges = (locale, source, html) => {
    const fresh = [];
    for (const l of internalLinks(html, source)) {
      const ek = `${locale}\0${source}\0${l.raw}`;
      if (edgeSeen.has(ek)) continue;
      edgeSeen.add(ek);
      edges.push({ locale, source, raw: l.raw, url: l.url });
      fresh.push(l.url);
    }
    return fresh;
  };
  const visit = async (jobs) => {
    const todo = [];
    for (const j of jobs) {
      const k = key(j.locale, j.url);
      if (results.has(k) || results.size >= cap) continue;
      results.set(k, null);
      todo.push(j);
    }
    await mapPool(todo, concurrency, async (j) => {
      const r = await fetchChain(j.url, j.locale, opts);
      pages += r.html ? 1 : 0;
      results.set(key(j.locale, j.url), { ...r, html: undefined });
      j.html = r.html;
    });
    return todo;
  };

  // Level 0 reads the seeds' links; each next level reads the links of the pages the
  // previous level reached. Every target is checked, the last level's are not read on.
  let current = await visit(
    seeds.flatMap((u) => locales.map((l) => ({ locale: l, url: u })))
  );
  for (let level = 0; level <= depth; level += 1) {
    const targets = [];
    for (const j of current) {
      if (!j.html) continue;
      const page = results.get(key(j.locale, j.url))?.finalUrl ?? j.url;
      for (const u of addEdges(j.locale, page, j.html))
        targets.push({ locale: j.locale, url: u });
      j.html = undefined;
    }
    current = await visit(targets);
  }
  for (const j of current) j.html = undefined;
  return { edges, results, pages };
}

function usage(message) {
  console.error(sanitizeText(safeString(message), MAX_LOG_CHARS));
  console.error(
    'usage: node scripts/ops/link-audit.mjs --base-url https://rate.vn [--locales vi,en,cs] [--cap 3000] [--depth 1] [--concurrency 4] [--timeout 30] [--seed /path ...] [--json out.json]'
  );
  process.exit(2);
}

const DEFAULT_SEED_PATHS = [
  '/',
  '/about-us',
  '/developers',
  '/deals',
  '/leaderboard',
  '/compare',
  '/merchants',
  '/faq',
];
// One category page and one detail page per template family, taken from the sitemap.
const TEMPLATE_SEGMENTS = [
  'smartphones',
  'laptops',
  'hotels',
  'banks',
  'credit-cards',
  'merchants',
  'compare',
  'real-estate-projects',
];

/** Seed URLs: the fixed pages plus the first detail page of each template family. */
export function defaultSeeds(sitemapXml, origin) {
  const base = parseHttpUrl(origin);
  if (!base) return [];
  const seeds = DEFAULT_SEED_PATHS.map((p) => new URL(p, base.origin).href);
  const locs = [];
  if (typeof sitemapXml === 'string' && sitemapXml) {
    const safeXml =
      sitemapXml.length > MAX_XML_CHARS
        ? sitemapXml.slice(0, MAX_XML_CHARS)
        : sitemapXml;
    let from = 0;
    while (true) {
      const a = safeXml.indexOf('<loc>', from);
      if (a < 0) break;
      const b = safeXml.indexOf('</loc>', a);
      if (b < 0) break;
      from = b + 6;
      const rawLoc = safeXml.slice(a + 5, b).trim();
      if (!rawLoc || hasControlOrLoneSurrogate(rawLoc)) continue;
      const decoded = decodeEntities(rawLoc).trim();
      if (!decoded || hasControlOrLoneSurrogate(decoded)) continue;
      locs.push(decoded);
    }
  }
  for (const seg of TEMPLATE_SEGMENTS) {
    seeds.push(new URL(`/${seg}`, base.origin).href);
    const detail = locs.find((l) => {
      const u = parseHttpUrl(l);
      return (
        u !== null &&
        u.protocol === base.protocol &&
        u.origin === base.origin &&
        u.pathname.startsWith(`/${seg}/`)
      );
    });
    if (detail) seeds.push(new URL(detail).href);
  }
  return [...new Set(seeds)];
}

/** Parses and validates CLI arguments; returns `{ error }` on bad input. */
export function parseCliArgs(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'base-url': { type: 'string' },
        locales: { type: 'string', default: LOCALES.join(',') },
        cap: { type: 'string', default: String(MAX_CAP) },
        depth: { type: 'string', default: String(MAX_DEPTH) },
        concurrency: { type: 'string', default: String(MAX_CONCURRENCY) },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
        seed: { type: 'string', multiple: true },
        json: { type: 'string' },
      },
    }));
  } catch (err) {
    return { error: sanitizeText(safeString(err?.message ?? err), MAX_LOG_CHARS) };
  }
  if (!values['base-url']) return { error: '--base-url is required' };
  const base = parseBaseUrl(values['base-url']);
  if (!base) {
    return {
      error: `--base-url must be a valid https URL without credentials: ${sanitizeText(values['base-url'], MAX_LOG_CHARS)}`,
    };
  }
  if (hasControlOrLoneSurrogate(values.locales)) {
    return { error: `--locales must be a list of ${LOCALES.join(', ')}` };
  }
  const locales = [
    ...new Set(values.locales.split(',').map((s) => s.trim())),
  ];
  if (locales.length === 0 || locales.some((l) => !LOCALE_SET.has(l))) {
    return { error: `--locales must be a list of ${LOCALES.join(', ')}` };
  }
  const cap = parseBoundedInt(values.cap, 1, MAX_CAP);
  if (cap === null) {
    return { error: `--cap must be a whole number from 1 to ${MAX_CAP}` };
  }
  const depth = parseBoundedInt(values.depth, 0, MAX_DEPTH);
  if (depth === null) {
    return { error: `--depth must be 0 or ${MAX_DEPTH}` };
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
  let seeds = null;
  if (values.seed?.length) {
    seeds = [];
    for (const rawSeed of values.seed) {
      if (!rawSeed || hasControlOrLoneSurrogate(rawSeed)) {
        return { error: '--seed contains invalid characters' };
      }
      let resolved;
      try {
        resolved = new URL(rawSeed, base.origin);
      } catch {
        return { error: `--seed is not a valid URL or path: ${sanitizeText(rawSeed, MAX_LOG_CHARS)}` };
      }
      if (
        resolved.protocol !== base.protocol ||
        resolved.origin !== base.origin ||
        resolved.username ||
        resolved.password ||
        hasControlOrLoneSurrogate(resolved.href)
      ) {
        return { error: '--seed must be on the --base-url origin without credentials' };
      }
      seeds.push(resolved.href);
    }
  }
  if (values.json !== undefined) {
    if (!values.json || hasControlOrLoneSurrogate(values.json)) {
      return { error: '--json path is invalid' };
    }
  }
  return {
    base,
    locales,
    cap,
    depth,
    concurrency,
    timeoutS,
    seeds,
    json: values.json,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) usage(parsed.error);
  const { base, locales, cap, depth, concurrency, timeoutS, json } = parsed;
  const opts = { timeoutMs: timeoutS * 1000 };

  let seeds = parsed.seeds;
  if (!seeds) {
    const sitemap = await readSitemap(
      new URL('/sitemap.xml', base.origin).href,
      opts
    );
    if (sitemap.error) fail(sanitizeText(sitemap.error, MAX_LOG_CHARS));
    if (isSitemapIndex(sitemap.xml)) fail('sitemap.xml is a sitemap index');
    seeds = defaultSeeds(sitemap.xml, base.origin);
  }
  console.log(
    `Link audit of ${base.origin}: ${seeds.length} seed pages x ${locales.join('/')}, depth ${depth}, cap ${cap}, ${concurrency} at a time`
  );
  const { edges, results, pages } = await crawl({
    seeds,
    locales,
    cap,
    depth,
    concurrency,
    opts,
  });
  const f = findings(edges, results);
  console.log(report(f, { pages, links: edges.length, targets: results.size }));
  if (json)
    writeFileSync(
      json,
      JSON.stringify({ findings: f, edges: edges.length }, null, 1)
    );
  process.exit(failing(f) ? 1 : 0);
}

if (isMain(import.meta.url)) await main();
