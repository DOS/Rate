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
  normalizeConcurrency,
  normalizeTimeoutMs,
  parseBaseUrl,
  parseBoundedInt,
  parseCliArgs,
  parseHttpUrl,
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

test('parseBoundedInt, normalizeTimeoutMs, and normalizeConcurrency reject non-canonical and unsafe numbers', () => {
  assert.equal(parseBoundedInt('0', 0, 1), 0);
  assert.equal(parseBoundedInt('1', 0, 1), 1);
  assert.equal(parseBoundedInt(0, 0, 1), 0);
  assert.equal(parseBoundedInt('3000', 1, 3000), 3000);
  for (const bad of [
    -0,
    '-0',
    '-1',
    -1,
    '00',
    '01',
    '+1',
    ' 1 ',
    '1.5',
    1.5,
    '1e2',
    '0x1',
    '',
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '9007199254740993',
    true,
    null,
    undefined,
    {},
  ]) {
    assert.equal(parseBoundedInt(bad, 0, 3000), null, `expected null for ${String(bad)}`);
  }

  assert.equal(normalizeTimeoutMs(5000), 5000);
  assert.equal(normalizeTimeoutMs(999_999), 120_000);
  assert.equal(normalizeTimeoutMs(-0, 1234), 1234);
  assert.equal(normalizeTimeoutMs(0, 1234), 1234);
  assert.equal(normalizeTimeoutMs(-5, 1234), 1234);
  assert.equal(normalizeTimeoutMs(NaN, 1234), 1234);
  assert.equal(normalizeTimeoutMs(Infinity, 1234), 1234);
  assert.equal(normalizeTimeoutMs('1000', 1234), 1234);

  assert.equal(normalizeConcurrency(2), 2);
  assert.equal(normalizeConcurrency(99), 4);
  assert.equal(normalizeConcurrency(-0, 2), 2);
  assert.equal(normalizeConcurrency(0, 2), 2);
  assert.equal(normalizeConcurrency(NaN, 2), 2);
  assert.equal(normalizeConcurrency(Infinity, 2), 2);
});

test('parseHttpUrl and parseBaseUrl enforce strict http/https without credentials or control chars', () => {
  const validHttps = parseBaseUrl('https://rate.vn/deals');
  assert.equal(validHttps?.origin, O);
  assert.equal(parseBaseUrl('http://rate.vn'), null);
  assert.equal(parseHttpUrl('http://localhost:3000/test')?.origin, 'http://localhost:3000');

  for (const bad of [
    '',
    null,
    123,
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'https://user:pass@rate.vn/',
    'https://user@rate.vn/',
    'https://rate.vn/\u0000bad',
    'https://rate.vn/\r\nX-Test: 1',
    'https://rate.vn/\ud800',
    'https://rate.vn/\udfff',
  ]) {
    assert.equal(parseHttpUrl(bad), null, `parseHttpUrl should reject ${String(bad)}`);
    assert.equal(parseBaseUrl(bad), null, `parseBaseUrl should reject ${String(bad)}`);
  }
});

test('parseCliArgs validates flags, numeric bounds, locales, seeds, and json path', () => {
  const ok = parseCliArgs([
    '--base-url',
    O,
    '--locales',
    'vi,en,vi',
    '--cap',
    '100',
    '--depth',
    '0',
    '--concurrency',
    '2',
    '--timeout',
    '15',
    '--seed',
    '/deals',
    '--json',
    'out.json',
  ]);
  assert.equal(ok.error, undefined);
  assert.equal(ok.base.origin, O);
  assert.deepEqual(ok.locales, ['vi', 'en']);
  assert.equal(ok.cap, 100);
  assert.equal(ok.depth, 0);
  assert.equal(ok.concurrency, 2);
  assert.equal(ok.timeoutS, 15);
  assert.deepEqual(ok.seeds, [`${O}/deals`]);

  for (const badArgs of [
    [],
    ['--base-url', 'http://rate.vn'],
    ['--base-url', 'https://u:p@rate.vn'],
    ['--base-url', 'javascript:alert(1)'],
    ['--base-url', `${O}/\ud800`],
    ['--base-url', O, '--cap', '01'],
    ['--base-url', O, '--cap', '-0'],
    ['--base-url', O, '--cap', '0'],
    ['--base-url', O, '--cap', '3001'],
    ['--base-url', O, '--depth', '00'],
    ['--base-url', O, '--depth', '2'],
    ['--base-url', O, '--concurrency', '01'],
    ['--base-url', O, '--concurrency', '5'],
    ['--base-url', O, '--timeout', '0'],
    ['--base-url', O, '--timeout', '121'],
    ['--base-url', O, '--locales', 'fr'],
    ['--base-url', O, '--locales', 'vi\u0000'],
    ['--base-url', O, '--seed', 'https://other.example/x'],
    ['--base-url', O, '--seed', 'https://u:p@rate.vn/x'],
    ['--base-url', O, '--seed', '/bad\u0007path'],
    ['--base-url', O, '--seed', '/bad\ud800path'],
    ['--base-url', O, '--json', ''],
    ['--base-url', O, '--json', 'out\u0000.json'],
  ]) {
    const parsed = parseCliArgs(badArgs);
    assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0);
  }
});

test('HTML and XML parsers strip or reject lone surrogates, control chars, and double-escaped entities', () => {
  const html = [
    '<a href="/clean?a=1&amp;lt=2">1</a>',
    '<a href="/double-enc?x=&#x26;lt;">2</a>',
    '<a href="/nul\u0000bad">3</a>',
    '<a href="/surr\ud800bad">4</a>',
    '<a href="/entity-surr&#xd800;bad">5</a>',
    '<a href="/entity-oob&#x110000;bad">6</a>',
    '<a href="https://user:pass@rate.vn/secret">7</a>',
    '<a href="data:text/html,hi">8</a>',
  ].join('');
  assert.deepEqual(anchorHrefs(html), [
    '/clean?a=1&lt=2',
    '/double-enc?x=&lt;',
    'https://user:pass@rate.vn/secret',
    'data:text/html,hi',
  ]);
  assert.deepEqual(
    internalLinks(html, `${O}/`).map((l) => l.url),
    [`${O}/clean?a=1&lt=2`, `${O}/double-enc?x=&lt;`]
  );
  assert.deepEqual(internalLinks(html, 'javascript:alert(1)'), []);
  assert.deepEqual(internalLinks(html, 'https://u:p@rate.vn/'), []);
  assert.deepEqual(anchorHrefs(null), []);

  assert.equal(htmlLang('<html lang="VI\u0000\ud800">'), 'vi');
  assert.equal(htmlLang(123), null);
  assert.equal(
    robotsMeta('<meta name="robots" content="noindex\u0007\ud800&#x110000;">'),
    'noindex'
  );
  assert.equal(robotsMeta(null), null);

  const xml = [
    `<url><loc>${O}/smartphones/good</loc></url>`,
    `<url><loc>${O}/hotels/bad\ud800</loc></url>`,
    `<url><loc>${O}/banks/bad&#xd800;</loc></url>`,
    '<url><loc>https://u:p@rate.vn/laptops/cred</loc></url>',
    '<url><loc>javascript:alert(1)</loc></url>',
  ].join('');
  const seedSet = new Set(defaultSeeds(xml, O));
  assert.equal(seedSet.has(`${O}/smartphones/good`), true);
  assert.equal(seedSet.has(`${O}/hotels/bad\ud800`), false);
  assert.equal(seedSet.has('https://u:p@rate.vn/laptops/cred'), false);
  assert.deepEqual(defaultSeeds(xml, 'https://u:p@rate.vn'), []);
});

test('fetchChain rejects unsafe URLs, locales, redirects, malformed responses, and throwing errors', async () => {
  const badUrl = await fetchChain('javascript:alert(1)', 'vi', { timeoutMs: 1000 });
  assert.equal(badUrl.error, 'invalid url');

  const credUrl = await fetchChain('https://u:p@rate.vn/a', 'vi', { timeoutMs: 1000 });
  assert.equal(credUrl.error, 'invalid url');

  const badLocale = await fetchChain(`${O}/a`, 'vi\r\nX-Inject: 1', { timeoutMs: 1000 });
  assert.equal(badLocale.error, 'invalid locale');

  const jsRedirect = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => res(302, { headers: { location: 'javascript:alert(1)' } }),
  });
  assert.equal(jsRedirect.offOrigin, true);

  const credRedirect = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => res(302, { headers: { location: 'https://u:p@rate.vn/b' } }),
  });
  assert.equal(credRedirect.offOrigin, true);

  const ctrlRedirect = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => ({
      status: 302,
      headers: { get: (k) => (k === 'location' ? '/next\u0000bad' : null) },
      body: null,
    }),
  });
  assert.equal(ctrlRedirect.error, 'invalid redirect location');

  const nullRes = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => null,
  });
  assert.equal(nullRes.error, 'invalid response');

  const { proxy: revokedRes, revoke: revokeRes } = Proxy.revocable({}, {});
  revokeRes();
  const revokedOutcome = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => revokedRes,
  });
  assert.equal(revokedOutcome.status, 0);

  const throwingErr = Object.defineProperty({}, 'message', {
    get() {
      throw new Error('getter boom');
    },
  });
  const errOutcome = await fetchChain(`${O}/a`, 'vi', {
    timeoutMs: 1000,
    fetchImpl: async () => {
      throw throwingErr;
    },
  });
  assert.equal(errOutcome.error, 'error');
});

test('findings, failing, report, and crawl resist revoked proxies, throwing getters, and prototype keys', async () => {
  const { proxy: revokedObj, revoke } = Proxy.revocable({}, {});
  revoke();

  assert.equal(failing(revokedObj), false);
  assert.equal(failing(null), false);
  assert.equal(failing(Object.create({ http: [{}] })), false);

  const throwingEdge = Object.defineProperty({}, 'raw', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  const f = findings([revokedObj, throwingEdge, null, edge({ raw: '/__proto__', url: `${O}/__proto__` })], revokedObj);
  assert.equal(failing(f), false);

  const out = report(
    {
      http: [
        {
          source: `${O}/\u0000src\ud800`,
          raw: '/raw\u0007\udfff',
          locale: 'vi\n',
          detail: '500\r\nInjected\ud800',
        },
      ],
    },
    { pages: -0, links: NaN, targets: Infinity }
  );
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\uD800-\uDFFF]/.test(out), false);
  assert.match(out, /^0 pages read, 0 links, 0 \(locale, URL\) checks/);

  const badCrawl = await crawl(revokedObj);
  assert.equal(badCrawl.results.size, 0);
  const badCap = await crawl({ seeds: [`${O}/`], locales: ['vi'], cap: -0, depth: 0, concurrency: 1 });
  assert.equal(badCap.results.size, 0);
});

test('sanitizeText truncation does not split UTF-16 surrogate pairs at maxLen', () => {
  const boundaryRobots = robotsMeta(
    `<meta name="robots" content="${'a'.repeat(499)}\uD83D\uDE00">`
  );
  assert.equal(boundaryRobots, 'a'.repeat(499));
  const boundaryReport = report(
    {
      http: [
        {
          source: `${O}/`,
          raw: '/x',
          locale: 'vi',
          detail: `${'b'.repeat(511)}\uD83D\uDE00`,
        },
      ],
    },
    { pages: 1, links: 1, targets: 1 }
  );
  assert.equal(boundaryReport.isWellFormed(), true);
});
