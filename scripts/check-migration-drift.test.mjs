import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  assertSafeIntInRange,
  buildLedgerFileApiPath,
  buildLedgerListApiPath,
  compareMigrations,
  hasControlOrLoneSurrogate,
  hasLoneSurrogate,
  isMainModule,
  isRateMigration,
  normalize,
  parseCliArgs,
  parseLedgerListing,
  runDriftCheck,
  sanitizeEnv,
  sanitizeErrorText,
  truncateSafe,
  validateFsPath,
  validateGitRef,
  validateMigrationFilename,
} from './check-migration-drift.mjs';

function makeRevokedProxy(target = {}) {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('check-migration-drift guards and helpers', () => {
  it('isMainModule returns false when imported or given invalid paths', () => {
    const scriptPath = path.resolve('scripts/check-migration-drift.mjs');
    const scriptUrl = pathToFileURL(scriptPath).href;
    assert.equal(isMainModule(scriptPath, scriptUrl), true);
    assert.equal(isMainModule('/tmp/other.mjs', scriptUrl), false);
    assert.equal(isMainModule('', scriptUrl), false);
    assert.equal(isMainModule(undefined, scriptUrl), false);
    assert.equal(isMainModule(123, scriptUrl), false);
    assert.equal(isMainModule('bad\0path.mjs', scriptUrl), false);
    assert.equal(isMainModule('bad\uD800path.mjs', scriptUrl), false);
    assert.equal(isMainModule(scriptPath, ''), false);
  });

  it('hasLoneSurrogate and hasControlOrLoneSurrogate detect invalid strings', () => {
    assert.equal(hasLoneSurrogate('hello 😀 world'), false);
    assert.equal(hasLoneSurrogate('\uD800'), true);
    assert.equal(hasLoneSurrogate('\uDC00'), true);
    assert.equal(hasLoneSurrogate('a\uD83Db'), true);
    assert.equal(hasControlOrLoneSurrogate('clean-value'), false);
    assert.equal(hasControlOrLoneSurrogate('bad\0null'), true);
    assert.equal(hasControlOrLoneSurrogate('bad\nnewline'), true);
    assert.equal(hasControlOrLoneSurrogate('bad\uD800surrogate'), true);
    assert.equal(hasControlOrLoneSurrogate(null), true);
  });

  it('assertSafeIntInRange rejects -0, negative, NaN, Infinity, floats, and unsafe ints', () => {
    assert.equal(assertSafeIntInRange(0, 0, 10, 'n'), 0);
    assert.equal(assertSafeIntInRange(10, 0, 10, 'n'), 10);

    for (const bad of [
      -0,
      -1,
      11,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '5',
      null,
      undefined,
    ]) {
      assert.throws(() => assertSafeIntInRange(bad, 0, 10, 'n'), RangeError);
    }
  });

  it('truncateSafe preserves surrogate pairs and validates maxLen', () => {
    const emoji = 'a\uD83D\uDE00b';
    assert.equal(truncateSafe(emoji, 0), '');
    assert.equal(truncateSafe(emoji, 1), 'a');
    // index 1 is high surrogate, so maxLen 2 must not split the pair
    assert.equal(truncateSafe(emoji, 2), 'a');
    assert.equal(truncateSafe(emoji, 3), 'a\uD83D\uDE00');
    assert.equal(truncateSafe(emoji, 10), emoji);

    assert.throws(() => truncateSafe(123, 5), TypeError);
    for (const bad of [-0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => truncateSafe('abc', bad), RangeError);
    }
  });

  it('sanitizeErrorText strips control chars and lone surrogates safely', () => {
    const dirty = 'err\u0000\u0007:\uD800 ok 😀\nline2\uDC00';
    assert.equal(sanitizeErrorText(dirty), 'err: ok 😀\nline2');
    assert.equal(sanitizeErrorText('a😀b', 2), 'a');
    assert.equal(sanitizeErrorText(null), '');
    assert.throws(() => sanitizeErrorText('abc', -0), RangeError);
    assert.throws(() => sanitizeErrorText('abc', Number.NaN), RangeError);
  });

  it('validateGitRef accepts valid refs and rejects traversal or injection', () => {
    assert.equal(validateGitRef('dev'), 'dev');
    assert.equal(validateGitRef('release/v2.0'), 'release/v2.0');
    assert.equal(validateGitRef('feat_123-abc'), 'feat_123-abc');

    for (const bad of [
      '',
      '-leading',
      '/leading',
      'trailing/',
      'trailing.',
      'a..b',
      'a//b',
      'a@{0}',
      'ref?x=1',
      'ref#frag',
      'ref with space',
      'ref\0null',
      'ref\uD800',
      null,
      123,
    ]) {
      assert.throws(() => validateGitRef(bad), TypeError);
    }
  });

  it('validateFsPath and validateMigrationFilename reject unsafe inputs', () => {
    assert.equal(validateFsPath('/tmp/dos-me'), '/tmp/dos-me');
    for (const bad of ['', 'a\0b', 'a\nb', 'a\uD800b', 'x'.repeat(5000), null]) {
      assert.throws(() => validateFsPath(bad), TypeError);
    }

    assert.equal(
      validateMigrationFilename('20261201000000_rate_init.sql'),
      '20261201000000_rate_init.sql'
    );
    for (const bad of [
      '',
      'not-sql.txt',
      '../escape.sql',
      'sub/file.sql',
      'sub\\file.sql',
      '__proto__',
      'constructor',
      'prototype',
      'bad\0.sql',
      'bad\uD800.sql',
      '.hidden.sql',
      null,
    ]) {
      assert.throws(() => validateMigrationFilename(bad), TypeError);
    }
  });

  it('sanitizeEnv rejects prototype pollution, revoked proxies, throwing getters, and bad values', () => {
    assert.equal(sanitizeEnv(undefined), undefined);
    const ok = sanitizeEnv({ PATH: '/usr/bin', EMPTY: undefined, MULTI: 'a\nb' });
    assert.equal(Object.getPrototypeOf(ok), null);
    assert.equal(ok.PATH, '/usr/bin');
    assert.equal(ok.MULTI, 'a\nb');
    assert.equal('EMPTY' in ok, false);

    assert.throws(() => sanitizeEnv(null), TypeError);
    assert.throws(() => sanitizeEnv([]), TypeError);
    assert.throws(() => sanitizeEnv(makeRevokedProxy()), TypeError);

    const polluted = JSON.parse('{"__proto__":{"a":1}}');
    assert.throws(() => sanitizeEnv(polluted), TypeError);
    assert.throws(() => sanitizeEnv({ constructor: 'x' }), TypeError);
    assert.throws(() => sanitizeEnv({ prototype: 'x' }), TypeError);

    const throwing = {};
    Object.defineProperty(throwing, 'TOKEN', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.throws(() => sanitizeEnv(throwing), TypeError);

    assert.throws(() => sanitizeEnv({ BAD: 'val\0null' }), TypeError);
    assert.throws(() => sanitizeEnv({ BAD: 'val\uD800' }), TypeError);
    assert.throws(() => sanitizeEnv({ BAD: 123 }), TypeError);
    assert.throws(() => sanitizeEnv({ 'BAD\0KEY': 'ok' }), TypeError);
  });

  it('parseCliArgs handles valid flags and rejects malformed args, proxies, and getters', () => {
    assert.deepEqual(parseCliArgs([]), { ref: 'dev', ledgerPath: null });
    assert.deepEqual(parseCliArgs(['--ref', 'main']), {
      ref: 'main',
      ledgerPath: null,
    });
    assert.deepEqual(parseCliArgs(['--ref=beta', '--ledger=/tmp/dos-me']), {
      ref: 'beta',
      ledgerPath: '/tmp/dos-me',
    });
    assert.deepEqual(parseCliArgs(['--ledger', '/tmp/dos-me']), {
      ref: 'dev',
      ledgerPath: '/tmp/dos-me',
    });

    for (const badArgv of [
      ['--unknown'],
      ['positional'],
      ['--ref'],
      ['--ref', '--ledger', '/tmp/dos-me'],
      ['--ref='],
      ['--ref', 'dev', '--ref', 'main'],
      ['--ledger'],
      ['--ledger='],
      ['--ledger', '--ref', 'dev'],
      ['--ledger', '/a', '--ledger', '/b'],
      ['--ref', 'bad..ref'],
      ['--ledger', '/tmp/bad\0path'],
      ['--ledger', '/tmp/bad\uD800path'],
      [123],
      [''],
    ]) {
      assert.throws(() => parseCliArgs(badArgv), TypeError);
    }

    assert.throws(() => parseCliArgs(null), TypeError);
    assert.throws(() => parseCliArgs('not-array'), TypeError);
    assert.throws(() => parseCliArgs(makeRevokedProxy([])), TypeError);

    const arrWithGetter = [];
    Object.defineProperty(arrWithGetter, 0, {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    arrWithGetter.length = 1;
    assert.throws(() => parseCliArgs(arrWithGetter), TypeError);

    const arrWithForbidden = [];
    Object.defineProperty(arrWithForbidden, 'prototype', { value: {} });
    assert.throws(() => parseCliArgs(arrWithForbidden), TypeError);
  });

  it('normalize, isRateMigration, and API path builders work safely', () => {
    assert.equal(normalize('SELECT 1;  \r\nSELECT 2;\t\r\n'), 'SELECT 1;\nSELECT 2;');
    assert.throws(() => normalize(null), TypeError);
    assert.throws(() => normalize('SELECT \0;'), TypeError);
    assert.throws(() => normalize('SELECT \uD800;'), TypeError);

    assert.equal(isRateMigration('20260101000000_rate_items.sql'), true);
    assert.equal(isRateMigration('20260101000000_init_rate_schema.sql'), true);
    assert.equal(isRateMigration('20260101000000_jreviews_map.sql'), true);
    assert.equal(isRateMigration('20260101000000_review_votes.sql'), true);
    assert.equal(isRateMigration('20260101000000_other_table.sql'), false);
    assert.equal(isRateMigration('20260101000000_rate_\0.sql'), false);
    assert.equal(isRateMigration(null), false);

    assert.equal(
      buildLedgerListApiPath('release/v1'),
      'repos/DOS/DOS.Me/contents/supabase/migrations?ref=release%2Fv1'
    );
    assert.equal(
      buildLedgerFileApiPath('20260101_rate_a.sql', 'dev'),
      'repos/DOS/DOS.Me/contents/supabase/migrations/20260101_rate_a.sql?ref=dev'
    );
  });

  it('parseLedgerListing handles paginated JSON and rejects malformed or polluted payloads', () => {
    const paginated =
      '[{"name":"20260101_rate_a.sql"},{"name":"README.md"}]\n[{"name":"20260102_rate_b.sql"}]';
    assert.deepEqual(parseLedgerListing(paginated), [
      '20260101_rate_a.sql',
      '20260102_rate_b.sql',
    ]);

    assert.throws(() => parseLedgerListing('not json'), Error);
    assert.throws(() => parseLedgerListing('{}'), TypeError);
    assert.throws(() => parseLedgerListing('[{"name":"../evil.sql"}]'), TypeError);
    assert.throws(
      () => parseLedgerListing('[{"__proto__":{"a":1},"name":"20260101_rate_a.sql"}]'),
      TypeError
    );
    assert.throws(() => parseLedgerListing('[{"name":"a.sql"}]\0'), TypeError);
  });

  it('compareMigrations reports matches, differs, missing, and onlyInLedger deterministically', () => {
    const localContents = new Map([
      ['20260101_rate_a.sql', 'SELECT 1;\r\n'],
      ['20260102_rate_b.sql', 'SELECT 2;'],
      ['20260103_rate_c.sql', 'SELECT 3;'],
    ]);
    const ledgerContents = new Map([
      ['20260101_rate_a.sql', 'SELECT 1;  \n'],
      ['20260102_rate_b.sql', 'SELECT 999;'],
      ['20260104_rate_d.sql', 'SELECT 4;'],
      ['20260105_other_e.sql', 'SELECT 5;'],
    ]);

    const res = compareMigrations({
      localNames: [...localContents.keys()],
      ledgerNames: [...ledgerContents.keys()],
      readLocal: (n) => localContents.get(n),
      readLedger: (n) => ledgerContents.get(n),
    });

    assert.deepEqual(res, {
      matches: ['20260101_rate_a.sql'],
      differs: ['20260102_rate_b.sql'],
      missing: ['20260103_rate_c.sql'],
      onlyInLedger: ['20260104_rate_d.sql'],
    });

    assert.throws(() => compareMigrations(null), TypeError);
    assert.throws(() => compareMigrations(makeRevokedProxy()), TypeError);
    assert.throws(
      () => compareMigrations(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );
    const throwingOpts = {};
    Object.defineProperty(throwingOpts, 'localNames', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.throws(() => compareMigrations(throwingOpts), TypeError);
  });

  it('runDriftCheck returns deterministic exit codes for local ledger, gh mock, and errors', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'rate-drift-test-'));
    try {
      const localDir = path.join(tmpRoot, 'local-migs');
      const ledgerRoot = path.join(tmpRoot, 'dos-me');
      const ledgerDir = path.join(ledgerRoot, 'supabase', 'migrations');
      mkdirSync(localDir, { recursive: true });
      mkdirSync(ledgerDir, { recursive: true });

      writeFileSync(
        path.join(localDir, '20260101_rate_a.sql'),
        'SELECT 1;\r\n'
      );
      writeFileSync(
        path.join(ledgerDir, '20260101_rate_a.sql'),
        'SELECT 1;  \n'
      );

      // 1. Clean match against local ledger -> exit 0
      const logs1 = [];
      const errs1 = [];
      const code1 = runDriftCheck({
        argv: ['--ledger', ledgerRoot],
        localDir,
        log: (m) => logs1.push(m),
        error: (m) => errs1.push(m),
      });
      assert.equal(code1, 0);
      assert.equal(errs1.length, 0);
      assert.ok(logs1.some((l) => l.includes('identical: 1')));

      // 2. Content drift -> exit 1
      writeFileSync(
        path.join(ledgerDir, '20260101_rate_a.sql'),
        'SELECT 2;\n'
      );
      const logs2 = [];
      const errs2 = [];
      const code2 = runDriftCheck({
        argv: ['--ledger', ledgerRoot],
        localDir,
        log: (m) => logs2.push(m),
        error: (m) => errs2.push(m),
      });
      assert.equal(code2, 1);
      assert.ok(logs2.some((l) => l.includes('DIFFERS:')));
      assert.ok(errs2.some((l) => l.includes('Drift found')));

      // 3. Mocked ghRunner success -> exit 0
      const code3 = runDriftCheck({
        argv: ['--ref', 'dev'],
        localDir,
        ghRunner: (args) => {
          if (args.includes('--paginate')) {
            return JSON.stringify([{ name: '20260101_rate_a.sql' }]);
          }
          return 'SELECT 1;\n';
        },
        log: () => {},
        error: () => {},
      });
      assert.equal(code3, 0);

      // 4. Mocked ghRunner failure -> exit 1 with sanitized error
      const errs4 = [];
      const code4 = runDriftCheck({
        argv: ['--ref', 'dev'],
        localDir,
        ghRunner: () => {
          throw new Error('gh failed\u0000\uD800 detail');
        },
        log: () => {},
        error: (m) => errs4.push(m),
      });
      assert.equal(code4, 1);
      assert.equal(errs4[0], 'gh failed detail');

      // 5. Malformed CLI flag -> exit 1
      const errs5 = [];
      const code5 = runDriftCheck({
        argv: ['--bad-flag'],
        localDir,
        log: () => {},
        error: (m) => errs5.push(m),
      });
      assert.equal(code5, 1);
      assert.ok(errs5[0].includes('unknown argument'));

      // 6. Missing localDir -> exit 1
      const errs6 = [];
      const code6 = runDriftCheck({
        argv: ['--ledger', ledgerRoot],
        localDir: path.join(tmpRoot, 'does-not-exist'),
        log: () => {},
        error: (m) => errs6.push(m),
      });
      assert.equal(code6, 1);
      assert.ok(errs6[0].includes('local migrations directory not found'));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runDriftCheck rejects non-plain options, revoked proxy, and forbidden keys', () => {
    assert.throws(() => runDriftCheck(null), TypeError);
    assert.throws(() => runDriftCheck(makeRevokedProxy()), TypeError);
    assert.throws(
      () => runDriftCheck(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );
  });
});
