import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildTargets,
  classifyHub,
  DEFAULT_BASE_URL,
  DEFAULT_HUB_PATHS,
  DEFAULT_LOCALES,
  formatSummary,
  formatTableHeader,
  formatTableRow,
  getHubOnce,
  MAX_CONCURRENCY,
  normalizeHubConcurrency,
  parseCommitSha,
  parseOrigin,
  waitForCommit,
  warmHub,
} from './warm-hubs.mjs';

test('parseOrigin accepts https origins and local http origins only', () => {
  assert.equal(parseOrigin(DEFAULT_BASE_URL)?.origin, 'https://rate.vn');
  assert.equal(parseOrigin('https://rate.vn/')?.origin, 'https://rate.vn');
  assert.equal(
    parseOrigin('http://localhost:3000')?.origin,
    'http://localhost:3000'
  );
  assert.equal(
    parseOrigin('http://127.0.0.1:4321')?.origin,
    'http://127.0.0.1:4321'
  );
  assert.equal(parseOrigin('http://rate.vn'), null);
  assert.equal(parseOrigin('https://user:pass@rate.vn'), null);
  assert.equal(parseOrigin('https://rate.vn/leaderboard'), null);
  assert.equal(parseOrigin('https://rate.vn/?a=1'), null);
  assert.equal(parseOrigin('https://rate.vn/#top'), null);
  assert.equal(parseOrigin('https://rate.vn/\u0000'), null);
});

test('parseCommitSha validates hex SHAs and lowercases them', () => {
  const full = 'AbCdEf0123456789'.repeat(2) + 'abcdef01';
  assert.equal(parseCommitSha(full), full.toLowerCase());
  assert.equal(parseCommitSha('deadbeef'), 'deadbeef');
  assert.equal(parseCommitSha('abc123'), null);
  assert.equal(parseCommitSha('not-a-sha'), null);
  assert.equal(parseCommitSha(' deadbeef'), null);
  assert.equal(parseCommitSha(''), null);
});

test('buildTargets warms only the 4 key hubs across vi then en on exact origin', () => {
  assert.deepEqual(DEFAULT_HUB_PATHS, [
    '/',
    '/leaderboard',
    '/deals',
    '/merchants',
  ]);
  assert.deepEqual(DEFAULT_LOCALES, ['vi', 'en']);

  const targets = buildTargets('https://rate.vn');
  assert.equal(targets.length, 8);
  assert.deepEqual(
    targets.map((t) => `${t.locale}:${t.path}`),
    [
      'vi:/',
      'vi:/leaderboard',
      'vi:/deals',
      'vi:/merchants',
      'en:/',
      'en:/leaderboard',
      'en:/deals',
      'en:/merchants',
    ]
  );
  assert.ok(targets.every((t) => t.url.startsWith('https://rate.vn/')));

  // Disallowed paths and locales are ignored.
  assert.deepEqual(
    buildTargets('https://rate.vn', ['/admin', '/leaderboard', '//evil.test'], ['vi', 'fr', 'en']),
    [
      { path: '/leaderboard', locale: 'vi', url: 'https://rate.vn/leaderboard' },
      { path: '/leaderboard', locale: 'en', url: 'https://rate.vn/leaderboard' },
    ]
  );
  assert.deepEqual(buildTargets('http://rate.vn'), []);
});

test('normalizeHubConcurrency caps concurrency at MAX_CONCURRENCY (2)', () => {
  assert.equal(MAX_CONCURRENCY, 2);
  assert.equal(normalizeHubConcurrency(1), 1);
  assert.equal(normalizeHubConcurrency(2), 2);
  assert.equal(normalizeHubConcurrency(10), 2);
  assert.equal(normalizeHubConcurrency(0), 2);
  assert.equal(normalizeHubConcurrency(NaN), 2);
});

test('getHubOnce sends Cookie NEXT_LOCALE, omits credentials, and refuses redirects', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response('<html>ok</html>', {
      status: 200,
      headers: { 'x-vercel-cache': 'MISS' },
    });
  };
  let tick = 100;
  const res = await getHubOnce(
    { path: '/leaderboard', locale: 'en', url: 'https://rate.vn/leaderboard' },
    {
      timeoutMs: 5000,
      fetchImpl,
      now: () => {
        tick += 420;
        return tick;
      },
    }
  );
  assert.deepEqual(res, { status: 200, cache: 'MISS', ttfbMs: 420 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://rate.vn/leaderboard');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.cookie, 'NEXT_LOCALE=en');

  const bad = await getHubOnce(
    { path: '/leaderboard', locale: 'fr; admin=1', url: 'https://rate.vn/leaderboard' },
    { fetchImpl }
  );
  assert.deepEqual(bad, { error: 'invalid target' });
  assert.equal(calls.length, 1);
});

test('warmHub retries once on 5xx and timeout, but not on 4xx', async () => {
  let n = 0;
  const cold = await warmHub(
    { path: '/leaderboard', locale: 'vi', url: 'https://rate.vn/leaderboard' },
    {
      timeoutMs: 1000,
      fetchImpl: async () => {
        n += 1;
        return new Response('', {
          status: n === 1 ? 504 : 200,
          headers: { 'x-vercel-cache': 'MISS' },
        });
      },
    }
  );
  assert.equal(n, 2);
  assert.equal(cold.outcome, 'cold');

  let goneCalls = 0;
  const gone = await warmHub(
    { path: '/deals', locale: 'en', url: 'https://rate.vn/deals' },
    {
      timeoutMs: 1000,
      fetchImpl: async () => {
        goneCalls += 1;
        return new Response('', { status: 404 });
      },
    }
  );
  assert.equal(goneCalls, 1);
  assert.equal(gone.outcome, 'error');

  let timeoutCalls = 0;
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const timedOut = await warmHub(
      { path: '/merchants', locale: 'vi', url: 'https://rate.vn/merchants' },
      {
        timeoutMs: 20,
        fetchImpl: (_url, init) => {
          timeoutCalls += 1;
          return new Promise((resolve, reject) => {
            if (timeoutCalls === 1) {
              init.signal.addEventListener('abort', () => reject(init.signal.reason));
            } else {
              resolve(new Response('ok', { status: 200, headers: { 'x-vercel-cache': 'HIT' } }));
            }
          });
        },
      }
    );
    assert.equal(timeoutCalls, 2);
    assert.equal(timedOut.outcome, 'cold');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('classifyHub and warmHub treat 3xx redirects as error without retrying', async () => {
  assert.equal(classifyHub([{ status: 200 }]), 'ok');
  assert.equal(classifyHub([{ status: 308 }]), 'error');
  assert.equal(classifyHub([{ status: 504 }, { status: 200 }]), 'cold');
  assert.equal(classifyHub([{ status: 504 }, { status: 307 }]), 'error');
  assert.equal(classifyHub([{ status: 404 }]), 'error');

  let calls = 0;
  const redir = await warmHub(
    { path: '/leaderboard', locale: 'vi', url: 'https://rate.vn/leaderboard' },
    {
      timeoutMs: 1000,
      fetchImpl: async () => {
        calls += 1;
        return new Response('', { status: 308, headers: { location: '/other' } });
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(redir.outcome, 'error');
});

test('waitForCommit accepts abbreviated commit SHA prefixes', async () => {
  const fullSha = 'abcdef0123456789abcdef0123456789abcdef01';
  const result = await waitForCommit('https://rate.vn', 'abcdef012345', {
    waitMs: 5_000,
    pollMs: 1_000,
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'ok', commit: fullSha }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.commit, fullSha);
  assert.equal(result.attempts, 1);
});

test('waitForCommit polls /api/health until expected commit appears', async () => {
  const targetSha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  let calls = 0;
  let clock = 0;
  const sleeps = [];
  const fetchUrls = [];

  const result = await waitForCommit('https://rate.vn', targetSha, {
    waitMs: 10_000,
    pollMs: 2_000,
    nowMs: () => clock,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetchImpl: async (url, init) => {
      fetchUrls.push({ url, init });
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ status: 'ok', commit: oldSha, checks: { database: 'ok' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (calls === 2) {
        throw new Error('ECONNRESET');
      }
      return new Response(
        JSON.stringify({ status: 'ok', commit: targetSha.toUpperCase(), checks: { database: 'ok' } }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }
      );
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.commit, targetSha);
  assert.equal(result.attempts, 3);
  assert.deepEqual(sleeps, [2_000, 2_000]);
  assert.equal(fetchUrls[0].url, 'https://rate.vn/api/health');
  assert.equal(fetchUrls[0].init.redirect, 'manual');
  assert.equal(fetchUrls[0].init.credentials, 'omit');
});

test('waitForCommit returns failure when deadline expires before commit matches', async () => {
  const targetSha = 'c'.repeat(40);
  const oldSha = 'd'.repeat(40);
  let clock = 0;
  const result = await waitForCommit('https://rate.vn', targetSha, {
    waitMs: 5_000,
    pollMs: 3_000,
    nowMs: () => clock,
    sleepFn: async (ms) => {
      clock += ms;
    },
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'ok', commit: oldSha }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out waiting for/);
  assert.match(result.error, /dddddddddddd/);
});

test('table and summary formatting stay concise and sanitize headers', () => {
  assert.match(formatTableHeader(), /locale\s+path\s+status\s+cache\s+ttfb\s+outcome/);

  const okRow = formatTableRow({
    locale: 'vi',
    path: '/leaderboard',
    outcome: 'ok',
    attempts: [{ status: 200, cache: 'MISS\r\n', ttfbMs: 8420 }],
  });
  assert.match(okRow, /^vi\s+\/leaderboard\s+200\s+MISS\s+8420 ms\s+ok$/);

  const coldRow = formatTableRow({
    locale: 'en',
    path: '/leaderboard',
    outcome: 'cold',
    attempts: [
      { status: 504, cache: '-', ttfbMs: 30001 },
      { status: 200, cache: 'MISS', ttfbMs: 1200 },
    ],
  });
  assert.match(coldRow, /cold\s+\(attempts: 504 - 30001 ms -> 200 MISS 1200 ms\)$/);

  const errRow = formatTableRow({
    locale: 'en',
    path: '/deals',
    outcome: 'error',
    attempts: [{ error: 'timeout' }],
  });
  assert.match(errRow, /ERR\s+-\s+-\s+error\s+\(timeout\)$/);

  assert.equal(
    formatSummary(
      [{ outcome: 'ok' }, { outcome: 'cold' }, { outcome: 'error' }],
      12_400
    ),
    'Summary: 3 hub requests in 12 s: 1 ok, 1 cold (5xx or timeout, then ok), 1 error'
  );
});
