import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  anchorHrefs,
  crawl,
  defaultSeeds,
  failing,
  fetchChain,
  findings,
  htmlLang,
  internalLinks,
  rawIssues,
  report,
  robotsMeta,
} from './link-audit.mjs';

const O = 'https://rate.vn';

test('anchorHrefs reads quoted, single-quoted and bare hrefs, decodes entities', () => {
  const html =
    '<A class="x" HREF="/a?x=1&amp;y=2">a</A><a href=\'/b\'>b</a><a href=/c>c</a><a>none</a><abbr href="/no">x</abbr><link href="/l">';
  assert.deepEqual(anchorHrefs(html), ['/a?x=1&y=2', '/b', '/c']);
});

test('internalLinks keeps same-origin links, resolves relative, cuts fragments', () => {
  const html = [
    '<a href="/smartphones/x">1</a>',
    '<a href="https://rate.vn/laptops#top">2</a>',
    '<a href="y">3</a>',
    '<a href="https://other.example/z">4</a>',
    '<a href="mailto:a@b.c">5</a>',
    '<a href="#only">6</a>',
    '<a href="javascript:void(0)">7</a>',
    '<a href="//cdn.example/x">8</a>',
  ].join('');
  const links = internalLinks(html, `${O}/hotels/h`);
  assert.deepEqual(
    links.map((l) => l.url),
    [`${O}/smartphones/x`, `${O}/laptops`, `${O}/hotels/y`]
  );
  assert.equal(links[1].raw, 'https://rate.vn/laptops#top');
});

test('htmlLang and robotsMeta', () => {
  assert.equal(
    htmlLang('<!DOCTYPE html><html lang="CS" class="a"><head>'),
    'cs'
  );
  assert.equal(htmlLang('<html><head>'), null);
  assert.equal(
    robotsMeta(
      '<meta charset="utf-8"><meta name="robots" content="noindex, follow">'
    ),
    'noindex, follow'
  );
  assert.equal(robotsMeta('<meta name="description" content="x">'), null);
});

test('rawIssues flags space, unencoded letters, locale prefix, double slash', () => {
  assert.deepEqual(rawIssues('/smartphones/iphone-16'), []);
  assert.deepEqual(rawIssues('/smartphones/iphone%2016'), []);
  assert.deepEqual(rawIssues('/hotels/khách-sạn'), ['unencoded']);
  assert.deepEqual(rawIssues('/hotels/a b'), ['space']);
  assert.deepEqual(rawIssues('/en/smartphones'), ['localePrefix']);
  assert.deepEqual(rawIssues('/vi'), ['localePrefix']);
  assert.deepEqual(rawIssues('https://rate.vn/cs/deals?x=1'), ['localePrefix']);
  assert.deepEqual(rawIssues('/envision'), []);
  assert.deepEqual(rawIssues('/a//b'), ['doubleSlash']);
  assert.deepEqual(rawIssues('//cdn.example/x'), []);
});

function res(status, { headers = {}, body = '', cookies = [] } = {}) {
  const h = new Headers(headers);
  return {
    status,
    headers: Object.assign(h, { getSetCookie: () => cookies }),
    body: body ? new Response(body).body : null,
  };
}

test('fetchChain follows redirects by hand, keeps the locale cookie, reads a 200 page', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.headers.cookie, init.redirect]);
    if (url === `${O}/en/deals`)
      return res(308, {
        headers: { location: '/deals' },
        cookies: ['NEXT_LOCALE=en; Path=/'],
      });
    if (url === `${O}/deals`)
      return res(200, {
        headers: { 'content-type': 'text/html' },
        body: '<html lang="vi"><head><meta name="robots" content="noindex"></head><a href="/x">x</a>',
      });
    return res(404);
  };
  const r = await fetchChain(`${O}/en/deals`, 'cs', {
    timeoutMs: 1000,
    fetchImpl,
  });
  assert.deepEqual(
    r.hops.map((h) => h.status),
    [308, 200]
  );
  assert.equal(r.finalUrl, `${O}/deals`);
  assert.equal(r.cookieLocale, 'en');
  assert.equal(r.lang, 'vi');
  assert.equal(r.robots, 'noindex');
  assert.ok(
    seen.every(
      ([, cookie, mode]) => cookie === 'NEXT_LOCALE=cs' && mode === 'manual'
    )
  );
  assert.ok(r.html.includes('<a href="/x">'));
});

test('fetchChain stops at another origin, on a loop and on a network error', async () => {
  const off = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () =>
      res(301, { headers: { location: 'https://evil.example/' } }),
  });
  assert.equal(off.offOrigin, true);
  assert.equal(off.hops.length, 1);
  let calls = 0;
  const loop = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => (calls++, res(302, { headers: { location: '/a' } })),
  });
  assert.equal(loop.error, 'too many redirects');
  assert.ok(calls <= 6);
  const err = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(err.error, 'boom');
});

const edge = (over) => ({
  locale: 'vi',
  source: `${O}/`,
  raw: '/x',
  url: `${O}/x`,
  ...over,
});
const ok = {
  hops: [{ status: 200 }],
  finalUrl: `${O}/x`,
  status: 200,
  lang: 'vi',
};

test('findings groups each kind of problem and leaves a clean link alone', () => {
  const results = new Map([
    [`vi ${O}/x`, ok],
    [
      `vi ${O}/gone`,
      { hops: [{ status: 404 }], finalUrl: `${O}/gone`, status: 404 },
    ],
    [
      `vi ${O}/chain`,
      {
        hops: [{ status: 308 }, { status: 301 }, { status: 200 }],
        finalUrl: `${O}/z`,
        status: 200,
        lang: 'vi',
      },
    ],
    [
      `vi ${O}/one`,
      {
        hops: [{ status: 308 }, { status: 200 }],
        finalUrl: `${O}/one-b`,
        status: 200,
        lang: 'vi',
      },
    ],
    [`en ${O}/sw`, { ...ok, hops: [{ status: 200 }], lang: 'vi' }],
    [`vi ${O}/ni`, { ...ok, robots: 'noindex, follow' }],
    [
      `en ${O}/en/deals`,
      {
        hops: [{ status: 308 }, { status: 200 }],
        finalUrl: `${O}/deals`,
        status: 200,
        lang: 'en',
        cookieLocale: 'en',
      },
    ],
  ]);
  const edges = [
    edge({}),
    edge({ raw: '/gone', url: `${O}/gone` }),
    edge({ raw: '/chain', url: `${O}/chain` }),
    edge({ raw: '/one', url: `${O}/one` }),
    edge({ locale: 'en', raw: '/sw', url: `${O}/sw` }),
    edge({ raw: '/ni', url: `${O}/ni` }),
    edge({ locale: 'en', raw: '/en/deals', url: `${O}/en/deals` }),
    edge({ raw: '/a b', url: `${O}/a%20b` }),
  ];
  const f = findings(edges, results);
  assert.equal(f.http.length, 1);
  assert.equal(f.chain.length, 1);
  assert.equal(f.oneHop.length, 2);
  assert.equal(f.localeSwitch.length, 1);
  assert.match(f.localeSwitch[0].detail, /html lang="vi"/);
  assert.equal(f.noindex.length, 1);
  assert.equal(f.localePrefix.length, 1);
  assert.equal(f.rawHref.length, 1);
  assert.equal(failing(f), true);
  assert.equal(
    failing(findings([edge({})], new Map([[`vi ${O}/x`, ok]]))),
    false
  );
  assert.match(
    report(f, { pages: 1, links: 8, targets: 7 }),
    /redirect chain longer than one hop/
  );
});

test('findings counts the same edge once per group', () => {
  const e = edge({ raw: '/en/a b', url: `${O}/a` });
  const f = findings([e, e], new Map());
  assert.equal(f.rawHref.length, 1);
  assert.equal(f.localePrefix.length, 1);
});

test('defaultSeeds adds the first detail page of each template family', () => {
  const xml = [
    `${O}/`,
    `${O}/smartphones`,
    `${O}/smartphones/a`,
    `${O}/smartphones/b`,
    `${O}/hotels/h1`,
  ]
    .map((l) => `<url><loc>${l}</loc></url>`)
    .join('');
  const seeds = defaultSeeds(xml, O);
  assert.ok(seeds.includes(`${O}/smartphones/a`));
  assert.ok(!seeds.includes(`${O}/smartphones/b`));
  assert.ok(seeds.includes(`${O}/hotels/h1`));
  assert.ok(seeds.includes(`${O}/deals`));
  assert.equal(new Set(seeds).size, seeds.length);
});

test('crawl reads seeds then one level deeper, honours the cap and 4 in flight', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const pages = {
    '/': '<html lang="vi"><a href="/a">a</a><a href="/b">b</a>',
    '/a': '<html lang="vi"><a href="/c">c</a>',
    '/b': '<html lang="vi"><a href="/c">c</a><a href="/d">d</a>',
    '/c': '<html lang="vi"><a href="/e">e</a>',
    '/d': '<html lang="vi">',
  };
  const fetchImpl = async (url) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    const path = new URL(url).pathname;
    return pages[path] === undefined
      ? res(404)
      : res(200, {
          headers: { 'content-type': 'text/html' },
          body: pages[path],
        });
  };
  const opts = { timeoutMs: 1000, fetchImpl };
  const run = (cap, depth) =>
    crawl({
      seeds: [`${O}/`],
      locales: ['vi'],
      cap,
      depth,
      concurrency: 4,
      opts,
    });
  const d1 = await run(100, 1);
  // Seeds /, level 0 targets /a /b, level 1 targets /c /d (from /a, /b); /e is not reached.
  assert.deepEqual(
    [...d1.results.keys()].sort(),
    ['/', '/a', '/b', '/c', '/d'].map((p) => `vi ${O}${p}`).sort()
  );
  assert.ok(maxInFlight <= 4);
  const d0 = await run(100, 0);
  assert.equal(d0.results.size, 3);
  const capped = await run(2, 1);
  assert.equal(capped.results.size, 2);
});

test('anchorHrefs and rawIssues stay linear on hostile input', () => {
  for (const s of [
    '<a '.repeat(100_000),
    `<a href="${'x'.repeat(500_000)}`,
    '<a href=" '.repeat(50_000),
    `<a ${'a=b '.repeat(100_000)}>`,
  ]) {
    const t0 = performance.now();
    anchorHrefs(s);
    assert.ok(performance.now() - t0 < 500, 'anchorHrefs');
  }
  const t0 = performance.now();
  rawIssues('/'.repeat(200_000));
  rawIssues(`/${'a '.repeat(100_000)}`);
  assert.ok(performance.now() - t0 < 500, 'rawIssues');
});
