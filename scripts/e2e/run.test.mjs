import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ensureDockerImage, repoRoot } from '../lib/rate-db.mjs';
import {
  POSTGREST_IMAGE,
  buildNextEnv,
  countMissingMessages,
  filterProxyHeaders,
  isValidPort,
  matchesFaultRule,
  parseBuiltMode,
  parseCliArgs,
  parseDockerPortOutput,
  parseEnvPort,
  parsePort,
  parseRecordedPort,
  parseShard,
  parseTimeoutMs,
  quoteForCmd,
  resolveSupabasePort,
  sanitizeLogText,
  signJwt,
  validateSkipBuildMode,
  waitForHttp,
} from './run.mjs';

test('parseCliArgs and parseShard parse runner flags, validate shard bounds, and isolate passthrough playwright args', () => {
  assert.deepEqual(parseCliArgs([]), {
    skipBuild: false,
    serveOnly: false,
    itemModel: false,
    shard: null,
    playwrightArgs: [],
  });
  assert.deepEqual(
    parseCliArgs([
      '--skip-build',
      '--item-model',
      '--shard=2/3',
      '--',
      '--serve',
      '--grep',
      'home page',
    ]),
    {
      skipBuild: true,
      serveOnly: false,
      itemModel: true,
      shard: '2/3',
      playwrightArgs: ['--serve', '--grep', 'home page'],
    }
  );
  assert.deepEqual(parseCliArgs(['--shard', '1/3', '--shard=1/3']), {
    skipBuild: false,
    serveOnly: false,
    itemModel: false,
    shard: '1/3',
    playwrightArgs: [],
  });

  assert.equal(parseShard('1/1'), '1/1');
  assert.equal(parseShard(' 3/3 '), '3/3');
  assert.equal(parseShard('32/32'), '32/32');
  for (const badShard of [
    '',
    '1',
    '0/3',
    '1/0',
    '4/3',
    '-1/3',
    '1/-3',
    '01/3',
    '1/03',
    '1/33',
    '1 / 3',
    '1/3/4',
    'a/b',
    '1/3\u0000',
    '1/3\uD800',
    '1/3\n',
    null,
    undefined,
    13,
  ]) {
    assert.equal(parseShard(badShard), null);
  }

  assert.throws(() => parseCliArgs(null), TypeError);
  const sparse = [];
  sparse[1] = '--serve';
  assert.throws(() => parseCliArgs(sparse), TypeError);
  const getterArgv = [];
  Object.defineProperty(getterArgv, 0, {
    enumerable: true,
    get() {
      return '--serve';
    },
  });
  assert.throws(() => parseCliArgs(getterArgv), TypeError);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /unknown argument/);
  assert.throws(() => parseCliArgs(['positional']), /unknown argument/);
  assert.throws(
    () => parseCliArgs(['--shard']),
    /--shard requires a <current>\/<total> value/
  );
  assert.throws(
    () => parseCliArgs(['--shard=']),
    /invalid --shard value/
  );
  assert.throws(
    () => parseCliArgs(['--shard=0/3']),
    /invalid --shard value/
  );
  assert.throws(
    () => parseCliArgs(['--shard', '4/3']),
    /invalid --shard value/
  );
  assert.throws(
    () => parseCliArgs(['--shard=1/33']),
    /invalid --shard value/
  );
  assert.throws(
    () => parseCliArgs(['--shard=1/3', '--shard=2/3']),
    /conflicting --shard values/
  );
  assert.throws(
    () => parseCliArgs(['--serve', '--shard=1/3']),
    /--shard cannot be combined with --serve/
  );
  assert.throws(
    () => parseCliArgs(['--shard=1/3', '--', '--shard=1/3']),
    /pass --shard=<current>\/<total> before --/
  );
  assert.throws(
    () => parseCliArgs(['--', '--shard=0/99']),
    /pass --shard=<current>\/<total> before --/
  );
  assert.throws(
    () => parseCliArgs(['--serve\u0000']),
    /control characters or lone surrogates/
  );
  assert.throws(
    () => parseCliArgs(['--', '--grep', 'bad\uD800title']),
    /control characters or lone surrogates/
  );
  assert.throws(
    () => parseCliArgs(['--', '--grep', 'line1\nline2']),
    /control characters or lone surrogates/
  );
});

test('isValidPort, parsePort, and parseEnvPort reject -0, negatives, overflow, and prototype keys', () => {
  assert.equal(isValidPort(1), true);
  assert.equal(isValidPort(3000), true);
  assert.equal(isValidPort(65535), true);
  assert.equal(parsePort('3000'), 3000);
  assert.equal(parsePort(' 54321 '), 54321);

  for (const bad of [
    0,
    -0,
    -1,
    65536,
    NaN,
    Infinity,
    -Infinity,
    3000.5,
    Number.MAX_SAFE_INTEGER + 1,
    '0',
    '-0',
    '-1',
    '65536',
    '08080',
    '1e3',
    '3000abc',
    '3000\u0000',
    '3000\uD800',
    '',
    '   ',
    null,
    undefined,
    {},
    [],
  ]) {
    assert.equal(isValidPort(bad), false);
    assert.equal(parsePort(bad), null);
  }

  const proto = { E2E_WEB_PORT: '3000' };
  const inheritedEnv = Object.create(proto);
  assert.equal(parseEnvPort(inheritedEnv, 'E2E_WEB_PORT'), null);
  assert.equal(parseEnvPort({ E2E_WEB_PORT: '' }, 'E2E_WEB_PORT'), null);
  assert.equal(parseEnvPort({ E2E_WEB_PORT: '3001' }, 'E2E_WEB_PORT'), 3001);
  assert.throws(
    () => parseEnvPort({ E2E_WEB_PORT: '-0' }, 'E2E_WEB_PORT'),
    /E2E_WEB_PORT is not a valid port/
  );
  assert.throws(
    () => parseEnvPort({ E2E_WEB_PORT: '99999' }, 'E2E_WEB_PORT'),
    /E2E_WEB_PORT is not a valid port/
  );
  assert.throws(() => parseEnvPort({}, '__proto__'), TypeError);
  assert.throws(() => parseEnvPort({}, 'constructor'), TypeError);
});

test('parseTimeoutMs rejects -0, negative, non-safe-integer, and out-of-range timeouts', () => {
  assert.equal(parseTimeoutMs(1), 1);
  assert.equal(parseTimeoutMs(60_000), 60_000);
  assert.equal(parseTimeoutMs(600_000), 600_000);
  for (const bad of [
    0,
    -0,
    -100,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    600_001,
    '1000',
    null,
  ]) {
    assert.throws(() => parseTimeoutMs(bad), RangeError);
  }
});

test('parseBuiltMode, validateSkipBuildMode, parseRecordedPort, and resolveSupabasePort', async () => {
  assert.equal(parseBuiltMode(null), 'default');
  assert.equal(parseBuiltMode('  \r\n '), 'default');
  assert.equal(parseBuiltMode('item-model\n'), 'item-model');
  assert.throws(() => parseBuiltMode('unknown-mode'), /invalid recorded build mode/);
  assert.throws(
    () => parseBuiltMode('default\u0000'),
    /invalid recorded build mode/
  );

  validateSkipBuildMode({
    skipBuild: true,
    runMode: 'item-model',
    builtMode: 'item-model\n',
  });
  validateSkipBuildMode({
    skipBuild: false,
    runMode: 'item-model',
    builtMode: 'default',
  });
  assert.throws(
    () =>
      validateSkipBuildMode({
        skipBuild: true,
        runMode: 'item-model',
        builtMode: 'default',
      }),
    /--skip-build reuses a default build; this is a item-model run/
  );

  assert.equal(parseRecordedPort('54321\r\n'), 54321);
  assert.equal(parseRecordedPort('0'), null);
  assert.equal(parseRecordedPort('54321\u0000'), null);

  assert.equal(
    await resolveSupabasePort({
      skipBuild: true,
      env: {},
      recordedPort: 54123,
    }),
    54123
  );
  await assert.rejects(
    resolveSupabasePort({
      skipBuild: true,
      env: {},
      recordedPort: null,
    }),
    /no recorded proxy port/
  );
  await assert.rejects(
    resolveSupabasePort({
      skipBuild: true,
      env: { E2E_SUPABASE_PORT: '54999' },
      recordedPort: 54123,
    }),
    /reuses a build made for proxy port 54123, not E2E_SUPABASE_PORT=54999/
  );
  await assert.rejects(
    resolveSupabasePort({
      skipBuild: false,
      env: { E2E_SUPABASE_PORT: '70000' },
    }),
    /E2E_SUPABASE_PORT is not a valid port/
  );
  assert.equal(
    await resolveSupabasePort({
      skipBuild: false,
      env: {},
      preferredPort: 54222,
      isPortFreeFn: async () => true,
      freePortFn: async () => 55555,
    }),
    54222
  );
  assert.equal(
    await resolveSupabasePort({
      skipBuild: false,
      env: {},
      preferredPort: 54222,
      isPortFreeFn: async () => false,
      freePortFn: async () => 55555,
    }),
    55555
  );
});

test('parseDockerPortOutput validates docker port lines and rejects malformed ports', () => {
  assert.equal(parseDockerPortOutput('127.0.0.1:49152\n'), 49152);
  assert.equal(parseDockerPortOutput('  [::1]:49153\r\n127.0.0.1:49154\n'), 49153);

  for (const bad of [
    '',
    '   \n',
    'no-colon',
    '127.0.0.1:0',
    '127.0.0.1:-1',
    '127.0.0.1:70000',
    '127.0.0.1:abc',
    '127.0.0.1:49152\u0000',
    '127.0.0.1:49152\uD800',
    null,
  ]) {
    assert.throws(() => parseDockerPortOutput(bad), /docker port output/);
  }
});

test('quoteForCmd, sanitizeLogText, countMissingMessages, buildNextEnv, and signJwt', () => {
  assert.equal(quoteForCmd('--grep'), '--grep');
  assert.equal(quoteForCmd('home page'), '"home page"');
  assert.equal(quoteForCmd('say "hi"'), '"say ""hi"""');
  assert.throws(() => quoteForCmd('a\nb'), TypeError);
  assert.throws(() => quoteForCmd('a\u0000b'), TypeError);
  assert.throws(() => quoteForCmd('a\uD800b'), TypeError);
  assert.throws(() => quoteForCmd(123), TypeError);

  assert.equal(
    sanitizeLogText('ok\n\t\u001b[31merr\uD800end'),
    'ok\n\t[31merrend'
  );
  assert.equal(sanitizeLogText(null), '');

  assert.equal(countMissingMessages(null), 0);
  assert.equal(countMissingMessages(''), 0);
  assert.equal(
    countMissingMessages('MISSING_MESSAGE: a\nMISSING_MESSAGE: b'),
    2
  );

  const defaultEnv = buildNextEnv({
    supabaseUrl: 'http://127.0.0.1:54321',
    anonKey: 'tok',
    itemModel: false,
  });
  assert.equal(new URL(defaultEnv.SUPABASE_URL).port, '54321');
  assert.equal(defaultEnv.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED, 'true');
  assert.equal(Object.hasOwn(defaultEnv, 'RATE_ITEM_MODEL'), false);

  const itemEnv = buildNextEnv({
    supabaseUrl: 'http://127.0.0.1:54321',
    anonKey: 'tok',
    itemModel: true,
  });
  assert.equal(itemEnv.RATE_ITEM_MODEL, 'nullable_variant');

  const token = signJwt({ role: 'anon', iss: 'rate-e2e' });
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  const payload = JSON.parse(
    Buffer.from(parts[1], 'base64url').toString('utf8')
  );
  assert.equal(payload.role, 'anon');
  assert.equal(payload.iss, 'rate-e2e');
});

test('matchesFaultRule and filterProxyHeaders handle fault matching and prototype pollution safely', () => {
  assert.equal(matchesFaultRule('/rest/v1/products?slug=eq.e2e-fault'), true);
  assert.equal(
    matchesFaultRule('/rest/v1/products?slug=eq.e2e%2Dfault'),
    true
  );
  assert.equal(
    matchesFaultRule(
      '/rest/v1/products?merchant_id=eq.eeeeeeee-eeee-4eee-8eee-eeeeeeeefa17'
    ),
    true
  );
  assert.equal(
    matchesFaultRule(
      '/rest/v1/price_history?product_id=in.(cccccccc-cccc-4ccc-8ccc-ccccccccfa17)'
    ),
    true
  );
  assert.equal(matchesFaultRule('/rest/v1/categories?select=slug'), false);
  assert.equal(matchesFaultRule('/rest/v1/e2e-fault\u0000'), false);
  assert.equal(matchesFaultRule('/rest/v1/e2e-fault\uD800'), false);
  assert.equal(matchesFaultRule(null), false);

  const headers = filterProxyHeaders(
    {
      accept: 'application/json',
      'x-bad-ctrl': 'val\r\ninjected',
      'x-bad-surr': 'val\uD800',
      constructor: 'evil',
      prototype: 'evil',
      host: 'attacker.example',
    },
    49152
  );
  assert.equal(Object.getPrototypeOf(headers), null);
  assert.equal(headers.accept, 'application/json');
  assert.equal(headers.host, '127.0.0.1:49152');
  assert.equal(headers['x-bad-ctrl'], undefined);
  assert.equal(headers['x-bad-surr'], undefined);
  assert.equal(headers.constructor, undefined);
  assert.equal(headers.prototype, undefined);
  assert.equal(({}).polluted, undefined);
  assert.throws(() => filterProxyHeaders({}, -1), RangeError);
});

test('waitForHttp validates inputs, retries until healthy, and fails fast on child exit or timeout', async () => {
  let calls = 0;
  await waitForHttp(
    'http://127.0.0.1:54321/api/health',
    'next start',
    5_000,
    { exitCode: null },
    {
      fetchImpl: async () => {
        calls += 1;
        return { status: calls < 2 ? 503 : 200 };
      },
      sleepImpl: async () => {},
      nowImpl: () => 0,
    }
  );
  assert.equal(calls, 2);

  await assert.rejects(
    waitForHttp(
      'http://127.0.0.1:54321/api/health',
      'next start',
      5_000,
      { exitCode: 1 },
      { sleepImpl: async () => {} }
    ),
    /next start exited with 1/
  );

  await assert.rejects(
    waitForHttp(
      'http://127.0.0.1:54321/api/health',
      'next start',
      5_000,
      { exitCode: null, signalCode: 'SIGKILL' },
      { sleepImpl: async () => {} }
    ),
    /next start killed by SIGKILL before it was ready/
  );

  let now = 0;
  await assert.rejects(
    waitForHttp(
      'http://127.0.0.1:54321/api/health',
      'PostgREST',
      1_000,
      null,
      {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
        sleepImpl: async () => {
          now += 600;
        },
        nowImpl: () => now,
      }
    ),
    /PostgREST did not become ready/
  );

  await assert.rejects(
    waitForHttp('ftp://127.0.0.1/health', 'svc', 1_000, null),
    TypeError
  );
  await assert.rejects(
    waitForHttp('http://127.0.0.1/health', 'svc', -0, null),
    RangeError
  );
  await assert.rejects(
    waitForHttp('http://127.0.0.1/health', 'svc', NaN, null),
    RangeError
  );
});

test('POSTGREST_IMAGE is ensured before docker run and retries transient Docker Hub pulls', () => {
  assert.match(POSTGREST_IMAGE, /^postgrest\/postgrest:v\d+\.\d+@sha256:[0-9a-f]{64}$/);

  // Cached locally: skips pull with zero sleeps.
  const cached = ensureDockerImage(
    POSTGREST_IMAGE,
    {},
    {
      spawnSyncImpl: (_cmd, args) => {
        assert.deepEqual(args, ['image', 'inspect', POSTGREST_IMAGE]);
        return { status: 0, stdout: '[{"Id":"sha256:cached"}]\n', stderr: '' };
      },
      sleepImpl: () => {
        throw new Error('must not sleep on cache hit');
      },
      stderrWriteImpl: () => {},
    }
  );
  assert.deepEqual(cached, {
    image: POSTGREST_IMAGE,
    pulled: false,
    attempts: 0,
  });

  // Missing locally + transient 502: retries and succeeds.
  let pulls = 0;
  const sleeps = [];
  const pulled = ensureDockerImage(
    POSTGREST_IMAGE,
    { maxAttempts: 3, retryDelayMs: 1_500 },
    {
      spawnSyncImpl: (_cmd, args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { status: 1, stdout: '', stderr: 'No such image' };
        }
        assert.deepEqual(args, ['pull', POSTGREST_IMAGE]);
        pulls += 1;
        if (pulls === 1) {
          return {
            status: 1,
            stdout: '',
            stderr: 'received unexpected HTTP status: 502 Bad Gateway',
          };
        }
        return { status: 0, stdout: 'Pulled\n', stderr: '' };
      },
      sleepImpl: (ms) => sleeps.push(ms),
      stderrWriteImpl: () => {},
    }
  );
  assert.deepEqual(pulled, {
    image: POSTGREST_IMAGE,
    pulled: true,
    attempts: 2,
  });
  assert.deepEqual(sleeps, [1_500]);

  // Verify scripts/e2e/run.mjs ensures POSTGREST_IMAGE immediately before running it.
  const runSrc = readFileSync(
    path.join(repoRoot, 'scripts', 'e2e', 'run.mjs'),
    'utf8'
  );
  const ensureIdx = runSrc.indexOf('ensureDockerImage(POSTGREST_IMAGE)');
  const runIdx = runSrc.lastIndexOf('POSTGREST_IMAGE,');
  assert.ok(ensureIdx > 0, 'run.mjs must call ensureDockerImage(POSTGREST_IMAGE)');
  assert.ok(
    runIdx > ensureIdx,
    'ensureDockerImage(POSTGREST_IMAGE) must run before docker run POSTGREST_IMAGE'
  );
});
