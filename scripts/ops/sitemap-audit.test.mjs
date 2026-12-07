import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditPage,
  failing,
  findings,
  normalizeTimeoutMs,
  parseBaseUrl,
  parseBoundedInt,
  parseCliArgs,
  parseHttpUrl,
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

test('parseBoundedInt, normalizeTimeoutMs, parseHttpUrl, parseBaseUrl, and parseCliArgs enforce strict guards', () => {
  assert.equal(parseBoundedInt('1', 1, 4), 1);
  assert.equal(parseBoundedInt('4', 1, 4), 4);
  for (const bad of [
    -0,
    '-0',
    '-1',
    -1,
    '0',
    '01',
    '+1',
    ' 1 ',
    '1.5',
    1.5,
    '1e1',
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '9007199254740993',
    null,
    undefined,
  ]) {
    assert.equal(parseBoundedInt(bad, 1, 120), null);
  }

  assert.equal(normalizeTimeoutMs(-0, 5000), 5000);
  assert.equal(normalizeTimeoutMs(NaN, 5000), 5000);
  assert.equal(normalizeTimeoutMs(Infinity, 5000), 5000);
  assert.equal(normalizeTimeoutMs(999_999), 120_000);

  assert.equal(parseBaseUrl(`${U}/sitemap.xml`)?.origin, U);
  assert.equal(parseBaseUrl('http://rate.vn'), null);
  assert.equal(parseHttpUrl('http://localhost:3000/a')?.origin, 'http://localhost:3000');
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,x',
    'https://u:p@rate.vn/',
    `${U}/\u0000`,
    `${U}/\ud800`,
  ]) {
    assert.equal(parseHttpUrl(bad), null);
    assert.equal(parseBaseUrl(bad), null);
  }

  const ok = parseCliArgs(['--base-url', U, '--concurrency', '2', '--timeout', '45', '--json', 'report.json']);
  assert.equal(ok.error, undefined);
  assert.equal(ok.base.origin, U);
  assert.equal(ok.concurrency, 2);
  assert.equal(ok.timeoutS, 45);
  assert.equal(ok.json, 'report.json');

  for (const badArgs of [
    [],
    ['--base-url', 'http://rate.vn'],
    ['--base-url', 'https://u:p@rate.vn'],
    ['--base-url', `${U}/\ud800`],
    ['--base-url', U, '--concurrency', '01'],
    ['--base-url', U, '--concurrency', '-0'],
    ['--base-url', U, '--concurrency', '5'],
    ['--base-url', U, '--timeout', '0'],
    ['--base-url', U, '--timeout', '01'],
    ['--base-url', U, '--timeout', '121'],
    ['--base-url', U, '--json', ''],
    ['--base-url', U, '--json', 'bad\u0000.json'],
  ]) {
    const parsed = parseCliArgs(badArgs);
    assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0);
  }
});

test('readHead and sitemapEntries handle lone surrogates, control chars, out-of-range entities, and double-encoding', () => {
  const head = readHead(
    '<head><title>Safe &amp;lt; &#x26;quot; &#x110000;&#xd800;\u0007\ud800</title><meta name="robots" content="noindex\u0000\udfff"/><link rel="canonical" href="https://rate.vn/a?x=1&amp;y=2"/></head>'
  );
  assert.equal(head.title, 'Safe &lt; &quot;');
  assert.equal(head.robots, 'noindex');
  assert.equal(head.canonical, `${U}/a?x=1&y=2`);

  const badCan = readHead(
    '<head><link rel="canonical" href="https://rate.vn/bad&#xd800;"/></head>'
  );
  assert.equal(badCan.canonical, null);
  assert.deepEqual(readHead(null), { canonical: null, robots: null, title: null });

  const xml = [
    `<url><loc>${U}/ok</loc><lastmod>2026-12-01T00:00:00Z</lastmod></url>`,
    `<url><loc>${U}/bad-ctrl\u0000</loc></url>`,
    `<url><loc>${U}/bad-surr\ud800</loc></url>`,
    `<url><loc>${U}/bad-entity&#xd800;</loc></url>`,
    `<url><loc>${U}/bad-oob&#x110000;</loc></url>`,
    `<url><loc>${U}/bad-lm</loc><lastmod>2026-12-01\u0007</lastmod></url>`,
  ].join('');
  assert.deepEqual(sitemapEntries(xml), [
    { loc: `${U}/ok`, lastmod: '2026-12-01T00:00:00Z' },
    { loc: `${U}/bad-lm`, lastmod: null },
  ]);
  assert.deepEqual(sitemapEntries(undefined), []);
});

test('auditPage, findings, failing, and report resist revoked proxies, throwing getters, and prototype keys', async () => {
  const badUrl = await auditPage({ loc: 'javascript:alert(1)', lastmod: null }, { timeoutMs: 1000 });
  assert.equal(badUrl.error, 'invalid url');

  const credUrl = await auditPage({ loc: 'https://u:p@rate.vn/a', lastmod: null }, { timeoutMs: 1000 });
  assert.equal(credUrl.error, 'invalid url');

  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();

  const revokedEntry = await auditPage(revoked, revoked);
  assert.equal(revokedEntry.error, 'invalid url');

  const nullRes = await auditPage(
    { loc: `${U}/a`, lastmod: null },
    { timeoutMs: 1000, fetchImpl: async () => null }
  );
  assert.equal(nullRes.error, 'invalid response');

  const throwingErr = Object.defineProperty({}, 'message', {
    get() {
      throw new Error('getter boom');
    },
  });
  const errRes = await auditPage(
    { loc: `${U}/a`, lastmod: null },
    {
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw throwingErr;
      },
    }
  );
  assert.equal(errRes.error, 'error');

  assert.equal(failing(revoked), false);
  assert.equal(failing(Object.create({ notOk: ['x'] })), false);

  const throwingPage = Object.defineProperty({}, 'url', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  const f = findings([
    revoked,
    throwingPage,
    null,
    page({ url: `${U}/p1`, title: '__proto__' }),
    page({ url: `${U}/p2`, canonical: `${U}/p2`, title: '__proto__' }),
    page({ url: `${U}/p3`, canonical: 'javascript:alert(1)', title: 'constructor' }),
  ]);
  assert.equal(f.sharedTitle.length, 1);
  assert.equal(f.sharedTitle[0].title, '__proto__');
  assert.deepEqual(f.canonicalMismatch, [`${U}/p3 -> javascript:alert(1)`]);

  const out = report(
    {
      notOk: [`${U}/bad\u0000\ud800 (500\r\nInjected)`],
      sharedTitle: [{ title: 'T\u0007\udfff', urls: [`${U}/a`, `${U}/b`] }],
    },
    -0
  );
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\uD800-\uDFFF]/.test(out), false);
  assert.match(out, /^0 URLs audited/);

  const fWithRevokedNow = findings(
    [page({ url: `${U}/ok`, lastmod: '2026-12-01T00:00:00Z' })],
    revoked
  );
  assert.equal(failing(fWithRevokedNow), false);
});

test('sanitizeText truncation does not split UTF-16 surrogate pairs at maxLen', () => {
  const head = readHead(
    `<head><title>${'a'.repeat(999)}\uD83D\uDE00</title><meta name="robots" content="${'b'.repeat(499)}\uD83D\uDE00"/></head>`
  );
  assert.equal(head.title, 'a'.repeat(999));
  assert.equal(head.robots, 'b'.repeat(499));
  assert.equal(head.title.isWellFormed(), true);
  assert.equal(head.robots.isWellFormed(), true);

  const out = report({ notOk: [`${'c'.repeat(511)}\uD83D\uDE00`] }, 1);
  assert.equal(out.isWellFormed(), true);
});
