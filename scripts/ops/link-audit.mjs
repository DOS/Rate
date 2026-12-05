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
const MAX_HOPS = 5;
const LOCALES = ['vi', 'en', 'cs'];
const LOCALE_PREFIX_RE = /^\/(?:vi|en|cs)(?:[/?#]|$)/i;

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
      String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff))
    )
    .replace(/&#(\d+);/g, (_, d) =>
      String.fromCodePoint(Math.min(Number(d), 0x10ffff))
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const MAX_TAG_LENGTH = 8000;

/**
 * The raw `href` of every `<a ...>` tag in `html`, in order. Found with indexOf so
 * the work stays linear on a hostile page.
 */
export function anchorHrefs(html) {
  const lower = html.toLowerCase();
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
    const tag = html.slice(start, end + 1);
    const m = tag.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/i);
    const raw = m?.[1] ?? m?.[2] ?? m?.[3];
    if (raw !== undefined) out.push(decodeEntities(raw).trim());
  }
  return out;
}

/** The `lang` of `<html>` (lowercase) or null. */
export function htmlLang(html) {
  const start = html.toLowerCase().indexOf('<html');
  if (start < 0) return null;
  const end = html.indexOf('>', start);
  if (end < 0 || end - start > MAX_TAG_LENGTH) return null;
  return (
    html
      .slice(start, end + 1)
      .match(/\slang\s*=\s*"([^"]*)"/i)?.[1]
      ?.toLowerCase() ?? null
  );
}

/** The robots meta content of the page, or null. */
export function robotsMeta(html) {
  const lower = html.toLowerCase();
  let from = 0;
  while (true) {
    const start = lower.indexOf('<meta', from);
    if (start < 0) return null;
    const end = lower.indexOf('>', start);
    if (end < 0) return null;
    from = end + 1;
    if (end - start > MAX_TAG_LENGTH) continue;
    const tag = html.slice(start, end + 1);
    if (/\sname\s*=\s*"robots"/i.test(tag))
      return tag.match(/\scontent\s*=\s*"([^"]*)"/i)?.[1] ?? '';
  }
}

/**
 * The same-origin links of a page as { raw, url }: relative hrefs resolved against
 * `pageUrl`, fragments cut, mailto/tel/javascript and other origins skipped.
 */
export function internalLinks(html, pageUrl) {
  const origin = new URL(pageUrl).origin;
  const out = [];
  for (const raw of anchorHrefs(html)) {
    if (!raw || raw.startsWith('#')) continue;
    if (/^(?:mailto|tel|javascript|data|sms|blob):/i.test(raw)) continue;
    let url;
    try {
      url = new URL(raw, pageUrl);
    } catch {
      continue;
    }
    if (url.origin !== origin) continue;
    url.hash = '';
    out.push({ raw, url: url.href });
  }
  return out;
}

/** Ways the href text itself is not clean. */
export function rawIssues(raw) {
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

/**
 * One URL followed by hand: [{ url, status, location }] per hop, the last
 * response's body read for a 200 HTML page. Returns { hops, finalUrl, status,
 * html, lang, robots, xrobots, cookieLocale, error }.
 */
export async function fetchChain(
  url,
  locale,
  { timeoutMs, fetchImpl = fetch }
) {
  const origin = new URL(url).origin;
  const hops = [];
  let current = url;
  let cookieLocale = null;
  try {
    for (let i = 0; i <= MAX_HOPS; i++) {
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
      const setCookies =
        typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : [res.headers.get('set-cookie') ?? ''];
      for (const c of setCookies) {
        const m = c.match(/NEXT_LOCALE=([a-z-]+)/i);
        if (m) cookieLocale = m[1].toLowerCase();
      }
      const location = res.headers.get('location');
      hops.push({ url: current, status: res.status, location });
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => undefined);
        const next = new URL(location, current);
        if (next.origin !== origin) {
          return {
            hops,
            finalUrl: next.href,
            status: res.status,
            offOrigin: true,
            cookieLocale,
          };
        }
        current = next.href;
        continue;
      }
      const xrobots = res.headers.get('x-robots-tag');
      const type = res.headers.get('content-type') ?? '';
      const done = {
        hops,
        finalUrl: current,
        status: res.status,
        xrobots,
        cookieLocale,
      };
      if (res.status !== 200 || !res.body || !/html/i.test(type)) {
        await res.body?.cancel().catch(() => undefined);
        return done;
      }
      const decoder = new TextDecoder();
      let html = '';
      for await (const chunk of res.body) {
        html += decoder.decode(chunk, { stream: true });
        if (html.length > MAX_BODY_CHARS) break;
      }
      await res.body.cancel().catch(() => undefined);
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
    return {
      hops,
      finalUrl: current,
      status: 0,
      error:
        err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? err),
      cookieLocale,
    };
  }
}

const GROUPS = {
  http: 'link target is not 200 (4xx, 5xx, error, or a redirect that never lands)',
  chain: 'redirect chain longer than one hop',
  localePrefix: 'href starts with /vi, /en or /cs',
  localeSwitch:
    'following the link switches the locale (cookie or <html lang>)',
  noindex: 'link points at a noindex page',
  rawHref: 'href has a raw space or an unencoded non-ASCII character',
  doubleSlash: 'href path has a double slash',
  oneHop: 'redirect of exactly one hop (informational)',
};

/** Groups that fail the run; oneHop is informational. */
export const failing = (f) =>
  Object.entries(f).some(([k, items]) => items.length > 0 && k !== 'oneHop');

/**
 * Problem groups. `edges` is [{ locale, source, raw, url }], `results` maps
 * `${locale} ${url}` to a fetchChain result. Each item is { locale, source, raw,
 * url, detail }.
 */
export function findings(edges, results) {
  const out = Object.fromEntries(Object.keys(GROUPS).map((k) => [k, []]));
  const seen = new Set();
  const add = (group, e, detail) => {
    const key = `${group} ${e.locale} ${e.source} ${e.raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    out[group].push({ ...e, detail });
  };
  for (const e of edges) {
    for (const issue of rawIssues(e.raw)) {
      const group = {
        space: 'rawHref',
        unencoded: 'rawHref',
        localePrefix: 'localePrefix',
        doubleSlash: 'doubleSlash',
      }[issue];
      add(group, e, e.raw);
    }
    const r = results.get(`${e.locale} ${e.url}`);
    if (!r) continue;
    const redirects = r.hops.filter(
      (h) => h.status >= 300 && h.status < 400
    ).length;
    if (r.error || r.offOrigin || r.status !== 200)
      add(
        'http',
        e,
        r.error ??
          (r.offOrigin ? `leaves the origin: ${r.finalUrl}` : String(r.status))
      );
    if (redirects > 1) add('chain', e, r.hops.map((h) => h.status).join(' > '));
    else if (redirects === 1)
      add('oneHop', e, `${r.hops[0].status} -> ${r.finalUrl}`);
    if (r.cookieLocale && r.cookieLocale !== e.locale)
      add('localeSwitch', e, `cookie NEXT_LOCALE=${r.cookieLocale}`);
    else if (r.lang && r.lang.slice(0, 2) !== e.locale)
      add('localeSwitch', e, `<html lang="${r.lang}">`);
    if (/noindex/i.test(r.robots ?? '') || /noindex/i.test(r.xrobots ?? ''))
      add('noindex', e, r.finalUrl);
  }
  return out;
}

/** The printable report: one line per group, count and 3 examples. */
export function report(f, counts) {
  const lines = [
    `${counts.pages} pages read, ${counts.links} links, ${counts.targets} (locale, URL) checks`,
  ];
  for (const [key, title] of Object.entries(GROUPS)) {
    const items = f[key];
    const sample = items
      .slice(0, 3)
      .map((x) => `${x.source} -> ${x.raw} [${x.locale}] (${x.detail})`);
    lines.push(
      `${String(items.length).padStart(5)}  ${title}${sample.length ? `:\n         ${sample.join('\n         ')}` : ''}`
    );
  }
  return lines.join('\n');
}

/**
 * Breadth-first crawl: the seeds' links, then (depth 1) the links on the pages
 * those reached, until `cap` distinct (locale, URL) checks are made.
 * Returns { edges, results, pages }.
 */
export async function crawl({ seeds, locales, cap, depth, concurrency, opts }) {
  const results = new Map();
  const edges = [];
  const edgeSeen = new Set();
  const key = (l, u) => `${l} ${u}`;
  let pages = 0;
  const addEdges = (locale, source, html) => {
    const fresh = [];
    for (const l of internalLinks(html, source)) {
      const ek = `${locale} ${source} ${l.raw}`;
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
      if (results.has(k) || results.size + todo.length >= cap) continue;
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
  for (let level = 0; level <= depth; level++) {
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
  console.error(message);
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
  const seeds = DEFAULT_SEED_PATHS.map((p) => new URL(p, origin).href);
  const locs = [];
  let from = 0;
  while (true) {
    const a = sitemapXml.indexOf('<loc>', from);
    if (a < 0) break;
    const b = sitemapXml.indexOf('</loc>', a);
    if (b < 0) break;
    locs.push(decodeEntities(sitemapXml.slice(a + 5, b).trim()));
    from = b + 6;
  }
  for (const seg of TEMPLATE_SEGMENTS) {
    seeds.push(new URL(`/${seg}`, origin).href);
    const detail = locs.find((l) => {
      try {
        const u = new URL(l);
        return u.origin === origin && u.pathname.startsWith(`/${seg}/`);
      } catch {
        return false;
      }
    });
    if (detail) seeds.push(detail);
  }
  return [...new Set(seeds)];
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        'base-url': { type: 'string' },
        locales: { type: 'string', default: LOCALES.join(',') },
        cap: { type: 'string', default: '3000' },
        depth: { type: 'string', default: '1' },
        concurrency: { type: 'string', default: String(MAX_CONCURRENCY) },
        timeout: { type: 'string', default: '30' },
        seed: { type: 'string', multiple: true },
        json: { type: 'string' },
      },
    }));
  } catch (err) {
    usage(err?.message ?? String(err));
  }
  if (!values['base-url']) usage('--base-url is required');
  let base;
  try {
    base = new URL(values['base-url']);
  } catch {
    usage(`--base-url is not a URL: ${values['base-url']}`);
  }
  if (base.protocol !== 'https:') usage('--base-url must be https');
  const locales = values.locales.split(',').map((s) => s.trim());
  if (locales.length === 0 || locales.some((l) => !LOCALES.includes(l)))
    usage(`--locales must be a list of ${LOCALES.join(', ')}`);
  const cap = Number(values.cap);
  if (!Number.isInteger(cap) || cap < 1 || cap > 3000)
    usage('--cap must be a whole number from 1 to 3000');
  const depth = Number(values.depth);
  if (!Number.isInteger(depth) || depth < 0 || depth > 1)
    usage('--depth must be 0 or 1');
  const concurrency = Number(values.concurrency);
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_CONCURRENCY
  )
    usage(`--concurrency must be 1 to ${MAX_CONCURRENCY}`);
  const timeoutS = Number(values.timeout);
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 120)
    usage('--timeout must be a whole number of seconds from 1 to 120');
  const opts = { timeoutMs: timeoutS * 1000 };

  let seeds;
  if (values.seed?.length) {
    seeds = values.seed.map((s) => new URL(s, base.origin).href);
    if (seeds.some((s) => new URL(s).origin !== base.origin))
      usage('--seed must be on the --base-url origin');
  } else {
    const sitemap = await readSitemap(
      new URL('/sitemap.xml', base.origin).href,
      opts
    );
    if (sitemap.error) fail(sitemap.error);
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
  if (values.json)
    writeFileSync(
      values.json,
      JSON.stringify({ findings: f, edges: edges.length }, null, 1)
    );
  process.exit(failing(f) ? 1 : 0);
}

if (isMain(import.meta.url)) await main();
