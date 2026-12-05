import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditPage,
  failing,
  findings,
  readHead,
  report,
  sitemapEntries,
} from './sitemap-audit.mjs';

const U = 'https://rate.vn';
const page = (over) => ({
  url: `${U}/a`,
  lastmod: '2026-12-01T00:00:00.000Z',
  status: 200,
  canonical: over.url ?? `${U}/a`,
  robots: null,
  title: `T ${over.url ?? 'a'}`,
  ...over,
});

test('reads the head: canonical, robots and the title with entities decoded', () => {
  const html =
    '<head><title>Airy &amp; Yoga | Rate.vn</title><meta name="robots" content="noindex,follow"/><link rel="canonical" href="https://rate.vn/a?x=1&amp;y=2"/></head>';
  assert.deepEqual(readHead(html), {
    canonical: 'https://rate.vn/a?x=1&y=2',
    robots: 'noindex,follow',
    title: 'Airy & Yoga | Rate.vn',
  });
  assert.deepEqual(readHead('<head></head>'), {
    canonical: null,
    robots: null,
    title: null,
  });
});

test('reads <url> entries with their lastmod, keeping duplicates', () => {
  const xml = `<urlset><url><loc>${U}/</loc><lastmod>2026-12-05T06:41:16.545Z</lastmod></url>
    <url><loc> ${U}/faq </loc></url><url><loc>${U}/faq</loc></url></urlset>`;
  assert.deepEqual(sitemapEntries(xml), [
    { loc: `${U}/`, lastmod: '2026-12-05T06:41:16.545Z' },
    { loc: `${U}/faq`, lastmod: null },
    { loc: `${U}/faq`, lastmod: null },
  ]);
});

test('a clean sitemap has no failing group; the root canonical without a slash matches', () => {
  const f = findings([
    page({ url: `${U}/`, canonical: U }),
    page({ url: `${U}/b`, canonical: `${U}/b`, title: 'B' }),
  ]);
  assert.equal(failing(f), false);
});

test('groups non-200, redirects, canonical problems, noindex, duplicates and dates', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const f = findings(
    [
      page({ url: `${U}/gone`, status: 404 }),
      page({ url: `${U}/moved`, status: 308, location: '/new' }),
      page({ url: `${U}/err`, status: undefined, error: 'timeout' }),
      page({ url: `${U}/nocan`, canonical: null }),
      page({ url: `${U}/other`, canonical: `${U}/elsewhere` }),
      page({ url: `${U}/ni`, robots: 'noindex, follow' }),
      page({ url: `${U}/hdr`, xrobots: 'noindex' }),
      page({ url: `${U}/dup` }),
      page({ url: `${U}/dup` }),
      page({ url: `${U}/future`, lastmod: '2027-01-01T00:00:00Z' }),
      page({ url: `${U}/nolm`, lastmod: null }),
    ],
    now
  );
  assert.equal(f.notOk.length, 2);
  assert.equal(f.redirect.length, 1);
  assert.deepEqual(f.noCanonical, [`${U}/nocan`]);
  assert.deepEqual(f.canonicalMismatch, [`${U}/other -> ${U}/elsewhere`]);
  assert.deepEqual(f.noindex.sort(), [`${U}/hdr`, `${U}/ni`]);
  assert.deepEqual(f.duplicateLoc, [`${U}/dup`]);
  assert.deepEqual(f.futureLastmod, [`${U}/future`]);
  assert.deepEqual(f.noLastmod, [`${U}/nolm`]);
  assert.equal(failing(f), true);
  assert.match(report(f, 11), /11 URLs audited[\s\S]*non-200/);
});

test('a shared title or a missing lastmod alone does not fail the run', () => {
  const f = findings([
    page({ url: `${U}/p1`, title: 'Same' }),
    page({
      url: `${U}/p2`,
      canonical: `${U}/p2`,
      title: 'Same',
      lastmod: null,
    }),
  ]);
  assert.equal(f.sharedTitle.length, 1);
  assert.equal(failing(f), false);
});

test('auditPage stops at the end of the head (the body here never ends), never follows a redirect, reports errors', async () => {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    pull(c) {
      c.enqueue(
        enc.encode(
          '<head><title>T</title><link rel="canonical" href="https://rate.vn/a"/></head><body>'
        )
      );
    },
  });
  const calls = [];
  const ok = await auditPage(
    { loc: `${U}/a`, lastmod: null },
    {
      timeoutMs: 1000,
      fetchImpl: async (url, init) => {
        calls.push(init.redirect);
        return new Response(stream, { status: 200 });
      },
    }
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.canonical, `${U}/a`);
  assert.deepEqual(calls, ['manual']);

  const moved = await auditPage(
    { loc: `${U}/m`, lastmod: null },
    {
      timeoutMs: 1000,
      fetchImpl: async () =>
        new Response(null, { status: 308, headers: { location: '/x' } }),
    }
  );
  assert.equal(moved.status, 308);
  assert.equal(moved.location, '/x');

  const err = await auditPage(
    { loc: `${U}/e`, lastmod: null },
    {
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    }
  );
  assert.equal(err.error, 'fetch failed');
});

test('linear on a long head and many entries', () => {
  const t0 = performance.now();
  for (const unclosed of [
    '<meta name="x" ',
    '<link rel="a" ',
    '<title>',
    '<link rel="canonical" href="',
  ])
    readHead(`<head>${unclosed.repeat(50_000)}`);
  sitemapEntries('<url><loc>'.repeat(20_000));
  sitemapEntries('<url><loc>x</loc></url>'.repeat(20_000));
  assert.ok(performance.now() - t0 < 500);
});
