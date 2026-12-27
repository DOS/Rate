import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { signAlertUnsubscribeToken } from '@/lib/alert-unsubscribe-token';
import { unsubscribePostRateLimiter } from '@/lib/alert-unsubscribe-webhook';
import * as unsubscribeRouteModule from '../watchlist/unsubscribe/route';

const { GET, POST } = unsubscribeRouteModule;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const routePath = path.resolve(testDir, '../watchlist/unsubscribe/route.ts');

const UPSTREAM_TIMEOUT_MS = 8_000;
const TEST_SECRET = ['0123456789abcdef', 'fedcba9876543210'].join('');
const STUB_RESEND_KEY = ['resend', 'wave157', 'fixture', 'key'].join('-');
const STUB_RESEND_AUDIENCE = 'aud_wave157_test';
const WEBHOOK_URL = 'https://hooks.example.com/rate-watchlist-unsub-w157';

let ipSeq = 1;
function nextTestIp(): string {
  const n = ipSeq;
  ipSeq += 1;
  return `198.51.100.${(n % 250) + 1}`;
}

function makeLiveToken(): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return signAlertUnsubscribeToken(
    {
      aid: '11111111-2222-4333-8444-555555555555',
      email: 'wave157-buyer@example.com',
      mid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      iat: nowSec - 60,
      exp: nowSec + 3600,
    },
    TEST_SECRET
  );
}

function makeOneClickPost(
  token: string,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': nextTestIp(),
        ...extraHeaders,
      },
      body: 'List-Unsubscribe=One-Click',
    }
  );
}

function makeSameOriginJsonPost(
  body: string,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://rate.vn',
      host: 'rate.vn',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-for': nextTestIp(),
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

function toNullProtoDescriptor(desc: PropertyDescriptor): PropertyDescriptor {
  const out = Object.create(null) as PropertyDescriptor;
  if ('value' in desc) out.value = desc.value;
  if ('writable' in desc) out.writable = desc.writable;
  if ('get' in desc) out.get = desc.get;
  if ('set' in desc) out.set = desc.set;
  if ('enumerable' in desc) out.enumerable = desc.enumerable;
  if ('configurable' in desc) out.configurable = desc.configurable;
  return out;
}

async function withPollutedObjectPrototype<T>(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const prepared = new Map<string, PropertyDescriptor>();
  for (const key of keys) {
    const prev = Object.getOwnPropertyDescriptor(Object.prototype, key);
    previous.set(key, prev ? toNullProtoDescriptor(prev) : undefined);
    prepared.set(key, toNullProtoDescriptor(entries[key]!));
  }
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, prepared.get(key)!);
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = previous.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

function createStaticStepStream(step: unknown): {
  body: ReadableStream<Uint8Array>;
  events: string[];
  readCount: () => number;
} {
  const events: string[] = [];
  let reads = 0;
  const body = {
    getReader() {
      return {
        async read() {
          reads += 1;
          events.push('read');
          if (reads > 3) {
            throw new Error('infinite stream read loop detected');
          }
          return step;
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
  } as unknown as ReadableStream<Uint8Array>;
  return { body, events, readCount: () => reads };
}

describe('Wave 157 static invariants for watchlist unsubscribe route (DOS/Rate#5493)', () => {
  test('uses per-request AbortController, readUpstreamResponseStatus, safe env reads, and preserves Wave 124 tokens', () => {
    assert.deepEqual(Object.keys(unsubscribeRouteModule).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);

    const src = fs.readFileSync(routePath, 'utf8');
    assert.equal(
      src.includes('AbortSignal.timeout('),
      false,
      'must not use AbortSignal.timeout('
    );
    assert.match(src, /function readUpstreamResponseStatus\(/);
    assert.match(src, /new AbortController\(\)/);
    assert.match(src, /clearTimeout\(timeoutId\)/);
    assert.match(src, /const BODY_READ_TIMEOUT_MS = 5_000;/);
    assert.match(src, /Promise\.resolve\(reader\.read\(\)\)/);
    assert.match(src, /void readPromise\.catch\(\(\) => \{\}\);/);
    assert.match(src, /\bcancelStreamReaderBestEffort\(reader\)/);
    assert.match(src, /\breleaseStreamReaderLockBestEffort\(reader\)/);
    assert.equal(/\breader\.cancel\s*\(/.test(src), false);
    assert.equal(
      /process\.env\.[A-Z0-9_]+/.test(src),
      false,
      'all process.env key reads must go through guarded own-property helper'
    );
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      'route.ts must contain zero Unicode en/em dashes'
    );
  });
});

describe('Wave 157 upstream response status, timeout isolation, stream/body, and env hardening (DOS/Rate#5493)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'RATE_ALERT_UNSUBSCRIBE_SECRET',
    'RESEND_API_KEY',
    'RESEND_AUDIENCE_ID',
    'RATE_UNSUBSCRIBE_WEBHOOK_URL',
    'APP_PUBLIC_URL',
    'VERCEL',
    'VERCEL_URL',
    'VERCEL_BRANCH_URL',
  ] as const;

  let origFetch: typeof globalThis.fetch;
  let origDnsLookup: typeof dns.promises.lookup;
  let origConsoleError: typeof console.error;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    origFetch = globalThis.fetch;
    origDnsLookup = dns.promises.lookup;
    origConsoleError = console.error;
    console.error = () => {};

    process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
    process.env.APP_PUBLIC_URL = 'https://rate.vn';
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_AUDIENCE_ID;
    delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
    delete process.env.VERCEL;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_BRANCH_URL;

    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    dns.promises.lookup = (async () => [
      { address: '93.184.216.34', family: 4 },
    ]) as unknown as typeof dns.promises.lookup;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dns.promises.lookup = origDnsLookup;
    console.error = origConsoleError;
    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    for (const key of ENV_KEYS) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  test('accepts strict 2xx (excluding 205) and rejects 205/spoofed/hostile upstream responses while cancelling unread bodies', async () => {
    const token = makeLiveToken();
    process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

    // Strict 2xx (200, 201, 202, 204, 299) succeed and cancel unread body
    for (const status of [200, 201, 202, 204, 299]) {
      let cancelled = false;
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status,
          body: {
            cancel() {
              cancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      const res = await POST(makeOneClickPost(token));
      assert.equal(res.status, 200, `expected 200 for upstream ${status}`);
      assert.equal(cancelled, true, `must cancel body for upstream ${status}`);
    }

    // Native Response(null, { status: 205 }) fails closed with 502 on Webhook, Resend POST, and Resend PATCH
    {
      globalThis.fetch = (async () =>
        new Response(null, { status: 205 })) as typeof fetch;
      const hookRes = await POST(makeOneClickPost(token));
      assert.equal(hookRes.status, 502);
      assert.equal(
        ((await hookRes.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    }
    {
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
      process.env.RESEND_API_KEY = STUB_RESEND_KEY;
      process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;

      globalThis.fetch = (async () =>
        new Response(null, { status: 205 })) as typeof fetch;
      const resendPost205 = await POST(makeOneClickPost(token));
      assert.equal(resendPost205.status, 502);
      assert.equal(
        ((await resendPost205.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );

      let callNum = 0;
      globalThis.fetch = (async () => {
        callNum += 1;
        return callNum === 1
          ? new Response(null, { status: 409 })
          : new Response(null, { status: 205 });
      }) as typeof fetch;
      const resendPatch205 = await POST(makeOneClickPost(token));
      assert.equal(callNum, 2);
      assert.equal(resendPatch205.status, 502);
      assert.equal(
        ((await resendPatch205.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    }

    // Tracked hostile/spoofed response objects with body.cancel() MUST fail closed (502) and cancel body
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_AUDIENCE_ID;
    process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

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
        label: 'spoofed ok: true with status: 500',
        make: (onCancel) => ({
          ok: true,
          status: 500,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'spoofed ok: true with status: 199',
        make: (onCancel) => ({
          ok: true,
          status: 199,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'spoofed ok: true with status: 300',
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
        label: 'non-boolean truthy ok: 1',
        make: (onCancel) => ({
          ok: 1,
          status: 200,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'fractional status 200.5',
        make: (onCancel) => ({
          ok: true,
          status: 200.5,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'string status "200"',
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
        label: 'Infinity status',
        make: (onCancel) => ({
          ok: true,
          status: Number.POSITIVE_INFINITY,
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
        label: 'out-of-range status 99',
        make: (onCancel) => ({
          ok: true,
          status: 99,
          body: { cancel: onCancel },
        }),
      },
      {
        label: 'out-of-range status 600',
        make: (onCancel) => ({
          ok: true,
          status: 600,
          body: { cancel: onCancel },
        }),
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
        label: 'throwing ok getter',
        make: (onCancel) =>
          Object.defineProperty(
            { status: 200, body: { cancel: onCancel } },
            'ok',
            {
              enumerable: true,
              get() {
                throw new Error('ok getter threw');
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
                throw new Error('status getter threw');
              },
            }
          ),
      },
      {
        label: 'non-Response prototype delegation',
        make: (onCancel) =>
          Object.assign(Object.create({ ok: true, status: 200 }), {
            body: { cancel: onCancel },
          }),
      },
      {
        label: 'own __proto__ property',
        make: (onCancel) => {
          const obj = JSON.parse(
            '{"__proto__":{},"ok":true,"status":200}'
          ) as Record<string, unknown>;
          obj.body = { cancel: onCancel };
          return obj;
        },
      },
    ];

    for (const { label, make } of trackedBadResponses) {
      let cancelled = false;
      globalThis.fetch = (async () =>
        make(() => {
          cancelled = true;
          return Promise.resolve();
        }) as Response) as typeof fetch;

      const res = await POST(makeOneClickPost(token));
      assert.equal(res.status, 502, `expected 502 for ${label}`);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED',
        `expected PERSIST_FAILED for ${label}`
      );
      assert.equal(cancelled, true, `must cancel unread body for ${label}`);
    }

    // Non-object / null / array / revoked Proxy responses fail closed with 502
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const badRes of [null, undefined, 200, 'ok', [], revoked.proxy]) {
      globalThis.fetch = (async () =>
        badRes as unknown as Response) as typeof fetch;
      const res = await POST(makeOneClickPost(token));
      assert.equal(res.status, 502);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    }

    // Empty object must not inherit polluted Object.prototype ok/status
    await withPollutedObjectPrototype(
      {
        ok: { value: true, configurable: true, writable: true },
        status: { value: 200, configurable: true, writable: true },
      },
      async () => {
        let cancelled = false;
        globalThis.fetch = (async () =>
          ({
            body: {
              cancel() {
                cancelled = true;
                return Promise.resolve();
              },
            },
          }) as unknown as Response) as typeof fetch;

        const res = await POST(makeOneClickPost(token));
        assert.equal(res.status, 502);
        assert.equal(cancelled, true);
      }
    );

    // Spoofed ok: true with 409/422 on Resend POST fails closed without triggering PATCH fallback
    delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
    process.env.RESEND_API_KEY = STUB_RESEND_KEY;
    process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;
    for (const spoofedStatus of [409, 422]) {
      let calls = 0;
      let cancelled = false;
      globalThis.fetch = (async () => {
        calls += 1;
        return {
          ok: true,
          status: spoofedStatus,
          body: {
            cancel() {
              cancelled = true;
              return Promise.resolve();
            },
          },
        } as unknown as Response;
      }) as typeof fetch;

      const res = await POST(makeOneClickPost(token));
      assert.equal(res.status, 502);
      assert.equal(
        calls,
        1,
        `must not invoke PATCH on spoofed ok:true/${spoofedStatus}`
      );
      assert.equal(cancelled, true);
    }
  });

  test('sequential Resend POST (409/422) -> PATCH gets independent per-request AbortControllers and full timeouts', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const token = makeLiveToken();
    process.env.RESEND_API_KEY = STUB_RESEND_KEY;
    process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;

    for (const conflictStatus of [409, 422]) {
      const capturedSignals: Array<AbortSignal | undefined> = [];
      const methods: string[] = [];
      let markPostStarted!: () => void;
      const postStarted = new Promise<void>((resolve) => {
        markPostStarted = resolve;
      });
      let markPatchStarted!: () => void;
      const patchStarted = new Promise<void>((resolve) => {
        markPatchStarted = resolve;
      });

      globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        methods.push(method);
        capturedSignals.push(init?.signal ?? undefined);
        if (method === 'POST') markPostStarted();
        else if (method === 'PATCH') markPatchStarted();
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            if (method === 'POST') {
              resolve(new Response(null, { status: conflictStatus }));
            } else {
              resolve(
                new Response(JSON.stringify({ id: 'contact_1' }), {
                  status: 200,
                })
              );
            }
          }, 6_000);
        });
      }) as typeof fetch;

      const resPromise = POST(makeOneClickPost(token));
      await postStarted;

      // Advance 6,000ms: POST resolves with 409/422 and clears its timeout
      t.mock.timers.tick(6_000);
      await patchStarted;
      assert.deepEqual(methods, ['POST', 'PATCH']);

      // Advance another 6,000ms (total 12,000ms > 8,000ms shared budget): PATCH must still succeed!
      t.mock.timers.tick(6_000);
      const res = await resPromise;
      assert.equal(
        res.status,
        200,
        `POST ${conflictStatus} (6s) -> PATCH (6s) must succeed with independent 8s timeouts`
      );
      assert.equal(capturedSignals.length, 2);
      assert.ok(capturedSignals[0] instanceof AbortSignal);
      assert.ok(capturedSignals[1] instanceof AbortSignal);
      assert.notEqual(capturedSignals[0], capturedSignals[1]);
      assert.equal(capturedSignals[0].aborted, false);
      assert.equal(capturedSignals[1].aborted, false);

      // Advancing further past UPSTREAM_TIMEOUT_MS must NOT abort either signal (clearTimeout ran in finally)
      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS + 2_000);
      assert.equal(capturedSignals[0].aborted, false);
      assert.equal(capturedSignals[1].aborted, false);
    }
  });

  test('stalled Resend POST, Resend PATCH, and webhook POST abort cleanly at UPSTREAM_TIMEOUT_MS with late cleanup and zero unhandledRejection', async (t) => {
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

    const token = makeLiveToken();

    // Case 1: Stalled Resend POST ignores signal, then resolves late with unread body
    {
      process.env.RESEND_API_KEY = STUB_RESEND_KEY;
      process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;

      let capturedSignal: AbortSignal | undefined;
      let resolveFetch!: (res: Response) => void;
      let markPostStarted!: () => void;
      const postStarted = new Promise<void>((resolve) => {
        markPostStarted = resolve;
      });
      let lateCancelled = false;
      let calls = 0;

      globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        capturedSignal = init?.signal ?? undefined;
        markPostStarted();
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }) as typeof fetch;

      const resPromise = POST(makeOneClickPost(token));
      await postStarted;
      assert.equal(capturedSignal?.aborted, false);

      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS - 1);
      await flushMicrotasks();
      assert.equal(capturedSignal?.aborted, false);

      t.mock.timers.tick(1);
      const res = await resPromise;
      assert.equal(res.status, 502);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
      assert.equal(calls, 1);
      assert.equal(capturedSignal?.aborted, true);

      resolveFetch({
        ok: true,
        status: 200,
        body: {
          cancel() {
            lateCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
      await flushMicrotasks();
      assert.equal(lateCancelled, true);
    }

    // Case 2: Resend POST returns 409, Resend PATCH stalls and later rejects -> zero unhandledRejection
    {
      process.env.RESEND_API_KEY = STUB_RESEND_KEY;
      process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;

      const signals: Array<AbortSignal | undefined> = [];
      let rejectPatch!: (err: unknown) => void;
      let markPatchStarted!: () => void;
      const patchStarted = new Promise<void>((resolve) => {
        markPatchStarted = resolve;
      });

      globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        if (init?.method === 'POST') {
          return Promise.resolve(new Response(null, { status: 409 }));
        }
        markPatchStarted();
        return new Promise<Response>((_resolve, reject) => {
          rejectPatch = reject;
        });
      }) as typeof fetch;

      const resPromise = POST(makeOneClickPost(token));
      await patchStarted;
      assert.equal(signals.length, 2);
      assert.equal(signals[0]?.aborted, false);
      assert.equal(signals[1]?.aborted, false);

      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS);
      const res = await resPromise;
      assert.equal(res.status, 502);
      assert.equal(
        signals[0]?.aborted,
        false,
        'POST signal must stay unaborted'
      );
      assert.equal(
        signals[1]?.aborted,
        true,
        'PATCH signal must abort at timeout'
      );

      rejectPatch(new Error('late PATCH socket close'));
    }

    // Case 3: Stalled webhook POST aborts at timeout and cleans up late response
    {
      delete process.env.RESEND_API_KEY;
      delete process.env.RESEND_AUDIENCE_ID;
      process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

      let hookSignal: AbortSignal | undefined;
      let resolveHook!: (res: Response) => void;
      let markHookStarted!: () => void;
      const hookStarted = new Promise<void>((resolve) => {
        markHookStarted = resolve;
      });
      let lateCancelled = false;

      globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
        hookSignal = init?.signal ?? undefined;
        markHookStarted();
        return new Promise<Response>((resolve) => {
          resolveHook = resolve;
        });
      }) as typeof fetch;

      const resPromise = POST(makeOneClickPost(token));
      await hookStarted;
      assert.equal(hookSignal?.aborted, false);

      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS);
      const res = await resPromise;
      assert.equal(res.status, 502);
      assert.equal(hookSignal?.aborted, true);

      resolveHook({
        ok: true,
        status: 200,
        body: {
          cancel() {
            lateCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
      await flushMicrotasks();
      assert.equal(lateCancelled, true);
    }

    // Case 4: Unsolicited AbortError before timeout fails closed with 502 and clears timer
    {
      delete process.env.RESEND_API_KEY;
      delete process.env.RESEND_AUDIENCE_ID;
      process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

      let hookSignal: AbortSignal | undefined;
      globalThis.fetch = (async (
        _url: RequestInfo | URL,
        init?: RequestInit
      ) => {
        hookSignal = init?.signal ?? undefined;
        const abortErr = new Error('unsolicited upstream abort');
        abortErr.name = 'AbortError';
        throw abortErr;
      }) as typeof fetch;

      const res = await POST(makeOneClickPost(token));
      assert.equal(res.status, 502);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
      assert.equal(hookSignal?.aborted, false);

      t.mock.timers.tick(UPSTREAM_TIMEOUT_MS + 1_000);
      assert.equal(
        hookSignal?.aborted,
        false,
        'unsolicited AbortError must still clearTimeout in finally'
      );
    }

    await flushRejectionQueue();
    assert.deepEqual(unhandled, []);
  });

  test('guards throwing request.body getter, non-object body, and hostile stream step objects in readBoundedRawBody', async () => {
    const token = makeLiveToken();
    process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

    // 1. Throwing request.body getter returns 400 (never 500) for both JSON and form POST
    {
      const jsonReq = {
        url: 'https://rate.vn/api/v1/rate/watchlist/unsubscribe',
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/json',
          origin: 'https://rate.vn',
          host: 'rate.vn',
          'sec-fetch-site': 'same-origin',
          'x-forwarded-for': nextTestIp(),
        }),
        get body() {
          throw new Error('hostile request.body getter');
        },
      } as unknown as NextRequest;

      const jsonRes = await POST(jsonReq);
      assert.equal(jsonRes.status, 400);
      assert.equal(
        ((await jsonRes.json()) as { code?: string }).code,
        'INVALID_BODY'
      );

      const formReq = {
        url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': nextTestIp(),
        }),
        get body() {
          throw new Error('hostile request.body getter');
        },
      } as unknown as NextRequest;

      const formRes = await POST(formReq);
      assert.equal(formRes.status, 400);
      assert.equal(
        ((await formRes.json()) as { code?: string }).code,
        'INVALID_ONE_CLICK_BODY'
      );
    }

    // 2. Non-object/array body or missing getReader or body:null with positive Content-Length -> 400
    for (const badBody of [
      'raw-string',
      42,
      [],
      { getReader: 'not-a-fn' },
      { getReader: () => null },
      { getReader: () => ({}) },
    ]) {
      const req = {
        url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': nextTestIp(),
        }),
        body: badBody,
      } as unknown as NextRequest;
      const res = await POST(req);
      assert.equal(res.status, 400);
    }

    {
      const mismatchReq = {
        url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': '26',
          'x-forwarded-for': nextTestIp(),
        }),
        body: null,
      } as unknown as NextRequest;
      const res = await POST(mismatchReq);
      assert.equal(res.status, 400);
    }

    // 3. Hostile stream steps: non-plain prototype, own __proto__, missing/non-boolean done, write-only/throwing accessors
    const hostileSteps: Array<{ label: string; step: unknown }> = [
      {
        label: 'delegated prototype step',
        step: Object.create({ done: true }),
      },
      {
        label: 'own __proto__ step',
        step: JSON.parse('{"__proto__":{},"done":true}'),
      },
      {
        label: 'missing done',
        step: { value: new Uint8Array([1]) },
      },
      {
        label: 'non-boolean done string',
        step: { done: 'true', value: undefined },
      },
      {
        label: 'write-only done accessor',
        step: Object.defineProperty({ value: new Uint8Array([1]) }, 'done', {
          enumerable: true,
          set() {},
        }),
      },
      {
        label: 'throwing done getter',
        step: Object.defineProperty({ value: new Uint8Array([1]) }, 'done', {
          enumerable: true,
          get() {
            throw new Error('done getter threw');
          },
        }),
      },
      {
        label: 'missing value when done: false',
        step: { done: false },
      },
      {
        label: 'write-only value accessor',
        step: Object.defineProperty({ done: false }, 'value', {
          enumerable: true,
          set() {},
        }),
      },
      {
        label: 'throwing value getter',
        step: Object.defineProperty({ done: false }, 'value', {
          enumerable: true,
          get() {
            throw new Error('value getter threw');
          },
        }),
      },
    ];

    for (const { label, step } of hostileSteps) {
      const stream = createStaticStepStream(step);
      const req = {
        url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': nextTestIp(),
        }),
        body: stream.body,
      } as unknown as NextRequest;

      const res = await POST(req);
      assert.equal(res.status, 400, `hostile step (${label}) must return 400`);
      assert.equal(
        stream.readCount(),
        1,
        `hostile step (${label}) must stop after 1 read`
      );
      assert.deepEqual(
        stream.events,
        ['read', 'cancel', 'releaseLock'],
        `hostile step (${label}) must cancel and releaseLock`
      );
    }

    // 4. Polluted Object.prototype.done / Object.prototype.value must not spoof empty stream steps
    await withPollutedObjectPrototype(
      {
        done: { value: true, configurable: true, writable: true },
        value: {
          value: new TextEncoder().encode('List-Unsubscribe=One-Click'),
          configurable: true,
          writable: true,
        },
      },
      async () => {
        const stream = createStaticStepStream({});
        const req = {
          url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
          method: 'POST',
          headers: new Headers({
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': nextTestIp(),
          }),
          body: stream.body,
        } as unknown as NextRequest;

        const res = await POST(req);
        assert.equal(res.status, 400);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }
    );

    // 5. Shadowed byteLength getter on oversized Uint8Array cannot bypass 4096-byte cap
    {
      const hugeChunk = new Uint8Array(5000);
      Object.defineProperty(hugeChunk, 'byteLength', {
        get() {
          return 0;
        },
      });
      const stream = createStaticStepStream({ done: false, value: hugeChunk });
      const req = {
        url: `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`,
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': nextTestIp(),
        }),
        body: stream.body,
      } as unknown as NextRequest;

      const res = await POST(req);
      assert.equal(res.status, 413);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PAYLOAD_TOO_LARGE'
      );
      assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
    }
  });

  test('guards process.env reads against Object.prototype pollution while preserving webhook-only mode and webhookPayload integrity', async () => {
    const token = makeLiveToken();

    // 1. Unset secret must NOT inherit polluted Object.prototype.RATE_ALERT_UNSUBSCRIBE_SECRET
    delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    await withPollutedObjectPrototype(
      {
        RATE_ALERT_UNSUBSCRIBE_SECRET: {
          value: TEST_SECRET,
          configurable: true,
          writable: true,
        },
      },
      async () => {
        const getRes = await GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`
          )
        );
        assert.equal(getRes.status, 503);

        const postRes = await POST(makeOneClickPost(token));
        assert.equal(postRes.status, 503);
      }
    );

    // 2. Webhook-only config succeeds even when Object.prototype is polluted with Resend env vars,
    //    VERCEL, APP_PUBLIC_URL, VERCEL_URL, and webhook payload keys (event, unsubscribedAt, polluted).
    process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
    process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_AUDIENCE_ID;
    delete process.env.VERCEL;
    delete process.env.APP_PUBLIC_URL;

    const calledUrls: string[] = [];
    let capturedBody = '';
    let capturedSig = '';

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calledUrls.push(url);
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      capturedSig =
        new Headers(init?.headers).get('x-rate-unsubscribe-signature') ?? '';
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    await withPollutedObjectPrototype(
      {
        RESEND_API_KEY: {
          value: STUB_RESEND_KEY,
          configurable: true,
          writable: true,
        },
        RESEND_AUDIENCE_ID: {
          value: STUB_RESEND_AUDIENCE,
          configurable: true,
          writable: true,
        },
        VERCEL: {
          value: '1',
          configurable: true,
          writable: true,
        },
        APP_PUBLIC_URL: {
          value: 'https://evil.example',
          configurable: true,
          writable: true,
        },
        VERCEL_URL: {
          value: 'evil.vercel.app',
          configurable: true,
          writable: true,
        },
        event: {
          value: 'hijacked-event',
          configurable: true,
          writable: true,
        },
        unsubscribedAt: {
          value: '1970-01-01T00:00:00.000Z',
          configurable: true,
          writable: true,
        },
        polluted: {
          value: 'should-not-leak',
          configurable: true,
          writable: true,
        },
      },
      async () => {
        // GET redirect origin ignores polluted Object.prototype.APP_PUBLIC_URL
        const getRes = await GET(
          new NextRequest(
            `https://evil.example/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(token)}`
          )
        );
        assert.equal(getRes.status, 303);
        assert.equal(
          getRes.headers.get('location'),
          `https://rate.vn/watchlist?unsubscribe=${encodeURIComponent(token)}`
        );

        // Polluted Object.prototype.VERCEL='1' must NOT allow spoofed X-Forwarded-Host CSRF bypass
        const spoofedCsrfRes = await POST(
          makeSameOriginJsonPost(JSON.stringify({ token }), {
            origin: 'https://evil.example',
            'x-forwarded-host': 'evil.example',
          })
        );
        assert.equal(spoofedCsrfRes.status, 403);
        assert.equal(calledUrls.length, 0);

        // Valid webhook-only POST calls ONLY webhook (not polluted Resend) and emits verified payload + HMAC
        const okRes = await POST(
          makeSameOriginJsonPost(JSON.stringify({ token }))
        );
        assert.equal(okRes.status, 200);
        assert.deepEqual(calledUrls, [WEBHOOK_URL]);

        const expectedSig =
          'sha256=' +
          createHmac('sha256', TEST_SECRET)
            .update(capturedBody, 'utf8')
            .digest('hex');
        assert.equal(capturedSig, expectedSig);

        const parsed = JSON.parse(capturedBody) as Record<string, unknown>;
        assert.equal(parsed.event, 'price_alert.unsubscribed');
        assert.equal(parsed.email, 'wave157-buyer@example.com');
        assert.equal(typeof parsed.unsubscribedAt, 'string');
        assert.notEqual(parsed.unsubscribedAt, '1970-01-01T00:00:00.000Z');
      }
    );
  });
});
