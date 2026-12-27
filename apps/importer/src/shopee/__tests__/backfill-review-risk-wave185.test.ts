/**
 * DOS/Rate#5862 (Wave 185): hardening tests for `backfill-review-risk.ts`:
 * - Hardened `readEnvString` and exported `createRateSupabaseClientFromEnv` with injectable
 *   `createClientFn` / `resolveTargetFn`, TOCTOU-safe single-read validation, length cap
 *   (`MAX_ENV_CREDENTIAL_LENGTH = 4096`), unsafe-key / write-only / throwing-getter /
 *   whitespace / non-ASCII / control-char / lone-surrogate guards, and secret redaction on errors
 * - Fail-closed, symlink-safe `isDirectExecution(argv?, moduleUrl?)` via `realpathSync` and
 *   module-relative `.env` resolution (`resolveDotenvPaths` / `loadDotenv`)
 * - `redactSecrets` and `formatErrorMessage` in the fatal CLI `.catch` handler (with clean
 *   `process.exitCode = 1` flush and resilience to null-prototype / hostile error objects)
 * - Tightened `parseReviewRiskBackfillArgs` (`MAX_CLI_ARGS = 256`, plain array, unsafe own key,
 *   non-enumerable, and write-only element checks)
 * - Strict fail-closed `runReviewRiskBackfill` options validation (non-plain, unsafe own keys,
 *   write-only / throwing `apply`, non-boolean `apply`) before any DB call
 * - Bounded `resolveObjectMethod` prototype walk (`MAX_PROTO_DEPTH = 32`) preventing runaway
 *   chains and cyclic Proxy prototype loops
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  MAX_CLI_ARGS,
  MAX_ENV_CREDENTIAL_LENGTH,
  MAX_PROTO_DEPTH,
  REVIEW_RISK_OWNER_MESSAGE,
  createRateSupabaseClientFromEnv,
  formatErrorMessage,
  isDirectExecution,
  loadAndScore,
  loadDotenv,
  parseReviewRiskBackfillArgs,
  redactSecrets,
  resolveDotenvPaths,
  runReviewRiskBackfill,
  type CreateRateSupabaseClientOptions,
} from '../jobs/backfill-review-risk.js';
import type { RateSupabaseClient } from '../types.js';

const execFileAsync = promisify(execFile);

class SubArray<T> extends Array<T> {}
class CustomOptions {
  apply = false;
}

const makeSyntheticToken = (...parts: string[]): string => parts.join('');
const FAKE_GLOBAL_SECRET = makeSyntheticToken('sb_', 'secret_', 'global_', '5862');
const FAKE_INJECTED_SECRET = makeSyntheticToken('sb_', 'secret_', 'injected_', '5862');
const FAKE_FALLBACK_KEY = makeSyntheticToken('sb_', 'secret_', 'fallback_', '5862');
const FAKE_FIRST_SECRET = makeSyntheticToken('sb_', 'secret_', 'first_', '5862');
const FAKE_SECOND_SECRET = makeSyntheticToken('sb_', 'secret_', 'second_', '5862');
const FAKE_PRIVATE_SECRET = makeSyntheticToken('sb_', 'secret_', 'private_', '5862');
const FAKE_INHERITED_SECRET = makeSyntheticToken('sb_', 'secret_', 'inherited_', '5862');
const FAKE_SUPA_REDACT = makeSyntheticToken('sb_', 'secret_', 'redact_', '5862');
const FAKE_JWT = [
  makeSyntheticToken('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
  makeSyntheticToken('eyJ', 'yb2xlIjoic2VydmljZV9yb2xlIn0'),
  'fixturesig5862',
].join('.');

function throwingGetterObj(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  return Object.defineProperty({ ...base }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`LEAKED_GETTER_${key}`);
    },
  });
}

function writeOnlyObj(key: string, base: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.defineProperty({ ...base }, key, {
    enumerable: true,
    configurable: true,
    set() {
      // write-only
    },
  });
}

function ownProtoObj(base: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.defineProperty({ ...base }, '__proto__', {
    enumerable: true,
    configurable: true,
    value: { polluted: true },
  });
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeFakeSupabaseFactory(opts: { omitSchema?: boolean; omitFrom?: boolean } = {}) {
  const calls: Array<{ url: string; key: string }> = [];
  const fakeScoped = opts.omitFrom ? {} : { from: () => ({}) };
  const fakeRaw = opts.omitSchema ? {} : { schema: () => fakeScoped };
  const createClientFn = ((url: string, key: string) => {
    calls.push({ url, key });
    return fakeRaw;
  }) as unknown as NonNullable<CreateRateSupabaseClientOptions['createClientFn']>;
  return { createClientFn, fakeScoped, calls };
}

function makeEmptyBackfillClient() {
  let fromCalls = 0;
  const client = {
    from: () => {
      fromCalls += 1;
      const builder = {
        select: () => builder,
        gt: () => builder,
        order: () => builder,
        limit: async () => ({ data: [], error: null }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  return { client, getFromCalls: () => fromCalls };
}

describe('backfill-review-risk Wave 185 hardening (DOS/Rate#5862)', () => {
  describe('createRateSupabaseClientFromEnv and env validation', () => {
    it('exports expected hardening constants', () => {
      assert.equal(MAX_CLI_ARGS, 256);
      assert.equal(MAX_ENV_CREDENTIAL_LENGTH, 4096);
      assert.equal(MAX_PROTO_DEPTH, 32);
    });

    it('uses injected env and options without coupling to global process.env', async () => {
      const prevUrl = process.env.SUPABASE_URL;
      const prevSecret = process.env.SUPABASE_SECRET_KEY;
      process.env.SUPABASE_URL = 'https://global-prod.supabase.co';
      process.env.SUPABASE_SECRET_KEY = FAKE_GLOBAL_SECRET;
      try {
        const { createClientFn, fakeScoped, calls } = makeFakeSupabaseFactory();
        const resolveCalls: string[] = [];
        const resolveTargetFn: NonNullable<
          CreateRateSupabaseClientOptions['resolveTargetFn']
        > = rawUrl => {
          const url = String(rawUrl ?? '');
          resolveCalls.push(url);
          return { url, host: 'injected-beta.supabase.co' };
        };

        const res = await createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://injected-beta.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
          },
          { createClientFn, resolveTargetFn }
        );
        assert.strictEqual(res.supabase, fakeScoped as unknown as RateSupabaseClient);
        assert.equal(res.host, 'injected-beta.supabase.co');
        assert.deepEqual(resolveCalls, ['https://injected-beta.supabase.co']);
        assert.deepEqual(calls, [
          { url: 'https://injected-beta.supabase.co', key: FAKE_INJECTED_SECRET },
        ]);

        // Fallback env vars and null-prototype env work cleanly.
        const nullProtoEnv = Object.assign(Object.create(null) as Record<string, string>, {
          NEXT_PUBLIC_SUPABASE_URL: 'https://fallback-beta.supabase.co',
          SUPABASE_KEY: FAKE_FALLBACK_KEY,
        });
        const fallbackRes = await createRateSupabaseClientFromEnv(nullProtoEnv, {
          createClientFn,
          resolveTargetFn: rawUrl => ({
            url: String(rawUrl ?? ''),
            host: 'fallback-beta.supabase.co',
          }),
        });
        assert.equal(fallbackRes.host, 'fallback-beta.supabase.co');
        assert.equal(calls.at(-1)?.key, FAKE_FALLBACK_KEY);

        // Missing URL in injected env fails even when global process.env has SUPABASE_URL.
        await assert.rejects(
          createRateSupabaseClientFromEnv(
            { SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET },
            { createClientFn }
          ),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment/
        );
      } finally {
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevSecret === undefined) delete process.env.SUPABASE_SECRET_KEY;
        else process.env.SUPABASE_SECRET_KEY = prevSecret;
      }
    });

    it('reads env credentials once (TOCTOU-safe) and redacts secrets when factories throw', async () => {
      let urlReads = 0;
      let keyReads = 0;
      const toctouEnv = {} as Record<string, unknown>;
      Object.defineProperty(toctouEnv, 'SUPABASE_URL', {
        enumerable: true,
        configurable: true,
        get() {
          urlReads += 1;
          return urlReads === 1 ? 'https://first.supabase.co' : 'https://second.supabase.co';
        },
      });
      Object.defineProperty(toctouEnv, 'SUPABASE_SECRET_KEY', {
        enumerable: true,
        configurable: true,
        get() {
          keyReads += 1;
          return keyReads === 1 ? FAKE_FIRST_SECRET : FAKE_SECOND_SECRET;
        },
      });

      const { createClientFn, calls } = makeFakeSupabaseFactory();
      await createRateSupabaseClientFromEnv(toctouEnv as NodeJS.ProcessEnv, {
        createClientFn,
        resolveTargetFn: rawUrl => ({ url: String(rawUrl ?? ''), host: 'first.supabase.co' }),
      });
      assert.equal(urlReads, 1);
      assert.equal(keyReads, 1);
      assert.deepEqual(calls, [{ url: 'https://first.supabase.co', key: FAKE_FIRST_SECRET }]);

      // Secret is redacted when resolveTargetFn throws.
      await assert.rejects(
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://bad-host.example',
            SUPABASE_SECRET_KEY: FAKE_PRIVATE_SECRET,
          },
          {
            resolveTargetFn: () => {
              throw new Error(`target failed for ${FAKE_PRIVATE_SECRET}`);
            },
          }
        ),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /\[REDACTED\]/);
          assert.equal(err.message.includes(FAKE_PRIVATE_SECRET), false);
          return true;
        }
      );

      // Secret is redacted when createClientFn throws.
      await assert.rejects(
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://ok.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_PRIVATE_SECRET,
          },
          {
            resolveTargetFn: rawUrl => ({ url: String(rawUrl ?? ''), host: 'ok.supabase.co' }),
            createClientFn: (() => {
              throw new Error(`init boom ${FAKE_PRIVATE_SECRET}`);
            }) as unknown as NonNullable<CreateRateSupabaseClientOptions['createClientFn']>,
          }
        ),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Failed to initialize Supabase client:/);
          assert.match(err.message, /\[REDACTED\]/);
          assert.equal(err.message.includes(FAKE_PRIVATE_SECRET), false);
          return true;
        }
      );
    });

    it('rejects non-plain, inherited, unsafe-key, and revoked env objects', async () => {
      const inheritedEnv = Object.create({
        SUPABASE_URL: 'https://inherited.supabase.co',
        SUPABASE_SECRET_KEY: FAKE_INHERITED_SECRET,
      }) as NodeJS.ProcessEnv;

      for (const badEnv of [
        null,
        [],
        'env',
        42,
        new Map(),
        inheritedEnv,
        ownProtoObj({ SUPABASE_URL: 'https://ok.supabase.co' }),
        Object.defineProperty({}, 'constructor', { value: {}, enumerable: true }),
        Object.defineProperty({}, 'prototype', { value: {}, enumerable: true }),
        revokedProxy(),
      ]) {
        await assert.rejects(
          createRateSupabaseClientFromEnv(badEnv as NodeJS.ProcessEnv),
          /Environment (must be a plain object|contains an unsafe property key)/
        );
      }
    });

    it('rejects throwing getters, write-only accessors, non-strings, length overflows, whitespace, non-ASCII, control chars, and lone surrogates on env vars', async () => {
      const validBase: Record<string, string> = {
        SUPABASE_URL: 'https://ok.supabase.co',
        SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
      };
      const keys = [
        'SUPABASE_URL',
        'NEXT_PUBLIC_SUPABASE_URL',
        'SUPABASE_SECRET_KEY',
        'SUPABASE_KEY',
      ] as const;

      for (const key of keys) {
        const base: Record<string, unknown> = { ...validBase };
        if (key === 'NEXT_PUBLIC_SUPABASE_URL') delete base.SUPABASE_URL;
        if (key === 'SUPABASE_KEY') delete base.SUPABASE_SECRET_KEY;

        await assert.rejects(
          createRateSupabaseClientFromEnv(throwingGetterObj(key, base) as NodeJS.ProcessEnv),
          err => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /could not be read/);
            assert.doesNotMatch(err.message, /LEAKED_GETTER_/);
            return true;
          },
          `${key} throwing getter`
        );

        await assert.rejects(
          createRateSupabaseClientFromEnv(writeOnlyObj(key, base) as NodeJS.ProcessEnv),
          /write-only accessor/,
          `${key} write-only`
        );

        for (const nonStr of [null, 123, true, {}, []]) {
          await assert.rejects(
            createRateSupabaseClientFromEnv({
              ...base,
              [key]: nonStr,
            } as unknown as NodeJS.ProcessEnv),
            /is invalid/,
            `${key} non-string ${typeof nonStr}`
          );
        }

        for (const badStr of [
          'val\r\ninjected',
          'val\nline',
          'val\tTab',
          'val\u0000nul',
          'val\uD800bad',
          'val\uDC00bad',
          'a'.repeat(MAX_ENV_CREDENTIAL_LENGTH + 1),
        ]) {
          await assert.rejects(
            createRateSupabaseClientFromEnv({ ...base, [key]: badStr } as NodeJS.ProcessEnv),
            /is invalid/,
            `${key} bad string ${JSON.stringify(badStr)}`
          );
        }

        await assert.rejects(
          createRateSupabaseClientFromEnv({
            ...base,
            [key]: 'part1 part2',
          } as NodeJS.ProcessEnv),
          /must not contain whitespace/,
          `${key} internal whitespace`
        );
      }

      // Non-ASCII characters (including non-ASCII whitespace) are rejected on key env vars.
      for (const key of ['SUPABASE_SECRET_KEY', 'SUPABASE_KEY'] as const) {
        const base: Record<string, unknown> = { SUPABASE_URL: 'https://ok.supabase.co' };
        for (const badKeyVal of ['sb_secret_caf\u00e9', '\u00a0sb_secret_nbsp']) {
          await assert.rejects(
            createRateSupabaseClientFromEnv({ ...base, [key]: badKeyVal } as NodeJS.ProcessEnv),
            /printable ASCII credential/,
            `${key} non-ASCII ${JSON.stringify(badKeyVal)}`
          );
        }
      }
    });

    it('rejects hostile options, malformed resolveTargetFn output, and clients missing schema/from', async () => {
      const validEnv = {
        SUPABASE_URL: 'https://ok.supabase.co',
        SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
      };

      for (const badOpts of [
        null,
        [],
        new CustomOptions(),
        revokedProxy(),
        ownProtoObj(),
        Object.defineProperty({}, 'constructor', { value: {}, enumerable: true }),
      ]) {
        await assert.rejects(
          createRateSupabaseClientFromEnv(validEnv, badOpts as CreateRateSupabaseClientOptions),
          /options (must be a plain object|contains an unsafe property key)/
        );
      }

      await assert.rejects(
        createRateSupabaseClientFromEnv(
          validEnv,
          throwingGetterObj('createClientFn') as CreateRateSupabaseClientOptions
        ),
        /options\.createClientFn could not be read/
      );
      await assert.rejects(
        createRateSupabaseClientFromEnv(
          validEnv,
          writeOnlyObj('resolveTargetFn') as CreateRateSupabaseClientOptions
        ),
        /options\.resolveTargetFn could not be read/
      );
      await assert.rejects(
        createRateSupabaseClientFromEnv(validEnv, {
          createClientFn:
            'not-a-fn' as unknown as CreateRateSupabaseClientOptions['createClientFn'],
        }),
        /options\.createClientFn must be a function/
      );

      for (const badTarget of [
        null,
        {},
        { url: 'https://ok.supabase.co', host: '' },
        { url: 'https://ok.supabase.co\uD800', host: 'ok.supabase.co' },
        { url: 'https://ok.supabase.co', host: 'ok\n.supabase.co' },
      ]) {
        await assert.rejects(
          createRateSupabaseClientFromEnv(validEnv, {
            resolveTargetFn: (() => badTarget) as unknown as NonNullable<
              CreateRateSupabaseClientOptions['resolveTargetFn']
            >,
          }),
          /Missing or malformed SUPABASE_URL/
        );
      }

      await assert.rejects(
        createRateSupabaseClientFromEnv(validEnv, {
          resolveTargetFn: rawUrl => ({ url: String(rawUrl ?? ''), host: 'ok.supabase.co' }),
          createClientFn: makeFakeSupabaseFactory({ omitSchema: true }).createClientFn,
        }),
        /method "schema" is not available/
      );

      await assert.rejects(
        createRateSupabaseClientFromEnv(validEnv, {
          resolveTargetFn: rawUrl => ({ url: String(rawUrl ?? ''), host: 'ok.supabase.co' }),
          createClientFn: makeFakeSupabaseFactory({ omitFrom: true }).createClientFn,
        }),
        /method "from" is not available/
      );
    });
  });

  describe('isDirectExecution, resolveDotenvPaths, and loadDotenv', () => {
    it('matches real paths and symlinks via realpathSync and fails closed on hostile inputs', async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'backfill-risk-entry-'));
      try {
        const realScript = path.join(tmpDir, 'backfill-review-risk.ts');
        const otherScript = path.join(tmpDir, 'other.ts');
        const linkScript = path.join(tmpDir, 'link-backfill.ts');
        await writeFile(realScript, 'export {};\n', 'utf8');
        await writeFile(otherScript, 'export {};\n', 'utf8');
        await symlink(realScript, linkScript);

        const moduleUrl = pathToFileURL(realScript).href;
        assert.equal(isDirectExecution(['node', realScript], moduleUrl), true);
        assert.equal(isDirectExecution(['node', linkScript], moduleUrl), true);
        assert.equal(isDirectExecution(['node', otherScript], moduleUrl), false);
        assert.equal(
          isDirectExecution(['node', path.join(tmpDir, 'missing.ts')], moduleUrl),
          false
        );

        // Explicit undefined argv must not fall back to process.argv.
        assert.equal(isDirectExecution(undefined, moduleUrl), false);
        assert.equal(isDirectExecution(null, moduleUrl), false);
        assert.equal(isDirectExecution(['node'], moduleUrl), false);
        assert.equal(isDirectExecution(new SubArray('node', realScript), moduleUrl), false);
        assert.equal(isDirectExecution(revokedProxy(), moduleUrl), false);

        const nonEnumArgv = ['node', realScript];
        Object.defineProperty(nonEnumArgv, 1, {
          value: realScript,
          enumerable: false,
          configurable: true,
        });
        assert.equal(isDirectExecution(nonEnumArgv, moduleUrl), false);

        const writeOnlyArgv = ['node', realScript];
        Object.defineProperty(writeOnlyArgv, 1, {
          enumerable: true,
          configurable: true,
          set() {
            // write-only
          },
        });
        assert.equal(isDirectExecution(writeOnlyArgv, moduleUrl), false);

        const throwingArgv = ['node', realScript];
        Object.defineProperty(throwingArgv, 1, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('argv1 boom');
          },
        });
        assert.equal(isDirectExecution(throwingArgv, moduleUrl), false);

        // Control chars, lone surrogates, oversized paths, and bad moduleUrl fail closed.
        assert.equal(isDirectExecution(['node', `${realScript}\u0000`], moduleUrl), false);
        assert.equal(isDirectExecution(['node', `${realScript}\uD800`], moduleUrl), false);
        assert.equal(isDirectExecution(['node', 'a'.repeat(1025)], moduleUrl), false);
        assert.equal(isDirectExecution(['node', realScript], 'https://example.com/a.ts'), false);
        assert.equal(isDirectExecution(['node', realScript], `${moduleUrl}\u0000`), false);
        assert.equal(isDirectExecution(['node', realScript], `${moduleUrl}\uD800`), false);
        assert.equal(isDirectExecution(['node', realScript], `file:///${'a'.repeat(4097)}`), false);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('resolves .env paths relative to moduleUrl instead of CWD-relative ../../.env', () => {
      const virtualModuleUrl = pathToFileURL(
        '/tmp/workspace/apps/importer/src/shopee/jobs/backfill-review-risk.ts'
      ).href;
      const paths = resolveDotenvPaths(virtualModuleUrl);
      assert.deepEqual(paths, [
        path.resolve('/tmp/workspace/apps/importer/.env'),
        path.resolve('/tmp/workspace/.env'),
      ]);

      // Invalid moduleUrl (including percent-encoded control chars) fails closed with no paths.
      assert.deepEqual(resolveDotenvPaths('https://example.com/job.ts'), []);
      assert.deepEqual(resolveDotenvPaths('file:///tmp/job\u0000.ts'), []);
      assert.deepEqual(resolveDotenvPaths('file:///tmp/job%00.ts'), []);
      assert.deepEqual(resolveDotenvPaths('file:///tmp/job%0a.ts'), []);
      assert.deepEqual(resolveDotenvPaths('file:///tmp/job\uD800.ts'), []);
      assert.deepEqual(resolveDotenvPaths(null), []);

      // loadDotenv passes resolved absolute paths with quiet: true and ignores config errors.
      const seen: Array<{ path?: string; quiet?: boolean } | undefined> = [];
      loadDotenv(opts => {
        seen.push(opts);
        if (seen.length === 1) throw new Error('first dotenv failed');
      }, virtualModuleUrl);
      assert.deepEqual(seen, [
        { path: path.resolve('/tmp/workspace/apps/importer/.env'), quiet: true },
        { path: path.resolve('/tmp/workspace/.env'), quiet: true },
      ]);
      for (const opt of seen) {
        assert.notEqual(opt?.path, '../../.env');
      }

      // Non-function configFn is safely ignored.
      assert.doesNotThrow(() =>
        loadDotenv(null as unknown as typeof loadDotenv extends (fn?: infer F) => void ? F : never)
      );
    });
  });

  describe('redactSecrets and formatErrorMessage', () => {
    it('redacts Supabase keys, JWTs, URL credentials, query tokens, and auth headers', () => {
      const raw = [
        `URL https://admin:superpass@db.example.co/rest?apikey=abc123456&token=tok987654`,
        `Authorization: Bearer ${FAKE_JWT}`,
        `SUPABASE_SECRET_KEY=${FAKE_SUPA_REDACT}`,
        `custom secret ${FAKE_PRIVATE_SECRET}`,
      ].join(' | ');

      const formatted = formatErrorMessage(new Error(raw), {
        SUPABASE_SECRET_KEY: FAKE_SUPA_REDACT,
        SUPABASE_KEY: FAKE_PRIVATE_SECRET,
      });
      assert.equal(formatted.includes('superpass'), false);
      assert.equal(formatted.includes('abc123456'), false);
      assert.equal(formatted.includes('tok987654'), false);
      assert.equal(formatted.includes(FAKE_JWT), false);
      assert.equal(formatted.includes(FAKE_SUPA_REDACT), false);
      assert.equal(formatted.includes(FAKE_PRIVATE_SECRET), false);
      assert.match(formatted, /\[REDACTED\]/);
    });

    it('never crashes on null-prototype, write-only, throwing, Symbol, or revoked Proxy error objects', () => {
      const nullProtoEmpty = Object.create(null);
      assert.equal(redactSecrets(nullProtoEmpty), 'unknown error');

      const nullProtoWithMsg = Object.assign(Object.create(null), {
        message: `failed with ${FAKE_SUPA_REDACT}\uD800`,
      });
      const redactedNullProto = redactSecrets(nullProtoWithMsg, [FAKE_SUPA_REDACT]);
      assert.equal(redactedNullProto.includes(FAKE_SUPA_REDACT), false);
      assert.equal(redactedNullProto.includes('\uD800'), false);
      assert.match(redactedNullProto, /\[REDACTED\]/);

      const writeOnlyErr = new Error('initial');
      Object.defineProperty(writeOnlyErr, 'message', {
        configurable: true,
        enumerable: false,
        set() {
          // write-only
        },
      });
      assert.equal(redactSecrets(writeOnlyErr), 'unknown error');

      const throwingErr = new Error('initial');
      Object.defineProperty(throwingErr, 'message', {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error('message getter exploded');
        },
      });
      assert.equal(redactSecrets(throwingErr), 'unknown error');

      const throwingToString = {
        toString() {
          throw new Error('toString exploded');
        },
      };
      assert.equal(redactSecrets(throwingToString), 'unknown error');
      assert.equal(redactSecrets(revokedProxy()), 'unknown error');
      assert.equal(redactSecrets(Symbol('fatal-sym')), 'Symbol(fatal-sym)');
      assert.equal(formatErrorMessage(null, revokedProxy()), 'null');

      // Survives throwing Array.prototype[0] setter pollution while redacting env secrets.
      const prevArr0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);
      Object.defineProperty(Array.prototype, 0, {
        configurable: true,
        set() {
          throw new Error('Array.prototype[0] setter exploded');
        },
      });
      try {
        const safeOut = formatErrorMessage(new Error(`leak ${FAKE_SUPA_REDACT}`), {
          SUPABASE_SECRET_KEY: FAKE_SUPA_REDACT,
        });
        assert.equal(safeOut.includes(FAKE_SUPA_REDACT), false);
        assert.match(safeOut, /\[REDACTED\]/);
      } finally {
        if (prevArr0) {
          Object.defineProperty(Array.prototype, 0, prevArr0);
        } else {
          Reflect.deleteProperty(Array.prototype, 0);
        }
      }
    });
  });

  describe('parseReviewRiskBackfillArgs Wave 185 bounds and element checks', () => {
    it('enforces MAX_CLI_ARGS = 256, plain array, unsafe own keys, non-enumerable, and write-only elements', () => {
      const overCap = Array.from({ length: MAX_CLI_ARGS + 1 }, () => '--unknown');
      assert.throws(() => parseReviewRiskBackfillArgs(overCap), /bounds/);

      assert.throws(
        () => parseReviewRiskBackfillArgs(new SubArray('--apply') as unknown as string[]),
        /CLI arguments must be an array/
      );

      const protoArgv = ['--apply'];
      Object.defineProperty(protoArgv, '__proto__', { value: {}, enumerable: true });
      assert.throws(() => parseReviewRiskBackfillArgs(protoArgv), /CLI arguments must be an array/);

      const ctorArgv = ['--apply'];
      Object.defineProperty(ctorArgv, 'constructor', { value: {}, enumerable: true });
      assert.throws(() => parseReviewRiskBackfillArgs(ctorArgv), /unsafe property key/);

      const nonEnumArgv = ['--apply'];
      Object.defineProperty(nonEnumArgv, 0, {
        value: '--apply',
        enumerable: false,
        configurable: true,
      });
      assert.throws(() => parseReviewRiskBackfillArgs(nonEnumArgv), /non-enumerable/);

      const writeOnlyArgv = ['--apply'];
      Object.defineProperty(writeOnlyArgv, 0, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      assert.throws(() => parseReviewRiskBackfillArgs(writeOnlyArgv), /write-only accessor/);
    });
  });

  describe('runReviewRiskBackfill strict options validation', () => {
    it('fails closed on non-plain options, unsafe keys, write-only apply, and non-boolean apply before any DB call', async () => {
      const { client, getFromCalls } = makeEmptyBackfillClient();

      for (const badOpts of [
        null,
        [],
        new Date(),
        new CustomOptions(),
        Object.create({ apply: false }),
        Object.create({ apply: true }),
        revokedProxy(),
        ownProtoObj({ apply: false }),
      ]) {
        await assert.rejects(
          () => runReviewRiskBackfill(client, badOpts as { apply?: boolean }),
          /options must be a plain object/
        );
      }

      for (const unsafeKey of ['constructor', 'prototype'] as const) {
        const unsafeOpts = Object.defineProperty({}, unsafeKey, {
          value: {},
          enumerable: true,
          configurable: true,
        });
        await assert.rejects(
          () => runReviewRiskBackfill(client, unsafeOpts as { apply?: boolean }),
          /unsafe property key/
        );
      }

      await assert.rejects(
        () => runReviewRiskBackfill(client, writeOnlyObj('apply') as { apply?: boolean }),
        /write-only accessor/
      );

      for (const nonBool of ['true', 'false', 1, 0, null, {}, []]) {
        await assert.rejects(
          () => runReviewRiskBackfill(client, { apply: nonBool as unknown as boolean }),
          /options\.apply must be a boolean/
        );
      }

      await assert.rejects(
        () => runReviewRiskBackfill(client, { apply: true }),
        err => err instanceof Error && err.message === REVIEW_RISK_OWNER_MESSAGE
      );

      assert.equal(getFromCalls(), 0, 'invalid options must fail before querying Supabase');

      // Valid undefined, {}, and { apply: false } succeed.
      const resDefault = await runReviewRiskBackfill(client);
      assert.deepEqual(resDefault, { apply: false, scored: 0, changed: 0, written: 0 });
      const resFalse = await runReviewRiskBackfill(client, { apply: false });
      assert.deepEqual(resFalse, { apply: false, scored: 0, changed: 0, written: 0 });
    });
  });

  describe('resolveObjectMethod MAX_PROTO_DEPTH = 32 bound and write-only PostgREST fields', () => {
    it('allows prototype chain depth 32, rejects depth 33, and terminates on cyclic Proxy prototype', async () => {
      const buildChain = (depth: number): RateSupabaseClient => {
        let proto: object = {
          from: () => {
            const builder = {
              select: () => builder,
              gt: () => builder,
              order: () => builder,
              limit: async () => ({ data: [], error: null }),
            };
            return builder;
          },
        };
        for (let i = 0; i < depth; i += 1) {
          proto = Object.create(proto) as object;
        }
        return proto as unknown as RateSupabaseClient;
      };

      // Depth 32 succeeds.
      const atLimit = await loadAndScore(buildChain(MAX_PROTO_DEPTH));
      assert.deepEqual(atLimit, []);

      // Depth 33 exceeds MAX_PROTO_DEPTH and fails closed.
      await assert.rejects(
        () => loadAndScore(buildChain(MAX_PROTO_DEPTH + 1)),
        /method "from" is not available/
      );

      // Cyclic Proxy prototype chain terminates immediately and fails closed.
      const cyclicProxy: object = new Proxy(
        {},
        {
          getPrototypeOf() {
            return cyclicProxy;
          },
        }
      );
      await assert.rejects(
        () => loadAndScore(cyclicProxy as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
    });

    it('fails closed on write-only error, status, or data accessors in PostgREST response envelopes', async () => {
      for (const [field, pattern] of [
        ['error', /error is a write-only accessor/],
        ['status', /status is a write-only accessor/],
        ['data', /data is a write-only accessor/],
      ] as const) {
        const db = {
          from: () => {
            const builder = {
              select: () => builder,
              gt: () => builder,
              order: () => builder,
              limit: async () => writeOnlyObj(field, { data: [], error: null, status: 200 }),
            };
            return builder;
          },
        } as unknown as RateSupabaseClient;

        await assert.rejects(() => loadAndScore(db), pattern);
      }
    });
  });

  describe('fatal CLI error redaction subprocess smoke', () => {
    it('exits with code 1 and redacts credentials on stderr when direct CLI execution fails', async () => {
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const importerRoot = path.resolve(testDir, '..', '..', '..');
      const scriptPath = path.resolve(testDir, '..', 'jobs', 'backfill-review-risk.ts');
      const req = createRequire(path.join(importerRoot, 'package.json'));
      const tsxCli = req.resolve('tsx/cli');

      const leakedSecret = makeSyntheticToken('sb_', 'secret_', 'cli_', 'leak5862');
      let stderr = '';
      let exitCode: number | string | undefined;
      try {
        await execFileAsync(process.execPath, [tsxCli, scriptPath], {
          cwd: importerRoot,
          env: {
            ...process.env,
            SUPABASE_URL: 'https://user:cliPass5862@127.0.0.1:1/bad',
            SUPABASE_SECRET_KEY: leakedSecret,
            NEXT_PUBLIC_SUPABASE_URL: '',
            SUPABASE_KEY: '',
          },
        });
        assert.fail('expected CLI process to exit non-zero');
      } catch (err) {
        const execErr = err as { code?: number | string; stderr?: string };
        exitCode = execErr.code;
        stderr = String(execErr.stderr ?? '');
      }

      assert.equal(exitCode, 1);
      assert.equal(stderr.includes('cliPass5862'), false, 'URL password must not leak to stderr');
      assert.equal(stderr.includes(leakedSecret), false, 'secret key must not leak to stderr');
      assert.match(stderr, /backfill\.fatal|Review risk report/);
    });
  });
});
