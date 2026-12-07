import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classify,
  formatResult,
  getOnce,
  isSitemapIndex,
  mapPool,
  MAX_CONCURRENCY,
  MAX_SITEMAP_URLS,
  MAX_TIMEOUT_MS,
  MAX_TIMEOUT_S,
  normalizeConcurrency,
  normalizeTimeoutMs,
  checkErrors,
  notCached,
  parseBaseUrl,
  parseBoundedInt,
  readSitemap,
  retryable,
  sitemapUrls,
  summarize,
  warmUrl,
} from './warm-sitemap.mjs';

const BASE = 'https://rate.vn';

test('reads the page URLs of the base origin only, without query strings', () => {
  const xml = `<?xml version="1.0"?><urlset>
    <url><loc>https://rate.vn/</loc></url>
    <url><loc> https://rate.vn/smartphones </loc></url>
    <url><loc>https://rate.vn/smartphones</loc></url>
    <url><loc>https://rate.vn/compare?a=1&amp;b=2</loc></url>
    <url><loc>https://evil.example/x</loc></url>
    <url><loc>http://rate.vn/insecure</loc></url>
    <url><loc>https://user:pw@rate.vn/x</loc></url>
    <url><loc>not a url</loc></url>
    <url><loc>https://rate.vn/merchants/abc#top</loc></url>
    <url><loc>https://rate.vn/a&#38;b</loc></url>
  </urlset>`;
  assert.deepEqual(sitemapUrls(xml, BASE), [
    'https://rate.vn/',
    'https://rate.vn/smartphones',
    'https://rate.vn/merchants/abc',
    'https://rate.vn/a&b',
  ]);
});

test('a first 5xx or timeout that the retry answers is cold, not an error', () => {
  assert.equal(classify([{ status: 200 }]), 'ok');
  assert.equal(classify([{ status: 308 }]), 'ok');
  assert.equal(classify([{ status: 504 }, { status: 200 }]), 'cold');
  assert.equal(classify([{ error: 'timeout' }, { status: 200 }]), 'cold');
  assert.equal(classify([{ status: 500 }, { status: 502 }]), 'error');
  assert.equal(classify([{ error: 'timeout' }, { error: 'timeout' }]), 'error');
  assert.equal(classify([{ status: 404 }]), 'error');
});

test('a 5xx is retried once and a 4xx is not', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const status =
      url.endsWith('/cold') && calls.length === 1
        ? 504
        : url.endsWith('/gone')
          ? 404
          : 200;
    return new Response('x', { status, headers: { 'x-vercel-cache': 'MISS' } });
  };
  const cold = await warmUrl(`${BASE}/cold`, { timeoutMs: 1000, fetchImpl });
  assert.equal(cold.outcome, 'cold');
  assert.equal(calls.length, 2);
  // Read-only and anonymous: a GET with no credentials or auth header.
  for (const c of calls) {
    assert.equal(c.init.method, 'GET');
    assert.equal(c.init.credentials, 'omit');
    assert.equal(c.init.body, undefined);
    assert.equal('authorization' in c.init.headers, false);
    assert.equal('cookie' in c.init.headers, false);
    assert.equal(
      c.init.redirect,
      'manual',
      'never follows a redirect off the origin'
    );
  }
  calls.length = 0;
  const gone = await warmUrl(`${BASE}/gone`, { timeoutMs: 1000, fetchImpl });
  assert.equal(gone.outcome, 'error');
  assert.equal(calls.length, 1, 'no retry on a 4xx');
});

test('a timeout is reported as such', async () => {
  // AbortSignal.timeout's timer does not keep the event loop alive (a real
  // fetch's socket does), so hold it open while the fake request hangs.
  const keepAlive = setTimeout(() => {}, 5000);
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  try {
    const r = await getOnce(`${BASE}/slow`, { timeoutMs: 20, fetchImpl });
    assert.deepEqual(r, { error: 'timeout' });
  } finally {
    clearTimeout(keepAlive);
  }
});

test('never more than the given number of requests at once, results in order', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapPool(
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
    MAX_CONCURRENCY,
    async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return n * 2;
    }
  );
  assert.equal(peak, MAX_CONCURRENCY);
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18]);
});

test('summary and the check pass', () => {
  assert.deepEqual(
    summarize([
      { outcome: 'ok' },
      { outcome: 'cold' },
      { outcome: 'ok' },
      { outcome: 'error' },
    ]),
    { ok: 2, cold: 1, error: 1 }
  );
  const checks = [
    { url: 'a', status: 200, cache: 'HIT' },
    { url: 'b', status: 200, cache: 'STALE' },
    { url: 'e', status: 200, cache: 'PRERENDER' },
    { url: 'c', status: 200, cache: 'MISS' },
    { url: 'd', error: 'timeout' },
    { url: 'f', status: 404, cache: 'HIT' },
  ];
  assert.deepEqual(notCached(checks), ['c']);
  // A failing check (error, or a 4xx/5xx even with a HIT header) is an error.
  assert.deepEqual(checkErrors(checks), ['d', 'f']);
});

test('the sitemap is retried once like a page, and an index is recognised', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    return n === 1
      ? new Response('', { status: 504 })
      : new Response(
          '<urlset><url><loc>https://rate.vn/</loc></url></urlset>',
          { status: 200 }
        );
  };
  const ok = await readSitemap(`${BASE}/sitemap.xml`, {
    timeoutMs: 1000,
    fetchImpl,
  });
  assert.equal(n, 2);
  assert.match(ok.xml, /urlset/);
  const down = await readSitemap(`${BASE}/sitemap.xml`, {
    timeoutMs: 1000,
    fetchImpl: async () => new Response('', { status: 503 }),
  });
  assert.match(down.error, /cannot read .*503 .* -> 503/);
  assert.equal(
    isSitemapIndex(
      '<?xml?><sitemapindex><sitemap><loc>x</loc></sitemap></sitemapindex>'
    ),
    true
  );
  assert.equal(isSitemapIndex('<urlset></urlset>'), false);
});

test('a Vercel challenge shows its x-vercel-mitigated header', async () => {
  const r = await warmUrl(`${BASE}/x`, {
    timeoutMs: 1000,
    fetchImpl: async () =>
      new Response('', {
        status: 403,
        headers: { 'x-vercel-mitigated': 'challenge' },
      }),
  });
  assert.equal(r.outcome, 'error');
  assert.equal(r.attempts[0].mitigated, 'challenge');
});

test('sitemapUrls rejects non-HTTPS, off-origin, credentials, control chars and lone surrogates', () => {
  const xml = `<urlset>
    <url><loc>https://rate.vn/ok</loc></url>
    <url><loc>http://rate.vn/http-only</loc></url>
    <url><loc>javascript:alert(1)</loc></url>
    <url><loc>ftp://rate.vn/file</loc></url>
    <url><loc>https://rate.vn.evil.example/spoof</loc></url>
    <url><loc>https://user@rate.vn/cred</loc></url>
    <url><loc>https://rate.vn/ctrl\u0007bell</loc></url>
    <url><loc>https://rate.vn/nul&#x00;byte</loc></url>
    <url><loc>https://rate.vn/surrogate\uD800bad</loc></url>
    <url><loc>https://rate.vn/low\uDC00bad</loc></url>
    <url><loc>https://rate.vn/entity-surrogate&#xD800;</loc></url>
    <url><loc>https://rate.vn/entity-overflow&#x99999999;</loc></url>
  </urlset>`;
  assert.deepEqual(sitemapUrls(xml, BASE), ['https://rate.vn/ok']);
  assert.deepEqual(sitemapUrls(xml, 'http://rate.vn'), []);
  assert.deepEqual(sitemapUrls(xml, 'https://u:p@rate.vn'), []);
  assert.deepEqual(sitemapUrls(xml, 'https://rate.vn/\uD800'), []);
  assert.deepEqual(sitemapUrls(null, BASE), []);
});

test('sitemapUrls bounds extracted URLs and tolerates hostile options', () => {
  const entries = Array.from(
    { length: 10 },
    (_, i) => `<url><loc>https://rate.vn/p/${i}</loc></url>`
  ).join('');
  const xml = `<urlset>${entries}</urlset>`;
  assert.equal(sitemapUrls(xml, BASE, { maxUrls: 3 }).length, 3);
  assert.equal(MAX_SITEMAP_URLS > 0, true);

  const throwingOpts = {
    get maxUrls() {
      throw new Error('boom');
    },
  };
  assert.equal(sitemapUrls(xml, BASE, throwingOpts).length, 10);

  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(sitemapUrls(xml, BASE, revoked).length, 10);
});

test('parseBaseUrl and numeric bounds reject NaN, Infinity, -0, negative and overflow', () => {
  assert.equal(parseBaseUrl('https://rate.vn')?.origin, 'https://rate.vn');
  assert.equal(parseBaseUrl('http://localhost:3000')?.origin, 'http://localhost:3000');
  assert.equal(parseBaseUrl('http://127.0.0.1:3000')?.origin, 'http://127.0.0.1:3000');
  assert.equal(parseBaseUrl('http://rate.vn'), null);
  assert.equal(parseBaseUrl('ftp://localhost'), null);
  assert.equal(parseBaseUrl('https://user:pass@rate.vn'), null);
  assert.equal(parseBaseUrl('https://rate.vn/\u0000'), null);
  assert.equal(parseBaseUrl('https://rate.vn/\uD800'), null);

  for (const bad of [
    NaN,
    Infinity,
    -Infinity,
    -0,
    -1,
    0,
    1.5,
    'NaN',
    'Infinity',
    '-0',
    '-1',
    '0',
    '1.5',
    '1e2',
    '0x10',
    '999999',
    '',
    ' ',
    null,
    undefined,
  ]) {
    assert.equal(parseBoundedInt(bad, 1, MAX_CONCURRENCY), null);
    assert.equal(parseBoundedInt(bad, 1, MAX_TIMEOUT_S), null);
  }
  assert.equal(parseBoundedInt('4', 1, MAX_CONCURRENCY), 4);
  assert.equal(parseBoundedInt('120', 1, MAX_TIMEOUT_S), 120);

  assert.equal(normalizeConcurrency(NaN), 1);
  assert.equal(normalizeConcurrency(Infinity), 1);
  assert.equal(normalizeConcurrency(-0), 1);
  assert.equal(normalizeConcurrency(-5), 1);
  assert.equal(normalizeConcurrency(999), MAX_CONCURRENCY);

  assert.equal(normalizeTimeoutMs(NaN, 30_000), 30_000);
  assert.equal(normalizeTimeoutMs(Infinity, 30_000), 30_000);
  assert.equal(normalizeTimeoutMs(-0, 30_000), 30_000);
  assert.equal(normalizeTimeoutMs(-10, 30_000), 30_000);
  assert.equal(normalizeTimeoutMs(999_999_999, 30_000), MAX_TIMEOUT_MS);
});

test('warm-sitemap helpers handle sparse arrays, throwing getters and revoked Proxies', async () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
  revoke();
  revokeArr();

  const throwingObj = {
    get status() {
      throw new Error('boom');
    },
    get error() {
      throw new Error('boom');
    },
    get outcome() {
      throw new Error('boom');
    },
    get url() {
      throw new Error('boom');
    },
    get cache() {
      throw new Error('boom');
    },
  };

  assert.equal(isSitemapIndex(null), false);
  assert.equal(isSitemapIndex(revoked), false);

  assert.equal(classify(revokedArr), 'error');
  assert.equal(classify([throwingObj]), 'error');
  const sparseAttempts = new Array(2);
  sparseAttempts[1] = { status: 200 };
  assert.equal(classify(sparseAttempts), 'cold');

  assert.equal(retryable(null), false);
  assert.equal(retryable(revoked), false);
  assert.equal(retryable(throwingObj), false);

  const sparseItems = new Array(3);
  sparseItems[0] = 10;
  sparseItems[2] = 30;
  const seen = [];
  const mapped = await mapPool(sparseItems, Infinity, async (v, idx) => {
    seen.push(idx);
    return v + 1;
  });
  assert.deepEqual(seen, [0, 2]);
  assert.equal(mapped[0], 11);
  assert.equal(mapped[2], 31);
  assert.deepEqual(await mapPool(revokedArr, 2, async (x) => x), []);

  const sparseResults = new Array(4);
  sparseResults[0] = { outcome: 'ok' };
  sparseResults[1] = { outcome: '__proto__' };
  sparseResults[2] = throwingObj;
  sparseResults[3] = revoked;
  assert.deepEqual(summarize(sparseResults), { ok: 1, cold: 0, error: 0 });
  assert.deepEqual(summarize(revokedArr), { ok: 0, cold: 0, error: 0 });

  const sparseChecks = new Array(3);
  sparseChecks[0] = throwingObj;
  sparseChecks[1] = revoked;
  sparseChecks[2] = { url: 'https://rate.vn/a', status: 200, cache: 'MISS' };
  assert.deepEqual(checkErrors(sparseChecks), []);
  assert.deepEqual(notCached(sparseChecks), ['https://rate.vn/a']);
  assert.deepEqual(checkErrors(revokedArr), []);
  assert.deepEqual(notCached(revokedArr), []);

  assert.equal(typeof formatResult(revoked), 'string');
  assert.equal(typeof formatResult(throwingObj), 'string');

  const badUrlRes = await getOnce('http://rate.vn/insecure', {
    timeoutMs: NaN,
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
  });
  assert.deepEqual(badUrlRes, { error: 'invalid url' });

  const sanitizedRes = await getOnce(`${BASE}/ok`, {
    timeoutMs: 1000,
    fetchImpl: async () => ({
      status: 200,
      headers: {
        get: (k) =>
          k === 'x-vercel-cache'
            ? 'HIT\r\n\u0000\uD800'
            : k === 'x-vercel-mitigated'
              ? 'challenge\u001B\uDC00'
              : null,
      },
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
  });
  assert.equal(sanitizedRes.cache, 'HIT');
  assert.equal(sanitizedRes.mitigated, 'challenge');
});
