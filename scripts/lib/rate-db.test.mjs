import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BUSINESS_CLAIMS_PREREQ_SQL,
  BUSINESS_PROFILES_MIGRATION,
  NOT_REPLAYED,
  docker,
  readMigrations,
  repoRoot,
  sanitizeErrorText,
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
});
