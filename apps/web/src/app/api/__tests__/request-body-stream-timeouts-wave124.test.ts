import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NextRequest } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
} from '@/server/rate/review-requests';
import { handleEmailPreferencesPatch } from '@/lib/email/email-preferences-handler';
import { handleEmailUnsubscribePost } from '@/lib/email/email-unsubscribe-handler';
import { signEmailUnsubscribeToken } from '@/lib/email/email-unsubscribe-token';
import { handleOnboardingWelcomePost } from '@/lib/email/onboarding-welcome-handler';
import { POST as postWatchlistUnsubscribe } from '@/app/api/v1/rate/watchlist/unsubscribe/route';
import { POST as postCspReport } from '@/app/api/csp-report/route';
import { POST as postWatchRequest } from '@/app/api/v1/rate/requests/[id]/watch/route';

Object.assign(globalThis, { AsyncLocalStorage });

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../../..');

const BODY_READ_TIMEOUT_MS = 5_000;
const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_BREVO_KEY = ['xkeysib', 'synthetic', 'wave124', 'key'].join('-');
const TEST_WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const TEST_REQUEST_ID = '22222222-3333-4444-8555-666666666666';

const ALLOW_ALL_LIMITER = { allow: () => true };
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

const MALFORMED_STEPS: ReadonlyArray<{ label: string; step: unknown }> = [
  { label: 'null', step: null },
  { label: 'undefined', step: undefined },
  { label: 'string', step: 'not-an-object' },
  { label: 'number', step: 42 },
  { label: 'array', step: [false, new Uint8Array([1, 2])] },
];

const NON_UINT8_CHUNKS: ReadonlyArray<{ label: string; value: unknown }> = [
  { label: 'string', value: '{"watch":true}' },
  { label: 'null', value: null },
  { label: 'plain-object', value: { watch: true } },
  { label: 'number-array', value: [123, 125] },
];

type PostTimeoutRejectionMode = 'reject_in_cancel' | 'reject_after_response';

let uniqueIpCounter = 1;
function nextSyntheticIp(): string {
  const octet = uniqueIpCounter;
  uniqueIpCounter += 1;
  return `198.51.100.${(octet % 250) + 1}`;
}

function makeFakeUser(): User {
  return {
    id: TEST_USER_ID,
    email: 'wave124-buyer@example.com',
    email_confirmed_at: '2026-12-20T00:00:00.000Z',
    user_metadata: { full_name: 'Wave 124 Tester' },
    app_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-20T00:00:00.000Z',
  } as User;
}

function makeAuthOk(
  rateClient: AuthenticatedRateRequest['rateClient'] = {} as AuthenticatedRateRequest['rateClient']
): AuthenticatedRateRequest {
  const user = makeFakeUser();
  return {
    ok: true,
    userId: user.id,
    email: user.email ?? null,
    user,
    rateClient,
  };
}

function makeEmailUnsubToken(): string {
  return signEmailUnsubscribeToken(
    {
      uid: TEST_USER_ID,
      purpose: 'onboarding',
      iat: 1_766_000_000,
    },
    TEST_SECRET
  );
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

function createStalledRejectingStream(mode: PostTimeoutRejectionMode): {
  body: ReadableStream<Uint8Array>;
  events: string[];
  triggerLateReject: () => void;
} {
  const events: string[] = [];
  let rejectRead: ((reason?: unknown) => void) | null = null;
  let rejected = false;

  const triggerLateReject = () => {
    if (rejected || !rejectRead) return;
    rejected = true;
    rejectRead(new Error(`simulated post-timeout read rejection (${mode})`));
  };

  const body = {
    getReader() {
      return {
        read() {
          events.push('read');
          return new Promise<ReadableStreamReadResult<Uint8Array>>(
            (_resolve, reject) => {
              rejectRead = reject;
            }
          );
        },
        cancel() {
          events.push('cancel');
          if (mode === 'reject_in_cancel') {
            triggerLateReject();
          }
          return Promise.reject(new Error('simulated cancel rejection'));
        },
        releaseLock() {
          events.push('releaseLock');
        },
      };
    },
  } as unknown as ReadableStream<Uint8Array>;

  return { body, events, triggerLateReject };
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
          if (reads > 5) {
            throw new Error('infinite stream read loop detected');
          }
          return step;
        },
        cancel() {
          events.push('cancel');
          return new Promise<void>(() => {});
        },
        releaseLock() {
          events.push('releaseLock');
        },
      };
    },
  } as unknown as ReadableStream<Uint8Array>;

  return {
    body,
    events,
    readCount: () => reads,
  };
}

function makeStreamRequest(
  url: string,
  headers: Record<string, string>,
  body: ReadableStream<Uint8Array>
): NextRequest {
  return {
    url,
    method: 'POST',
    headers: new Headers(headers),
    body,
  } as unknown as NextRequest;
}

describe('Wave 124 static guards for bounded body stream reads (DOS/Rate#5054)', () => {
  test('all 6 scoped handlers use BODY_READ_TIMEOUT_MS, pre-attached catch, and no raw reader.cancel(', () => {
    const scopedFiles = [
      'lib/email/email-preferences-handler.ts',
      'lib/email/email-unsubscribe-handler.ts',
      'lib/email/onboarding-welcome-handler.ts',
      'app/api/v1/rate/watchlist/unsubscribe/route.ts',
      'app/api/csp-report/route.ts',
      'app/api/v1/rate/requests/[id]/watch/route.ts',
    ];

    for (const rel of scopedFiles) {
      const src = fs.readFileSync(path.join(webSrcDir, rel), 'utf8');
      assert.match(
        src,
        /const BODY_READ_TIMEOUT_MS = 5_000;/,
        `${rel}: must define 5,000ms BODY_READ_TIMEOUT_MS`
      );
      assert.match(
        src,
        /Promise\.resolve\(reader\.read\(\)\)/,
        `${rel}: must wrap reader.read() in Promise.resolve(...)`
      );
      assert.match(
        src,
        /void readPromise\.catch\(\(\) => \{\}\);/,
        `${rel}: must pre-attach .catch(() => {}) on readPromise before Promise.race`
      );
      assert.match(
        src,
        /\bcancelStreamReaderBestEffort\(reader\)/,
        `${rel}: must use cancelStreamReaderBestEffort`
      );
      assert.match(
        src,
        /\breleaseStreamReaderLockBestEffort\(reader\)/,
        `${rel}: must use releaseStreamReaderLockBestEffort`
      );
      assert.equal(
        /\breader\.cancel\s*\(/.test(src),
        false,
        `${rel}: must not contain raw reader.cancel( calls`
      );
    }

    const watchSrc = fs.readFileSync(
      path.join(webSrcDir, 'app/api/v1/rate/requests/[id]/watch/route.ts'),
      'utf8'
    );
    assert.match(
      watchSrc,
      /Promise\.resolve\(request\.text\(\)\)/,
      'requests/[id]/watch/route.ts must wrap request.text() in Promise.resolve(...)'
    );
    assert.match(
      watchSrc,
      /void textPromise\.catch\(\(\) => \{\}\);/,
      'requests/[id]/watch/route.ts must pre-attach .catch(() => {}) on textPromise'
    );
  });
});

describe('Wave 124 zero unhandledRejection on timeout across all 6 endpoints (DOS/Rate#5054)', () => {
  let prevWatchlistSecret: string | undefined;

  beforeEach(() => {
    prevWatchlistSecret = process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  afterEach(() => {
    if (prevWatchlistSecret === undefined) {
      delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    } else {
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = prevWatchlistSecret;
    }
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  for (const mode of ['reject_in_cancel', 'reject_after_response'] as const) {
    test(`zero unhandledRejection on post-timeout read rejection (${mode}) across all 6 handlers`, async (t) => {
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

      const emailToken = makeEmailUnsubToken();

      // 1. PATCH /api/v1/rate/email/preferences
      {
        const stream = createStalledRejectingStream(mode);
        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/email/preferences',
          {
            authorization: 'Bearer synthetic-token',
            'content-type': 'application/json',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const resPromise = handleEmailPreferencesPatch(req, {
          authenticate: async () => makeAuthOk(),
          preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
          patchRateLimiter: ALLOW_ALL_LIMITER,
          env: { APP_PUBLIC_URL: 'https://rate.vn' },
        });
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 400);
        const payload = (await res.json()) as { code?: string };
        assert.equal(payload.code, 'INVALID_BODY');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 2. POST /api/v1/rate/email/unsubscribe
      {
        const stream = createStalledRejectingStream(mode);
        const req = makeStreamRequest(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(emailToken)}`,
          {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const resPromise = handleEmailUnsubscribePost(req, {
          env: {
            APP_PUBLIC_URL: 'https://rate.vn',
            RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
            RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
          },
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
        });
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 400);
        const payload = (await res.json()) as { code?: string };
        assert.equal(payload.code, 'INVALID_ONE_CLICK_BODY');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 3. POST /api/v1/rate/onboarding/welcome
      {
        const stream = createStalledRejectingStream(mode);
        let claimedLocale: unknown = null;
        const rateClient = {
          async rpc(fn: string, args: Record<string, unknown>) {
            if (fn === 'claim_onboarding_email') {
              claimedLocale = args.p_locale;
              return {
                data: { claimed: false, claim_nonce: null, status: 'sent' },
                error: null,
              };
            }
            return { data: null, error: null };
          },
        } as unknown as AuthenticatedRateRequest['rateClient'];

        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/onboarding/welcome',
          {
            'content-type': 'application/json',
            cookie: 'NEXT_LOCALE=en',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const resPromise = handleOnboardingWelcomePost(req, {
          authenticate: async () => makeAuthOk(rateClient),
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          env: {
            APP_PUBLIC_URL: 'https://rate.vn',
            RATE_ONBOARDING_EMAIL_ENABLED: 'true',
            BREVO_API_KEY: TEST_BREVO_KEY,
            RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
            RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
          },
        });
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 200);
        assert.equal(claimedLocale, 'en');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 4. POST /api/v1/rate/watchlist/unsubscribe
      {
        const stream = createStalledRejectingStream(mode);
        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=synthetic',
          {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const resPromise = postWatchlistUnsubscribe(req);
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 400);
        const payload = (await res.json()) as { code?: string };
        assert.equal(payload.code, 'INVALID_ONE_CLICK_BODY');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 5. POST /api/csp-report
      {
        const stream = createStalledRejectingStream(mode);
        const req = makeStreamRequest(
          'https://rate.vn/api/csp-report',
          {
            'content-type': 'application/csp-report',
          },
          stream.body
        );
        const resPromise = postCspReport(req);
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 204);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 6. POST /api/v1/rate/requests/[id]/watch (stream body)
      {
        setReviewRequestsTestOverrides({
          authenticate: async () => makeAuthOk(),
        });
        const stream = createStalledRejectingStream(mode);
        const req = makeStreamRequest(
          `https://rate.vn/api/v1/rate/requests/${TEST_REQUEST_ID}/watch`,
          {
            'content-type': 'application/json',
          },
          stream.body
        );
        const resPromise = postWatchRequest(req, {
          params: Promise.resolve({ id: TEST_REQUEST_ID }),
        });
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS - 1);
        await flushMicrotasks();
        assert.deepEqual(
          stream.events,
          ['read'],
          'must not abort before BODY_READ_TIMEOUT_MS'
        );
        t.mock.timers.tick(1);
        const res = await resPromise;
        if (mode === 'reject_after_response') {
          stream.triggerLateReject();
        }
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 6b. POST /api/v1/rate/requests/[id]/watch (request.text() fallback when body is null)
      {
        resetReviewRequestsRateLimitersForTests();
        setReviewRequestsTestOverrides({
          authenticate: async () => makeAuthOk(),
        });
        const deferred: { reject?: (reason?: unknown) => void } = {};
        const req = {
          url: `https://rate.vn/api/v1/rate/requests/${TEST_REQUEST_ID}/watch`,
          method: 'POST',
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text() {
            return new Promise<string>((_resolve, reject) => {
              deferred.reject = reject;
            });
          },
        } as unknown as NextRequest;

        const resPromise = postWatchRequest(req, {
          params: Promise.resolve({ id: TEST_REQUEST_ID }),
        });
        await flushMicrotasks();
        t.mock.timers.tick(BODY_READ_TIMEOUT_MS);
        const res = await resPromise;
        deferred.reject?.(
          new Error('simulated post-timeout request.text() reject')
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
      }

      await flushRejectionQueue();
      assert.deepEqual(
        unhandled,
        [],
        `Expected zero unhandledRejection events, got ${unhandled.length}`
      );
    });
  }
});

describe('Wave 124 malformed stream steps and non-Uint8Array chunk guards (DOS/Rate#5054)', () => {
  let prevWatchlistSecret: string | undefined;

  beforeEach(() => {
    prevWatchlistSecret = process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  afterEach(() => {
    if (prevWatchlistSecret === undefined) {
      delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    } else {
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = prevWatchlistSecret;
    }
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  test('all 6 handlers cancel and fail closed on malformed non-object or array stream steps', async () => {
    const emailToken = makeEmailUnsubToken();

    for (const { label, step } of MALFORMED_STEPS) {
      // 1. email-preferences
      {
        const stream = createStaticStepStream(step);
        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/email/preferences',
          {
            authorization: 'Bearer synthetic-token',
            'content-type': 'application/json',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const res = await handleEmailPreferencesPatch(req, {
          authenticate: async () => makeAuthOk(),
          preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
          patchRateLimiter: ALLOW_ALL_LIMITER,
          env: { APP_PUBLIC_URL: 'https://rate.vn' },
        });
        assert.equal(res.status, 400, `email-preferences malformed ${label}`);
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 2. email-unsubscribe
      {
        const stream = createStaticStepStream(step);
        const req = makeStreamRequest(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(emailToken)}`,
          {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const res = await handleEmailUnsubscribePost(req, {
          env: {
            APP_PUBLIC_URL: 'https://rate.vn',
            RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
            RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
          },
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
        });
        assert.equal(res.status, 400, `email-unsubscribe malformed ${label}`);
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 3. onboarding-welcome
      {
        const stream = createStaticStepStream(step);
        let claimedLocale: unknown = null;
        const rateClient = {
          async rpc(fn: string, args: Record<string, unknown>) {
            if (fn === 'claim_onboarding_email') {
              claimedLocale = args.p_locale;
              return {
                data: { claimed: false, claim_nonce: null, status: 'sent' },
                error: null,
              };
            }
            return { data: null, error: null };
          },
        } as unknown as AuthenticatedRateRequest['rateClient'];

        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/onboarding/welcome',
          {
            'content-type': 'application/json',
            cookie: 'NEXT_LOCALE=vi',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const res = await handleOnboardingWelcomePost(req, {
          authenticate: async () => makeAuthOk(rateClient),
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          env: {
            APP_PUBLIC_URL: 'https://rate.vn',
            RATE_ONBOARDING_EMAIL_ENABLED: 'true',
            BREVO_API_KEY: TEST_BREVO_KEY,
            RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
            RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
          },
        });
        assert.equal(res.status, 200, `onboarding-welcome malformed ${label}`);
        assert.equal(claimedLocale, 'vi');
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 4. watchlist/unsubscribe
      {
        const stream = createStaticStepStream(step);
        const req = makeStreamRequest(
          'https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=synthetic',
          {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': nextSyntheticIp(),
          },
          stream.body
        );
        const res = await postWatchlistUnsubscribe(req);
        assert.equal(
          res.status,
          400,
          `watchlist/unsubscribe malformed ${label}`
        );
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 5. csp-report
      {
        const stream = createStaticStepStream(step);
        const req = makeStreamRequest(
          'https://rate.vn/api/csp-report',
          {
            'content-type': 'application/csp-report',
          },
          stream.body
        );
        const res = await postCspReport(req);
        assert.equal(res.status, 204, `csp-report malformed ${label}`);
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // 6. requests/[id]/watch
      {
        resetReviewRequestsRateLimitersForTests();
        setReviewRequestsTestOverrides({
          authenticate: async () => makeAuthOk(),
        });
        const stream = createStaticStepStream(step);
        const req = makeStreamRequest(
          `https://rate.vn/api/v1/rate/requests/${TEST_REQUEST_ID}/watch`,
          {
            'content-type': 'application/json',
          },
          stream.body
        );
        const res = await postWatchRequest(req, {
          params: Promise.resolve({ id: TEST_REQUEST_ID }),
        });
        assert.equal(res.status, 400, `requests/[id]/watch malformed ${label}`);
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }
    }
  });

  test('/api/v1/rate/requests/[id]/watch and /api/csp-report reject non-Uint8Array chunks immediately without looping', async () => {
    for (const { label, value } of NON_UINT8_CHUNKS) {
      // requests/[id]/watch
      {
        resetReviewRequestsRateLimitersForTests();
        setReviewRequestsTestOverrides({
          authenticate: async () => makeAuthOk(),
        });
        const stream = createStaticStepStream({ done: false, value });
        const req = makeStreamRequest(
          `https://rate.vn/api/v1/rate/requests/${TEST_REQUEST_ID}/watch`,
          {
            'content-type': 'application/json',
          },
          stream.body
        );
        const res = await postWatchRequest(req, {
          params: Promise.resolve({ id: TEST_REQUEST_ID }),
        });
        assert.equal(
          res.status,
          400,
          `watch route must fail closed with 400 on non-Uint8Array chunk (${label})`
        );
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(
          stream.readCount(),
          1,
          `watch route must stop after 1 read on non-Uint8Array chunk (${label})`
        );
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }

      // csp-report
      {
        const stream = createStaticStepStream({ done: false, value });
        const req = makeStreamRequest(
          'https://rate.vn/api/csp-report',
          {
            'content-type': 'application/csp-report',
          },
          stream.body
        );
        const res = await postCspReport(req);
        assert.equal(
          res.status,
          204,
          `csp-report must fail closed with 204 on non-Uint8Array chunk (${label})`
        );
        assert.equal(stream.readCount(), 1);
        assert.deepEqual(stream.events, ['read', 'cancel', 'releaseLock']);
      }
    }
  });

  test('/api/v1/rate/requests/[id]/watch fails closed with 400 on non-string request.text() fallback', async () => {
    for (const badText of [null, undefined, 123, {}] as unknown[]) {
      resetReviewRequestsRateLimitersForTests();
      setReviewRequestsTestOverrides({
        authenticate: async () => makeAuthOk(),
      });
      const req = {
        url: `https://rate.vn/api/v1/rate/requests/${TEST_REQUEST_ID}/watch`,
        method: 'POST',
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        async text() {
          return badText as string;
        },
      } as unknown as NextRequest;

      const res = await postWatchRequest(req, {
        params: Promise.resolve({ id: TEST_REQUEST_ID }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    }
  });
});
