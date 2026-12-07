import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateLive,
  isJsonContentType,
  MAX_WAIT_MS,
  MAX_WAIT_S,
  normalizeWaitMs,
  onlyCommitMismatch,
  parseHealthPayload,
  parseWaitSeconds,
  redeploySource,
  restoreAdvice,
} from './verify-live.mjs';

const MAIN = 'c20a9ef1b196e26b9a0d5498344ce6dc59f5cb31';
const SOURCE = 'https://rate-main-metados.vercel.app';
const healthy = (commit = MAIN) => ({
  status: 200,
  body: { status: 'ok', commit, checks: { database: 'ok' } },
});
const ok = [{ path: '/', status: 200 }];

test('a site that serves main with a readable database passes', () => {
  assert.deepEqual(
    evaluateLive({ mainSha: MAIN, health: healthy(), routes: ok }),
    []
  );
});

test('an older deployment is a commit mismatch worth waiting for', () => {
  const problems = evaluateLive({
    mainSha: MAIN,
    health: healthy('d24f3bf5a6bb'),
    routes: ok,
  });
  assert.equal(problems.length, 1);
  assert.match(
    problems[0].message,
    /live commit d24f3bf5 is not main c20a9ef1/
  );
  assert.equal(onlyCommitMismatch(problems), true);
});

test('a deployment that reports no commit fails and says why', () => {
  const problems = evaluateLive({
    mainSha: MAIN,
    health: healthy(null),
    routes: ok,
  });
  assert.match(problems[0].message, /reports no commit .*#865/);
});

test('a database outage or a failing route is not worth waiting for', () => {
  const outage = evaluateLive({
    mainSha: MAIN,
    health: {
      status: 503,
      body: { status: 'degraded', commit: MAIN, checks: { database: 'error' } },
    },
    routes: [{ path: '/laptops', status: 500 }],
  });
  assert.deepEqual(
    outage.map((p) => p.kind),
    ['health', 'database', 'route']
  );
  assert.equal(onlyCommitMismatch(outage), false);
});

test('an unreachable health endpoint fails every health check', () => {
  const problems = evaluateLive({
    mainSha: MAIN,
    health: { status: 'error (ETIMEDOUT)', body: null },
    routes: ok,
  });
  assert.deepEqual(
    problems.map((p) => p.kind),
    ['health', 'database', 'commit']
  );
});

test('the redeploy source is the newest successful deployment of main', () => {
  assert.equal(
    redeploySource([
      { state: 'success', environment_url: SOURCE },
      { state: 'pending', environment_url: '' },
    ]),
    SOURCE
  );
  assert.equal(
    redeploySource([{ state: 'failure', environment_url: 'https://x' }]),
    null
  );
  assert.equal(redeploySource([]), null);
});

test('only a live commit behind main gets main promoted', () => {
  const behind = restoreAdvice({ relation: 'ahead', source: SOURCE });
  assert.match(behind, /Live is behind main/);
  assert.match(
    behind,
    /vercel promote https:\/\/rate-main-metados\.vercel\.app --scope metados/
  );
  assert.doesNotMatch(behind, /vercel redeploy/);
});

test('a live commit ahead of or diverged from main is never rolled back', () => {
  for (const relation of ['behind', 'diverged']) {
    const advice = restoreAdvice({ relation, source: SOURCE });
    assert.match(advice, /Do not redeploy or promote anything/);
    assert.doesNotMatch(advice, /vercel promote/);
  }
});

test('without a built deployment of main, it says to wait', () => {
  assert.match(
    restoreAdvice({ relation: 'ahead', source: null }),
    /wait for the Vercel build of main/
  );
});

test('an unknown live commit names only main deployment', () => {
  assert.match(
    restoreAdvice({ relation: null, source: SOURCE }),
    /only deployment to promote is main's: vercel promote/
  );
});

test('parseWaitSeconds and normalizeWaitMs reject NaN, Infinity, -0, negative and overflow', () => {
  for (const bad of [
    NaN,
    Infinity,
    -Infinity,
    -0,
    -1,
    MAX_WAIT_S + 1,
    'NaN',
    'Infinity',
    '-0',
    '-5',
    '1e309',
    '0x10',
    String(MAX_WAIT_S + 1),
    '',
    '  ',
    null,
    undefined,
  ]) {
    assert.equal(parseWaitSeconds(bad), null);
  }
  assert.equal(parseWaitSeconds('0'), 0);
  assert.equal(parseWaitSeconds('900'), 900);
  assert.equal(parseWaitSeconds(MAX_WAIT_S), MAX_WAIT_S);

  assert.equal(normalizeWaitMs(NaN), 0);
  assert.equal(normalizeWaitMs(Infinity), 0);
  assert.equal(normalizeWaitMs(-Infinity), 0);
  assert.equal(normalizeWaitMs(-0), 0);
  assert.equal(normalizeWaitMs(-100), 0);
  assert.equal(normalizeWaitMs(MAX_WAIT_MS + 10_000), MAX_WAIT_MS);
  assert.equal(normalizeWaitMs(5000), 5000);
});

test('parseHealthPayload defends against prototype pollution, non-plain objects and hostile getters', () => {
  const polluted = parseHealthPayload(
    '{"__proto__":{"polluted":true},"commit":"abcdef12","checks":{"__proto__":{"database":"ok"},"database":"ok"}}'
  );
  assert.equal(Object.getPrototypeOf(polluted), null);
  assert.equal(Object.getPrototypeOf(polluted.checks), null);
  assert.equal(polluted.commit, 'abcdef12');
  assert.equal(polluted.checks.database, 'ok');
  assert.equal(({}).polluted, undefined);

  const inherited = Object.create({
    commit: MAIN,
    checks: { database: 'ok' },
  });
  assert.equal(parseHealthPayload(inherited), null);

  assert.equal(parseHealthPayload(null), null);
  assert.equal(parseHealthPayload([]), null);
  assert.equal(parseHealthPayload(new Date()), null);
  assert.equal(parseHealthPayload('not json'), null);
  assert.equal(parseHealthPayload('a'.repeat(200_000)), null);

  const withControlCommit = parseHealthPayload({
    commit: 'abc\r\ndef',
    checks: { database: 'ok' },
  });
  assert.equal(withControlCommit.commit, undefined);

  const withSurrogateCommit = parseHealthPayload({
    commit: 'abc\uD800def',
    checks: { database: 'ok' },
  });
  assert.equal(withSurrogateCommit.commit, undefined);

  const throwing = {
    get commit() {
      throw new Error('boom');
    },
    get checks() {
      throw new Error('boom');
    },
  };
  const parsedThrowing = parseHealthPayload(throwing);
  assert.equal(parsedThrowing.commit, undefined);
  assert.equal(parsedThrowing.checks, undefined);

  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(parseHealthPayload(revoked), null);
});

test('isJsonContentType validates media type safely', () => {
  assert.equal(isJsonContentType('application/json'), true);
  assert.equal(isJsonContentType('application/json; charset=utf-8'), true);
  assert.equal(isJsonContentType('application/problem+json'), true);
  assert.equal(isJsonContentType('text/html'), false);
  assert.equal(isJsonContentType('text/plain; x=application/json'), false);
  assert.equal(isJsonContentType(null), false);
});

test('evaluateLive, onlyCommitMismatch, redeploySource and restoreAdvice handle hostile inputs', () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
  revoke();
  revokeArr();

  const throwing = {
    get status() {
      throw new Error('boom');
    },
    get path() {
      throw new Error('boom');
    },
    get kind() {
      throw new Error('boom');
    },
    get state() {
      throw new Error('boom');
    },
    get environment_url() {
      throw new Error('boom');
    },
  };

  const problems = evaluateLive(revoked);
  assert.deepEqual(
    problems.map((p) => p.kind),
    ['health', 'database', 'commit']
  );

  const sparseRoutes = new Array(3);
  sparseRoutes[0] = throwing;
  sparseRoutes[2] = { path: '/ok', status: 200 };
  const routeProblems = evaluateLive({
    mainSha: MAIN,
    health: healthy(),
    routes: sparseRoutes,
  });
  assert.deepEqual(
    routeProblems.map((p) => p.kind),
    ['route']
  );

  assert.equal(onlyCommitMismatch(revokedArr), false);
  assert.equal(onlyCommitMismatch([throwing]), false);
  const sparseProblems = new Array(2);
  sparseProblems[1] = { kind: 'commit' };
  assert.equal(onlyCommitMismatch(sparseProblems), true);

  assert.equal(redeploySource(revokedArr), null);
  assert.equal(
    redeploySource([
      throwing,
      { state: 'success', environment_url: 'http://insecure.example' },
      { state: 'success', environment_url: 'https://user:pw@rate.vercel.app' },
      { state: 'success', environment_url: 'https://rate.vercel.app --bad' },
      { state: 'success', environment_url: 'https://rate.vercel.app/\uD800' },
      { state: 'success', environment_url: SOURCE },
    ]),
    SOURCE
  );

  assert.match(
    restoreAdvice({ relation: 'ahead', source: 'http://evil.example' }),
    /No successful Production deployment of main yet/
  );
  assert.match(
    restoreAdvice({
      relation: 'ahead',
      source: 'https://rate.vercel.app; rm -rf /',
    }),
    /No successful Production deployment of main yet/
  );
  assert.match(
    restoreAdvice(revoked),
    /No successful Production deployment of main yet/
  );
});
