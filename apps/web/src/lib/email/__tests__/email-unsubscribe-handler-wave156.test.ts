import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  handleEmailUnsubscribeGet,
  handleEmailUnsubscribePost,
  type EmailUnsubscribeDeps,
} from '../email-unsubscribe-handler';
import { signEmailUnsubscribeToken } from '../email-unsubscribe-token';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const handlerPath = path.resolve(testDir, '../email-unsubscribe-handler.ts');

const UPSTREAM_TIMEOUT_MS = 8_000;
const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const ALLOW_ALL_LIMITER = { allow: () => true };

function makeValidToken(
  purpose: 'onboarding' | 'marketing' = 'onboarding',
  uid: string = TEST_USER_ID
): string {
  return signEmailUnsubscribeToken(
    {
      uid,
      purpose,
      iat: 1_766_000_000,
    },
    TEST_SECRET
  );
}

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    APP_PUBLIC_URL: 'https://rate.vn',
    RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: WEBHOOK_URL,
    ...overrides,
  };
}

function makeOneClickPostRequest(
  token: string,
  extraHeaders: Record<string, string> = {}
): Request {
  return new Request(
    `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...extraHeaders,
      },
      body: 'List-Unsubscribe=One-Click',
    }
  );
}

function makeSameOriginJsonRequest(
  body: string,
  extraHeaders: Record<string, string> = {}
): Request {
  return new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://rate.vn',
      Host: 'rate.vn',
      'Sec-Fetch-Site': 'same-origin',
      ...extraHeaders,
    },
    body,
  });
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function flushRejectionQueue(): Promise<void> {
  await flushMicrotasks(8);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('Wave 156 static source invariants for email-unsubscribe-handler (DOS/Rate#5480)', () => {
  test('uses per-request AbortController + setTimeout/clearTimeout and preserves Wave 120/124 stream tokens', () => {
    const src = fs.readFileSync(handlerPath, 'utf8');

    assert.equal(
      src.includes('AbortSignal.timeout('),
      false,
      'must not use AbortSignal.timeout('
    );
    assert.match(src, /new AbortController\(\)/);
    assert.match(src, /clearTimeout\(timeoutId\)/);
    assert.match(src, /const BODY_READ_TIMEOUT_MS = 5_000;/);
    assert.match(src, /Promise\.resolve\(reader\.read\(\)\)/);
    assert.match(src, /void readPromise\.catch\(\(\) => \{\}\);/);
    assert.match(src, /\bcancelStreamReaderBestEffort\(reader\)/);
    assert.match(src, /\breleaseStreamReaderLockBestEffort\(reader\)/);
    assert.equal(/\breader\.cancel\s*\(/.test(src), false);
  });
});

describe('Wave 156 webhook AbortController timeouts and finally cleanup (DOS/Rate#5480)', () => {
  test('fast webhook settlement clears timeout in finally so signal stays unaborted after UPSTREAM_TIMEOUT_MS', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const token = makeValidToken();
    let capturedSignal: AbortSignal | undefined;

    const res = await handleEmailUnsubscribePost(
      makeOneClickPostRequest(token),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async (_url, init) => {
          capturedSignal = init?.signal ?? undefined;
          return new Response('ok', { status: 200 });
        },
      }
    );

    assert.equal(res.status, 200);
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, false);

    // Advancing past UPSTREAM_TIMEOUT_MS must NOT abort the signal (proves clearTimeout ran in finally).
    t.mock.timers.tick(UPSTREAM_TIMEOUT_MS + 1_000);
    assert.equal(capturedSignal.aborted, false);
  });

  test('stalled webhook aborts controller at UPSTREAM_TIMEOUT_MS, returns 502, cancels late body, and emits zero unhandledRejection', async (t) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => {
      t.mock.timers.reset();
      process.off('unhandledRejection', onUnhandled);
    });

    const token = makeValidToken();

    // Case A: stalled fetch ignores signal and resolves late with unread body
    {
      let capturedSignal: AbortSignal | undefined;
      let resolveFetch!: (value: Response) => void;
      let markFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        markFetchStarted = resolve;
      });
      let lateBodyCancelled = false;

      const resPromise = handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: (_url, init) => {
            capturedSignal = init?.signal ?? undefined;
            markFetchStarted();
            return new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          },
        }
      );

      await fetchStarted;
      assert.ok(capturedSignal instanceof AbortSignal);
      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS - 1);
      await flushMicrotasks();
      assert.equal(capturedSignal.aborted, false);

      t.mock.timers.tick(1);
      const res = await resPromise;
      assert.equal(capturedSignal.aborted, true);
      assert.equal(res.status, 502);
      const payload = (await res.json()) as { code?: string };
      assert.equal(payload.code, 'PERSIST_FAILED');

      resolveFetch({
        ok: true,
        status: 200,
        body: {
          cancel() {
            lateBodyCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
      await flushMicrotasks();
      assert.equal(lateBodyCancelled, true);
    }

    // Case B: stalled fetch rejects late after timeout -> zero unhandledRejection
    {
      let rejectFetch!: (reason?: unknown) => void;
      let markFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        markFetchStarted = resolve;
      });
      const resPromise = handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: () => {
            markFetchStarted();
            return new Promise<Response>((_resolve, reject) => {
              rejectFetch = reject;
            });
          },
        }
      );

      await fetchStarted;
      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS);
      const res = await resPromise;
      assert.equal(res.status, 502);

      rejectFetch(new Error('late network rejection after timeout'));
    }

    // Case C: sync-throwing fetchImpl clears timeout and returns 502
    {
      let capturedSignal: AbortSignal | undefined;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: (_url, init) => {
            capturedSignal = init?.signal ?? undefined;
            throw new Error('sync fetch throw');
          },
        }
      );
      assert.equal(res.status, 502);
      assert.ok(capturedSignal instanceof AbortSignal);
      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS + 1_000);
      assert.equal(capturedSignal.aborted, false);
    }

    await flushRejectionQueue();
    assert.deepEqual(unhandled, []);
  });
});

describe('Wave 156 nowIso validation, 205/contradictory status guards, and unread body cancellation (DOS/Rate#5480)', () => {
  test('validates deps.nowIso() strictly inside try/catch and fails closed with 502 before calling fetchImpl', async () => {
    const token = makeValidToken();

    for (const validIso of [
      '2026-12-19T12:00:00Z',
      '2026-12-19T12:00:00.000Z',
      '2026-12-19T12:00:00.123456+07:00',
      '2024-02-29T23:59:59Z',
    ]) {
      let fetchCalls = 0;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          nowIso: () => validIso,
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('ok', { status: 200 });
          },
        }
      );
      assert.equal(res.status, 200, `expected 200 for valid ISO ${validIso}`);
      assert.equal(fetchCalls, 1);
    }

    const badNowIsoFactories: Array<{ label: string; fn: () => unknown }> = [
      {
        label: 'throws',
        fn: () => {
          throw new Error('clock exploded');
        },
      },
      { label: 'empty string', fn: () => '' },
      { label: 'non-string number', fn: () => 1_766_000_000 },
      { label: 'null', fn: () => null },
      { label: 'undefined', fn: () => undefined },
      { label: 'leading whitespace', fn: () => ' 2026-12-19T12:00:00Z' },
      { label: 'trailing whitespace', fn: () => '2026-12-19T12:00:00Z ' },
      { label: 'control char newline', fn: () => '2026-12-19T12:00:00Z\n' },
      { label: 'control char null', fn: () => '2026-12-19T12:00:00Z\u0000' },
      { label: 'lone surrogate', fn: () => '2026-12-19T12:00:00Z\uD800' },
      { label: 'invalid date string', fn: () => 'Invalid Date' },
      { label: 'non-leap Feb 29', fn: () => '2026-02-29T00:00:00Z' },
      { label: 'Feb 30 rollover', fn: () => '2026-02-30T00:00:00.000Z' },
      { label: 'month 13', fn: () => '2026-13-01T00:00:00Z' },
      { label: 'hour 24', fn: () => '2026-12-19T24:00:00Z' },
      { label: 'minute 60', fn: () => '2026-12-19T12:60:00Z' },
      { label: 'second 60', fn: () => '2026-12-19T12:00:60Z' },
      { label: 'offset hour 24', fn: () => '2026-12-19T12:00:00+24:00' },
      { label: 'offset minute 60', fn: () => '2026-12-19T12:00:00+07:60' },
      { label: 'missing timezone', fn: () => '2026-12-19T12:00:00' },
    ];

    for (const { label, fn } of badNowIsoFactories) {
      let fetchCalls = 0;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          nowIso: fn as () => string,
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('ok', { status: 200 });
          },
        }
      );
      assert.equal(res.status, 502, `expected 502 for bad nowIso (${label})`);
      assert.equal(fetchCalls, 0, `must not call fetchImpl (${label})`);
    }
  });

  test('accepts strict 200..299 (excluding 205) with ok === true and rejects 205/contradictory/hostile responses while cancelling unread bodies', async () => {
    const token = makeValidToken();

    // Allowed 2xx statuses (including 204) succeed and cancel unread body
    for (const status of [200, 201, 202, 204, 299]) {
      let cancelled = false;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () =>
            ({
              ok: true,
              status,
              body: {
                cancel() {
                  cancelled = true;
                  return Promise.resolve();
                },
              },
            }) as unknown as Response,
        }
      );
      assert.equal(res.status, 200, `expected 200 for upstream ${status}`);
      assert.equal(cancelled, true, `must cancel body for upstream ${status}`);
    }

    // Native Response(null, { status: 205 }) fails closed with 502
    {
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () => new Response(null, { status: 205 }),
        }
      );
      assert.equal(res.status, 502);
    }

    // Hostile/contradictory response objects with body.cancel() MUST cancel unread body and return 502
    const trackedBadResponses: Array<{
      label: string;
      make: (onCancel: () => void) => unknown;
    }> = [
      {
        label: 'HTTP 205 with ok: true',
        make: (onCancel) => ({
          ok: true,
          status: 205,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'contradictory ok: true with status: 500',
        make: (onCancel) => ({
          ok: true,
          status: 500,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'contradictory ok: true with status: 199',
        make: (onCancel) => ({
          ok: true,
          status: 199,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'contradictory ok: true with status: 300',
        make: (onCancel) => ({
          ok: true,
          status: 300,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'contradictory ok: false with status: 200',
        make: (onCancel) => ({
          ok: false,
          status: 200,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'truthy non-boolean ok: 1',
        make: (onCancel) => ({
          ok: 1,
          status: 200,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'fractional status: 200.5',
        make: (onCancel) => ({
          ok: true,
          status: 200.5,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'string status: "200"',
        make: (onCancel) => ({
          ok: true,
          status: '200',
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'NaN status',
        make: (onCancel) => ({
          ok: true,
          status: Number.NaN,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'negative zero status',
        make: (onCancel) => ({
          ok: true,
          status: -0,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'throwing ok getter',
        make: (onCancel) =>
          Object.defineProperty(
            { status: 200, body: { cancel: onCancel } },
            'ok',
            {
              enumerable: true,
              get() {
                throw new Error('ok getter exploded');
              },
            }
          ),
      },
      {
        label: 'throwing status getter',
        make: (onCancel) =>
          Object.defineProperty(
            { ok: true, body: { cancel: onCancel } },
            'status',
            {
              enumerable: true,
              get() {
                throw new Error('status getter exploded');
              },
            }
          ),
      },
      {
        label: 'write-only ok accessor',
        make: (onCancel) =>
          Object.defineProperty(
            { status: 200, body: { cancel: onCancel } },
            'ok',
            {
              enumerable: true,
              set() {},
            }
          ),
      },
      {
        label: 'write-only status accessor',
        make: (onCancel) =>
          Object.defineProperty(
            { ok: true, body: { cancel: onCancel } },
            'status',
            {
              enumerable: true,
              set() {},
            }
          ),
      },
      {
        label: 'own __proto__ property',
        make: (onCancel) =>
          Object.defineProperty(
            { ok: true, status: 200, body: { cancel: onCancel } },
            '__proto__',
            {
              value: { polluted: true },
              enumerable: true,
              configurable: true,
            }
          ),
      },
      {
        label: 'prototype-inherited ok and status',
        make: (onCancel) => {
          const obj = Object.create({ ok: true, status: 200 }) as Record<
            string,
            unknown
          >;
          obj.body = { cancel: onCancel };
          return obj;
        },
      },
    ];

    for (const { label, make } of trackedBadResponses) {
      let cancelled = false;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () =>
            make(() => {
              cancelled = true;
              return Promise.resolve();
            }) as Response,
        }
      );
      assert.equal(res.status, 502, `expected 502 for ${label}`);
      assert.equal(cancelled, true, `must cancel unread body for ${label}`);
    }

    // Non-object / array / revoked Proxy responses fail closed cleanly with 502
    const revoked = Proxy.revocable({ ok: true, status: 200 }, {});
    revoked.revoke();
    for (const badRes of [
      null,
      undefined,
      'ok',
      200,
      true,
      [],
      revoked.proxy,
    ]) {
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () => badRes as Response,
        }
      );
      assert.equal(res.status, 502);
    }
  });
});

describe('Wave 156 deps, env, and own-property hardening (DOS/Rate#5480)', () => {
  test('hostile or non-plain deps objects fail closed cleanly with 503 on both GET and POST', async () => {
    const token = makeValidToken();
    const revokedDeps = Proxy.revocable({ env: makeEnv() }, {});
    revokedDeps.revoke();

    const hostileDepsList: Array<{ label: string; deps: unknown }> = [
      { label: 'null', deps: null },
      { label: 'string', deps: 'bad' },
      { label: 'array', deps: [] },
      { label: 'Map instance', deps: new Map() },
      { label: 'custom prototype', deps: Object.create({ env: makeEnv() }) },
      {
        label: 'own __proto__',
        deps: Object.defineProperty({ env: makeEnv() }, '__proto__', {
          value: {},
          enumerable: true,
        }),
      },
      { label: 'revoked proxy', deps: revokedDeps.proxy },
      {
        label: 'throwing env getter',
        deps: Object.defineProperty({}, 'env', {
          enumerable: true,
          get() {
            throw new Error('env getter boom');
          },
        }),
      },
      {
        label: 'write-only env accessor',
        deps: Object.defineProperty({}, 'env', {
          enumerable: true,
          set() {},
        }),
      },
      { label: 'non-plain env', deps: { env: Object.create(makeEnv()) } },
      {
        label: 'env with own __proto__',
        deps: {
          env: Object.defineProperty(makeEnv(), '__proto__', {
            value: {},
            enumerable: true,
          }),
        },
      },
      {
        label: 'invalid fetchImpl type',
        deps: { env: makeEnv(), fetchImpl: 123 },
      },
      {
        label: 'throwing fetchImpl getter',
        deps: Object.defineProperty({ env: makeEnv() }, 'fetchImpl', {
          enumerable: true,
          get() {
            throw new Error('fetchImpl boom');
          },
        }),
      },
      {
        label: 'write-only dnsLookup accessor',
        deps: Object.defineProperty({ env: makeEnv() }, 'dnsLookup', {
          enumerable: true,
          set() {},
        }),
      },
      {
        label: 'invalid nowIso type',
        deps: { env: makeEnv(), nowIso: '2026-12-19T12:00:00Z' },
      },
      {
        label: 'invalid validateWebhookUrl type',
        deps: { env: makeEnv(), validateWebhookUrl: true },
      },
      {
        label: 'hostile rateLimiter non-plain',
        deps: {
          env: makeEnv(),
          rateLimiter: Object.create({ allow: () => true }),
        },
      },
      {
        label: 'hostile rateLimiter own __proto__',
        deps: {
          env: makeEnv(),
          rateLimiter: Object.defineProperty(
            { allow: () => true },
            '__proto__',
            { value: {}, enumerable: true }
          ),
        },
      },
      {
        label: 'hostile rateLimiter write-only allow',
        deps: {
          env: makeEnv(),
          rateLimiter: Object.defineProperty({}, 'allow', {
            enumerable: true,
            set() {},
          }),
        },
      },
      {
        label: 'hostile uidRateLimiter throwing peek getter',
        deps: {
          env: makeEnv(),
          uidRateLimiter: Object.defineProperty({ allow: () => true }, 'peek', {
            enumerable: true,
            get() {
              throw new Error('peek getter boom');
            },
          }),
        },
      },
    ];

    for (const { label, deps } of hostileDepsList) {
      const getRes = await handleEmailUnsubscribeGet(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`
        ),
        deps as EmailUnsubscribeDeps
      );
      assert.equal(getRes.status, 503, `GET expected 503 for ${label}`);

      const postRes = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        deps as EmailUnsubscribeDeps
      );
      assert.equal(postRes.status, 503, `POST expected 503 for ${label}`);
    }
  });

  test('throwing getters and write-only accessors on env keys fail closed without throwing', async () => {
    const token = makeValidToken();

    // Throwing secret getter -> 503 on GET & POST
    const throwingSecretEnv = Object.defineProperty(
      { APP_PUBLIC_URL: 'https://rate.vn' },
      'RATE_EMAIL_UNSUBSCRIBE_SECRET',
      {
        enumerable: true,
        get() {
          throw new Error('secret getter boom');
        },
      }
    ) as unknown as Record<string, string | undefined>;
    assert.equal(
      (
        await handleEmailUnsubscribeGet(
          new Request(
            `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`
          ),
          { env: throwingSecretEnv }
        )
      ).status,
      503
    );
    assert.equal(
      (
        await handleEmailUnsubscribePost(makeOneClickPostRequest(token), {
          env: throwingSecretEnv,
          rateLimiter: ALLOW_ALL_LIMITER,
        })
      ).status,
      503
    );

    // Write-only webhook URL accessor -> 503 on POST
    const writeOnlyWebhookEnv = Object.defineProperty(
      {
        APP_PUBLIC_URL: 'https://rate.vn',
        RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
      },
      'RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL',
      {
        enumerable: true,
        set() {},
      }
    ) as unknown as Record<string, string | undefined>;
    assert.equal(
      (
        await handleEmailUnsubscribePost(makeOneClickPostRequest(token), {
          env: writeOnlyWebhookEnv,
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
        })
      ).status,
      503
    );

    // Throwing APP_PUBLIC_URL & VERCEL_URL getters on GET safely fall back to https://rate.vn
    const throwingOriginEnv = {
      RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    } as Record<string, string | undefined>;
    Object.defineProperty(throwingOriginEnv, 'APP_PUBLIC_URL', {
      enumerable: true,
      get() {
        throw new Error('APP_PUBLIC_URL getter boom');
      },
    });
    Object.defineProperty(throwingOriginEnv, 'VERCEL_URL', {
      enumerable: true,
      set() {},
    });
    const getRes = await handleEmailUnsubscribeGet(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}&locale=en`
      ),
      { env: throwingOriginEnv }
    );
    assert.equal(getRes.status, 303);
    const location = new URL(getRes.headers.get('location') ?? '');
    assert.equal(location.origin, 'https://rate.vn');
    assert.equal(location.pathname, '/en/email/unsubscribed');
  });

  test('process.env works cleanly as env source when deps is omitted or explicitly passed', async (t) => {
    const prevSecret = process.env.RATE_EMAIL_UNSUBSCRIBE_SECRET;
    process.env.RATE_EMAIL_UNSUBSCRIBE_SECRET = TEST_SECRET;
    t.after(() => {
      if (prevSecret === undefined) {
        delete process.env.RATE_EMAIL_UNSUBSCRIBE_SECRET;
      } else {
        process.env.RATE_EMAIL_UNSUBSCRIBE_SECRET = prevSecret;
      }
    });

    const token = makeValidToken();
    const resDefault = await handleEmailUnsubscribeGet(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`
      )
    );
    assert.equal(resDefault.status, 303);

    const resExplicit = await handleEmailUnsubscribeGet(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`
      ),
      { env: process.env }
    );
    assert.equal(resExplicit.status, 303);
  });

  test('rejects JSON bodies carrying __proto__ or constructor keys with 400 INVALID_BODY', async () => {
    const token = makeValidToken();
    for (const rawJson of [
      `{"token":${JSON.stringify(token)},"__proto__":{"polluted":true}}`,
      `{"token":${JSON.stringify(token)},"constructor":{"prototype":{}}}`,
    ]) {
      const res = await handleEmailUnsubscribePost(
        makeSameOriginJsonRequest(rawJson),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'INVALID_BODY');
    }
  });
});

describe('Wave 156 request.body, combined.set, request.headers, limiter, and validatePublicWebhookUrl guards (DOS/Rate#5480)', () => {
  test('rejects Content-Length > 0 with null body as malformed (400) for both form and JSON POSTs', async () => {
    const token = makeValidToken();

    // Form POST with Content-Length: 26 and body: null
    {
      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': '26',
        }),
        body: null,
      } as unknown as Request;
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
      });
      assert.equal(res.status, 400);
      const payload = (await res.json()) as { code?: string; error?: string };
      assert.equal(payload.code, 'INVALID_ONE_CLICK_BODY');
      assert.equal(payload.error, 'Malformed form request body');
    }

    // JSON POST with Content-Length: 40 and body: null
    {
      const req = {
        url: 'https://rate.vn/api/v1/rate/email/unsubscribe',
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': '40',
          origin: 'https://rate.vn',
          host: 'rate.vn',
          'sec-fetch-site': 'same-origin',
        }),
        body: null,
      } as unknown as Request;
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
      });
      assert.equal(res.status, 400);
      const payload = (await res.json()) as { code?: string };
      assert.equal(payload.code, 'INVALID_BODY');
    }

    // Throwing request.body getter -> 400 cleanly
    {
      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        }),
        get body() {
          throw new Error('body getter exploded');
        },
      } as unknown as Request;
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(res.status, 400);
      const payload = (await res.json()) as { code?: string };
      assert.equal(payload.code, 'INVALID_ONE_CLICK_BODY');
    }

    // Non-object body and missing getReader -> 400 cleanly
    for (const badBody of ['string-body', 123, [], { getReader: 'not-a-fn' }]) {
      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        }),
        body: badBody,
      } as unknown as Request;
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(res.status, 400);
    }
  });

  test('defensively copies stream chunks so mutating/detaching caller buffers after yield cannot corrupt or throw in combined.set', async () => {
    const token = makeValidToken();

    // Case A: stream mutates its reusable chunk buffer after each read -> copied bytes remain valid
    {
      const part1 = new TextEncoder().encode('List-Unsubscribe=');
      const part2 = new TextEncoder().encode('One-Click');
      const shared = new Uint8Array(
        Math.max(part1.byteLength, part2.byteLength)
      );
      let step = 0;

      const body = {
        getReader() {
          return {
            async read() {
              step += 1;
              if (step === 1) {
                shared.fill(0);
                shared.set(part1, 0);
                return {
                  done: false,
                  value: shared.subarray(0, part1.byteLength),
                };
              }
              if (step === 2) {
                shared.fill(0x58); // Overwrite previous slice memory before second chunk!
                shared.set(part2, 0);
                return {
                  done: false,
                  value: shared.subarray(0, part2.byteLength),
                };
              }
              shared.fill(0x5a);
              return { done: true, value: undefined };
            },
            cancel() {
              return Promise.resolve();
            },
            releaseLock() {},
          };
        },
      };

      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        }),
        body,
      } as unknown as Request;

      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => new Response('ok', { status: 200 }),
      });
      assert.equal(res.status, 200);
    }

    // Case B: hostile Uint8Array subclass with lying byteLength or throwing during read/copy -> fails closed with 400 and cleans up reader
    {
      class LyingUint8Array extends Uint8Array {
        override get byteLength(): number {
          return 1;
        }
      }
      const events: string[] = [];
      const body = {
        getReader() {
          return {
            async read() {
              events.push('read');
              // True internal byteLength exceeds MAX_UNSUBSCRIBE_BODY_BYTES (4096) even though getter lies and returns 1
              return { done: false, value: new LyingUint8Array(5000) };
            },
            cancel() {
              events.push('cancel');
              return Promise.resolve();
            },
            releaseLock() {
              events.push('releaseLock');
            },
          };
        },
      };

      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        }),
        body,
      } as unknown as Request;

      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(res.status, 413);
      assert.deepEqual(events, ['read', 'cancel', 'releaseLock']);
    }
  });

  test('guards throwing or malformed request.headers and request.url without uncaught throws', async () => {
    const token = makeValidToken();

    // Throwing request.headers getter on POST -> fails closed cleanly (400)
    {
      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        get headers() {
          throw new Error('headers getter exploded');
        },
        body: null,
      } as unknown as Request;
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(res.status, 400);
    }

    // Throwing request.url getter on GET and POST -> fails closed cleanly (400)
    {
      const req = {
        get url() {
          throw new Error('url getter exploded');
        },
        method: 'GET',
        headers: new Headers(),
      } as unknown as Request;
      const getRes = await handleEmailUnsubscribeGet(req, { env: makeEnv() });
      assert.equal(getRes.status, 400);

      const postRes = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(postRes.status, 400);
    }

    // Null request -> fails closed cleanly (400)
    assert.equal(
      (
        await handleEmailUnsubscribeGet(null as unknown as Request, {
          env: makeEnv(),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await handleEmailUnsubscribePost(null as unknown as Request, {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
        })
      ).status,
      400
    );

    // HTTP OWS horizontal tab in Content-Type multipart boundary is allowed,
    // while non-tab control chars (e.g. NUL) still fail closed with 400.
    {
      const boundary = '----RateTabBoundary';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="List-Unsubscribe"',
        '',
        'One-Click',
        `--${boundary}--`,
        '',
      ].join('\r\n');
      const tabReq = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data;\tboundary=${boundary}`,
          },
          body,
        }
      );
      const tabRes = await handleEmailUnsubscribePost(tabReq, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => new Response('ok', { status: 200 }),
      });
      assert.equal(tabRes.status, 200);

      const ctrlReq = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: {
          get(name: string) {
            return name.toLowerCase() === 'content-type'
              ? `multipart/form-data;\u0000boundary=${boundary}`
              : null;
          },
        },
        body: null,
      } as unknown as Request;
      const ctrlRes = await handleEmailUnsubscribePost(ctrlReq, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(ctrlRes.status, 400);
      const ctrlJson = (await ctrlRes.json()) as { code?: string };
      assert.equal(ctrlJson.code, 'UNSUPPORTED_CONTENT_TYPE');
    }
  });

  test('guards limiter peek() and allow() against throws and malformed/non-boolean returns (failing closed with 429)', async () => {
    const token = makeValidToken();

    // ipLimiter.allow() throws or returns truthy non-boolean -> 429
    for (const badAllow of [
      () => {
        throw new Error('ip allow boom');
      },
      () => 'yes',
      () => 1,
      () => ({}),
      () => Promise.resolve(false),
    ]) {
      const res = await handleEmailUnsubscribePost(
        makeSameOriginJsonRequest(JSON.stringify({ token })),
        {
          env: makeEnv(),
          rateLimiter: { allow: badAllow as () => boolean },
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(res.status, 429);
    }

    // uidLimiter.allow() throws or returns truthy non-boolean -> 429
    for (const badAllow of [
      () => {
        throw new Error('uid allow boom');
      },
      () => 'true',
      () => 1,
    ]) {
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: { allow: badAllow as unknown as () => boolean },
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(res.status, 429);
    }

    // ipLimiter.peek() or uidLimiter.peek() throwing or returning malformed objects -> 429 pre-body
    const badPeekReturns: Array<() => unknown> = [
      () => {
        throw new Error('peek boom');
      },
      () => null,
      () => undefined,
      () => true,
      () => [],
      () => ({ allowed: 'yes' }),
      () => Object.create({ allowed: true }),
      () =>
        Object.defineProperty({ allowed: true }, '__proto__', {
          value: {},
          enumerable: true,
        }),
      () =>
        Object.defineProperty({}, 'allowed', {
          enumerable: true,
          get() {
            throw new Error('allowed getter boom');
          },
        }),
      () =>
        Object.defineProperty({}, 'allowed', {
          enumerable: true,
          set() {},
        }),
    ];

    for (const badPeek of badPeekReturns) {
      let bodyReadAttempted = false;
      const req = {
        url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        }),
        get body() {
          bodyReadAttempted = true;
          return null;
        },
      } as unknown as Request;

      const ipRes = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: {
          allow: () => true,
          peek: badPeek as NonNullable<
            EmailUnsubscribeDeps['rateLimiter']
          >['peek'],
        },
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(ipRes.status, 429);
      assert.equal(bodyReadAttempted, false);

      const uidRes = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: {
          allow: () => true,
          peek: badPeek as NonNullable<
            EmailUnsubscribeDeps['uidRateLimiter']
          >['peek'],
        },
      });
      assert.equal(uidRes.status, 429);
      assert.equal(bodyReadAttempted, false);
    }
  });

  test('guards validatePublicWebhookUrl() against throws and malformed returns', async () => {
    const token = makeValidToken();

    const badValidators: Array<{
      label: string;
      fn: () => unknown;
      expectedStatus: number;
    }> = [
      {
        label: 'sync throw',
        fn: () => {
          throw new Error('sync validate boom');
        },
        expectedStatus: 502,
      },
      {
        label: 'async reject',
        fn: async () => {
          throw new Error('async validate boom');
        },
        expectedStatus: 502,
      },
      { label: 'null return', fn: async () => null, expectedStatus: 502 },
      { label: 'array return', fn: async () => [], expectedStatus: 502 },
      {
        label: 'own __proto__ return',
        fn: async () =>
          Object.defineProperty(
            {
              ok: true,
              url: WEBHOOK_URL,
              hostname: 'example-project.supabase.co',
            },
            '__proto__',
            { value: {}, enumerable: true }
          ),
        expectedStatus: 502,
      },
      {
        label: 'non-boolean ok',
        fn: async () => ({ ok: 'true', url: WEBHOOK_URL }),
        expectedStatus: 502,
      },
      {
        label: 'throwing ok getter',
        fn: async () =>
          Object.defineProperty({ url: WEBHOOK_URL }, 'ok', {
            enumerable: true,
            get() {
              throw new Error('ok getter boom');
            },
          }),
        expectedStatus: 502,
      },
      {
        label: 'write-only ok accessor',
        fn: async () =>
          Object.defineProperty({ url: WEBHOOK_URL }, 'ok', {
            enumerable: true,
            set() {},
          }),
        expectedStatus: 502,
      },
      {
        label: 'ok: true with unsafe http url',
        fn: async () => ({
          ok: true,
          url: 'http://example-project.supabase.co/hook',
          hostname: 'example-project.supabase.co',
        }),
        expectedStatus: 502,
      },
      {
        label: 'ok: true with private ip url',
        fn: async () => ({
          ok: true,
          url: 'https://127.0.0.1/hook',
          hostname: '127.0.0.1',
        }),
        expectedStatus: 502,
      },
      {
        label: 'ok: true with non-string url',
        fn: async () => ({ ok: true, url: 123 }),
        expectedStatus: 502,
      },
      {
        label: 'ok: false with unexpected reason',
        fn: async () => ({ ok: false, reason: 'mystery', error: 'weird' }),
        expectedStatus: 502,
      },
      {
        label: 'ok: false with private_ip and control-char error',
        fn: async () => ({
          ok: false,
          reason: 'private_ip',
          error: 'bad\u0000error',
        }),
        expectedStatus: 503,
      },
    ];

    for (const { label, fn, expectedStatus } of badValidators) {
      let fetchCalls = 0;
      const res = await handleEmailUnsubscribePost(
        makeOneClickPostRequest(token),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          validateWebhookUrl: fn as EmailUnsubscribeDeps['validateWebhookUrl'],
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('ok', { status: 200 });
          },
        }
      );
      assert.equal(
        res.status,
        expectedStatus,
        `expected ${expectedStatus} for ${label}`
      );
      assert.equal(fetchCalls, 0, `must not call fetchImpl for ${label}`);
      if (expectedStatus === 503) {
        const body = (await res.json()) as { error?: string };
        assert.equal(
          body.error,
          'Unsubscribe webhook URL must be a public https:// endpoint'
        );
      }
    }
  });
});
