/**
 * DOS/Rate#6482: opt-in `rate_worker` sign-in through the session broker. Offline: every request is
 * answered by a stub, and the job CLIs run in child processes with a stubbed `fetch`.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { getWorkerRateClient } from '../jobs/price-alerts-digest.js';
import { createResolveClient } from '../jobs/resolve-google-place-ids.js';
import { withRateWorkerSession } from '../jobs/review-values.js';
import {
  BROKER_CONNECT_RETRY_DELAYS_MS,
  MAX_BROKER_RESPONSE_BYTES,
  resolveRateWorkerBrokerConfig,
  signInWithRateWorkerBroker,
  takeRateWorkerBrokerConfig,
  type RateWorkerBrokerAuthClient,
} from '../rate-worker-broker.js';
import type { RateSupabaseClient } from '../types.js';

const BROKER_URL = 'https://broker.example.test/functions/v1/rate-worker-session';
const SECRET = 'broker-secret-value-that-must-never-leak-1234';
const HASHED_TOKEN = 'hashed-token-value-that-must-never-leak';
const SUPABASE_URL = 'https://example.supabase.co';
const KEY = 'sb_publishable_test';
const CONFIG = { brokerUrl: BROKER_URL, brokerSecret: SECRET };
const BROKER_ENV = { RATE_WORKER_BROKER_URL: BROKER_URL, RATE_WORKER_BROKER_SECRET: SECRET };

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(claims)}.c2ln`;
}

const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;
const workerToken = () => jwt({ role: 'rate_worker', exp: inOneHour() });

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

const otpBody = { hashed_token: HASHED_TOKEN, verification_type: 'magiclink' };

function connectError(...codes: string[]): TypeError {
  const cause =
    codes.length === 1
      ? Object.assign(new Error('x'), { code: codes[0] })
      : Object.assign(
          new AggregateError(codes.map(code => Object.assign(new Error('x'), { code }))),
          { code: codes[0] }
        );
  return new TypeError(`fetch failed ${SECRET}`, { cause });
}

/** A `fetch` that plays `steps` in order, repeating the last one. */
function fakeFetch(...steps: Array<() => Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const out = steps[Math.min(calls.length, steps.length) - 1]!();
    if (out instanceof Error) throw out;
    return out;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function fakeClient(...responses: Array<() => unknown>) {
  const log: unknown[] = [];
  const signOuts: unknown[] = [];
  const client: RateWorkerBrokerAuthClient = {
    auth: {
      async verifyOtp(params) {
        log.push(params);
        return responses[Math.min(log.length, responses.length) - 1]!();
      },
      async signOut(options) {
        signOuts.push(options);
        return { error: null };
      },
    },
  };
  return { client, log, signOuts };
}

const signedIn = (token = workerToken()) => ({
  data: { session: { access_token: token }, user: { id: 'u1', role: 'rate_worker' } },
  error: null,
});
const authFailure = (code: string, status = 403) => ({
  data: { session: null, user: null },
  error: { code, status, message: `bad ${HASHED_TOKEN}` },
});

/** The error of `run`, checked not to carry the secret, a token or the original error. */
async function safeRejection(run: () => Promise<unknown>): Promise<string> {
  let caught: unknown;
  await assert.rejects(run, err => {
    caught = err;
    return true;
  });
  const err = caught as Error;
  assert.equal(err.cause, undefined);
  for (const secret of [SECRET, HASHED_TOKEN]) {
    assert.ok(!`${err.message}\n${err.stack}`.includes(secret), 'the error leaks a secret');
  }
  return err.message;
}

describe('broker settings', () => {
  it('is off when neither variable is set, and an empty string is unset', () => {
    assert.equal(resolveRateWorkerBrokerConfig({}), null);
    assert.equal(
      resolveRateWorkerBrokerConfig({ RATE_WORKER_BROKER_URL: '', RATE_WORKER_BROKER_SECRET: '' }),
      null
    );
    assert.deepEqual(resolveRateWorkerBrokerConfig(BROKER_ENV), CONFIG);
  });

  it('stops when only one variable is set', () => {
    assert.throws(
      () => resolveRateWorkerBrokerConfig({ RATE_WORKER_BROKER_URL: BROKER_URL }),
      /must be set together; RATE_WORKER_BROKER_SECRET is missing/
    );
    assert.throws(
      () => resolveRateWorkerBrokerConfig({ RATE_WORKER_BROKER_SECRET: SECRET }),
      /must be set together; RATE_WORKER_BROKER_URL is missing/
    );
  });

  it('refuses unusable values without repeating them', () => {
    for (const url of [
      'http://broker.example.test/',
      'http://127.0.0.1/',
      'https://user:pass@broker.example.test/',
      'https://broker.example.test/#x',
      'https://broker .example.test/',
      'nonsense',
    ]) {
      assert.throws(
        () => resolveRateWorkerBrokerConfig({ ...BROKER_ENV, RATE_WORKER_BROKER_URL: url }),
        (err: Error) => /must be an https/.test(err.message) && !err.message.includes(url)
      );
    }
    for (const secret of [
      'x'.repeat(31),
      'x'.repeat(1025),
      `${SECRET}\n`,
      `${SECRET} x`,
      `${SECRET}é`,
    ]) {
      assert.throws(
        () => resolveRateWorkerBrokerConfig({ ...BROKER_ENV, RATE_WORKER_BROKER_SECRET: secret }),
        (err: Error) => /32 to 1024 printable/.test(err.message) && !err.message.includes(secret)
      );
    }
    for (const length of [32, 1024]) {
      const secret = 'x'.repeat(length);
      assert.equal(
        resolveRateWorkerBrokerConfig({ ...BROKER_ENV, RATE_WORKER_BROKER_SECRET: secret })
          ?.brokerSecret,
        secret
      );
    }
  });

  it('take removes the secret from process.env, also when refused, and leaves another env alone', () => {
    try {
      Object.assign(process.env, BROKER_ENV);
      assert.deepEqual(takeRateWorkerBrokerConfig(process.env), CONFIG);
      assert.equal(process.env.RATE_WORKER_BROKER_SECRET, undefined);

      delete process.env.RATE_WORKER_BROKER_URL;
      process.env.RATE_WORKER_BROKER_SECRET = SECRET;
      assert.throws(() => takeRateWorkerBrokerConfig(process.env), /must be set together/);
      assert.equal(process.env.RATE_WORKER_BROKER_SECRET, undefined);

      const own = { ...BROKER_ENV };
      takeRateWorkerBrokerConfig(own);
      assert.equal(own.RATE_WORKER_BROKER_SECRET, SECRET);
    } finally {
      delete process.env.RATE_WORKER_BROKER_URL;
      delete process.env.RATE_WORKER_BROKER_SECRET;
    }
  });
});

describe('broker sign-in', () => {
  it('sends the exact request and exchanges the token', async () => {
    const { impl, calls } = fakeFetch(() => json(otpBody));
    const { client, log, signOuts } = fakeClient(signedIn);
    const response = (await signInWithRateWorkerBroker(client, CONFIG, {
      fetchImpl: impl,
    })) as ReturnType<typeof signedIn>;

    assert.equal(response.data.user.role, 'rate_worker');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, BROKER_URL);
    const { method, redirect, body, headers, signal } = calls[0]!.init;
    assert.equal(method, 'POST');
    assert.equal(redirect, 'error');
    assert.equal(body, '{"role":"rate_worker"}');
    assert.equal(new Headers(headers).get('x-rate-worker-broker-key'), SECRET);
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(log, [{ token_hash: HASHED_TOKEN, type: 'magiclink' }]);
    assert.deepEqual(signOuts, []);
  });

  it('refuses every bad broker answer, once, without repeating it', async () => {
    const cases: Array<[() => Response, RegExp]> = [
      ...[400, 401, 403, 405, 429, 500, 502].map((status): [() => Response, RegExp] => [
        () => json(otpBody, status),
        new RegExp(`HTTP ${status}`),
      ]),
      [() => json(otpBody, 201), /HTTP 201/],
      [() => new Response(JSON.stringify(otpBody)), /not JSON/],
      [() => json(`${HASHED_TOKEN} is not json`), /could not be read as JSON/],
      [() => json(`"${'x'.repeat(MAX_BROKER_RESPONSE_BYTES)}"`), /could not be read as JSON/],
      [() => json([otpBody]), /hashed_token/],
      [() => json({ ...otpBody, hashed_token: 'short' }), /hashed_token/],
      [() => json({ ...otpBody, hashed_token: 'x'.repeat(1025) }), /hashed_token/],
      [() => json({ ...otpBody, hashed_token: `${HASHED_TOKEN} x` }), /hashed_token/],
      [() => json({ ...otpBody, verification_type: 'recovery' }), /verification_type/],
    ];
    for (const [answer, pattern] of cases) {
      const { impl, calls } = fakeFetch(answer);
      const { client, log } = fakeClient(signedIn);
      const message = await safeRejection(() =>
        signInWithRateWorkerBroker(client, CONFIG, { fetchImpl: impl })
      );
      assert.match(message, pattern);
      assert.equal(calls.length, 1);
      assert.equal(log.length, 0);
    }
  });

  it('resends only a request that never connected, each with a new timeout signal', async () => {
    const waits: number[] = [];
    const sleepImpl = async (ms: number) => void waits.push(ms);
    const ok = fakeFetch(
      () => connectError('UND_ERR_CONNECT_TIMEOUT'),
      () => connectError('ECONNREFUSED', 'ENOTFOUND'),
      () => json(otpBody)
    );
    await signInWithRateWorkerBroker(fakeClient(signedIn).client, CONFIG, {
      fetchImpl: ok.impl,
      sleepImpl,
    });
    assert.deepEqual(waits, [...BROKER_CONNECT_RETRY_DELAYS_MS]);
    assert.equal(new Set(ok.calls.map(call => call.init.signal)).size, 3);

    const down = fakeFetch(() => connectError('ECONNREFUSED'));
    const message = await safeRejection(() =>
      signInWithRateWorkerBroker(fakeClient(signedIn).client, CONFIG, {
        fetchImpl: down.impl,
        sleepImpl,
      })
    );
    assert.match(message, /ECONNREFUSED/);
    assert.equal(down.calls.length, 3);

    for (const error of [
      connectError('ECONNRESET'),
      connectError('ECONNREFUSED', 'ECONNRESET'),
      new TypeError(`redirect ${SECRET}`),
    ]) {
      const { impl, calls } = fakeFetch(() => error);
      await safeRejection(() =>
        signInWithRateWorkerBroker(fakeClient(signedIn).client, CONFIG, {
          fetchImpl: impl,
          sleepImpl,
        })
      );
      assert.equal(calls.length, 1);
    }
  });

  it('gives up on a broker that never answers', async () => {
    let calls = 0;
    const hanging = ((_url: string, init: RequestInit) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        // Keeps the process alive: AbortSignal.timeout does not.
        const alive = setTimeout(() => undefined, 5_000);
        init.signal!.addEventListener('abort', () => {
          clearTimeout(alive);
          reject(init.signal!.reason as Error);
        });
      });
    }) as unknown as typeof fetch;
    const message = await safeRejection(() =>
      signInWithRateWorkerBroker(fakeClient(signedIn).client, CONFIG, {
        fetchImpl: hanging,
        timeoutMs: 20,
      })
    );
    assert.match(message, /timed out/);
    assert.equal(calls, 1);
  });

  it('retries otp_expired alone, with a new token after 250 to 750 ms, three times at most', async () => {
    const waits: number[] = [];
    const sleepImpl = async (ms: number) => void waits.push(ms);
    const randoms = [0, 1];
    const broker = fakeFetch(() => json(otpBody));
    const recovering = fakeClient(
      () => authFailure('otp_expired'),
      () => authFailure('otp_expired'),
      signedIn
    );
    await signInWithRateWorkerBroker(recovering.client, CONFIG, {
      fetchImpl: broker.impl,
      sleepImpl,
      randomImpl: () => randoms.shift()!,
    });
    assert.deepEqual(waits, [250, 750]);
    assert.equal(broker.calls.length, 3);

    for (const [code, attempts] of [
      ['otp_expired', 3],
      ['captcha_failed', 1],
    ] as const) {
      const { client, log } = fakeClient(() => authFailure(code));
      const message = await safeRejection(() =>
        signInWithRateWorkerBroker(client, CONFIG, { fetchImpl: broker.impl, sleepImpl })
      );
      assert.match(message, new RegExp(`403 ${code}`));
      assert.equal(log.length, attempts);
    }
    const unknown = fakeClient(() => authFailure(`odd ${HASHED_TOKEN}`));
    assert.match(
      await safeRejection(() =>
        signInWithRateWorkerBroker(unknown.client, CONFIG, { fetchImpl: broker.impl })
      ),
      /403 unknown error/
    );
  });

  it('names a network fault in verifyOtp', async () => {
    const { client } = fakeClient(() => ({
      data: { session: null, user: null },
      error: { name: 'AuthRetryableFetchError', status: 0, message: SECRET },
    }));
    const { impl } = fakeFetch(() => json(otpBody));
    assert.match(
      await safeRejection(() => signInWithRateWorkerBroker(client, CONFIG, { fetchImpl: impl })),
      /0 AuthRetryableFetchError/
    );
  });

  it('checks settings a caller built itself before any request', async () => {
    const { impl, calls } = fakeFetch(() => json(otpBody));
    for (const bad of [
      { ...CONFIG, brokerUrl: 'http://broker.example.test/' },
      { ...CONFIG, brokerSecret: 'short' },
    ]) {
      await safeRejection(() =>
        signInWithRateWorkerBroker(fakeClient(signedIn).client, bad, { fetchImpl: impl })
      );
    }
    assert.equal(calls.length, 0);
  });

  it('signs out locally and stops unless the token is a live rate_worker one', async () => {
    const cases: Array<[() => unknown, RegExp]> = [
      [() => signedIn(jwt({ role: 'service_role', exp: inOneHour() })), /rate_worker role/],
      [() => signedIn(jwt({ exp: inOneHour() })), /rate_worker role/],
      [() => signedIn(jwt({ role: 'rate_worker', exp: 1 })), /expired/],
      [() => signedIn(jwt({ role: 'rate_worker' })), /expired/],
      [
        () => signedIn(jwt({ role: 'rate_worker', exp: inOneHour(), nbf: inOneHour() - 60 })),
        /not valid yet/,
      ],
      [() => signedIn('not-a-jwt'), /malformed/],
      [() => ({ data: { session: null, user: null }, error: null }), /no session/],
      [
        () => {
          throw new Error(HASHED_TOKEN);
        },
        /unexpectedly/,
      ],
    ];
    for (const [answer, pattern] of cases) {
      const { client, log, signOuts } = fakeClient(answer);
      const { impl } = fakeFetch(() => json(otpBody));
      assert.match(
        await safeRejection(() => signInWithRateWorkerBroker(client, CONFIG, { fetchImpl: impl })),
        pattern
      );
      assert.equal(log.length, 1);
      assert.deepEqual(signOuts, [{ scope: 'local' }]);
    }
  });
});

/** Runs `run` with the global `fetch` answering as the broker and Supabase Auth; returns the paths called. */
async function withStubbedBackend(run: () => Promise<void>): Promise<string[]> {
  const original = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    paths.push(url.pathname + (url.pathname === '/auth/v1/logout' ? url.search : ''));
    if (url.href === BROKER_URL) return json(otpBody);
    if (url.pathname === '/auth/v1/verify' || url.pathname === '/auth/v1/token') {
      return json({
        access_token: workerToken(),
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'refresh',
        user: { id: 'u1', role: 'rate_worker' },
      });
    }
    return json({});
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
  return paths;
}

const BROKER_SIGN_IN = ['/functions/v1/rate-worker-session', '/auth/v1/verify'];
const LOCAL_LOGOUT = '/auth/v1/logout?scope=local';

describe('job clients with a real Supabase client', () => {
  const base = { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: KEY };
  const password = { RATE_WORKER_EMAIL: 'worker@example.test', RATE_WORKER_PASSWORD: 'pw' };

  for (const [name, open] of [
    ['price-alerts-digest', (env: NodeJS.ProcessEnv) => getWorkerRateClient(env)],
    ['resolve-google-place-ids', (env: NodeJS.ProcessEnv) => createResolveClient(env)],
  ] as const) {
    it(`${name} uses the broker when it is set, else the password`, async () => {
      const viaBroker = await withStubbedBackend(async () => {
        // A stale password is not read, so its line break cannot stop the job.
        const env = { ...base, ...BROKER_ENV, RATE_WORKER_PASSWORD: 'stale\n' };
        await (await open(env)).signOut();
      });
      assert.deepEqual(viaBroker, [...BROKER_SIGN_IN, LOCAL_LOGOUT]);

      const viaPassword = await withStubbedBackend(async () => {
        await (await open({ ...base, ...password })).signOut();
      });
      assert.deepEqual(viaPassword, ['/auth/v1/token', '/auth/v1/logout?scope=global']);
    });

    it(`${name} stops before any request on a half-set broker or no publishable key`, async () => {
      const paths = await withStubbedBackend(async () => {
        await assert.rejects(
          open({ ...base, ...password, RATE_WORKER_BROKER_URL: BROKER_URL }),
          /must be set together/
        );
        await assert.rejects(
          open({ SUPABASE_URL, ...BROKER_ENV }),
          /Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in/
        );
      });
      assert.deepEqual(paths, []);
    });
  }

  it('resolve-google-place-ids uses the secret key whatever the unused broker settings are', async () => {
    const secretKey = 'sb_secret_test';
    const malformed: NodeJS.ProcessEnv[] = [
      { RATE_WORKER_BROKER_URL: BROKER_URL },
      { RATE_WORKER_BROKER_SECRET: SECRET },
      { RATE_WORKER_BROKER_URL: 'http://broker.example.test', RATE_WORKER_BROKER_SECRET: SECRET },
      { RATE_WORKER_BROKER_URL: BROKER_URL, RATE_WORKER_BROKER_SECRET: 'too-short' },
    ];
    const paths = await withStubbedBackend(async () => {
      for (const broker of malformed) {
        const secretEnvs: unknown[] = [];
        const { signOut } = await createResolveClient(
          { SUPABASE_URL, SUPABASE_SECRET_KEY: secretKey, ...broker },
          {
            createSecretClientFn: async env => {
              secretEnvs.push({ ...env });
              return createClient(SUPABASE_URL, secretKey, {
                auth: { persistSession: false },
              }) as unknown as RateSupabaseClient;
            },
          }
        );
        await signOut();
        assert.deepEqual(secretEnvs, [{ SUPABASE_URL, SUPABASE_SECRET_KEY: secretKey }]);
      }
    });
    assert.deepEqual(paths, []);
  });

  it('resolve-google-place-ids removes the broker secret from process.env with a secret key too', async () => {
    const vars: Record<string, string> = {
      SUPABASE_URL,
      SUPABASE_SECRET_KEY: 'sb_secret_test',
      RATE_WORKER_BROKER_SECRET: SECRET,
    };
    const saved = Object.keys(vars).map(name => [name, process.env[name]] as const);
    Object.assign(process.env, vars);
    try {
      await createResolveClient(process.env, {
        createSecretClientFn: async () =>
          createClient(SUPABASE_URL, 'sb_secret_test', {
            auth: { persistSession: false },
          }) as unknown as RateSupabaseClient,
      });
      assert.equal('RATE_WORKER_BROKER_SECRET' in process.env, false);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('withRateWorkerSession runs the job after a broker sign-in and signs out', async () => {
    const paths = await withStubbedBackend(async () => {
      const client = createClient(SUPABASE_URL, KEY, { auth: { persistSession: false } });
      const role = await withRateWorkerSession(client, { broker: CONFIG }, auth => auth.role);
      assert.equal(role, 'rate_worker');
    });
    assert.deepEqual(paths, [...BROKER_SIGN_IN, LOCAL_LOGOUT]);
  });
});

/** Loaded before a job in its child process: a stubbed backend, then one line saying what was called. */
const CHILD_PRELOAD = `
const paths = [];
let passwordBody = null;
const reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  paths.push(url.pathname + (url.pathname === '/auth/v1/logout' ? url.search : ''));
  if (url.pathname === '/auth/v1/token') passwordBody = JSON.parse(init.body);
  if (url.pathname === '/functions/v1/rate-worker-session') return reply(${JSON.stringify(otpBody)});
  if (url.pathname === '/auth/v1/verify' || url.pathname === '/auth/v1/token') {
    return reply({ access_token: process.env.TEST_ACCESS_TOKEN, token_type: 'bearer', expires_in: 3600, refresh_token: 'r', user: { id: 'u1', role: 'rate_worker' } });
  }
  return reply([]);
};
process.on('exit', () => {
  console.log('CALLS ' + JSON.stringify({ paths, passwordBody, secretLeft: 'RATE_WORKER_BROKER_SECRET' in process.env }));
});
`;

const importerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

interface JobCalls {
  paths: string[];
  passwordBody: { email?: string; password?: string } | null;
  secretLeft: boolean;
}
type JobRun = JobCalls & {
  output: string;
  code: number | null;
  signal: NodeJS.Signals | null;
};

function runJob(job: string, env: Record<string, string>): Promise<JobRun> {
  return new Promise((resolve, reject) => {
    const preload = `data:text/javascript,${encodeURIComponent(CHILD_PRELOAD)}`;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', preload, `src/shopee/jobs/${job}.ts`],
      {
        cwd: importerRoot,
        // Explicit empty values, so a developer's .env cannot fill them in.
        env: {
          PATH: process.env.PATH ?? '',
          SUPABASE_URL,
          SUPABASE_PUBLISHABLE_KEY: KEY,
          RATE_WORKER_EMAIL: '',
          RATE_WORKER_PASSWORD: '',
          RATE_WORKER_BROKER_URL: '',
          RATE_WORKER_BROKER_SECRET: '',
          SUPABASE_SECRET_KEY: '',
          SUPABASE_KEY: '',
          GOOGLE_PLACES_SERVER_KEY: 'test-places-key',
          TEST_ACCESS_TOKEN: workerToken(),
          ...env,
        },
        timeout: 60_000,
      }
    );
    let output = '';
    child.stdout.on('data', chunk => (output += String(chunk)));
    child.stderr.on('data', chunk => (output += String(chunk)));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const line = /^CALLS (.*)$/m.exec(output);
      if (!line) return reject(new Error(`${job} did not report its calls:\n${output}`));
      resolve({ output, code, signal, ...(JSON.parse(line[1]!) as JobCalls) });
    });
  });
}

describe('job command lines', () => {
  for (const job of [
    'product-points',
    'product-points-ai',
    'review-values',
    'review-ai-points',
    'price-alerts-digest',
    'resolve-google-place-ids',
  ]) {
    it(`${job} signs in through the broker, or with the password when it is not set`, async () => {
      const viaBroker = await runJob(job, BROKER_ENV);
      assert.equal(viaBroker.signal, null, viaBroker.output);
      assert.equal(viaBroker.code, 0, viaBroker.output);
      assert.deepEqual(viaBroker.paths.slice(0, 2), BROKER_SIGN_IN, viaBroker.output);
      assert.ok(
        viaBroker.paths.some(called => called.startsWith('/rest/v1/')),
        viaBroker.output
      );
      assert.ok(!viaBroker.paths.includes('/auth/v1/token'));
      assert.equal(viaBroker.paths.at(-1), LOCAL_LOGOUT, viaBroker.output);
      assert.equal(viaBroker.secretLeft, false);
      assert.ok(!viaBroker.output.includes(SECRET) && !viaBroker.output.includes(HASHED_TOKEN));

      const viaPassword = await runJob(job, {
        RATE_WORKER_EMAIL: 'worker@example.test',
        RATE_WORKER_PASSWORD: 'pw',
      });
      assert.equal(viaPassword.signal, null, viaPassword.output);
      assert.equal(viaPassword.code, 0, viaPassword.output);
      assert.equal(viaPassword.paths[0], '/auth/v1/token', viaPassword.output);
      assert.ok(!viaPassword.paths.includes(BROKER_SIGN_IN[0]!));
      assert.equal(viaPassword.passwordBody?.email, 'worker@example.test');
      assert.equal(viaPassword.passwordBody?.password, 'pw');
      assert.equal(viaPassword.paths.at(-1), '/auth/v1/logout?scope=global');

      const halfSet = await runJob(job, { RATE_WORKER_BROKER_SECRET: SECRET });
      assert.equal(halfSet.signal, null, halfSet.output);
      assert.ok(halfSet.code !== null && halfSet.code !== 0, halfSet.output);
      assert.deepEqual(halfSet.paths, []);
      assert.match(halfSet.output, /must be set together/);
      assert.ok(!halfSet.output.includes(SECRET));
    });
  }
});
