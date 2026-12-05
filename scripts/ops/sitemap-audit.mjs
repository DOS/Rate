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

/** `https://rate.vn` and `https://rate.vn/` are the same URL. */
const sameUrl = (a, b) => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
      String.fromCodePoint(parseInt(h, 16))
    )
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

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
  const lower = html.toLowerCase();
  let canonical = null;
  for (const t of tags(html, lower, 'link')) {
    if (attr(t, 'rel')?.toLowerCase() === 'canonical') {
      canonical = attr(t, 'href');
      break;
    }
  }
  let robots = null;
  for (const t of tags(html, lower, 'meta')) {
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
    if (close >= 0) title = html.slice(open + 1, close).trim();
  }
  return {
    canonical: canonical === null ? null : decodeEntities(canonical),
    robots,
    title: title === null ? null : decodeEntities(title),
  };
}

/** `<url>` entries of the sitemap: { loc, lastmod }, in order, duplicates kept. */
export function sitemapEntries(xml) {
  const entries = [];
  const tag = (s, name) => {
    const open = s.indexOf(`<${name}>`);
    if (open < 0) return null;
    const close = s.indexOf(`</${name}>`, open);
    return close < 0 ? null : s.slice(open + name.length + 2, close).trim();
  };
  let from = 0;
  while (true) {
    const start = xml.indexOf('<url>', from);
    if (start < 0) break;
    const end = xml.indexOf('</url>', start);
    if (end < 0) break;
    const body = xml.slice(start + 5, end);
    from = end + 6;
    const loc = tag(body, 'loc');
    if (!loc) continue;
    const lastmod = tag(body, 'lastmod');
    entries.push({ loc: decodeEntities(loc), lastmod: lastmod || null });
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
  const seen = new Set();
  const titles = new Map();
  for (const p of pages) {
    if (seen.has(p.url)) out.duplicateLoc.push(p.url);
    seen.add(p.url);
    if (!p.lastmod) out.noLastmod.push(p.url);
    else if (Date.parse(p.lastmod) > now.getTime() + 60_000)
      out.futureLastmod.push(p.url);
    if (p.error) {
      out.notOk.push(`${p.url} (${p.error})`);
      continue;
    }
    if (p.status >= 300 && p.status < 400) {
      out.redirect.push(`${p.url} -> ${p.location ?? '?'} (${p.status})`);
      continue;
    }
    if (p.status !== 200) {
      out.notOk.push(`${p.url} (${p.status})`);
      continue;
    }
    if (!p.canonical) out.noCanonical.push(p.url);
    else if (!sameUrl(p.canonical, p.url))
      out.canonicalMismatch.push(`${p.url} -> ${p.canonical}`);
    if (/noindex/i.test(p.robots ?? '') || /noindex/i.test(p.xrobots ?? ''))
      out.noindex.push(p.url);
    if (p.title) {
      const list = titles.get(p.title) ?? [];
      list.push(p.url);
      titles.set(p.title, list);
    }
  }
  for (const [title, urls] of titles)
    if (urls.length > 1) out.sharedTitle.push({ title, urls });
  return out;
}

/** One page: status, redirect target, and the head's canonical, robots and title. */
export async function auditPage(
  { loc, lastmod },
  { timeoutMs, fetchImpl = fetch }
) {
  const base = { url: loc, lastmod };
  try {
    const res = await fetchImpl(loc, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const page = {
      ...base,
      status: res.status,
      location: res.headers.get('location'),
      xrobots: res.headers.get('x-robots-tag'),
    };
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel();
      return page;
    }
    const decoder = new TextDecoder();
    let html = '';
    for await (const chunk of res.body) {
      html += decoder.decode(chunk, { stream: true });
      if (/<\/head>/i.test(html) || html.length > MAX_HEAD_BYTES) break;
    }
    await res.body.cancel().catch(() => undefined);
    return { ...page, ...readHead(html) };
  } catch (err) {
    return {
      ...base,
      error:
        err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? err),
    };
  }
}

const GROUP_TITLES = {
  notOk: 'non-200',
  redirect: 'redirects',
  noCanonical: 'no canonical',
  canonicalMismatch: 'canonical differs from the listed URL',
  noindex: 'noindex pages in the sitemap',
  duplicateLoc: 'duplicate <loc>',
  noLastmod: 'no <lastmod>',
  futureLastmod: '<lastmod> in the future',
  sharedTitle: 'pages sharing a <title>',
};

/** The printable report: one line per group with its count and 3 examples. */
export function report(f, total) {
  const lines = [`${total} URLs audited`];
  for (const [key, title] of Object.entries(GROUP_TITLES)) {
    const items = f[key];
    const sample = items
      .slice(0, 3)
      .map((x) =>
        typeof x === 'string' ? x : `${x.title} (${x.urls.length})`
      );
    lines.push(
      `${String(items.length).padStart(5)}  ${title}${sample.length ? `: ${sample.join('; ')}` : ''}`
    );
  }
  return lines.join('\n');
}

/** Problem groups that fail the run (a shared title is a data hint only). */
export const failing = (f) =>
  Object.entries(f).some(
    ([key, items]) =>
      items.length > 0 && key !== 'sharedTitle' && key !== 'noLastmod'
  );

function usage(message) {
  console.error(message);
  console.error(
    'usage: node scripts/ops/sitemap-audit.mjs --base-url https://rate.vn [--concurrency 4] [--timeout 30] [--json out.json]'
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
        timeout: { type: 'string', default: '30' },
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

  const sitemapUrl = new URL('/sitemap.xml', base.origin).href;
  const sitemap = await readSitemap(sitemapUrl, opts);
  if (sitemap.error) fail(sitemap.error);
  if (isSitemapIndex(sitemap.xml)) fail(`${sitemapUrl} is a sitemap index`);
  const origin = base.origin;
  const entries = sitemapEntries(sitemap.xml).filter((e) => {
    try {
      const u = new URL(e.loc);
      return u.origin === origin && !u.username && !u.password;
    } catch {
      return false;
    }
  });
  if (entries.length === 0) fail(`no page URL on ${origin} in ${sitemapUrl}`);
  console.log(
    `Auditing ${entries.length} URLs from ${sitemapUrl}, ${concurrency} at a time`
  );
  const pages = await mapPool(entries, concurrency, (e) => auditPage(e, opts));
  const f = findings(pages);
  console.log(report(f, pages.length));
  if (values.json)
    writeFileSync(values.json, JSON.stringify({ pages, findings: f }, null, 1));
  process.exit(failing(f) ? 1 : 0);
}

if (isMain(import.meta.url)) await main();
