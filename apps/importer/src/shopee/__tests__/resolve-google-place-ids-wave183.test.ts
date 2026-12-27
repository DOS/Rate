/**
 * DOS/Rate#5836 (Wave 183): hardening tests for `resolve-google-place-ids.ts`:
 * - `createResolveClient(env)` secret-key branch forwards injected `env` instead of falling back to `process.env`
 * - Strict env credential validation (`SUPABASE_*`, `RATE_WORKER_EMAIL`, `RATE_WORKER_PASSWORD`,
 *   `GOOGLE_PLACES_SERVER_KEY`): own-property/throwing-getter/write-only guards, non-string rejection,
 *   length bounds, control-character (`\r\n`, `\p{Cc}`) rejection, and raw UTF-16 lone-surrogate rejection
 *   before passing `GOOGLE_PLACES_SERVER_KEY` to `X-Goog-Api-Key`
 * - `signInWithPassword` response envelope plain-record guards before accessing `auth.session`,
 *   and `role` sanitization before interpolating into error messages
 * - `parseResolveArgs(argv)` and programmatic `resolveGooglePlaceIds(args)`: plain/dense `argv` with
 *   `MAX_CLI_ARGS` cap, lone UTF-16 surrogate rejection, bounded `--only` model-key length/format/count,
 *   strict digit-only `whole()` tokens (no surrounding whitespace), and plain `args` / prototype-key /
 *   safe-integer validation before network/DB calls
 * - Fail-closed, symlink-safe `isDirectExecution(argv?, moduleUrl?)` using `realpathSync` comparison
 * - Secret redaction (`GOOGLE_PLACES_SERVER_KEY`, `RATE_WORKER_PASSWORD`, `SUPABASE_SECRET_KEY`, JWTs)
 *   in fatal CLI error formatting
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MAX_CLI_ARGS,
  MAX_ONLY_KEYS,
  ONLY_MODEL_KEY_PATTERN,
  createGoogleSearch,
  createResolveClient,
  formatErrorMessage,
  isDirectExecution,
  loadDotenv,
  parseResolveArgs,
  planResolve,
  redactSecrets,
  resolveGooglePlaceIds,
  runResolve,
  type PlaceIdStore,
  type ResolveArgs,
  type SearchFn,
} from '../jobs/resolve-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

class SubArray<T> extends Array<T> {}
class CustomArgs {
  apply = false;
  maxCalls = 10;
}

const makeSyntheticToken = (...parts: string[]): string => parts.join('');
const FAKE_PUB_KEY = makeSyntheticToken('sb_', 'publishable_', 'fixture_', '0001');
const FAKE_WORKER_PASS = makeSyntheticToken('worker-', 'pass-', 'fixture-', '0001');
const FAKE_GLOBAL_SECRET = makeSyntheticToken('sb_', 'secret_', 'global_', '0001');
const FAKE_INJECTED_SECRET = makeSyntheticToken('sb_', 'secret_', 'injected_', '0002');
const FAKE_FIRST_SECRET = makeSyntheticToken('sb_', 'secret_', 'first_', '0003');
const FAKE_SECOND_SECRET = makeSyntheticToken('sb_', 'secret_', 'second_', '0004');
const FAKE_PRIVATE_SECRET = makeSyntheticToken('sb_', 'secret_', 'private_', '0005');
const FAKE_INHERITED_SECRET = makeSyntheticToken('sb_', 'secret_', 'inherited_', '0006');
const FAKE_GOOGLE_INHERITED = makeSyntheticToken('AIza', 'SyFixture', 'Inherited', '0007');
const FAKE_GOOGLE_REDACT = makeSyntheticToken('AIza', 'SyFixture', 'PlacesKey', '0008');
const FAKE_SUPA_REDACT = makeSyntheticToken('sb_', 'secret_', 'fixture_', '0009');
const FAKE_JWT_ADMIN = [
  makeSyntheticToken('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
  makeSyntheticToken('eyJ', 'yb2xlIjoiYWRtaW4ifQ'),
  'fixturesig0001',
].join('.');
const FAKE_JWT_WORKER = [
  makeSyntheticToken('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
  makeSyntheticToken('eyJ', 'yb2xlIjoicmF0ZV93b3JrZXIifQ'),
  'fixturesig0002',
].join('.');

const VALID_WORKER_ENV: NodeJS.ProcessEnv = {
  SUPABASE_URL: 'https://worker-test.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: FAKE_PUB_KEY,
  RATE_WORKER_EMAIL: 'worker@example.test',
  RATE_WORKER_PASSWORD: FAKE_WORKER_PASS,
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

function makeFakeSupabaseFactory(
  signInImpl: (creds: { email: string; password: string }) => unknown,
  opts: {
    onSignOut?: () => void;
    signOutThrows?: boolean;
    omitSchema?: boolean;
    omitAuth?: boolean;
    omitFrom?: boolean;
  } = {}
) {
  let signOutCalls = 0;
  const fakeScoped = opts.omitFrom ? {} : { from: () => ({}) };
  const fakeRaw: Record<string, unknown> = {
    ...(opts.omitSchema ? {} : { schema: () => fakeScoped }),
    ...(opts.omitAuth
      ? {}
      : {
          auth: {
            signInWithPassword: signInImpl,
            signOut: async () => {
              signOutCalls += 1;
              opts.onSignOut?.();
              if (opts.signOutThrows) {
                throw new Error('signOut boom');
              }
            },
          },
        }),
  };
  const createClientFn = (() => fakeRaw) as unknown as NonNullable<
    Parameters<typeof createResolveClient>[1]
  >['createClientFn'];
  return { createClientFn, getSignOutCalls: () => signOutCalls };
}

describe('resolve-google-place-ids Wave 183 hardening (DOS/Rate#5836)', () => {
  describe('createResolveClient secret-key env forwarding & isolation', () => {
    it('forwards injected env to secret-key client factory instead of reading global process.env', async () => {
      const prevUrl = process.env.SUPABASE_URL;
      const prevSecret = process.env.SUPABASE_SECRET_KEY;
      process.env.SUPABASE_URL = 'https://global-prod.supabase.co';
      process.env.SUPABASE_SECRET_KEY = FAKE_GLOBAL_SECRET;
      try {
        const seenEnvs: Array<Record<string, string | undefined>> = [];
        const fakeClient = { from: () => ({}) } as unknown as RateSupabaseClient;
        const { client, signOut } = await createResolveClient(
          {
            SUPABASE_URL: 'https://injected-beta.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
          },
          {
            createSecretClientFn: async forwardedEnv => {
              seenEnvs.push(forwardedEnv);
              return fakeClient;
            },
          }
        );
        assert.strictEqual(client, fakeClient);
        assert.equal(seenEnvs.length, 1);
        assert.equal(seenEnvs[0]?.SUPABASE_URL, 'https://injected-beta.supabase.co');
        assert.equal(seenEnvs[0]?.SUPABASE_SECRET_KEY, FAKE_INJECTED_SECRET);
        await signOut();

        // Missing SUPABASE_URL in injected env must fail even when global process.env has SUPABASE_URL.
        await assert.rejects(
          createResolveClient({
            SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
          }),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment/
        );

        // Invalid SUPABASE_URL in injected env must fail via createRateSupabaseClientFromEnv(env),
        // never falling back to global process.env.SUPABASE_URL.
        await assert.rejects(
          createResolveClient({
            SUPABASE_URL: 'http://169.254.169.254/latest/meta-data',
            SUPABASE_SECRET_KEY: FAKE_INJECTED_SECRET,
          }),
          err => {
            assert.ok(err instanceof Error);
            assert.equal(err.message.includes(FAKE_INJECTED_SECRET), false);
            return true;
          }
        );
      } finally {
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevSecret === undefined) delete process.env.SUPABASE_SECRET_KEY;
        else process.env.SUPABASE_SECRET_KEY = prevSecret;
      }
    });

    it('reads env credentials once (prevents TOCTOU getter swap) and redacts secrets on factory error', async () => {
      let reads = 0;
      const toctouEnv = Object.defineProperty(
        { SUPABASE_URL: 'https://ok.supabase.co' } as Record<string, unknown>,
        'SUPABASE_SECRET_KEY',
        {
          enumerable: true,
          configurable: true,
          get() {
            reads += 1;
            return reads === 1 ? FAKE_FIRST_SECRET : FAKE_SECOND_SECRET;
          },
        }
      ) as NodeJS.ProcessEnv;

      let seenKey: string | undefined;
      await createResolveClient(toctouEnv, {
        createSecretClientFn: async env => {
          seenKey = env.SUPABASE_SECRET_KEY;
          return { from: () => ({}) } as unknown as RateSupabaseClient;
        },
      });
      assert.equal(reads, 1);
      assert.equal(seenKey, FAKE_FIRST_SECRET);

      await assert.rejects(
        createResolveClient(
          {
            SUPABASE_URL: 'https://ok.supabase.co',
            SUPABASE_SECRET_KEY: FAKE_PRIVATE_SECRET,
          },
          {
            createSecretClientFn: async () => {
              throw new Error(`boom with ${FAKE_PRIVATE_SECRET}`);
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
    });
  });

  describe('env credential validation & GOOGLE_PLACES_SERVER_KEY header safety', () => {
    it('rejects non-plain, inherited-prototype, unsafe-key, and revoked env objects', async () => {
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
        ownProtoObj({ SUPABASE_URL: 'https://x.supabase.co' }),
        Object.defineProperty({}, 'constructor', { value: {}, enumerable: true }),
        Object.defineProperty({}, 'prototype', { value: {}, enumerable: true }),
        revokedProxy(),
      ]) {
        await assert.rejects(
          createResolveClient(badEnv as NodeJS.ProcessEnv),
          /Environment (must be a plain object|contains an unsafe property key)/
        );
      }
    });

    it('rejects throwing getters, write-only accessors, non-strings, length overflows, control chars, and lone surrogates for all Supabase and worker env vars', async () => {
      const keys = [
        'SUPABASE_URL',
        'NEXT_PUBLIC_SUPABASE_URL',
        'SUPABASE_SECRET_KEY',
        'SUPABASE_KEY',
        'SUPABASE_PUBLISHABLE_KEY',
        'NEXT_PUBLIC_SUPABASE_ANON_KEY',
        'RATE_WORKER_EMAIL',
        'RATE_WORKER_PASSWORD',
      ] as const;

      for (const key of keys) {
        const base: Record<string, unknown> = { ...VALID_WORKER_ENV };
        if (key === 'NEXT_PUBLIC_SUPABASE_URL') delete base.SUPABASE_URL;
        if (key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY') delete base.SUPABASE_PUBLISHABLE_KEY;

        // Throwing getter
        await assert.rejects(
          createResolveClient(throwingGetterObj(key, base) as NodeJS.ProcessEnv),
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
          createResolveClient(writeOnlyObj(key, base) as NodeJS.ProcessEnv),
          /write-only accessor/,
          `${key} write-only`
        );

        // Non-string values
        for (const nonStr of [null, 123, true, {}, []]) {
          await assert.rejects(
            createResolveClient({ ...base, [key]: nonStr } as unknown as NodeJS.ProcessEnv),
            /is invalid/,
            `${key} non-string ${typeof nonStr}`
          );
        }

        // Control chars (\r\n, \0, \t) and raw UTF-16 lone surrogates
        for (const badStr of [
          'val\r\ninjected',
          'val\nline',
          'val\u0000nul',
          'val\uD800bad',
          'val\uDC00bad',
        ]) {
          await assert.rejects(
            createResolveClient({ ...base, [key]: badStr } as NodeJS.ProcessEnv),
            /is invalid/,
            `${key} bad string ${JSON.stringify(badStr)}`
          );
        }

        // Over max length
        const maxLen = key === 'RATE_WORKER_EMAIL' ? 320 : 4096;
        await assert.rejects(
          createResolveClient({ ...base, [key]: 'a'.repeat(maxLen + 1) } as NodeJS.ProcessEnv),
          /is invalid/,
          `${key} length overflow`
        );
      }

      // Passwords with spaces remain allowed.
      const { createClientFn } = makeFakeSupabaseFactory(async () => ({
        data: { session: { access_token: 'tok' }, user: { role: 'rate_worker' } },
        error: null,
      }));
      const res = await createResolveClient(
        { ...VALID_WORKER_ENV, RATE_WORKER_PASSWORD: 'correct horse battery staple' },
        { createClientFn }
      );
      assert.equal(typeof res.client.from, 'function');
      await res.signOut();
    });

    it('validates GOOGLE_PLACES_SERVER_KEY strictly before passing to X-Goog-Api-Key (both via createGoogleSearch and resolveGooglePlaceIds)', async () => {
      let fetchCalled = false;
      const neverFetch = (async () => {
        fetchCalled = true;
        return Response.json({ places: [] });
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
          () => createGoogleSearch(badKey, neverFetch),
          /GOOGLE_PLACES_SERVER_KEY must be a non-empty/,
          `createGoogleSearch must reject ${JSON.stringify(badKey)}`
        );
      }
      assert.equal(fetchCalled, false);

      // Throwing getter, write-only, non-string, control char, lone surrogate, inherited key on env in resolveGooglePlaceIds
      const validArgs: ResolveArgs = { apply: false, maxCalls: 5 };
      const inheritedKeyEnv = Object.create({
        GOOGLE_PLACES_SERVER_KEY: FAKE_GOOGLE_INHERITED,
      }) as NodeJS.ProcessEnv;

      for (const badEnv of [
        inheritedKeyEnv,
        throwingGetterObj('GOOGLE_PLACES_SERVER_KEY'),
        writeOnlyObj('GOOGLE_PLACES_SERVER_KEY'),
        { GOOGLE_PLACES_SERVER_KEY: 12345 },
        { GOOGLE_PLACES_SERVER_KEY: 'AIza\r\nX-Injected: 1' },
        { GOOGLE_PLACES_SERVER_KEY: 'AIza\uD800bad' },
        { GOOGLE_PLACES_SERVER_KEY: 'k'.repeat(4097) },
      ]) {
        await assert.rejects(resolveGooglePlaceIds(validArgs, badEnv as NodeJS.ProcessEnv), err => {
          assert.ok(err instanceof Error);
          assert.doesNotMatch(err.message, /LEAKED_GETTER_/);
          return true;
        });
      }
    });
  });

  describe('signInWithPassword response envelope guards & role sanitization', () => {
    it('fails closed on non-plain, malformed, throwing, and unsafe signInWithPassword response envelopes', async () => {
      const badEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
        ['null response', () => null],
        ['undefined response', () => undefined],
        ['primitive response', () => 'ok'],
        ['array response', () => []],
        ['class instance response', () => new CustomArgs()],
        ['revoked proxy response', () => revokedProxy()],
        ['own __proto__ response', () => ownProtoObj({ data: { session: {} }, error: null })],
        [
          'own constructor response',
          () =>
            Object.defineProperty({ data: { session: {} }, error: null }, 'constructor', {
              value: {},
              enumerable: true,
            }),
        ],
        ['throwing error getter', () => throwingGetterObj('error', { data: { session: {} } })],
        ['write-only error accessor', () => writeOnlyObj('error', { data: { session: {} } })],
        ['throwing data getter', () => throwingGetterObj('data', { error: null })],
        ['write-only data accessor', () => writeOnlyObj('data', { error: null })],
        ['null data', () => ({ data: null, error: null })],
        ['array data', () => ({ data: [], error: null })],
        ['own __proto__ data', () => ({ data: ownProtoObj({ session: {} }), error: null })],
        [
          'throwing session getter',
          () => ({
            data: throwingGetterObj('session', { user: { role: 'rate_worker' } }),
            error: null,
          }),
        ],
        [
          'null session',
          () => ({ data: { session: null, user: { role: 'rate_worker' } }, error: null }),
        ],
        [
          'primitive session',
          () => ({ data: { session: 'tok', user: { role: 'rate_worker' } }, error: null }),
        ],
        [
          'own __proto__ session',
          () => ({
            data: { session: ownProtoObj({}), user: { role: 'rate_worker' } },
            error: null,
          }),
        ],
        [
          'throwing user getter',
          () => ({
            data: throwingGetterObj('user', { session: { access_token: 't' } }),
            error: null,
          }),
        ],
        [
          'primitive user',
          () => ({ data: { session: { access_token: 't' }, user: 'bad' }, error: null }),
        ],
        [
          'own __proto__ user',
          () => ({
            data: { session: { access_token: 't' }, user: ownProtoObj({ role: 'rate_worker' }) },
            error: null,
          }),
        ],
        [
          'throwing role getter',
          () => ({
            data: { session: { access_token: 't' }, user: throwingGetterObj('role') },
            error: null,
          }),
        ],
      ];

      for (const [label, makeEnv] of badEnvelopes) {
        const { createClientFn } = makeFakeSupabaseFactory(async () => makeEnv());
        await assert.rejects(
          createResolveClient(VALID_WORKER_ENV, { createClientFn }),
          err => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /Sign-in as the rate_worker user failed:/);
            assert.doesNotMatch(err.message, /LEAKED_GETTER_/);
            return true;
          },
          `must fail closed on ${label}`
        );
      }
    });

    it('sanitizes role before interpolating into error messages, calls signOut, and rejects control/format/surrogate variants of rate_worker', async () => {
      const jwt = FAKE_JWT_ADMIN;
      const hostileRoles: ReadonlyArray<readonly [string, unknown, (msg: string) => void]> = [
        [
          'newline + ANSI + RTL + lone surrogate',
          'admin\r\nFAKE_LOG\x1b[31mRED\x1b[0m\u202E\uD800',
          msg => {
            assert.match(msg, /has role 'admin FAKE_LOG RED', not rate_worker/);
            assert.ok(!/[\p{Cc}\p{Cf}]/u.test(msg), 'no control or format chars');
          },
        ],
        [
          'rate_worker with trailing newline',
          'rate_worker\n',
          msg => {
            assert.match(msg, /not rate_worker; refusing to run/);
            assert.ok(!msg.includes('\n'));
          },
        ],
        [
          'rate_worker with lone surrogate',
          'rate_worker\uD800',
          msg => {
            assert.match(msg, /not rate_worker; refusing to run/);
          },
        ],
        [
          'oversized role string',
          'r'.repeat(500),
          msg => {
            const match = /has role '([^']*)', not rate_worker/.exec(msg);
            assert.ok(match);
            assert.ok(match[1]!.length <= 64, `expected <= 64 chars, got ${match[1]!.length}`);
          },
        ],
        [
          'role containing secret password and JWT',
          `role ${VALID_WORKER_ENV.RATE_WORKER_PASSWORD} ${jwt}`,
          msg => {
            assert.equal(msg.includes(FAKE_WORKER_PASS), false);
            assert.equal(msg.includes(jwt), false);
            assert.match(msg, /\[REDACTED\]/);
          },
        ],
        [
          'non-string role object',
          { toString: () => 'evil' },
          msg => {
            assert.match(msg, /has role '\(non-string\)', not rate_worker/);
          },
        ],
        [
          'missing user',
          undefined,
          msg => {
            assert.match(msg, /has role '', not rate_worker/);
          },
        ],
      ];

      for (const [label, roleVal, check] of hostileRoles) {
        const { createClientFn, getSignOutCalls } = makeFakeSupabaseFactory(
          async () => ({
            data: {
              session: { access_token: 'tok' },
              user: roleVal === undefined ? null : { role: roleVal },
            },
            error: null,
          }),
          { signOutThrows: true }
        );
        await assert.rejects(
          createResolveClient(VALID_WORKER_ENV, { createClientFn }),
          err => {
            assert.ok(err instanceof Error);
            check(err.message);
            return true;
          },
          `role sanitization failed for ${label}`
        );
        assert.equal(getSignOutCalls(), 1, `must call signOut for ${label}`);
      }
    });

    it('redacts worker password and keys when signInWithPassword returns or throws an error', async () => {
      const secretPw = VALID_WORKER_ENV.RATE_WORKER_PASSWORD!;
      const pubKey = VALID_WORKER_ENV.SUPABASE_PUBLISHABLE_KEY!;
      const { createClientFn } = makeFakeSupabaseFactory(async () => {
        throw new Error(`auth failed for password=${secretPw} apikey=${pubKey}`);
      });
      await assert.rejects(createResolveClient(VALID_WORKER_ENV, { createClientFn }), err => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(FAKE_WORKER_PASS), false);
        assert.equal(err.message.includes(FAKE_PUB_KEY), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      });
    });
  });

  describe('parseResolveArgs & programmatic resolveGooglePlaceIds arg hardening', () => {
    it('enforces plain/dense argv with MAX_CLI_ARGS cap and rejects lone surrogates', () => {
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
      ]) {
        assert.throws(
          () => parseResolveArgs(badArgv as readonly string[]),
          err => {
            assert.ok(err instanceof Error);
            assert.doesNotMatch(err.message, /SECRET_ARG_GETTER/);
            return true;
          }
        );
      }
    });

    it('requires strict digit-only tokens in whole() with no surrounding whitespace', () => {
      for (const badNum of [' 12', '12 ', ' 12 ', '+12', '-1', '1.5', '1e2', '9007199254740992']) {
        assert.throws(
          () => parseResolveArgs(['--apply', '--expect', badNum]),
          /--expect needs a whole number/,
          `--expect must reject ${JSON.stringify(badNum)}`
        );
        assert.throws(
          () => parseResolveArgs(['--max-calls', badNum]),
          /--max-calls needs a whole number/,
          `--max-calls must reject ${JSON.stringify(badNum)}`
        );
      }
      assert.deepEqual(parseResolveArgs(['--apply', '--expect', '0', '--max-calls', '1']), {
        apply: true,
        expect: 0,
        maxCalls: 1,
      });
    });

    it('bounds --only model-key length, format, and count while preserving valid 2- and 3-segment keys', () => {
      assert.equal(MAX_ONLY_KEYS, 500);
      assert.equal(ONLY_MODEL_KEY_PATTERN.test('cafe:a'), true);
      assert.equal(ONLY_MODEL_KEY_PATTERN.test('place:hcm:highlands-coffee'), true);

      assert.deepEqual(parseResolveArgs(['--only', 'place:hcm:cafe-1, cafe:b, place:hcm:cafe-1']), {
        apply: false,
        maxCalls: 2000,
        only: ['place:hcm:cafe-1', 'cafe:b'],
      });

      for (const badOnly of [
        ',,,',
        'single-segment',
        'a:b:c:d',
        'UPPER:case',
        'bad space:key',
        ':leading',
        'trailing:',
        'a::b',
        '__proto__:x',
        'place:a;drop',
        `place:${'a'.repeat(255)}`,
        Array.from({ length: MAX_ONLY_KEYS + 1 }, (_, i) => `p:${i}`).join(','),
      ]) {
        assert.throws(
          () => parseResolveArgs(['--only', badOnly]),
          Error,
          `--only must reject ${badOnly.slice(0, 40)}`
        );
      }
    });

    it('validates plain args, prototype keys, safe integers, and only array before env/network/DB calls in resolveGooglePlaceIds, runResolve, and planResolve', async () => {
      let storeCalled = false;
      const neverStore: PlaceIdStore = {
        listUnresolved: async () => {
          storeCalled = true;
          return [];
        },
        setPlaceId: async () => {
          storeCalled = true;
          return false;
        },
      };
      const neverSearch: SearchFn = async () => {
        storeCalled = true;
        return [];
      };

      const sparseOnly = new Array<string>(2);
      sparseOnly[0] = 'cafe:a';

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
        { apply: false, maxCalls: 10, only: ['bad key'] },
        { apply: false, maxCalls: 10, only: ['cafe:a\uD800'] },
        { apply: false, maxCalls: 10, only: [`place:${'x'.repeat(260)}`] },
        {
          apply: false,
          maxCalls: 10,
          only: Array.from({ length: MAX_ONLY_KEYS + 1 }, (_, i) => `p:${i}`),
        },
      ];

      // Empty env would otherwise trigger GOOGLE_PLACES_SERVER_KEY error if args weren't checked first.
      for (const badArgs of badArgsList) {
        await assert.rejects(resolveGooglePlaceIds(badArgs as ResolveArgs, {}), err => {
          assert.ok(err instanceof Error);
          assert.doesNotMatch(err.message, /GOOGLE_PLACES_SERVER_KEY/);
          assert.doesNotMatch(err.message, /LEAKED_GETTER_/);
          return true;
        });
        await assert.rejects(runResolve(neverStore, neverSearch, badArgs as ResolveArgs), Error);
        await assert.rejects(planResolve(neverStore, neverSearch, badArgs as ResolveArgs), Error);
      }
      assert.equal(storeCalled, false);
    });
  });

  describe('isDirectExecution symlink safety & fail-closed behavior', () => {
    it('matches real files and symlinks via realpathSync and fails closed on invalid or missing paths', async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'resolve-places-w183-'));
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
    it('redacts GOOGLE_PLACES_SERVER_KEY, RATE_WORKER_PASSWORD, SUPABASE_SECRET_KEY, JWTs, URL credentials, and headers', () => {
      const googleKey = FAKE_GOOGLE_REDACT;
      const workerPw = 'my worker secret pass 42';
      const supaSecret = FAKE_SUPA_REDACT;
      const customSecret = makeSyntheticToken('custom-', 'fixture-', 'token-', '0010');
      const jwt = FAKE_JWT_WORKER;

      const env: NodeJS.ProcessEnv = {
        GOOGLE_PLACES_SERVER_KEY: googleKey,
        RATE_WORKER_PASSWORD: workerPw,
        SUPABASE_SECRET_KEY: customSecret,
      };

      const rawErr = new Error(
        `Failed calling https://user:pw@host.example?key=${googleKey} ` +
          `with X-Goog-Api-Key: ${googleKey} pw="${workerPw}" ` +
          `secret=${customSecret} extra=${supaSecret} Bearer ${jwt}`
      );

      const formatted = formatErrorMessage(rawErr, env);
      assert.equal(formatted.includes(googleKey), false);
      assert.equal(formatted.includes(workerPw), false);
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
