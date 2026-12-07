import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  assertSafeIntInRange,
  buildGeneratorUrl,
  buildHeaderedSource,
  buildResourceNames,
  cleanupResources,
  compareGeneratedTypes,
  fetchTextWithTimeout,
  GENERATED_HEADER,
  isMainModule,
  normalizeLineEndings,
  parseCliArgs,
  parseDockerPortOutput,
  runGenDbTypes,
  sanitizeEnv,
  sanitizeErrorText,
  truncateSafe,
  validateGenerateOptions,
  validateLoopbackUrl,
  validateOutFile,
  validatePid,
  validatePort,
  validatePrettierConfig,
  validateSchemaName,
} from './gen-db-types.mjs';

function makeRevokedProxy(target = {}) {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('gen-db-types guards and helpers', () => {
  it('isMainModule returns false when imported or given invalid paths', () => {
    const scriptPath = path.resolve('scripts/gen-db-types.mjs');
    const scriptUrl = pathToFileURL(scriptPath).href;
    assert.equal(isMainModule(scriptPath, scriptUrl), true);
    assert.equal(isMainModule('/tmp/other.mjs', scriptUrl), false);
    assert.equal(isMainModule('', scriptUrl), false);
    assert.equal(isMainModule(undefined, scriptUrl), false);
    assert.equal(isMainModule('bad\0.mjs', scriptUrl), false);
    assert.equal(isMainModule('bad\uD800.mjs', scriptUrl), false);
  });

  it('assertSafeIntInRange, validatePid, and validatePort reject -0, NaN, Infinity, and out-of-range', () => {
    assert.equal(assertSafeIntInRange(1, 1, 10, 'n'), 1);
    assert.equal(validatePid(42), 42);
    assert.equal(validatePort(8080), 8080);
    assert.equal(validatePort(65535), 65535);

    for (const bad of [
      -0,
      0,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '8080',
      null,
    ]) {
      assert.throws(() => validatePid(bad), RangeError);
      assert.throws(() => validatePort(bad), RangeError);
    }
    assert.throws(() => validatePort(65536), RangeError);
  });

  it('truncateSafe and sanitizeErrorText preserve surrogate pairs and reject invalid maxLen', () => {
    assert.equal(truncateSafe('a\uD83D\uDE00b', 2), 'a');
    assert.equal(truncateSafe('a\uD83D\uDE00b', 3), 'a\uD83D\uDE00');
    assert.equal(sanitizeErrorText('err\u0000\uD800 ok 😀\nline2'), 'err ok 😀\nline2');
    assert.throws(() => truncateSafe('abc', -0), RangeError);
    assert.throws(() => truncateSafe('abc', Number.NaN), RangeError);
    assert.throws(() => truncateSafe('abc', Number.POSITIVE_INFINITY), RangeError);
  });

  it('parseCliArgs accepts [] and ["--check"] and rejects malformed flags, proxies, and getters', () => {
    assert.deepEqual(parseCliArgs([]), { check: false });
    assert.deepEqual(parseCliArgs(['--check']), { check: true });

    for (const bad of [
      ['--check', '--check'],
      ['--unknown'],
      ['positional'],
      [''],
      ['--check\0'],
      ['--check\uD800'],
      [123],
    ]) {
      assert.throws(() => parseCliArgs(bad), TypeError);
    }

    assert.throws(() => parseCliArgs(null), TypeError);
    assert.throws(() => parseCliArgs(makeRevokedProxy([])), TypeError);

    const arrWithGetter = [];
    Object.defineProperty(arrWithGetter, 0, {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    arrWithGetter.length = 1;
    assert.throws(() => parseCliArgs(arrWithGetter), TypeError);

    const arrWithForbidden = [];
    Object.defineProperty(arrWithForbidden, 'constructor', { value: Array });
    assert.throws(() => parseCliArgs(arrWithForbidden), TypeError);
  });

  it('validateOutFile, validateSchemaName, and sanitizeEnv reject unsafe inputs', () => {
    assert.equal(validateOutFile('/tmp/database.types.ts'), '/tmp/database.types.ts');
    for (const bad of ['', 'a\0b', 'a\nb', 'a\uD800b', 'x'.repeat(5000), null]) {
      assert.throws(() => validateOutFile(bad), TypeError);
    }

    assert.equal(validateSchemaName('rate'), 'rate');
    assert.equal(validateSchemaName('rate_v2'), 'rate_v2');
    for (const bad of ['', '1bad', 'rate;drop', 'rate\0', 'rate\uD800', null]) {
      assert.throws(() => validateSchemaName(bad), TypeError);
    }

    assert.equal(sanitizeEnv(undefined), undefined);
    const clean = sanitizeEnv({ NODE_ENV: 'test', UNSET: undefined });
    assert.equal(Object.getPrototypeOf(clean), null);
    assert.equal(clean.NODE_ENV, 'test');
    assert.equal('UNSET' in clean, false);

    assert.throws(() => sanitizeEnv(makeRevokedProxy()), TypeError);
    assert.throws(() => sanitizeEnv(JSON.parse('{"__proto__":{"a":1}}')), TypeError);
    assert.throws(() => sanitizeEnv({ prototype: 'x' }), TypeError);
    assert.throws(() => sanitizeEnv({ BAD: 'v\0' }), TypeError);
    assert.throws(() => sanitizeEnv({ BAD: 'v\uD800' }), TypeError);
  });

  it('buildResourceNames, parseDockerPortOutput, buildGeneratorUrl, and validateLoopbackUrl work safely', () => {
    assert.deepEqual(buildResourceNames(12345), {
      id: 'rate-db-types-12345',
      network: 'rate-db-types-12345',
      dbName: 'rate-db-types-12345-db',
      metaName: 'rate-db-types-12345-meta',
    });
    assert.throws(() => buildResourceNames(-0), RangeError);

    assert.equal(parseDockerPortOutput('127.0.0.1:49152\n'), 49152);
    assert.equal(parseDockerPortOutput('0.0.0.0:32768\n[::]:32768\n'), 32768);
    for (const bad of [
      '',
      '   \n',
      'no-port-here',
      '127.0.0.1:0',
      '127.0.0.1:70000',
      '127.0.0.1:abc',
      '127.0.0.1:8080\0',
      '127.0.0.1:8080\uD800',
      null,
    ]) {
      assert.throws(() => parseDockerPortOutput(bad));
    }

    const genUrl = buildGeneratorUrl(49152, 'rate');
    const parsed = new URL(genUrl);
    assert.equal(parsed.protocol, 'http:');
    assert.equal(parsed.hostname, '127.0.0.1');
    assert.equal(parsed.port, '49152');
    assert.equal(parsed.pathname, '/generators/typescript');
    assert.equal(parsed.searchParams.get('included_schemas'), 'rate');

    assert.equal(validateLoopbackUrl(genUrl), genUrl);
    assert.throws(() => validateLoopbackUrl('https://127.0.0.1:8080/x'), TypeError);
    assert.throws(() => validateLoopbackUrl('http://example.com:8080/x'), TypeError);
    assert.throws(() => validateLoopbackUrl('not-a-url'), TypeError);
    assert.throws(() => validateLoopbackUrl('http://127.0.0.1:8080/\uD800'), TypeError);
  });

  it('fetchTextWithTimeout returns text on 200, null on non-ok, and rejects invalid args', async () => {
    const url = buildGeneratorUrl(8080, 'rate');

    const okText = await fetchTextWithTimeout(url, 5_000, async (target, init) => {
      assert.equal(target, url);
      assert.ok(init.signal instanceof AbortSignal);
      return { ok: true, text: async () => 'export type Database = {};' };
    });
    assert.equal(okText, 'export type Database = {};');

    const notOk = await fetchTextWithTimeout(url, 5_000, async () => ({
      ok: false,
      text: async () => 'error',
    }));
    assert.equal(notOk, null);

    await assert.rejects(
      () => fetchTextWithTimeout(url, -0, async () => ({ ok: true })),
      RangeError
    );
    await assert.rejects(
      () => fetchTextWithTimeout(url, Number.NaN, async () => ({ ok: true })),
      RangeError
    );
    await assert.rejects(
      () => fetchTextWithTimeout(url, 1_000, 'not-a-fn'),
      TypeError
    );
  });

  it('validateGenerateOptions and validatePrettierConfig guard against pollution, proxies, and getters', () => {
    const defaults = validateGenerateOptions({});
    assert.equal(defaults.schema, 'rate');
    assert.equal(defaults.deadlineMs, 60_000);

    assert.throws(() => validateGenerateOptions(null), TypeError);
    assert.throws(() => validateGenerateOptions(makeRevokedProxy()), TypeError);
    assert.throws(
      () => validateGenerateOptions(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );
    assert.throws(
      () => validateGenerateOptions({ deadlineMs: -0 }),
      RangeError
    );
    assert.throws(
      () => validateGenerateOptions({ pollIntervalMs: Number.POSITIVE_INFINITY }),
      RangeError
    );

    const throwing = {};
    Object.defineProperty(throwing, 'schema', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.throws(() => validateGenerateOptions(throwing), TypeError);

    assert.equal(Object.getPrototypeOf(validatePrettierConfig(null)), null);
    assert.equal(validatePrettierConfig({ singleQuote: true }).singleQuote, true);
    assert.throws(() => validatePrettierConfig(makeRevokedProxy()), TypeError);
    assert.throws(
      () => validatePrettierConfig(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );
  });

  it('buildHeaderedSource, normalizeLineEndings, and compareGeneratedTypes validate content', () => {
    const src = buildHeaderedSource('export type Database = {};\n');
    assert.equal(src, `${GENERATED_HEADER}export type Database = {};\n`);
    assert.throws(() => buildHeaderedSource(''), TypeError);
    assert.throws(() => buildHeaderedSource('a\0b'), TypeError);
    assert.throws(() => buildHeaderedSource('a\uD800b'), TypeError);

    assert.equal(normalizeLineEndings('a\r\nb\r\n'), 'a\nb\n');
    assert.equal(compareGeneratedTypes('a\r\nb\r\n', 'a\nb\n'), true);
    assert.equal(compareGeneratedTypes('a\n', 'b\n'), false);
  });

  it('runGenDbTypes writes, checks, cleans up, and returns deterministic exit codes', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'rate-gen-types-test-'));
    try {
      const outFile = path.join(tmpRoot, 'database.types.ts');
      const rawTypes = 'export type Json = string | number | boolean | null;\n';

      // 1. Write mode -> exit 0 and file written
      let cleanupCount = 0;
      const logs1 = [];
      const errs1 = [];
      const code1 = await runGenDbTypes({
        argv: [],
        outFile,
        pid: 9999,
        generateFn: async () => rawTypes,
        cleanupFn: () => {
          cleanupCount += 1;
        },
        log: (m) => logs1.push(m),
        error: (m) => errs1.push(m),
      });
      assert.equal(code1, 0);
      assert.equal(cleanupCount, 1);
      assert.equal(errs1.length, 0);
      const written = readFileSync(outFile, 'utf8');
      assert.ok(written.startsWith('// Generated by `pnpm gen:db-types`'));

      // 2. Check mode when up-to-date -> exit 0
      const logs2 = [];
      const code2 = await runGenDbTypes({
        argv: ['--check'],
        outFile,
        pid: 9999,
        generateFn: async () => rawTypes,
        cleanupFn: () => {
          cleanupCount += 1;
        },
        log: (m) => logs2.push(m),
        error: () => {},
      });
      assert.equal(code2, 0);
      assert.equal(cleanupCount, 2);
      assert.equal(logs2[0], 'rate schema types match supabase/migrations');

      // 3. Check mode when drifted -> exit 1
      writeFileSync(outFile, '// stale\n');
      const errs3 = [];
      const code3 = await runGenDbTypes({
        argv: ['--check'],
        outFile,
        pid: 9999,
        generateFn: async () => rawTypes,
        cleanupFn: () => {
          cleanupCount += 1;
        },
        log: () => {},
        error: (m) => errs3.push(m),
      });
      assert.equal(code3, 1);
      assert.equal(cleanupCount, 3);
      assert.ok(errs3[0].includes('is out of date with supabase/migrations'));

      // 4. generateFn failure -> exit 1, error sanitized, cleanup still runs
      const errs4 = [];
      const code4 = await runGenDbTypes({
        argv: ['--check'],
        outFile,
        pid: 9999,
        generateFn: async () => {
          throw new Error('docker fail\u0000\uD800 boom');
        },
        cleanupFn: () => {
          cleanupCount += 1;
          throw new Error('cleanup error ignored');
        },
        log: () => {},
        error: (m) => errs4.push(m),
      });
      assert.equal(code4, 1);
      assert.equal(cleanupCount, 4);
      assert.equal(errs4[0], 'docker fail boom');

      // 5. Malformed CLI flag -> exit 1 without running generateFn
      let generateCalled = false;
      const errs5 = [];
      const code5 = await runGenDbTypes({
        argv: ['--bogus'],
        outFile,
        pid: 9999,
        generateFn: async () => {
          generateCalled = true;
          return rawTypes;
        },
        cleanupFn: () => {},
        log: () => {},
        error: (m) => errs5.push(m),
      });
      assert.equal(code5, 1);
      assert.equal(generateCalled, false);
      assert.ok(errs5[0].includes('unknown argument'));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runGenDbTypes and cleanupResources reject non-plain options, revoked proxy, and forbidden keys', async () => {
    await assert.rejects(() => runGenDbTypes(null), TypeError);
    await assert.rejects(() => runGenDbTypes(makeRevokedProxy()), TypeError);
    await assert.rejects(
      () => runGenDbTypes(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );

    assert.throws(() => cleanupResources(null), TypeError);
    assert.throws(() => cleanupResources(makeRevokedProxy()), TypeError);
    assert.throws(
      () => cleanupResources(JSON.parse('{"__proto__":{"a":1}}')),
      TypeError
    );
    const throwingCleanup = {};
    Object.defineProperty(throwingCleanup, 'metaName', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.throws(() => cleanupResources(throwingCleanup), TypeError);
    assert.throws(
      () =>
        cleanupResources({
          metaName: 'bad\0name',
          dbName: 'rate-db-types-1-db',
          network: 'rate-db-types-1',
        }),
      TypeError
    );
  });
});
