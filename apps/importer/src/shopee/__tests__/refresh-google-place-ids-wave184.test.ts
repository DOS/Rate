/**
 * DOS/Rate#5849 (Wave 184): hardening tests for `refresh-google-place-ids.ts`:
 * - Injectable `env` support on `refreshGooglePlaceIds(args, env, options?)` forwarding validated
 *   credentials to `createRateSupabaseClientFromEnv(env)` instead of coupling to global `process.env`
 * - Strict env credential validation (`GOOGLE_PLACES_SERVER_KEY`, `SUPABASE_URL`,
 *   `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_KEY`): own-property,
 *   throwing-getter, write-only-accessor, non-string, control-char (`\r\n`, `\p{Cc}`),
 *   raw UTF-16 lone-surrogate, non-ASCII, whitespace, and length validation
 * - `parseRefreshArgs(argv)` and programmatic `planRefresh`/`runRefresh`/`refreshGooglePlaceIds`
 *   args hardening: plain/dense `argv` with `MAX_CLI_ARGS` cap, 64 KiB `--only` CLI arg budget for
 *   up to `MAX_ONLY_KEYS = 500` real keys, lone UTF-16 surrogate rejection, strict digit-only
 *   `whole()` tokens (no surrounding whitespace), bounded `--only` key count/length/format/prototype
 *   keys, and plain `args`/safe-integer validation before env/DB/network calls
 * - `createGoogleIdCheck`: validates `key` before setting `X-Goog-Api-Key` and validates
 *   `googlePlaceId` (`PLACE_ID_RE`, length, lone-surrogate guard) before interpolating into
 *   `DETAILS_URL` or calling `fetch`, plus `swapPlaceId` input guards
 * - Fail-closed, symlink-safe `isDirectExecution(argv?, moduleUrl?)` using `realpathSync`
 * - Secret redaction (`GOOGLE_PLACES_SERVER_KEY`, `SUPABASE_SECRET_KEY`, JWTs, URL credentials)
 *   in fatal CLI error formatting and `loadDotenv` error isolation
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MAX_CLI_ARGS,
  MAX_ONLY_KEYS,
  ONLY_MODEL_KEY_PATTERN,
  PartialRefreshApplyError,
  createGoogleIdCheck,
  createSupabaseRefreshStore,
  extractPartialApplyAudit,
  formatErrorMessage,
  isDirectExecution,
  loadDotenv,
  parseRefreshArgs,
  planRefresh,
  redactSecrets,
  refreshGooglePlaceIds,
  runRefresh,
  writeAuditLinesToStderr,
  type CheckFn,
  type PlaceIdRefreshStore,
  type RefreshArgs,
  type StoredPlace,
} from '../jobs/refresh-google-place-ids.js';
import type { SearchFn } from '../jobs/resolve-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

class SubArray<T> extends Array<T> {}
class CustomArgs {
  apply = false;
  maxCalls = 10;
}

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';

const makeSyntheticToken = (...parts: string[]): string => parts.join('');
const FAKE_GLOBAL_SECRET = makeSyntheticToken('sb_', 'secret_', 'global_', '1841');
const FAKE_INJECTED_SECRET = makeSyntheticToken('sb_', 'secret_', 'injected_', '1842');
const FAKE_FIRST_SECRET = makeSyntheticToken('sb_', 'secret_', 'first_', '1843');
const FAKE_SECOND_SECRET = makeSyntheticToken('sb_', 'secret_', 'second_', '1844');
const FAKE_PRIVATE_SECRET = makeSyntheticToken('sb_', 'secret_', 'private_', '1845');
const FAKE_INHERITED_SECRET = makeSyntheticToken('sb_', 'secret_', 'inherited_', '1846');
const FAKE_GOOGLE_KEY = makeSyntheticToken('AIza', 'SyFixture', 'RefreshKey', '1847');
const FAKE_GOOGLE_INHERITED = makeSyntheticToken('AIza', 'SyFixture', 'Inherited', '1848');
const FAKE_GOOGLE_REDACT = makeSyntheticToken('AIza', 'SyFixture', 'PlacesKey', '1849');
const FAKE_SUPA_REDACT = makeSyntheticToken('sb_', 'secret_', 'fixture_', '1850');
const FAKE_JWT = [
  makeSyntheticToken('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
  makeSyntheticToken('eyJ', 'yb2xlIjoic2VydmljZV9yb2xlIn0'),
  'fixturesig1841',
].join('.');

const VALID_REFRESH_ENV: NodeJS.ProcessEnv = {
  GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_KEY,
  SUPABASE_URL: 'https://refresh-test.supabase.co',
  SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
};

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

function makeEmptySupabaseClient(): RateSupabaseClient {
  const builder: Record<string, unknown> = {
    select: () => builder,
    not: () => builder,
    eq: () => builder,
    order: () => builder,
    range: () => builder,
    in: () => builder,
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, status: 200 }).then(resolve),
  };
  return { from: () => builder } as unknown as RateSupabaseClient;
}

describe('refresh-google-place-ids Wave 184 hardening (DOS/Rate#5849)', () => {
  describe('refreshGooglePlaceIds injectable env forwarding & credential isolation', () => {
    it('forwards injected env to createRateSupabaseClientFromEnv instead of reading global process.env', async () => {
      const prevUrl = process.env.SUPABASE_URL;
      const prevSecret = process.env.SUPABASE_SECRET_KEY;
      const prevGoogle = process.env.GOOGLE_PLACES_SERVER_KEY;
      process.env.SUPABASE_URL = 'https://global-prod.supabase.co';
      process.env.SUPABASE_SECRET_KEY = FAKE_GLOBAL_SECRET;
      process.env.GOOGLE_PLACES_SERVER_KEY = makeSyntheticToken('AIza', 'SyGlobal', 'Key', '9999');
      try {
        const seenEnvs: Array<Record<string, string | undefined>> = [];
        const seenGoogleKeys: string[] = [];
        const result = await refreshGooglePlaceIds(
          { apply: false, maxCalls: 10 },
          {
            GOOGLE_PLACES_SERVER_KEY: `  ${FAKE_GOOGLE_KEY}  `,
            SUPABASE_URL: 'https://injected-beta.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
          },
          {
            createClientFn: async forwardedEnv => {
              seenEnvs.push(forwardedEnv);
              return makeEmptySupabaseClient();
            },
            createCheckFn: key => {
              seenGoogleKeys.push(key);
              return async () => ({ kind: 'same' });
            },
            createSearchFn: key => {
              seenGoogleKeys.push(key);
              return async () => [];
            },
          }
        );

        assert.equal(result.dryRun, true);
        assert.equal(result.plan.considered, 0);
        assert.equal(seenEnvs.length, 1);
        assert.equal(seenEnvs[0]?.SUPABASE_URL, 'https://injected-beta.supabase.co');
        assert.equal(seenEnvs[0]?.SUPABASE_SECRET_KEY, FAKE_INJECTED_SECRET);
        assert.deepEqual(seenGoogleKeys, [FAKE_GOOGLE_KEY, FAKE_GOOGLE_KEY]);

        // Missing SUPABASE_URL in injected env must fail even when global process.env has SUPABASE_URL.
        await assert.rejects(
          refreshGooglePlaceIds(
            { apply: false, maxCalls: 10 },
            {
              GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_KEY,
              SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
            }
          ),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment/
        );

        // Missing GOOGLE_PLACES_SERVER_KEY in injected env must fail even when global process.env has it.
        await assert.rejects(
          refreshGooglePlaceIds(
            { apply: false, maxCalls: 10 },
            {
              SUPABASE_URL: 'https://injected-beta.supabase.co',
              SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
            }
          ),
          /GOOGLE_PLACES_SERVER_KEY is not set in the environment/
        );

        // Invalid SUPABASE_URL in injected env fails via createRateSupabaseClientFromEnv(env),
        // never falling back to global process.env.SUPABASE_URL, and redacts secrets.
        await assert.rejects(
          refreshGooglePlaceIds(
            { apply: false, maxCalls: 10 },
            {
              GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_KEY,
              SUPABASE_URL: 'http://169.254.169.254/latest/meta-data',
              SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
            }
          ),
          err => {
            assert.ok(err instanceof Error);
            assert.equal(err.message.includes(FAKE_INJECTED_SECRET), false);
            assert.equal(err.message.includes(FAKE_GOOGLE_KEY), false);
            return true;
          }
        );
      } finally {
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevSecret === undefined) delete process.env.SUPABASE_SECRET_KEY;
        else process.env.SUPABASE_SECRET_KEY = prevSecret;
        if (prevGoogle === undefined) delete process.env.GOOGLE_PLACES_SERVER_KEY;
        else process.env.GOOGLE_PLACES_SERVER_KEY = prevGoogle;
      }
    });

    it('reads env credentials once (TOCTOU safe), validates client shape, and redacts factory errors', async () => {
      let secretReads = 0;
      const toctouEnv = Object.defineProperty(
        {
          GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_KEY,
          SUPABASE_URL: 'https://ok.supabase.co',
        } as Record<string, unknown>,
        'SUPABASE_SECRET_KEY',
        {
          enumerable: true,
          configurable: true,
          get() {
            secretReads += 1;
            return secretReads === 1 ? FAKE_FIRST_SECRET : FAKE_SECOND_SECRET;
          },
        }
      ) as NodeJS.ProcessEnv;

      let seenKey: string | undefined;
      await refreshGooglePlaceIds({ apply: false, maxCalls: 5 }, toctouEnv, {
        createClientFn: async env => {
          seenKey = env.SUPABASE_SECRET_KEY;
          return makeEmptySupabaseClient();
        },
        createCheckFn: () => async () => ({ kind: 'same' }),
        createSearchFn: () => async () => [],
      });
      assert.equal(secretReads, 1);
      assert.equal(seenKey, FAKE_FIRST_SECRET);

      // Factory error redacts SUPABASE_SECRET_KEY and GOOGLE_PLACES_SERVER_KEY.
      await assert.rejects(
        refreshGooglePlaceIds(
          { apply: false, maxCalls: 5 },
          {
            GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_KEY,
            SUPABASE_URL: 'https://ok.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_PRIVATE_SECRET,
          },
          {
            createClientFn: async () => {
              throw new Error(`boom with ${FAKE_PRIVATE_SECRET} and ${FAKE_GOOGLE_KEY}`);
            },
          }
        ),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /\[REDACTED\]/);
          assert.equal(err.message.includes(FAKE_PRIVATE_SECRET), false);
          assert.equal(err.message.includes(FAKE_GOOGLE_KEY), false);
          return true;
        }
      );

      // Malformed client without from() method fails closed.
      await assert.rejects(
        refreshGooglePlaceIds({ apply: false, maxCalls: 5 }, VALID_REFRESH_ENV, {
          createClientFn: async () => ({}) as unknown as RateSupabaseClient,
        }),
        /Supabase client method "from" is not available/
      );
    });

    it('rejects non-plain, inherited, unsafe-key, and revoked env and options objects', async () => {
      const inheritedEnv = Object.create({
        GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_INHERITED,
        SUPABASE_URL: 'https://inherited.supabase.co',
        SUPABASE_SECRET_KEY: FAKE_INHERITED_SECRET,
      }) as NodeJS.ProcessEnv;

      const validArgs: RefreshArgs = { apply: false, maxCalls: 5 };
      for (const badEnv of [
        null,
        [],
        'env',
        42,
        new Map(),
        inheritedEnv,
        ownProtoObj(VALID_REFRESH_ENV),
        Object.defineProperty({ ...VALID_REFRESH_ENV }, 'constructor', {
          value: {},
          enumerable: true,
        }),
        Object.defineProperty({ ...VALID_REFRESH_ENV }, 'prototype', {
          value: {},
          enumerable: true,
        }),
        revokedProxy(),
      ]) {
        await assert.rejects(
          refreshGooglePlaceIds(validArgs, badEnv as NodeJS.ProcessEnv),
          /Environment (must be a plain object|contains an unsafe property key)/
        );
      }

      for (const badOpts of [
        null,
        [],
        'opts',
        ownProtoObj(),
        throwingGetterObj('createClientFn'),
        writeOnlyObj('createClientFn'),
        { createClientFn: 'not-a-fn' },
        { createCheckFn: 123 },
        { createSearchFn: {} },
      ]) {
        await assert.rejects(
          refreshGooglePlaceIds(validArgs, VALID_REFRESH_ENV, badOpts as never),
          /options|could not be read|must be a function/
        );
      }
    });

    it('rejects throwing getters, write-only accessors, non-strings, control chars, lone surrogates, non-ASCII, and length overflows across env vars', async () => {
      const validArgs: RefreshArgs = { apply: false, maxCalls: 5 };
      const keys = [
        'GOOGLE_PLACES_SERVER_KEY',
        'SUPABASE_URL',
        'NEXT_PUBLIC_SUPABASE_URL',
        'SUPABASE_SECRET_KEY',
        'SUPABASE_KEY',
      ] as const;

      for (const key of keys) {
        const base: Record<string, unknown> = { ...VALID_REFRESH_ENV };
        if (key === 'NEXT_PUBLIC_SUPABASE_URL') delete base.SUPABASE_URL;
        if (key === 'SUPABASE_KEY') delete base.SUPABASE_SECRET_KEY;

        // Throwing getter
        await assert.rejects(
          refreshGooglePlaceIds(validArgs, throwingGetterObj(key, base) as NodeJS.ProcessEnv),
          err => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /could not be read/);
            assert.doesNotMatch(err.message, /LEAKED_GETTER_/);
            return true;
          },
          `${key} throwing getter`
        );

        // Write-only accessor
        await assert.rejects(
          refreshGooglePlaceIds(validArgs, writeOnlyObj(key, base) as NodeJS.ProcessEnv),
          /write-only accessor/,
          `${key} write-only`
        );

        // Non-string values
        for (const nonStr of [null, 123, true, {}, []]) {
          await assert.rejects(
            refreshGooglePlaceIds(validArgs, {
              ...base,
              [key]: nonStr,
            } as unknown as NodeJS.ProcessEnv),
            Error,
            `${key} non-string ${typeof nonStr}`
          );
        }

        // Control chars, lone surrogates, internal whitespace, and length overflow
        for (const badStr of [
          'val\r\nX-Evil: 1',
          'val\nline',
          'val\u0000nul',
          'val\tTab',
          'val\uD800bad',
          'val\uDC00bad',
          'val with space',
          'k'.repeat(4097),
        ]) {
          await assert.rejects(
            refreshGooglePlaceIds(validArgs, { ...base, [key]: badStr } as NodeJS.ProcessEnv),
            Error,
            `${key} bad string ${JSON.stringify(badStr.slice(0, 24))}`
          );
        }
      }

      // Non-ASCII and whitespace-only GOOGLE_PLACES_SERVER_KEY rejected.
      for (const badGoogleKey of ['', '   ', 'AIzaSyNonAscii\u00e9', 'AIzaSy\u200bZeroWidth']) {
        await assert.rejects(
          refreshGooglePlaceIds(validArgs, {
            ...VALID_REFRESH_ENV,
            GOOGLE_PLACES_SERVER_KEY: badGoogleKey,
          }),
          /GOOGLE_PLACES_SERVER_KEY/
        );
      }
    });
  });

  describe('parseRefreshArgs & programmatic planRefresh/runRefresh/refreshGooglePlaceIds arg hardening', () => {
    it('enforces plain/dense argv with MAX_CLI_ARGS cap and rejects lone surrogates and control chars', () => {
      assert.equal(MAX_CLI_ARGS, 256);
      const sparse = new Array<string>(2);
      sparse[0] = '--max-calls';
      const sub = new SubArray<string>();
      sub.push('--max-calls', '10');
      const nullProtoArr = Object.setPrototypeOf(['--max-calls', '10'], null);
      const ownProtoArr = Object.defineProperty(['--max-calls', '10'], '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });
      const throwingIndexArr = Object.defineProperty(['--max-calls', '10'], '1', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('SECRET_ARG_GETTER');
        },
      });
      const writeOnlyIndexArr = Object.defineProperty(['--max-calls', '10'], '1', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      const oversizedArgv = Array.from({ length: MAX_CLI_ARGS + 1 }, () => '--apply');

      for (const badArgv of [
        null,
        undefined,
        '--apply',
        { 0: '--apply', length: 1 },
        sparse,
        sub,
        nullProtoArr,
        ownProtoArr,
        throwingIndexArr,
        writeOnlyIndexArr,
        oversizedArgv,
        [123],
        ['--only', 'place:a\uD800'],
        ['--only', 'place:a\uDC00'],
        ['--unknown\uD800'],
        ['--max-calls', '10\n'],
        ['--only', 'a'.repeat(65_537)],
      ]) {
        assert.throws(
          () => parseRefreshArgs(badArgv as readonly string[]),
          err => {
            assert.ok(err instanceof Error);
            assert.doesNotMatch(err.message, /SECRET_ARG_GETTER/);
            return true;
          }
        );
      }
    });

    it('requires strict digit-only tokens in whole() with no surrounding whitespace', () => {
      for (const badNum of [
        ' 12',
        '12 ',
        ' 12 ',
        '+12',
        '-1',
        '1.5',
        '1e2',
        '9007199254740992',
        '0x10',
      ]) {
        assert.throws(
          () => parseRefreshArgs(['--apply', '--expect', badNum]),
          /--expect needs a whole number/,
          `--expect must reject ${JSON.stringify(badNum)}`
        );
        assert.throws(
          () => parseRefreshArgs(['--max-calls', badNum]),
          /--max-calls needs a whole number/,
          `--max-calls must reject ${JSON.stringify(badNum)}`
        );
      }
      assert.deepEqual(parseRefreshArgs(['--apply', '--expect', '0', '--max-calls', '1']), {
        apply: true,
        expect: 0,
        maxCalls: 1,
      });
    });

    it('bounds --only count, length, format, and unsafe prototype keys while supporting 500 real keys (> 4 KiB)', () => {
      assert.equal(MAX_ONLY_KEYS, 500);
      assert.equal(ONLY_MODEL_KEY_PATTERN.test('missing'), true);
      assert.equal(ONLY_MODEL_KEY_PATTERN.test('cafe:a'), true);
      assert.equal(ONLY_MODEL_KEY_PATTERN.test('place:hcm:highlands-coffee'), true);

      assert.deepEqual(parseRefreshArgs(['--only', 'place:hcm:cafe-1, cafe:b, place:hcm:cafe-1']), {
        apply: false,
        maxCalls: 4000,
        only: ['place:hcm:cafe-1', 'cafe:b'],
      });

      // 500 realistic keys exceed 4,096 chars (~14 KiB) and must succeed within the 64 KiB CLI arg budget.
      const fiveHundredKeys = Array.from(
        { length: MAX_ONLY_KEYS },
        (_, i) => `place:hcm:highlands-${String(i).padStart(4, '0')}`
      );
      const joined500 = fiveHundredKeys.join(',');
      assert.ok(joined500.length > 4096);
      const parsed500 = parseRefreshArgs(['--only', joined500]);
      assert.equal(parsed500.only?.length, MAX_ONLY_KEYS);

      for (const badOnly of [
        ',,,',
        'a:b:c:d',
        'UPPER:case',
        'bad space:key',
        ':leading',
        'trailing:',
        'a::b',
        '__proto__',
        '__proto__:x',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'place:a;drop',
        `place:${'a'.repeat(255)}`,
        Array.from({ length: MAX_ONLY_KEYS + 1 }, (_, i) => `p:${i}`).join(','),
      ]) {
        assert.throws(
          () => parseRefreshArgs(['--only', badOnly]),
          Error,
          `--only must reject ${badOnly.slice(0, 40)}`
        );
      }
    });

    it('validates plain args, prototype keys, safe integers, and only array before env/DB/network calls', async () => {
      let called = false;
      const neverStore: PlaceIdRefreshStore = {
        listResolved: async () => {
          called = true;
          return [];
        },
        swapPlaceId: async () => {
          called = true;
          return false;
        },
      };
      const neverCheck: CheckFn = async () => {
        called = true;
        return { kind: 'same' };
      };
      const neverSearch: SearchFn = async () => {
        called = true;
        return [];
      };

      const sparseOnly = new Array<string>(2);
      sparseOnly[0] = 'cafe:a';
      const throwingOnly = Object.defineProperty(['cafe:a'], '0', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('LEAKED_ONLY_GETTER');
        },
      });
      const writeOnlyOnly = Object.defineProperty(['cafe:a'], '0', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });

      const badArgsList: unknown[] = [
        null,
        undefined,
        'args',
        [],
        new CustomArgs(),
        Object.create({ apply: false, maxCalls: 10 }),
        revokedProxy(),
        ownProtoObj({ apply: false, maxCalls: 10 }),
        Object.defineProperty({ apply: false, maxCalls: 10 }, 'constructor', {
          value: {},
          enumerable: true,
        }),
        Object.defineProperty({ apply: false, maxCalls: 10 }, 'prototype', {
          value: {},
          enumerable: true,
        }),
        throwingGetterObj('apply', { maxCalls: 10 }),
        writeOnlyObj('maxCalls', { apply: false }),
        { apply: 'yes', maxCalls: 10 },
        { apply: true, maxCalls: 10 },
        { apply: false, expect: 1, maxCalls: 10 },
        { apply: true, expect: -0, maxCalls: 10 },
        { apply: true, expect: -1, maxCalls: 10 },
        { apply: true, expect: 1.5, maxCalls: 10 },
        { apply: true, expect: Number.NaN, maxCalls: 10 },
        { apply: true, expect: Number.MAX_SAFE_INTEGER + 1, maxCalls: 10 },
        { apply: false, maxCalls: 0 },
        { apply: false, maxCalls: -0 },
        { apply: false, maxCalls: -5 },
        { apply: false, maxCalls: 2.5 },
        { apply: false, maxCalls: Number.POSITIVE_INFINITY },
        { apply: false, maxCalls: 10, only: [] },
        { apply: false, maxCalls: 10, only: 'cafe:a' },
        { apply: false, maxCalls: 10, only: sparseOnly },
        { apply: false, maxCalls: 10, only: throwingOnly },
        { apply: false, maxCalls: 10, only: writeOnlyOnly },
        { apply: false, maxCalls: 10, only: ['bad key'] },
        { apply: false, maxCalls: 10, only: ['__proto__'] },
        { apply: false, maxCalls: 10, only: ['constructor'] },
        { apply: false, maxCalls: 10, only: ['cafe:a\uD800'] },
        { apply: false, maxCalls: 10, only: [`place:${'x'.repeat(260)}`] },
        {
          apply: false,
          maxCalls: 10,
          only: Array.from({ length: MAX_ONLY_KEYS + 1 }, (_, i) => `p:${i}`),
        },
      ];

      // Empty env would trigger GOOGLE_PLACES_SERVER_KEY error if args were not validated first.
      for (const badArgs of badArgsList) {
        await assert.rejects(refreshGooglePlaceIds(badArgs as RefreshArgs, {}), err => {
          assert.ok(err instanceof Error);
          assert.doesNotMatch(err.message, /GOOGLE_PLACES_SERVER_KEY/);
          assert.doesNotMatch(err.message, /LEAKED_/);
          return true;
        });
        await assert.rejects(
          runRefresh(neverStore, neverCheck, neverSearch, badArgs as RefreshArgs),
          err => {
            assert.ok(err instanceof Error);
            assert.doesNotMatch(err.message, /LEAKED_/);
            return true;
          }
        );
        await assert.rejects(
          planRefresh(neverStore, neverCheck, neverSearch, badArgs as RefreshArgs),
          err => {
            assert.ok(err instanceof Error);
            assert.doesNotMatch(err.message, /LEAKED_/);
            return true;
          }
        );
      }
      assert.equal(called, false);
    });
  });

  describe('createGoogleIdCheck key, googlePlaceId, and swapPlaceId validation', () => {
    it('validates key strictly before setting X-Goog-Api-Key and rejects malformed keys synchronously', () => {
      let fetchCalled = false;
      const neverFetch = (async () => {
        fetchCalled = true;
        return Response.json({ id: ID_A });
      }) as unknown as typeof fetch;

      for (const badKey of [
        '',
        '   ',
        'AIzaSyBad\r\nX-Evil: 1',
        'AIzaSyBad\nline',
        'AIzaSyBad\u0000nul',
        'AIzaSyBad\tTab',
        'AIzaSyBad\uD800surrogate',
        'AIzaSyBad\uDC00surrogate',
        'AIzaSy with spaces',
        'AIzaSyNonAscii\u00e9',
        'k'.repeat(4097),
        null as unknown as string,
        123 as unknown as string,
        {} as unknown as string,
      ]) {
        assert.throws(
          () => createGoogleIdCheck(badKey, neverFetch),
          /GOOGLE_PLACES_SERVER_KEY must be a non-empty/,
          `createGoogleIdCheck must reject ${JSON.stringify(badKey)}`
        );
      }
      assert.equal(fetchCalled, false);

      // Leading/trailing whitespace is trimmed cleanly before setting header.
      let seenHeader: string | null = null;
      const captureFetch = (async (_url: string, init?: RequestInit) => {
        seenHeader = new Headers(init?.headers).get('x-goog-api-key');
        return Response.json({ id: ID_A });
      }) as unknown as typeof fetch;
      const check = createGoogleIdCheck(`  ${FAKE_GOOGLE_KEY}  `, captureFetch, {
        minIntervalMs: 0,
      });
      return check(ID_A).then(res => {
        assert.deepEqual(res, { kind: 'same' });
        assert.equal(seenHeader, FAKE_GOOGLE_KEY);
      });
    });

    it('validates googlePlaceId (PLACE_ID_RE, length, lone-surrogate) before interpolating into DETAILS_URL or calling fetch', async () => {
      let fetchCalled = false;
      const neverFetch = (async () => {
        fetchCalled = true;
        return Response.json({ id: ID_A });
      }) as unknown as typeof fetch;

      const check = createGoogleIdCheck(FAKE_GOOGLE_KEY, neverFetch, { minIntervalMs: 0 });
      for (const badPlaceId of [
        '',
        'short',
        '123456789',
        '../x?key=1',
        `${ID_A}?fields=*`,
        `${ID_A}/photos`,
        `${ID_A}#frag`,
        `${ID_A}\r\n`,
        `${ID_A}\u0000`,
        `${ID_A}\uD800`,
        `${ID_A}\uDC00`,
        `${ID_A} space`,
        'a'.repeat(256),
        'a'.repeat(600),
        null as unknown as string,
        undefined as unknown as string,
        123 as unknown as string,
        {} as unknown as string,
      ]) {
        await assert.rejects(
          check(badPlaceId),
          /Google Place Details requires a valid googlePlaceId/,
          `must reject googlePlaceId=${JSON.stringify(badPlaceId)}`
        );
      }
      assert.equal(fetchCalled, false);
    });

    it('swapPlaceId validates masterId, previous, and next before hitting PostgREST', async () => {
      let fromCalled = false;
      const neverClient = {
        from() {
          fromCalled = true;
          throw new Error('must not query');
        },
      } as unknown as RateSupabaseClient;
      const store = createSupabaseRefreshStore(neverClient);

      await assert.rejects(store.swapPlaceId('', ID_A, ID_B), /invalid masterId/);
      await assert.rejects(store.swapPlaceId('id-a\uD800', ID_A, ID_B), /invalid masterId/);
      await assert.rejects(
        store.swapPlaceId('id-a', '../bad', ID_B),
        /invalid previous googlePlaceId/
      );
      await assert.rejects(
        store.swapPlaceId('id-a', `${ID_A}\uD800`, ID_B),
        /invalid previous googlePlaceId/
      );
      await assert.rejects(store.swapPlaceId('id-a', ID_A, '../bad'), /invalid next googlePlaceId/);
      await assert.rejects(
        store.swapPlaceId('id-a', ID_A, `${ID_B}\uDC00`),
        /invalid next googlePlaceId/
      );
      assert.equal(fromCalled, false);
    });
  });

  describe('isDirectExecution symlink safety & fail-closed behavior', () => {
    it('matches real files and symlinks via realpathSync and fails closed on invalid or missing paths', async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'refresh-places-w184-'));
      try {
        const realFile = path.join(tmpDir, 'entry.ts');
        const linkFile = path.join(tmpDir, 'entry-link.ts');
        const otherFile = path.join(tmpDir, 'other.ts');
        await writeFile(realFile, '// entry\n', 'utf8');
        await writeFile(otherFile, '// other\n', 'utf8');
        await symlink(realFile, linkFile);

        const realUrl = pathToFileURL(realFile).href;
        assert.equal(isDirectExecution(['node', realFile], realUrl), true);
        assert.equal(isDirectExecution(['node', linkFile], realUrl), true);
        assert.equal(isDirectExecution(['node', otherFile], realUrl), false);

        // Non-existent file fails closed even if path strings match.
        const missing = path.join(tmpDir, 'does-not-exist.ts');
        assert.equal(isDirectExecution(['node', missing], pathToFileURL(missing).href), false);

        // Malformed argv / moduleUrl inputs all return false without throwing.
        const throwingArgv = Object.defineProperty(['node', realFile], '1', {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('boom');
          },
        });
        const writeOnlyArgv = Object.defineProperty(['node', realFile], '1', {
          enumerable: true,
          configurable: true,
          set() {
            // write-only
          },
        });
        const sparseArgv = new Array<string>(2);
        sparseArgv[0] = 'node';

        assert.equal(isDirectExecution(undefined, realUrl), false);
        assert.equal(isDirectExecution(null, realUrl), false);
        assert.equal(isDirectExecution(['node'], realUrl), false);
        assert.equal(isDirectExecution(sparseArgv, realUrl), false);
        assert.equal(isDirectExecution(throwingArgv, realUrl), false);
        assert.equal(isDirectExecution(writeOnlyArgv, realUrl), false);
        assert.equal(isDirectExecution(['node', ''], realUrl), false);
        assert.equal(isDirectExecution(['node', `${realFile}\n`], realUrl), false);
        assert.equal(isDirectExecution(['node', `${realFile}\uD800`], realUrl), false);
        assert.equal(isDirectExecution(['node', 'a'.repeat(2000)], realUrl), false);
        assert.equal(isDirectExecution(['node', realFile], 'https://example.com/a.ts'), false);
        assert.equal(isDirectExecution(['node', realFile], `${realUrl}\n`), false);
        assert.equal(isDirectExecution(['node', realFile], `${realUrl}\uD800`), false);
        assert.equal(isDirectExecution(['node', realFile], 'file://%ZZ'), false);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('secret redaction in fatal CLI error logs & loadDotenv', () => {
    it('redacts GOOGLE_PLACES_SERVER_KEY, SUPABASE_SECRET_KEY, JWTs, URL credentials, and headers', () => {
      const googleKey = FAKE_GOOGLE_REDACT;
      const supaSecret = FAKE_SUPA_REDACT;
      const customSecret = makeSyntheticToken('custom-', 'fixture-', 'token-', '1841');
      const jwt = FAKE_JWT;

      const env: NodeJS.ProcessEnv = {
        GOOGLE_PLACES_SERVER_KEY: googleKey,
        SUPABASE_SECRET_KEY: customSecret,
      };

      const rawErr = new Error(
        `Failed calling https://user:pw@host.example?key=${googleKey} ` +
          `with X-Goog-Api-Key: ${googleKey} ` +
          `secret=${customSecret} extra=${supaSecret} Bearer ${jwt}`
      );

      const formatted = formatErrorMessage(rawErr, env);
      assert.equal(formatted.includes(googleKey), false);
      assert.equal(formatted.includes(customSecret), false);
      assert.equal(formatted.includes(supaSecret), false);
      assert.equal(formatted.includes(jwt), false);
      assert.doesNotMatch(formatted, /user:pw@/);
      assert.match(formatted, /\[REDACTED\]/);

      // Standalone redactSecrets redacts patterns even without env values.
      const standalone = redactSecrets(
        `header x-goog-api-key=${googleKey} auth=Bearer ${jwt} key=${supaSecret}`
      );
      assert.equal(standalone.includes(googleKey), false);
      assert.equal(standalone.includes(jwt), false);
      assert.equal(standalone.includes(supaSecret), false);

      // Handles hostile Error objects (throwing message getter, write-only message, symbols, lone surrogates).
      const throwingErr = new Error('orig');
      Object.defineProperty(throwingErr, 'message', {
        get() {
          throw new Error('secret getter boom');
        },
      });
      assert.equal(formatErrorMessage(throwingErr, env), 'unknown error');

      const writeOnlyErr = new Error('orig');
      Object.defineProperty(writeOnlyErr, 'message', {
        set() {
          // write-only
        },
      });
      assert.equal(formatErrorMessage(writeOnlyErr, env), 'unknown error');
      assert.equal(formatErrorMessage(Symbol('sym'), env), 'Symbol(sym)');
      assert.equal(formatErrorMessage('bad\uD800line\nnext', env), 'badline next');
    });

    it('preserves the complete redacted audit trail for 12+ successful writes when a partial apply fails', async () => {
      const customSecret = makeSyntheticToken('custom-', 'partial-', 'secret-', '1842');
      const env: NodeJS.ProcessEnv = {
        GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_REDACT,
        SUPABASE_URL: 'https://partial-apply.supabase.co',
        SUPABASE_SECRET_KEY: customSecret,
      };

      const total = 13;
      const places: StoredPlace[] = Array.from({ length: total }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        return {
          masterId: `id-place-${idx}`,
          modelKey: `place:hcm:cafe-${idx}`,
          name: `Cafe ${idx}`,
          address: `${i + 1} Nguyen Hue`,
          lat: 10.7769,
          lng: 106.7009,
          googlePlaceId: `ChIJoldPlaceId00000000${idx}`,
        };
      });

      let writes = 0;
      const store: PlaceIdRefreshStore = {
        listResolved: async () => places,
        swapPlaceId: async () => {
          writes += 1;
          if (writes === total) {
            throw new Error(
              `DB write failed with secret=${customSecret} key=${FAKE_GOOGLE_REDACT} Bearer ${FAKE_JWT}`
            );
          }
          return true;
        },
      };

      const check: CheckFn = async oldId => ({
        kind: 'moved',
        id: oldId.replace('ChIJold', 'ChIJnew'),
      });

      let caught: unknown;
      try {
        await runRefresh(store, check, async () => [], {
          apply: true,
          expect: total,
          maxCalls: 50,
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialRefreshApplyError);
      assert.ok(caught instanceof Error);
      assert.equal(caught.writtenSoFar.length, 13);
      assert.equal(
        caught.writtenSoFar[12],
        'UNCONFIRMED (write threw; verify DB): place:hcm:cafe-13  ChIJoldPlaceId0000000013 -> ChIJnewPlaceId0000000013'
      );

      const formatted = formatErrorMessage(caught, env);
      assert.ok(
        formatted.length > 500,
        `expected untruncated audit trail > 500 chars, got ${formatted.length}`
      );
      assert.equal(formatted.includes(customSecret), false);
      assert.equal(formatted.includes(FAKE_GOOGLE_REDACT), false);
      assert.equal(formatted.includes(FAKE_JWT), false);
      assert.match(formatted, /^after 12 id\(s\) written; stopped at place:hcm:cafe-13:/);

      const extracted = extractPartialApplyAudit(caught, env);
      assert.ok(extracted !== null);
      assert.equal(extracted.writtenSoFar.length, 13);
      assert.equal(
        extracted.writtenSoFar[12],
        'UNCONFIRMED (write threw; verify DB): place:hcm:cafe-13  ChIJoldPlaceId0000000013 -> ChIJnewPlaceId0000000013'
      );
      assert.ok(extracted.summary.length <= 500);
      assert.equal(extracted.summary.includes(customSecret), false);
      assert.equal(extracted.summary.includes(FAKE_GOOGLE_REDACT), false);
      assert.equal(extracted.summary.includes(FAKE_JWT), false);

      for (let i = 0; i < 12; i += 1) {
        const idx = String(i + 1).padStart(2, '0');
        const expectedLine = `place:hcm:cafe-${idx}  ChIJoldPlaceId00000000${idx} -> ChIJnewPlaceId00000000${idx}`;
        assert.ok(
          formatted.includes(expectedLine),
          `formatted error must preserve ${expectedLine}`
        );
        assert.equal(extracted.writtenSoFar[i], expectedLine);
      }

      // Also verify refreshGooglePlaceIds redacts injected env secrets on PartialRefreshApplyError
      // while preserving all 12 audit lines.
      let dbWrites = 0;
      const partialClient = {
        from() {
          let isUpdate = false;
          let targetMasterId = '';
          const builder: Record<string, unknown> = {
            select: () => (isUpdate ? dispatchUpdate() : builder),
            not: () => builder,
            eq: (col: string, val: unknown) => {
              if (col === 'master_id' && typeof val === 'string') targetMasterId = val;
              return builder;
            },
            order: () => builder,
            range: () => builder,
            update: () => {
              isUpdate = true;
              return builder;
            },
            then: (resolve: (value: unknown) => unknown) =>
              Promise.resolve({
                data: places.map(p => ({
                  master_id: p.masterId,
                  address: p.address,
                  geo_lat: p.lat,
                  geo_lng: p.lng,
                  google_place_id: p.googlePlaceId,
                  master_products: {
                    model_key: p.modelKey,
                    name: p.name,
                    status: 'published',
                    entity_type: 'place',
                  },
                })),
                error: null,
                status: 200,
              }).then(resolve),
          };
          const dispatchUpdate = () => ({
            then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
              dbWrites += 1;
              if (dbWrites === total) {
                reject?.(
                  new Error(`PostgREST failed secret=${customSecret} google=${FAKE_GOOGLE_REDACT}`)
                );
                return;
              }
              resolve({ data: [{ master_id: targetMasterId }], error: null, status: 200 });
            },
          });
          return builder;
        },
      } as unknown as RateSupabaseClient;

      let jobCaught: unknown;
      try {
        await refreshGooglePlaceIds({ apply: true, expect: total, maxCalls: 50 }, env, {
          createClientFn: async () => partialClient,
          createCheckFn: () => check,
          createSearchFn: () => async () => [],
        });
      } catch (err) {
        jobCaught = err;
      }

      assert.ok(jobCaught instanceof PartialRefreshApplyError);
      assert.equal(jobCaught.writtenSoFar.length, 13);
      assert.equal(
        jobCaught.writtenSoFar[12],
        'UNCONFIRMED (write threw; verify DB): place:hcm:cafe-13  ChIJoldPlaceId0000000013 -> ChIJnewPlaceId0000000013'
      );
      assert.equal('cause' in jobCaught, false);
      assert.equal(jobCaught.message.includes(customSecret), false);
      assert.equal(jobCaught.message.includes(FAKE_GOOGLE_REDACT), false);
      assert.ok(
        jobCaught.message.includes(
          'place:hcm:cafe-12  ChIJoldPlaceId0000000012 -> ChIJnewPlaceId0000000012'
        )
      );
    });

    it('writeAuditLinesToStderr handles backpressure and flushes 4,000 audit lines before resolving, and survives EPIPE', async () => {
      const total = 4000;
      const auditLines = Array.from({ length: total }, (_, i) => {
        const idx = String(i + 1).padStart(4, '0');
        return `place:hcm:cafe-${idx}  ChIJoldPlaceId000000${idx} -> ChIJnewPlaceId000000${idx}`;
      });

      const chunks: string[] = [];
      let backpressureCount = 0;
      const slowStream = new Writable({
        highWaterMark: 128,
        decodeStrings: false,
        write(chunk: string | Buffer, _encoding, callback) {
          chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          setImmediate(callback);
        },
      });
      const origWrite = slowStream.write.bind(slowStream);
      slowStream.write = ((chunk: string, cb?: (err?: Error | null) => void) => {
        const ok = origWrite(chunk, cb);
        if (!ok) backpressureCount += 1;
        return ok;
      }) as typeof slowStream.write;

      await writeAuditLinesToStderr(auditLines, slowStream);

      assert.ok(backpressureCount > 0, 'expected backpressure (write returning false)');
      const output = chunks.join('');
      const outputLines = output.trimEnd().split('\n');
      assert.equal(outputLines.length, total + 1);
      assert.equal(outputLines[0], 'written so far:');
      assert.equal(outputLines[1], `  ${auditLines[0]}`);
      assert.equal(outputLines[total], `  ${auditLines[total - 1]}`);

      // EPIPE on closed pipe (sync and async) does not throw or emit unhandled error.
      const brokenPipeSync = new Writable({
        write(_chunk, _encoding, callback) {
          const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          callback(err);
        },
      });
      await assert.doesNotReject(() => writeAuditLinesToStderr(['a  old -> new'], brokenPipeSync));

      const brokenPipeAsync = new Writable({
        write(_chunk, _encoding, callback) {
          setImmediate(() => {
            const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
            callback(err);
          });
        },
      });
      await assert.doesNotReject(() => writeAuditLinesToStderr(['a  old -> new'], brokenPipeAsync));

      // Empty array is a no-op.
      let emptyWrites = 0;
      await writeAuditLinesToStderr([], {
        write: () => {
          emptyWrites += 1;
          return true;
        },
        once: () => undefined,
      });
      assert.equal(emptyWrites, 0);
    });

    it('loadDotenv catches configFn errors without throwing', () => {
      const seen: Array<{ path?: string; quiet?: boolean } | undefined> = [];
      assert.doesNotThrow(() =>
        loadDotenv(opts => {
          seen.push(opts);
          throw new Error('dotenv failed');
        })
      );
      assert.equal(seen.length, 2);
    });
  });
});
