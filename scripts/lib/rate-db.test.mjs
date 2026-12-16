import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BOOTSTRAP_SQL,
  BUSINESS_CLAIMS_PREREQ_SQL,
  BUSINESS_PROFILES_MIGRATION,
  NOT_REPLAYED,
  SESSION_RESET_SQL,
  buildMigrationBatchStream,
  docker,
  hasMigrationBatchCompletionMarker,
  normalizeSqlBody,
  parseMigrationBatchFailure,
  readMigrations,
  repoRoot,
  sanitizeErrorText,
  sanitizeMarkerLabel,
  startRateDb,
  truncateSafe,
  validateContainerName,
  validateDockerArgs,
  validateDockerOptions,
  validateMigrationsList,
  validateSqlInput,
  validateSqlRole,
  validateStartRateDbConfig,
} from './rate-db.mjs';

test('readMigrations reads sorted .sql files and skips NOT_REPLAYED', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rate-db-mig-'));
  try {
    writeFileSync(path.join(dir, '002_second.sql'), 'SELECT 2;\n');
    writeFileSync(path.join(dir, '001_first.sql'), 'SELECT 1;\n');
    writeFileSync(path.join(dir, 'README.md'), 'ignore me\n');
    const skippedName = [...NOT_REPLAYED.keys()][0];
    writeFileSync(path.join(dir, skippedName), 'SELECT 99;\n');

    const migrations = readMigrations(dir);
    assert.deepEqual(
      migrations.map((m) => m.name),
      ['001_first.sql', '002_second.sql']
    );
    assert.equal(migrations[0].sql, 'SELECT 1;\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readMigrations reads repo migrations by default', () => {
  assert.equal(typeof repoRoot, 'string');
  assert.ok(repoRoot.length > 0);
  const migrations = readMigrations();
  assert.ok(Array.isArray(migrations));
  assert.ok(migrations.length > 0);
  for (const m of migrations) {
    assert.ok(m.name.endsWith('.sql'));
    assert.equal(NOT_REPLAYED.has(m.name), false);
    assert.equal(typeof m.sql, 'string');
  }
  assert.ok(
    migrations.some((m) => m.name === BUSINESS_PROFILES_MIGRATION),
    `expected ${BUSINESS_PROFILES_MIGRATION} to be present in repo migrations`
  );
  assert.match(
    BUSINESS_CLAIMS_PREREQ_SQL,
    /CREATE TABLE IF NOT EXISTS rate\.business_claims/
  );
  assert.match(BUSINESS_CLAIMS_PREREQ_SQL, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(
    BUSINESS_CLAIMS_PREREQ_SQL,
    /GRANT\s+SELECT[\s\S]*verification_token_hash/
  );
});

test('readMigrations rejects non-string, empty, control-char, null-byte, and lone-surrogate paths', () => {
  for (const bad of [
    '',
    123,
    null,
    {},
    'dir\0name',
    'dir\nname',
    'dir\u001bname',
    'dir\uD800name',
    'dir\uDC00name',
  ]) {
    assert.throws(() => readMigrations(bad), TypeError);
  }
});

test('truncateSafe preserves surrogate pairs and rejects invalid maxLen bounds', () => {
  const emoji = '🎉'; // 2 UTF-16 code units: \uD83C\uDF89
  assert.equal(emoji.length, 2);
  assert.equal(truncateSafe(`a${emoji}b`, 2), 'a');
  assert.equal(truncateSafe(`a${emoji}b`, 3), `a${emoji}`);
  assert.equal(truncateSafe(`a${emoji}b`, 0), '');
  assert.equal(truncateSafe('hello', 10), 'hello');

  assert.throws(() => truncateSafe(123, 5), TypeError);
  assert.throws(() => truncateSafe(null, 5), TypeError);
  for (const badLen of [
    -0,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '5',
  ]) {
    assert.throws(() => truncateSafe('abc', badLen), RangeError);
  }
});

test('sanitizeErrorText strips control chars, null bytes, lone surrogates, and truncates safely', () => {
  assert.equal(sanitizeErrorText(null), '');
  assert.equal(sanitizeErrorText(123), '');
  assert.equal(
    sanitizeErrorText('err\0or\u0007\uD800ok\uDC00\nline2\t🎉'),
    'errorok\nline2\t🎉'
  );
  assert.equal(sanitizeErrorText('ab🎉cd', 3), 'ab');
  assert.equal(sanitizeErrorText('ab🎉cd', 4), 'ab🎉');
});

test('validateContainerName accepts valid Docker names and rejects unsafe ones', () => {
  assert.equal(
    validateContainerName('rate-migration-replay-12345'),
    'rate-migration-replay-12345'
  );
  assert.equal(validateContainerName('db_1.test'), 'db_1.test');

  for (const bad of [
    '',
    null,
    undefined,
    42,
    '-leading-dash',
    '--flag',
    'has space',
    'bad;cmd',
    'bad\0name',
    'bad\nname',
    'bad\uD800name',
    'a'.repeat(129),
  ]) {
    assert.throws(() => validateContainerName(bad), TypeError);
  }
});

test('validateSqlRole accepts valid roles and rejects SQL injection or malformed inputs', () => {
  for (const ok of [
    'anon',
    'authenticated',
    'service_role',
    'rate_worker',
    'authenticator',
  ]) {
    assert.equal(validateSqlRole(ok), ok);
  }
  for (const bad of [
    '',
    null,
    123,
    '1bad',
    'anon; DROP TABLE rate.items; --',
    'anon\nRESET ROLE',
    'anon\0',
    'anon\uD800',
    'a'.repeat(64),
  ]) {
    assert.throws(() => validateSqlRole(bad), TypeError);
  }
});

test('validateSqlInput rejects non-strings and null bytes while allowing negative-test SQL literals', () => {
  assert.equal(
    validateSqlInput('SELECT 1;\n\t-- 🎉\r\n'),
    'SELECT 1;\n\t-- 🎉\r\n'
  );
  // Proposal negative tests pass lone surrogates and non-NUL control chars to
  // verify PostgreSQL rejects them with SQLSTATE 22P02.
  const loneSurrogateSql = `SELECT '${String.fromCharCode(0xd800)}'::jsonb;`;
  assert.equal(validateSqlInput(loneSurrogateSql), loneSurrogateSql);
  assert.equal(validateSqlInput('SELECT \u0007;'), 'SELECT \u0007;');

  for (const bad of [null, undefined, 123, {}, 'SELECT 1;\0']) {
    assert.throws(() => validateSqlInput(bad), TypeError);
  }
});

test('validateDockerArgs rejects non-arrays, empty arrays, bad elements, revoked proxies, and throwing getters', () => {
  assert.deepEqual(validateDockerArgs(['ps', '-a']), ['ps', '-a']);

  assert.throws(() => validateDockerArgs('ps'), TypeError);
  assert.throws(() => validateDockerArgs(null), TypeError);
  assert.throws(() => validateDockerArgs([]), RangeError);
  assert.throws(() => validateDockerArgs(['ok', 'bad\0arg']), TypeError);
  assert.throws(() => validateDockerArgs(['ok', 'bad\narg']), TypeError);
  assert.throws(() => validateDockerArgs(['ok', 'bad\uD800arg']), TypeError);
  assert.throws(() => validateDockerArgs(['ok', 123]), TypeError);

  const { proxy, revoke } = Proxy.revocable(['ps'], {});
  revoke();
  assert.throws(() => validateDockerArgs(proxy), TypeError);

  const hostileArr = ['ps'];
  Object.defineProperty(hostileArr, 1, {
    get() {
      throw new Error('boom');
    },
  });
  assert.throws(() => validateDockerArgs(hostileArr), TypeError);
});

test('validateDockerOptions rejects prototype pollution, hostile objects, and invalid numeric bounds', () => {
  assert.deepEqual(validateDockerOptions(), {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.deepEqual(
    validateDockerOptions({ timeout: 5_000, input: 'SELECT 1;' }),
    {
      encoding: 'utf8',
      timeout: 5_000,
      input: 'SELECT 1;',
    }
  );

  for (const badTimeout of [
    -0,
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    600_001,
    '1000',
  ]) {
    assert.throws(
      () => validateDockerOptions({ timeout: badTimeout }),
      RangeError
    );
  }
  for (const badBuf of [
    -0,
    0,
    -10,
    1.2,
    NaN,
    Infinity,
    256 * 1024 * 1024 + 1,
  ]) {
    assert.throws(
      () => validateDockerOptions({ maxBuffer: badBuf }),
      RangeError
    );
  }

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = {};
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.throws(() => validateDockerOptions(polluted), TypeError);
  }

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.throws(() => validateDockerOptions(proxy), TypeError);

  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'timeout', {
    get() {
      throw new Error('getter boom');
    },
  });
  assert.throws(() => validateDockerOptions(throwingGetter), TypeError);

  assert.throws(() => validateDockerOptions({ input: 'SELECT \0' }), TypeError);
  assert.throws(() => validateDockerOptions({ encoding: 'latin1' }), TypeError);
  assert.throws(() => validateDockerOptions({ cwd: 'dir\0x' }), TypeError);
  assert.throws(
    () => validateDockerOptions({ env: { BAD: 'x\0y' } }),
    TypeError
  );
});

test('validateMigrationsList and validateStartRateDbConfig guard all bounds and hostile inputs', () => {
  const valid = validateStartRateDbConfig({
    name: 'rate-test-db',
    runArgs: ['--network', 'test-net'],
    passes: 2,
    migrations: [{ name: '001_init.sql', sql: 'SELECT 1;' }],
  });
  assert.equal(valid.name, 'rate-test-db');
  assert.equal(valid.passes, 2);
  assert.equal(valid.migrations.length, 1);

  for (const badPasses of [-0, 0, -1, 1.5, NaN, Infinity, 21, '2']) {
    assert.throws(
      () =>
        validateStartRateDbConfig({ name: 'rate-test-db', passes: badPasses }),
      RangeError
    );
  }

  for (const badTimeout of [-0, 0, -5, NaN, Infinity, 600_001]) {
    assert.throws(
      () =>
        validateStartRateDbConfig({
          name: 'rate-test-db',
          readyTimeoutMs: badTimeout,
        }),
      RangeError
    );
    assert.throws(
      () =>
        validateStartRateDbConfig({
          name: 'rate-test-db',
          runTimeoutMs: badTimeout,
        }),
      RangeError
    );
  }

  const { proxy, revoke } = Proxy.revocable({ name: 'rate-test-db' }, {});
  revoke();
  assert.throws(() => validateStartRateDbConfig(proxy), TypeError);
  assert.throws(() => startRateDb(proxy), TypeError);
  assert.throws(() => startRateDb(null), TypeError);
  assert.throws(() => startRateDb({ name: '-invalid' }), TypeError);

  const pollutedMig = { name: '001.sql', sql: 'SELECT 1;' };
  Object.defineProperty(pollutedMig, 'constructor', {
    value: {},
    enumerable: true,
  });
  assert.throws(() => validateMigrationsList([pollutedMig]), TypeError);
  assert.throws(
    () => validateMigrationsList([{ name: '001\0.sql', sql: 'SELECT 1;' }]),
    TypeError
  );
  assert.throws(
    () => validateMigrationsList([{ name: '001\uD800.sql', sql: 'SELECT 1;' }]),
    TypeError
  );
  assert.throws(
    () => validateMigrationsList([{ name: '001.sql', sql: 'SELECT \0;' }]),
    TypeError
  );

  // docker() fails fast on invalid args/options before spawning anything.
  assert.throws(() => docker([], {}), RangeError);
  assert.throws(() => docker(['ps'], { timeout: -0 }), RangeError);
  assert.throws(() => docker(['ps'], {}, 'not-a-fn'), TypeError);

  for (const badMigTimeout of [-0, 0, -5, NaN, Infinity, 600_001, '1000']) {
    assert.throws(
      () =>
        validateStartRateDbConfig({
          name: 'rate-test-db',
          migrationTimeoutMs: badMigTimeout,
        }),
      RangeError
    );
  }
});

test('sanitizeMarkerLabel and normalizeSqlBody handle BOM, missing newlines, comments, and meta-command chars safely', () => {
  assert.equal(sanitizeMarkerLabel(null), 'step');
  assert.equal(sanitizeMarkerLabel('   '), 'step');
  const scrubbed = sanitizeMarkerLabel(
    '001:`uname` $foo :psql_var \'single\' "double" \\slash (pass 1)'
  );
  assert.equal(/[:`$'""\\]/.test(scrubbed), false);
  assert.match(scrubbed, /\(pass 1\)$/);

  // Strips only a leading UTF-8 BOM (preserving intentional mid-query U+FEFF
  // regex literals such as review invisible-char sanitizers), closes trailing
  // `--` single-line comments, and appends `;`.
  assert.equal(
    normalizeSqlBody("\uFEFFSELECT '\uFEFF' -- trailing comment without newline"),
    "SELECT '\uFEFF' -- trailing comment without newline\n;\n"
  );
  assert.equal(normalizeSqlBody('SELECT 1;\n'), 'SELECT 1;\n;\n');
  assert.throws(() => normalizeSqlBody('SELECT \0;'), TypeError);
});

test('buildMigrationBatchStream isolates session state, embeds conditional prereq, and assembles all repo migrations', () => {
  const { stream, steps } = buildMigrationBatchStream({
    passes: 2,
    migrations: [
      {
        name: '001_first.sql',
        sql: '\uFEFFSET search_path = rate;\nSELECT 1 -- no trailing nl',
      },
      {
        name: BUSINESS_PROFILES_MIGRATION,
        sql: 'BEGIN;\nSET LOCAL lock_timeout = \'5s\';\nSELECT 2;\nCOMMIT;',
      },
    ],
  });

  // 1 bootstrap + 2 passes of 001 + 1 prereq + 2 passes of BUSINESS_PROFILES_MIGRATION = 6 steps
  assert.equal(steps.length, 6);
  assert.deepEqual(
    steps.map((s) => `${s.kind}:${s.name}:${s.pass}`),
    [
      'bootstrap:bootstrap:1',
      'migration:001_first.sql:1',
      'migration:001_first.sql:2',
      `prereq:${BUSINESS_PROFILES_MIGRATION}:1`,
      `migration:${BUSINESS_PROFILES_MIGRATION}:1`,
      `migration:${BUSINESS_PROFILES_MIGRATION}:2`,
    ]
  );
  assert.equal(stream.includes('\uFEFF'), false);
  assert.ok(stream.includes(BOOTSTRAP_SQL));
  assert.ok(
    stream.includes("IF to_regclass('rate.business_claims') IS NULL THEN")
  );
  assert.ok(SESSION_RESET_SQL.includes('\\set ON_ERROR_STOP 1'));
  assert.equal(
    stream.split(SESSION_RESET_SQL).length - 1,
    steps.length,
    'every step must end with SESSION_RESET_SQL'
  );
  assert.ok(
    stream.endsWith(`\\warn === RATE_DB_BATCH_COMPLETE [${steps.length}] ===\n`)
  );
  assert.equal(
    hasMigrationBatchCompletionMarker(
      `=== MIGRATION [0] bootstrap ===\n=== RATE_DB_BATCH_COMPLETE [${steps.length}] ===\n`,
      steps.length
    ),
    true
  );
  assert.equal(
    hasMigrationBatchCompletionMarker(
      `=== RATE_DB_BATCH_COMPLETE [${steps.length - 1}] ===\n`,
      steps.length
    ),
    false
  );
  assert.equal(hasMigrationBatchCompletionMarker(null, steps.length), false);
  assert.equal(hasMigrationBatchCompletionMarker('', -1), false);

  // Full repo migrations assemble cleanly across 2 passes without any file-start BOM,
  // while preserving intentional mid-file U+FEFF regex literals (20261102090000).
  const repoMigrations = readMigrations();
  const fullBatch = buildMigrationBatchStream({
    migrations: repoMigrations,
    passes: 2,
  });
  assert.equal(fullBatch.steps.length, 1 + 1 + repoMigrations.length * 2);
  assert.equal(
    /^\\warn === MIGRATION \[\d+\] [^\n]* ===\n\uFEFF/m.test(fullBatch.stream),
    false
  );
  assert.equal(fullBatch.stream.includes('\uFEFF'), true);

  assert.throws(() => buildMigrationBatchStream(null), TypeError);
  assert.throws(
    () => buildMigrationBatchStream({ includeBootstrap: 'yes' }),
    TypeError
  );
});

test('parseMigrationBatchFailure attributes exact failing migration, pass, prereq, and notice-heavy errors', () => {
  const { steps } = buildMigrationBatchStream({
    passes: 2,
    migrations: [
      { name: '001_first.sql', sql: 'SELECT 1;' },
      { name: BUSINESS_PROFILES_MIGRATION, sql: 'SELECT 2;' },
    ],
  });

  // Pass 2 failure on 001_first.sql ignores NOTICE noise from bootstrap and pass 1.
  const pass2Msg = parseMigrationBatchFailure({
    steps,
    result: {
      status: 3,
      stdout: '',
      stderr: [
        '=== MIGRATION [0] bootstrap ===',
        '=== MIGRATION [1] 001_first.sql (pass 1) ===',
        'psql:<stdin>:10: NOTICE:  relation "items" already exists, skipping',
        '=== MIGRATION [2] 001_first.sql (pass 2) ===',
        'psql:<stdin>:28: ERROR:  relation "broken_table" does not exist',
      ].join('\n'),
    },
  });
  assert.equal(
    pass2Msg,
    '001_first.sql failed on pass 2: psql:<stdin>:28: ERROR:  relation "broken_table" does not exist'
  );
  assert.equal(pass2Msg.includes('already exists'), false);

  // Prereq failure before BUSINESS_PROFILES_MIGRATION.
  const prereqMsg = parseMigrationBatchFailure({
    steps,
    result: {
      status: 3,
      stdout: '',
      stderr: [
        '=== MIGRATION [0] bootstrap ===',
        '=== MIGRATION [1] 001_first.sql (pass 1) ===',
        '=== MIGRATION [2] 001_first.sql (pass 2) ===',
        `=== MIGRATION [3] ${BUSINESS_PROFILES_MIGRATION} (prereq) ===`,
        'psql:<stdin>:40: ERROR:  schema "rate" does not exist',
      ].join('\n'),
    },
  });
  assert.equal(
    prereqMsg,
    `${BUSINESS_PROFILES_MIGRATION} prerequisite (rate.business_claims) failed: psql:<stdin>:40: ERROR:  schema "rate" does not exist`
  );

  // Over 4,000 chars of NOTICE lines inside the failing migration do not push off ERROR.
  const hugeNotices = Array.from(
    { length: 120 },
    (_, idx) =>
      `psql:<stdin>:${idx}: NOTICE:  idempotent object ${idx} already exists, skipping`
  ).join('\n');
  const noticeHeavyMsg = parseMigrationBatchFailure({
    steps,
    result: {
      status: 3,
      stdout: '',
      stderr: [
        '=== MIGRATION [1] 001_first.sql (pass 1) ===',
        hugeNotices,
        'psql:<stdin>:999: ERROR:  syntax error at or near "BROKEN"',
      ].join('\n'),
    },
  });
  assert.match(noticeHeavyMsg, /^001_first\.sql failed on pass 1: /);
  assert.match(noticeHeavyMsg, /ERROR:\s+syntax error at or near "BROKEN"/);

  // Timeout error still attributes the active migration step.
  const timeoutMsg = parseMigrationBatchFailure({
    steps,
    result: {
      status: null,
      error: new Error('spawnSync docker ETIMEDOUT'),
      stdout: '',
      stderr: '=== MIGRATION [4] 20270103230000 (pass 1) ===\n',
    },
  });
  assert.equal(
    timeoutMsg,
    `${BUSINESS_PROFILES_MIGRATION} failed on pass 1: spawnSync docker ETIMEDOUT`
  );

  // Premature status-0 exit (e.g. accidental `\q` inside a migration) fails closed
  // and attributes the step where the stream stopped.
  const prematureQuitMsg = parseMigrationBatchFailure({
    steps,
    result: {
      status: 0,
      stdout: '',
      stderr: [
        '=== MIGRATION [0] bootstrap ===',
        '=== MIGRATION [1] 001_first.sql (pass 1) ===',
      ].join('\n'),
    },
  });
  assert.match(
    prematureQuitMsg,
    /^001_first\.sql failed on pass 1: psql exited early before completing batch \(2\/6 steps started\)/
  );
});

test('startRateDb boots with <= 2 docker exec calls and attributes batched psql errors', () => {
  const calls = [];
  let logPolls = 0;
  const mockSpawnSync = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (args[0] === 'run') {
      return { status: 0, stdout: 'container-id\n', stderr: '' };
    }
    if (args[0] === 'logs') {
      logPolls += 1;
      const readyLine = 'database system is ready to accept connections\n';
      return {
        status: 0,
        stdout: logPolls === 1 ? readyLine : readyLine + readyLine,
        stderr: '',
      };
    }
    if (args[0] === 'exec' && args.some((a) => a.includes('pg_isready'))) {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'exec' && args.includes('psql')) {
      const sentinelMatch = /=== RATE_DB_BATCH_COMPLETE \[\d+\] ===/.exec(
        options?.input ?? ''
      );
      return {
        status: 0,
        stdout: 'ok\n',
        stderr: sentinelMatch ? `${sentinelMatch[0]}\n` : '',
      };
    }
    if (args[0] === 'rm') {
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected docker args: ${args.join(' ')}`);
  };

  let clock = 1_000;
  const db = startRateDb(
    {
      name: 'rate-batch-unit-db',
      passes: 2,
      migrations: [
        { name: '001_init.sql', sql: 'CREATE SCHEMA IF NOT EXISTS rate;' },
        { name: '002_next.sql', sql: 'SELECT 1;' },
      ],
    },
    {
      spawnSyncImpl: mockSpawnSync,
      sleepImpl: () => {
        clock += 250;
      },
      nowImpl: () => clock,
    }
  );

  const execCalls = calls.filter((c) => c.args[0] === 'exec');
  assert.equal(
    execCalls.length,
    2,
    `expected exactly 2 docker exec calls (pg_isready + 1 batched psql), got ${execCalls.length}`
  );
  assert.ok(execCalls[0].args.some((a) => a.includes('pg_isready')));
  assert.ok(execCalls[1].args.includes('psql'));
  assert.ok(execCalls[1].args.includes('ON_ERROR_STOP=1'));
  assert.match(
    execCalls[1].options.input,
    /\\warn === MIGRATION \[4\] 002_next\.sql \(pass 2\) ===/
  );
  assert.match(
    execCalls[1].options.input,
    /\\warn === RATE_DB_BATCH_COMPLETE \[5\] ===\n$/
  );

  assert.equal(db.sql('SELECT 1;'), 'ok');
  assert.equal(db.asRole('anon', 'SELECT 1'), 'ok');
  db.stop();

  // Failing batched psql throws exact migration + pass attribution.
  assert.throws(
    () =>
      startRateDb(
        {
          name: 'rate-batch-fail-db',
          passes: 2,
          migrations: [
            { name: '001_ok.sql', sql: 'SELECT 1;' },
            { name: '002_bad.sql', sql: 'SELECT * FROM missing_rel;' },
          ],
        },
        {
          spawnSyncImpl: (_cmd, args) => {
            if (args[0] === 'run') return { status: 0, stdout: 'id', stderr: '' };
            if (args[0] === 'logs') {
              return {
                status: 0,
                stdout:
                  'database system is ready to accept connections\ndatabase system is ready to accept connections\n',
                stderr: '',
              };
            }
            if (
              args[0] === 'exec' &&
              args.some((a) => a.includes('pg_isready'))
            ) {
              return { status: 0, stdout: '', stderr: '' };
            }
            return {
              status: 3,
              stdout: '',
              stderr: [
                '=== MIGRATION [0] bootstrap ===',
                '=== MIGRATION [1] 001_ok.sql (pass 1) ===',
                '=== MIGRATION [2] 001_ok.sql (pass 2) ===',
                '=== MIGRATION [3] 002_bad.sql (pass 1) ===',
                'psql:<stdin>:42: ERROR:  relation "missing_rel" does not exist',
              ].join('\n'),
            };
          },
          sleepImpl: () => {},
          nowImpl: () => 0,
        }
      ),
    /002_bad\.sql failed on pass 1: psql:<stdin>:42: ERROR:\s+relation "missing_rel" does not exist/
  );

  // Premature psql exit 0 without completion sentinel fails closed in startRateDb.
  assert.throws(
    () =>
      startRateDb(
        {
          name: 'rate-batch-early-quit-db',
          passes: 1,
          migrations: [
            { name: '001_quit.sql', sql: 'SELECT 1;\n\\q' },
            { name: '002_skipped.sql', sql: 'SELECT 2;' },
          ],
        },
        {
          spawnSyncImpl: (_cmd, args) => {
            if (args[0] === 'run') return { status: 0, stdout: 'id', stderr: '' };
            if (args[0] === 'logs') {
              return {
                status: 0,
                stdout:
                  'database system is ready to accept connections\ndatabase system is ready to accept connections\n',
                stderr: '',
              };
            }
            if (
              args[0] === 'exec' &&
              args.some((a) => a.includes('pg_isready'))
            ) {
              return { status: 0, stdout: '', stderr: '' };
            }
            return {
              status: 0,
              stdout: '',
              stderr: [
                '=== MIGRATION [0] bootstrap ===',
                '=== MIGRATION [1] 001_quit.sql (pass 1) ===',
              ].join('\n'),
            };
          },
          sleepImpl: () => {},
          nowImpl: () => 0,
        }
      ),
    /001_quit\.sql failed on pass 1: psql exited early before completing batch \(2\/3 steps started\)/
  );

  // Readiness exec failure throws immediately after 1 docker exec (never loops extra execs).
  let failedReadyExecs = 0;
  assert.throws(
    () =>
      startRateDb(
        {
          name: 'rate-batch-ready-fail-db',
          readyTimeoutMs: 5_000,
          migrations: [],
        },
        {
          spawnSyncImpl: (_cmd, args) => {
            if (args[0] === 'run') return { status: 0, stdout: 'id', stderr: '' };
            if (args[0] === 'logs') {
              return {
                status: 0,
                stdout:
                  'database system is ready to accept connections\ndatabase system is ready to accept connections\n',
                stderr: '',
              };
            }
            if (args[0] === 'exec') {
              failedReadyExecs += 1;
              return { status: 1, stdout: '', stderr: 'not ready' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
          sleepImpl: () => {},
          nowImpl: () => 100,
        }
      ),
    /temporary PostgreSQL did not become ready/
  );
  assert.equal(failedReadyExecs, 1);

  // Readiness deadline expiry throws deterministic error.
  let lateClock = 0;
  assert.throws(
    () =>
      startRateDb(
        {
          name: 'rate-batch-timeout-db',
          readyTimeoutMs: 500,
          migrations: [],
        },
        {
          spawnSyncImpl: (_cmd, args) => {
            if (args[0] === 'run') return { status: 0, stdout: 'id', stderr: '' };
            return { status: 0, stdout: '', stderr: '' };
          },
          sleepImpl: (ms) => {
            lateClock += ms;
          },
          nowImpl: () => lateClock,
        }
      ),
    /temporary PostgreSQL did not become ready/
  );

  // Rejects invalid runtime objects.
  assert.throws(
    () =>
      startRateDb(
        { name: 'rate-batch-bad-rt', migrations: [] },
        { spawnSyncImpl: 'bad' }
      ),
    TypeError
  );
});

test('ci.yml preserves required check names, pins actions, avoids run injection, and splits db-core + db-proposals', () => {
  const ciPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');
  const rateDbPath = path.join(repoRoot, 'scripts', 'lib', 'rate-db.mjs');
  const rateDbTestPath = path.join(
    repoRoot,
    'scripts',
    'lib',
    'rate-db.test.mjs'
  );

  const ciYaml = readFileSync(ciPath, 'utf8');
  const rateDbSrc = readFileSync(rateDbPath, 'utf8');
  const rateDbTestSrc = readFileSync(rateDbTestPath, 'utf8');

  // Zero em-dashes or en-dashes.
  const emOrEnDash = new RegExp('[\\u2013\\u2014]');
  assert.equal(emOrEnDash.test(ciYaml), false);
  assert.equal(emOrEnDash.test(rateDbSrc), false);
  assert.equal(emOrEnDash.test(rateDbTestSrc), false);

  // Required branch-ruleset job names stay intact, and `verify` gates all 5 parallel jobs.
  assert.equal(
    [...ciYaml.matchAll(/^\s*name:\s*Typecheck & Build Monorepo\s*$/gm)].length,
    1
  );
  assert.equal(
    [...ciYaml.matchAll(/^\s*name:\s*E2E \(Playwright\)\s*$/gm)].length,
    1
  );
  assert.ok(ciYaml.includes('  changes:\n'));
  assert.ok(ciYaml.includes('  verify:\n'));
  assert.ok(ciYaml.includes('  verify-full:\n'));
  assert.ok(ciYaml.includes('  unit-packages:\n'));
  assert.ok(ciYaml.includes('  unit-web:\n'));
  assert.ok(ciYaml.includes('  db-core:\n'));
  assert.ok(ciYaml.includes('  db-proposals:\n'));
  assert.ok(
    ciYaml.includes(
      'needs: [changes, verify-full, unit-web, unit-packages, db-core, db-proposals]'
    ),
    'required verify job must gate changes, verify-full, unit-web, unit-packages, db-core, and db-proposals'
  );

  // Every actions/checkout step sets persist-credentials: false.
  const checkoutCount = [...ciYaml.matchAll(/uses:\s*actions\/checkout@/g)]
    .length;
  const persistFalseCount = [
    ...ciYaml.matchAll(/persist-credentials:\s*false/g),
  ].length;
  assert.equal(persistFalseCount, checkoutCount);

  // Every external uses: reference is pinned to a 40-char commit SHA.
  const usesRefs = [...ciYaml.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(
    (m) => m[1]
  );
  assert.ok(usesRefs.length >= 10);
  for (const ref of usesRefs) {
    if (ref.startsWith('./')) continue;
    assert.match(
      ref,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
      `unpinned GitHub Action reference in ci.yml: ${ref}`
    );
  }

  // No ${{ ... }} expression interpolated directly inside run: blocks.
  const lines = ciYaml.split('\n');
  let inRunBlock = false;
  let runIndent = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (/^(?:-\s+)?run:\s*\|/.test(trimmed)) {
      inRunBlock = true;
      runIndent = indent;
      continue;
    }
    if (/^(?:-\s+)?run:\s*\S/.test(trimmed)) {
      assert.equal(
        /\$\{\{/.test(trimmed),
        false,
        `expression interpolated directly in inline run: ${trimmed}`
      );
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      if (trimmed && indent <= runIndent) {
        inRunBlock = false;
      } else {
        assert.equal(
          /\$\{\{/.test(line),
          false,
          `expression interpolated directly in run block: ${line}`
        );
      }
    }
  }

  // Split job sections verify Docker DB replays, package tests, and web unit tests moved out of
  // serial `verify-full`, and E2E shards + caches preserve distinct job/artifact names and fetch-cache exclusions.
  const verifyGateSection = ciYaml
    .split(/\n  verify:\n/)[1]
    .split(/\n  e2e:\n/)[0];
  const verifyFullSection = ciYaml
    .split(/\n  verify-full:\n/)[1]
    .split(/\n  unit-packages:\n/)[0];
  const unitPackagesSection = ciYaml
    .split(/\n  unit-packages:\n/)[1]
    .split(/\n  unit-web:\n/)[0];
  const unitWebSection = ciYaml
    .split(/\n  unit-web:\n/)[1]
    .split(/\n  e2e-full:\n/)[0];
  const e2eFullSection = ciYaml
    .split(/\n  e2e-full:\n/)[1]
    .split(/\n  # RATE_ITEM_MODEL=/)[0];
  const dbCoreSection = ciYaml
    .split(/\n  db-core:\n/)[1]
    .split(/\n  db-proposals:\n/)[0];
  const dbProposalsSection = ciYaml.split(/\n  db-proposals:\n/)[1];

  assert.ok(verifyGateSection.includes('if: always()'));
  assert.ok(verifyGateSection.includes('DOCS_ONLY'));
  assert.ok(verifyGateSection.includes('CHANGES_RESULT'));
  assert.ok(verifyGateSection.includes('FULL_RESULT'));
  assert.ok(verifyGateSection.includes('UNIT_WEB_RESULT'));
  assert.ok(verifyGateSection.includes('UNIT_PACKAGES_RESULT'));
  assert.ok(verifyGateSection.includes('DB_CORE_RESULT'));
  assert.ok(verifyGateSection.includes('DB_PROPOSALS_RESULT'));

  assert.ok(verifyFullSection.includes('scripts/lib/rate-db.test.mjs'));
  assert.ok(verifyFullSection.includes('.turbo/cache'));
  assert.ok(verifyFullSection.includes('!apps/web/.next/cache/fetch-cache'));
  assert.equal(verifyFullSection.includes('pnpm --filter @repo/web test'), false);
  assert.equal(
    verifyFullSection.includes('pnpm --filter @repo/crawlers test'),
    false
  );
  assert.equal(
    verifyFullSection.includes('pnpm --filter @repo/extension test'),
    false
  );
  assert.equal(verifyFullSection.includes('test-migration-replay.mjs'), false);
  assert.equal(verifyFullSection.includes('pnpm check:db-types'), false);

  assert.ok(unitPackagesSection.includes('needs: [changes]'));
  assert.ok(
    unitPackagesSection.includes("if: needs.changes.outputs.docs_only != 'true'")
  );
  assert.ok(unitPackagesSection.includes('pnpm --filter @repo/crawlers test'));
  assert.ok(
    unitPackagesSection.includes('pnpm --filter @repo/crawlers test:dist')
  );
  assert.ok(unitPackagesSection.includes('pnpm --filter @repo/extension test'));

  assert.ok(unitWebSection.includes('needs: [changes]'));
  assert.ok(
    unitWebSection.includes("if: needs.changes.outputs.docs_only != 'true'")
  );
  assert.ok(unitWebSection.includes('pnpm --filter @repo/web test'));

  assert.ok(
    e2eFullSection.includes(
      'name: E2E (Playwright, shard ${{ matrix.shard }}/3)'
    )
  );
  assert.ok(e2eFullSection.includes('shard: [1, 2, 3]'));
  assert.ok(e2eFullSection.includes('.turbo/cache'));
  assert.ok(e2eFullSection.includes('!apps/web/.next/cache/fetch-cache'));
  assert.ok(
    e2eFullSection.includes(
      'name: playwright-report-shard-${{ matrix.shard }}'
    )
  );

  const turboJson = JSON.parse(
    readFileSync(path.join(repoRoot, 'turbo.json'), 'utf8')
  );
  assert.equal(turboJson.cacheMaxAge, '7d');
  assert.equal(turboJson.cacheMaxSize, '1GB');
  for (const envVar of [
    'RATE_ITEM_MODEL',
    'CSP_REPORT_SAMPLE_RATE',
    'NEXT_DEPLOYMENT_ID',
    'RATE_BUILD_COMMIT_SHA',
    'NEXT_PUBLIC_SUPABASE_URL',
  ]) {
    assert.ok(
      turboJson.globalEnv.includes(envVar),
      `turbo.json globalEnv must include ${envVar}`
    );
  }
  assert.ok(
    turboJson.globalDependencies.includes('supabase/migrations/**/*.sql'),
    'turbo.json globalDependencies must track supabase/migrations/**/*.sql'
  );

  assert.ok(dbCoreSection.includes('needs: [changes]'));
  assert.ok(
    dbCoreSection.includes("if: needs.changes.outputs.docs_only != 'true'")
  );
  assert.ok(dbCoreSection.includes('node scripts/test-migration-replay.mjs'));
  assert.ok(dbCoreSection.includes('pnpm check:db-types'));

  assert.ok(dbProposalsSection.includes('needs: [changes]'));
  assert.ok(
    dbProposalsSection.includes("if: needs.changes.outputs.docs_only != 'true'")
  );
  assert.ok(
    dbProposalsSection.includes(
      'git -c core.quotepath=false diff --no-renames --name-only HEAD^1 HEAD'
    )
  );

  const proposalScripts = readdirSync(path.join(repoRoot, 'scripts'))
    .filter((f) => /^test-.*-proposal\.mjs$/.test(f))
    .sort();
  assert.ok(proposalScripts.length >= 10);
  for (const scriptName of proposalScripts) {
    assert.equal(
      verifyFullSection.includes(scriptName),
      false,
      `${scriptName} must not run inside serial verify-full`
    );
    assert.ok(
      dbProposalsSection.includes(`scripts/${scriptName}`),
      `${scriptName} must be registered in db-proposals`
    );
  }
});
