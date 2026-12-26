import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NextRequest } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  cancelStreamReaderBestEffort,
  releaseStreamReaderLockBestEffort,
} from '../fetch-response';
import { POST as postCspReport } from '@/app/api/csp-report/route';
import { POST as postRequestWatch } from '@/app/api/v1/rate/requests/[id]/watch/route';
import { POST as postWatchlistUnsubscribe } from '@/app/api/v1/rate/watchlist/unsubscribe/route';
import { handleEmailPreferencesPatch } from '@/lib/email/email-preferences-handler';
import { handleEmailUnsubscribePost } from '@/lib/email/email-unsubscribe-handler';
import { signEmailUnsubscribeToken } from '@/lib/email/email-unsubscribe-token';
import { handleOnboardingWelcomePost } from '@/lib/email/onboarding-welcome-handler';
import {
  ASSISTANT_SESSION_TOKEN_HEADER,
  RATE_AI_ANON_COOKIE,
  createAssistantQuotaLimiters,
  handleAssistantSendMessage,
  resolveAssistantConfig,
  signAnonVisitorCookie,
  signAssistantSessionToken,
} from '@/server/rate/assistant-dosclaw';
import {
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
} from '@/server/rate/review-requests';
import {
  MAX_PLAYGROUND_RESPONSE_BYTES,
  executePlaygroundRequest,
} from '@/components/developers/ApiPlaygroundClient';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../..');

const WAVE_120_TARGET_FILES = [
  'app/api/csp-report/route.ts',
  'app/api/v1/rate/requests/[id]/watch/route.ts',
  'app/api/v1/rate/watchlist/unsubscribe/route.ts',
  'lib/email/email-preferences-handler.ts',
  'lib/email/email-unsubscribe-handler.ts',
  'lib/email/onboarding-welcome-handler.ts',
  'server/rate/assistant-dosclaw.ts',
  'components/developers/ApiPlaygroundClient.tsx',
] as const;

type CancelMode =
  'never_settle' | 'async_reject' | 'non_promise' | 'sync_throw';

const CANCEL_MODES: readonly CancelMode[] = [
  'never_settle',
  'async_reject',
  'non_promise',
  'sync_throw',
];

const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const TEST_WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const ALLOW_ALL_LIMITER = { allow: () => true };
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue;
    if (/\.test\.(?:ts|tsx)$/.test(entry.name)) continue;
    results.push(fullPath);
  }
  return results;
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function makeSyntheticReader(options: {
  readBehavior: 'oversized' | 'non_uint8' | 'read_error' | 'eof_json';
  oversizedBytes?: number;
  validJson?: string;
  cancelMode: CancelMode;
  throwOnReleaseLock?: boolean;
}) {
  const events: string[] = [];
  let delivered = false;
  const reader = {
    async read(): Promise<{ done: boolean; value?: Uint8Array }> {
      if (options.readBehavior === 'oversized') {
        return {
          done: false,
          value: new Uint8Array(options.oversizedBytes ?? 32 * 1024).fill(65),
        };
      }
      if (options.readBehavior === 'non_uint8') {
        return {
          done: false,
          value: 'not-a-uint8array' as unknown as Uint8Array,
        };
      }
      if (options.readBehavior === 'read_error') {
        throw new Error('simulated aborted stream read');
      }
      if (!delivered) {
        delivered = true;
        return {
          done: false,
          value: new TextEncoder().encode(options.validJson ?? '{}'),
        };
      }
      return { done: true, value: undefined };
    },
    cancel(): unknown {
      events.push('cancel');
      if (options.cancelMode === 'never_settle') {
        return new Promise<void>(() => {
          // Intentionally never settles
        });
      }
      if (options.cancelMode === 'async_reject') {
        return Promise.reject(new Error('simulated async cancel rejection'));
      }
      if (options.cancelMode === 'non_promise') {
        return 42;
      }
      throw new TypeError('simulated sync cancel failure');
    },
    releaseLock(): void {
      events.push('releaseLock');
      if (options.throwOnReleaseLock) {
        throw new Error('simulated releaseLock error');
      }
    },
  };
  return { reader, events };
}

function makeSyntheticRequest(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body: { getReader: () => unknown } | ReadableStream<Uint8Array>;
}): Request {
  const headerBag = new Headers(options.headers);
  const parsedUrl = new URL(options.url);
  return {
    url: options.url,
    method: options.method ?? 'POST',
    headers: headerBag,
    body: options.body,
    nextUrl: parsedUrl,
    cookies: { get: () => undefined, getAll: () => [] },
    async text() {
      return '';
    },
  } as unknown as Request;
}

function makeFakeUser(): User {
  return {
    id: TEST_USER_ID,
    email: 'buyer@example.com',
    email_confirmed_at: '2026-12-19T00:00:00.000Z',
    user_metadata: { full_name: 'Test Buyer' },
    app_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-19T00:00:00.000Z',
  } as User;
}

describe('Wave 120 static source guards for stream reader cancel and lock release', () => {
  test('zero blocking await reader.cancel(...) calls remain anywhere in apps/web/src', () => {
    const files = collectSourceFiles(webSrcDir);
    assert.ok(files.length > 50, 'expected to scan apps/web/src source files');

    const offenders: string[] = [];
    const blockingAwaitCancelRe =
      /\bawait\s+[A-Za-z_$][\w$.]*reader\w*\.cancel\s*\(/i;

    for (const filePath of files) {
      const src = fs.readFileSync(filePath, 'utf8');
      if (
        src.includes('await reader.cancel(') ||
        blockingAwaitCancelRe.test(src)
      ) {
        offenders.push(path.relative(webSrcDir, filePath));
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found blocking await reader.cancel(...) calls in: ${offenders.join(', ')}`
    );
  });

  test('all 8 Wave 120 target files use cancelStreamReaderBestEffort and releaseStreamReaderLockBestEffort with zero direct reader.cancel() calls', () => {
    for (const relPath of WAVE_120_TARGET_FILES) {
      const fullPath = path.join(webSrcDir, relPath);
      const src = fs.readFileSync(fullPath, 'utf8');

      assert.match(
        src,
        /\bcancelStreamReaderBestEffort\(/,
        `${relPath} must call cancelStreamReaderBestEffort`
      );
      assert.match(
        src,
        /\breleaseStreamReaderLockBestEffort\(/,
        `${relPath} must call releaseStreamReaderLockBestEffort`
      );
      assert.equal(
        /\breader\.cancel\s*\(/.test(src),
        false,
        `${relPath} must not contain direct reader.cancel(...) calls`
      );
    }
  });
});

describe('cancelStreamReaderBestEffort and releaseStreamReaderLockBestEffort unit behavior', () => {
  test('ignores null, undefined, missing methods, non-functions, and throwing getters', () => {
    const throwingCancel = Object.defineProperty({}, 'cancel', {
      enumerable: true,
      get() {
        throw new Error('cancel getter exploded');
      },
    }) as { cancel?: () => unknown };
    const throwingRelease = Object.defineProperty({}, 'releaseLock', {
      enumerable: true,
      get() {
        throw new Error('releaseLock getter exploded');
      },
    }) as { releaseLock?: () => unknown };

    assert.doesNotThrow(() => cancelStreamReaderBestEffort(null));
    assert.doesNotThrow(() => cancelStreamReaderBestEffort(undefined));
    assert.doesNotThrow(() => cancelStreamReaderBestEffort({}));
    assert.doesNotThrow(() =>
      cancelStreamReaderBestEffort({
        cancel: 'not-a-fn' as unknown as () => unknown,
      })
    );
    assert.doesNotThrow(() => cancelStreamReaderBestEffort(throwingCancel));

    assert.doesNotThrow(() => releaseStreamReaderLockBestEffort(null));
    assert.doesNotThrow(() => releaseStreamReaderLockBestEffort(undefined));
    assert.doesNotThrow(() => releaseStreamReaderLockBestEffort({}));
    assert.doesNotThrow(() =>
      releaseStreamReaderLockBestEffort({
        releaseLock: 123 as unknown as () => unknown,
      })
    );
    assert.doesNotThrow(() =>
      releaseStreamReaderLockBestEffort(throwingRelease)
    );
  });

  test('preserves reader this-binding and handles never-settling, async-rejecting, custom thenable, non-Promise, and sync-throwing cancel()', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // Preserves this-binding on both helpers
      let cancelThisOk = false;
      let releaseThisOk = false;
      const boundReader = {
        cancel(this: unknown) {
          cancelThisOk = this === boundReader;
          return Promise.resolve();
        },
        releaseLock(this: unknown) {
          releaseThisOk = this === boundReader;
        },
      };
      cancelStreamReaderBestEffort(boundReader);
      releaseStreamReaderLockBestEffort(boundReader);
      assert.equal(cancelThisOk, true);
      assert.equal(releaseThisOk, true);

      // Never-settling promise returns synchronously without blocking
      let neverSettleCalled = 0;
      cancelStreamReaderBestEffort({
        cancel() {
          neverSettleCalled += 1;
          return new Promise<void>(() => {});
        },
      });
      assert.equal(neverSettleCalled, 1);

      // Async-rejecting promise produces zero unhandledRejection events
      let asyncRejectCalled = 0;
      cancelStreamReaderBestEffort({
        cancel() {
          asyncRejectCalled += 1;
          return Promise.reject(new Error('stream aborted'));
        },
      });
      assert.equal(asyncRejectCalled, 1);

      // Custom thenables: async reject, sync reject, throwing .then getter, throwing .then()
      cancelStreamReaderBestEffort({
        cancel() {
          return {
            then(_onFulfilled: () => void, onRejected: (e: unknown) => void) {
              queueMicrotask(() =>
                onRejected(new Error('thenable async reject'))
              );
            },
          };
        },
      });
      cancelStreamReaderBestEffort({
        cancel() {
          return {
            then(_onFulfilled: () => void, onRejected: (e: unknown) => void) {
              onRejected(new Error('thenable sync reject'));
            },
          };
        },
      });
      cancelStreamReaderBestEffort({
        cancel() {
          return Object.defineProperty({}, 'then', {
            enumerable: true,
            get() {
              throw new Error('then getter threw');
            },
          });
        },
      });
      cancelStreamReaderBestEffort({
        cancel() {
          return {
            then() {
              throw new Error('then call threw');
            },
          };
        },
      });

      // Non-Promise return values
      for (const nonPromise of [undefined, null, 0, 42, 'ok', true, {}]) {
        let called = false;
        assert.doesNotThrow(() =>
          cancelStreamReaderBestEffort({
            cancel() {
              called = true;
              return nonPromise;
            },
          })
        );
        assert.equal(called, true);
      }

      // Sync-throwing cancel() and releaseLock()
      assert.doesNotThrow(() =>
        cancelStreamReaderBestEffort({
          cancel() {
            throw new TypeError('sync cancel boom');
          },
        })
      );
      assert.doesNotThrow(() =>
        releaseStreamReaderLockBestEffort({
          releaseLock() {
            throw new TypeError('sync releaseLock boom');
          },
        })
      );

      // Real ReadableStreamDefaultReader cancels and releases lock cleanly
      let realStreamCancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          realStreamCancelled = true;
          return new Promise<void>(() => {});
        },
      });
      const realReader = stream.getReader();
      assert.equal(stream.locked, true);
      cancelStreamReaderBestEffort(realReader);
      assert.equal(realStreamCancelled, true);
      releaseStreamReaderLockBestEffort(realReader);
      assert.equal(stream.locked, false);

      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(
        unhandledRejections,
        [],
        'cancelStreamReaderBestEffort must never emit unhandledRejection'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Wave 120 runtime handler stream cancel and finally lock release', () => {
  test('csp-report, email handlers, watchlist unsubscribe, and ApiPlaygroundClient settle promptly across all 4 cancel modes and always release reader lock', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Real ReadableStream with never-settling cancel() on csp-report POST
      let realCspCancelCalls = 0;
      const realCspOversized = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(20 * 1024).fill(65));
        },
        cancel() {
          realCspCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      const realCspRes = await raceWithTimeout(
        postCspReport(
          makeSyntheticRequest({
            url: 'https://rate.vn/api/csp-report',
            headers: { 'content-type': 'application/csp-report' },
            body: realCspOversized,
          })
        ),
        500,
        'csp-report real ReadableStream with never-settling cancel()'
      );
      assert.equal(realCspRes.status, 204);
      assert.equal(realCspCancelCalls, 1);
      assert.equal(realCspOversized.locked, false);

      // 2. csp-report synthetic readers across all 4 cancel modes + error paths
      for (const readBehavior of [
        'oversized',
        'non_uint8',
        'read_error',
      ] as const) {
        for (const cancelMode of CANCEL_MODES) {
          const { reader, events } = makeSyntheticReader({
            readBehavior,
            oversizedBytes: 20 * 1024,
            cancelMode,
          });
          const res = await raceWithTimeout(
            postCspReport(
              makeSyntheticRequest({
                url: 'https://rate.vn/api/csp-report',
                headers: { 'content-type': 'application/csp-report' },
                body: { getReader: () => reader },
              })
            ),
            500,
            `csp-report ${readBehavior}/${cancelMode}`
          );
          assert.equal(res.status, 204);
          assert.deepEqual(events, ['cancel', 'releaseLock']);
        }
      }

      // 3. email-preferences-handler PATCH across all 4 cancel modes + finally lock release
      const fakeAuth: AuthenticatedRateRequest = {
        ok: true,
        userId: TEST_USER_ID,
        email: 'buyer@example.com',
        user: makeFakeUser(),
        rateClient: {
          rpc: async () => ({
            data: [
              { marketing_opt_in: false, updated_at: '2026-12-26T00:00:00Z' },
            ],
            error: null,
          }),
        } as unknown as AuthenticatedRateRequest['rateClient'],
      };
      for (const readBehavior of [
        'oversized',
        'non_uint8',
        'read_error',
      ] as const) {
        for (const cancelMode of CANCEL_MODES) {
          const { reader, events } = makeSyntheticReader({
            readBehavior,
            oversizedBytes: 4096,
            cancelMode,
          });
          const res = await raceWithTimeout(
            handleEmailPreferencesPatch(
              makeSyntheticRequest({
                url: 'https://rate.vn/api/v1/rate/email/preferences',
                method: 'PATCH',
                headers: {
                  'content-type': 'application/json',
                  origin: 'https://rate.vn',
                  host: 'rate.vn',
                  'sec-fetch-site': 'same-origin',
                },
                body: { getReader: () => reader },
              }),
              {
                env: {
                  APP_PUBLIC_URL: 'https://rate.vn',
                  RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
                  RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
                },
                preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
                patchRateLimiter: ALLOW_ALL_LIMITER,
                authenticate: async () => fakeAuth,
                dnsLookup: PUBLIC_DNS_LOOKUP,
                fetchImpl: async () => new Response('ok', { status: 200 }),
              }
            ),
            500,
            `email-preferences ${readBehavior}/${cancelMode}`
          );
          assert.equal(res.status, readBehavior === 'oversized' ? 413 : 400);
          assert.deepEqual(events, ['cancel', 'releaseLock']);
        }
      }

      // 4. email-unsubscribe-handler POST across all 4 cancel modes + finally lock release
      const emailToken = signEmailUnsubscribeToken(
        { uid: TEST_USER_ID, purpose: 'onboarding', iat: 1_766_000_000 },
        TEST_SECRET
      );
      for (const readBehavior of [
        'oversized',
        'non_uint8',
        'read_error',
      ] as const) {
        for (const cancelMode of CANCEL_MODES) {
          const { reader, events } = makeSyntheticReader({
            readBehavior,
            oversizedBytes: 20 * 1024,
            cancelMode,
          });
          const res = await raceWithTimeout(
            handleEmailUnsubscribePost(
              makeSyntheticRequest({
                url: `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(emailToken)}`,
                method: 'POST',
                headers: {
                  'content-type': 'application/x-www-form-urlencoded',
                },
                body: { getReader: () => reader },
              }),
              {
                env: {
                  APP_PUBLIC_URL: 'https://rate.vn',
                  RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
                  RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
                },
                rateLimiter: ALLOW_ALL_LIMITER,
                dnsLookup: PUBLIC_DNS_LOOKUP,
                fetchImpl: async () => new Response('ok', { status: 200 }),
              }
            ),
            500,
            `email-unsubscribe ${readBehavior}/${cancelMode}`
          );
          assert.equal(res.status, readBehavior === 'oversized' ? 413 : 400);
          assert.deepEqual(events, ['cancel', 'releaseLock']);
        }
      }

      // 5. onboarding-welcome-handler POST across all 4 cancel modes + finally lock release
      for (const cancelMode of CANCEL_MODES) {
        const { reader, events } = makeSyntheticReader({
          readBehavior: 'oversized',
          oversizedBytes: 4096,
          cancelMode,
        });
        const res = await raceWithTimeout(
          handleOnboardingWelcomePost(
            makeSyntheticRequest({
              url: 'https://rate.vn/api/v1/rate/onboarding/welcome',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                origin: 'https://rate.vn',
                host: 'rate.vn',
                'sec-fetch-site': 'same-origin',
              },
              body: { getReader: () => reader },
            }),
            {
              env: {
                APP_PUBLIC_URL: 'https://rate.vn',
                RATE_ONBOARDING_EMAIL_ENABLED: 'true',
                BREVO_API_KEY: ['xkeysib', 'synthetic', 'wave120'].join('-'),
                RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
                RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
              },
              rateLimiter: ALLOW_ALL_LIMITER,
              authenticate: async () => fakeAuth,
              dnsLookup: PUBLIC_DNS_LOOKUP,
            }
          ),
          500,
          `onboarding-welcome oversized/${cancelMode}`
        );
        assert.equal(res.status, 413);
        assert.deepEqual(events, ['cancel', 'releaseLock']);
      }

      // 6. watchlist/unsubscribe POST across all 4 cancel modes + finally lock release
      const prevAlertSecret = process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
      try {
        for (const readBehavior of [
          'oversized',
          'non_uint8',
          'read_error',
        ] as const) {
          for (const cancelMode of CANCEL_MODES) {
            const { reader, events } = makeSyntheticReader({
              readBehavior,
              oversizedBytes: 20 * 1024,
              cancelMode,
            });
            const res = await raceWithTimeout(
              postWatchlistUnsubscribe(
                makeSyntheticRequest({
                  url: 'https://rate.vn/api/v1/rate/watchlist/unsubscribe',
                  method: 'POST',
                  headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                    'x-forwarded-for': '203.0.113.99',
                  },
                  body: { getReader: () => reader },
                }) as unknown as NextRequest
              ),
              500,
              `watchlist-unsubscribe ${readBehavior}/${cancelMode}`
            );
            assert.equal(res.status, readBehavior === 'oversized' ? 413 : 400);
            assert.deepEqual(events, ['cancel', 'releaseLock']);
          }
        }
      } finally {
        if (prevAlertSecret === undefined) {
          delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
        } else {
          process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = prevAlertSecret;
        }
      }

      // 7. ApiPlaygroundClient executePlaygroundRequest across all 4 cancel modes + real ReadableStream
      for (const cancelMode of CANCEL_MODES) {
        const { reader, events } = makeSyntheticReader({
          readBehavior: 'oversized',
          oversizedBytes: MAX_PLAYGROUND_RESPONSE_BYTES + 128,
          cancelMode,
        });
        const result = await raceWithTimeout(
          executePlaygroundRequest({
            method: 'GET',
            customPath: '/api/v1/rate/products?limit=1',
            requestBody: '',
            invalidPathMessage: 'Invalid path',
            connectErrorMessage: 'Connection error',
            fetchImpl: (async () =>
              ({
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: { getReader: () => reader },
              }) as unknown as Response) as typeof fetch,
          }),
          500,
          `ApiPlaygroundClient oversized/${cancelMode}`
        );
        assert.equal(result.statusCode, 200);
        assert.notEqual(result.aborted, true);
        assert.deepEqual(events, ['cancel', 'releaseLock']);
      }

      // Aborted signal mid-stream on ApiPlaygroundClient cancels without blocking and releases lock
      for (const cancelMode of CANCEL_MODES) {
        const abortController = new AbortController();
        const events: string[] = [];
        let reads = 0;
        const midStreamAbortReader = {
          async read() {
            reads += 1;
            if (reads === 1) {
              abortController.abort();
              return { done: false, value: new TextEncoder().encode('{"ok":') };
            }
            return { done: true, value: undefined };
          },
          cancel(): unknown {
            events.push('cancel');
            if (cancelMode === 'never_settle') {
              return new Promise<void>(() => {});
            }
            if (cancelMode === 'async_reject') {
              return Promise.reject(
                new Error('mid-stream abort cancel failed')
              );
            }
            if (cancelMode === 'non_promise') {
              return 'cancelled';
            }
            throw new TypeError('mid-stream abort sync cancel boom');
          },
          releaseLock(): void {
            events.push('releaseLock');
          },
        };
        const result = await raceWithTimeout(
          executePlaygroundRequest({
            method: 'GET',
            customPath: '/api/v1/rate/products?limit=1',
            requestBody: '',
            invalidPathMessage: 'Invalid path',
            connectErrorMessage: 'Connection error',
            signal: abortController.signal,
            fetchImpl: (async () =>
              ({
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: { getReader: () => midStreamAbortReader },
              }) as unknown as Response) as typeof fetch,
          }),
          500,
          `ApiPlaygroundClient mid-stream aborted/${cancelMode}`
        );
        assert.equal(result.aborted, true);
        assert.deepEqual(events, ['cancel', 'releaseLock']);
      }

      // Real ReadableStream with never-settling cancel() on ApiPlaygroundClient
      let realPlaygroundCancelCalls = 0;
      const realPlaygroundStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(
            new Uint8Array(MAX_PLAYGROUND_RESPONSE_BYTES + 64).fill(120)
          );
        },
        cancel() {
          realPlaygroundCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      const playgroundRealRes = await raceWithTimeout(
        executePlaygroundRequest({
          method: 'GET',
          customPath: '/api/v1/rate/products?limit=1',
          requestBody: '',
          invalidPathMessage: 'Invalid path',
          connectErrorMessage: 'Connection error',
          fetchImpl: (async () =>
            new Response(realPlaygroundStream, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            })) as typeof fetch,
        }),
        500,
        'ApiPlaygroundClient real ReadableStream with never-settling cancel()'
      );
      assert.equal(playgroundRealRes.statusCode, 200);
      assert.equal(realPlaygroundCancelCalls, 1);
      assert.equal(realPlaygroundStream.locked, false);

      // 8. requests/[id]/watch POST across all 4 cancel modes + finally lock release
      const watchRequestId = '22222222-3333-4444-8555-666666666666';
      setReviewRequestsTestOverrides({
        authenticate: async () => ({
          ok: true,
          userId: TEST_USER_ID,
          email: 'buyer@example.com',
          user: makeFakeUser(),
          rateClient: {} as unknown as AuthenticatedRateRequest['rateClient'],
        }),
      });
      try {
        for (const cancelMode of CANCEL_MODES) {
          const { reader, events } = makeSyntheticReader({
            readBehavior: 'oversized',
            oversizedBytes: 4096,
            cancelMode,
          });
          const res = await raceWithTimeout(
            postRequestWatch(
              makeSyntheticRequest({
                url: `https://rate.vn/api/v1/rate/requests/${watchRequestId}/watch`,
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: { getReader: () => reader },
              }) as unknown as NextRequest,
              { params: Promise.resolve({ id: watchRequestId }) }
            ),
            500,
            `requests/watch oversized/${cancelMode}`
          );
          assert.equal(res.status, 413);
          assert.deepEqual(events, ['cancel', 'releaseLock']);
        }
      } finally {
        resetReviewRequestsTestOverrides();
      }

      // 9. assistant-dosclaw SSE relay cancel() while read is pending + never-settling upstream cancel()
      const assistantEnv = {
        DOSCLAW_AGENT_API_KEY: ['dos', 'ag', 'wave120', 'test', 'key'].join(
          '_'
        ),
        DOSCLAW_AGENT_ID: 'agent_rate_shopping_01',
        DOSCLAW_API_BASE_URL: 'https://api.dos.ai',
        RATE_ASSISTANT_HMAC_SECRET: TEST_SECRET,
      };
      const assistantConfig = resolveAssistantConfig(assistantEnv);
      assert.ok(assistantConfig, 'assistant config must resolve');
      const anonId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const sessionId = 'ses_01JRateWave120SseCancelTest01';
      const anonCookie = signAnonVisitorCookie(anonId, assistantConfig.hmacKey);
      const sessionToken = signAssistantSessionToken(
        sessionId,
        `anon:${anonId}`,
        assistantConfig.hmacKey
      );
      let upstreamCancelCalls = 0;
      let firstPullDelivered = false;
      const upstreamSseStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!firstPullDelivered) {
            firstPullDelivered = true;
            controller.enqueue(
              new TextEncoder().encode(
                'event: run.started\ndata: {"type":"run.started"}\n\n'
              )
            );
            return;
          }
          // Second pull intentionally stalls so reader.read() is pending when downstream cancels
          return new Promise<void>(() => {});
        },
        cancel() {
          upstreamCancelCalls += 1;
          return new Promise<void>(() => {
            // Intentionally never settles
          });
        },
      });
      const assistantReq = new Request(
        'https://rate.vn/api/v1/rate/assistant/messages',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://rate.vn',
            host: 'rate.vn',
            'sec-fetch-site': 'same-origin',
            cookie: `${RATE_AI_ANON_COOKIE}=${anonCookie}`,
            [ASSISTANT_SESSION_TOKEN_HEADER]: sessionToken,
          },
          body: JSON.stringify({
            sessionId,
            message: 'Compare Sony WH-1000XM5 vs Bose QC Ultra',
          }),
        }
      );
      const sseRes = await raceWithTimeout(
        handleAssistantSendMessage(assistantReq, {
          env: assistantEnv,
          limiters: createAssistantQuotaLimiters(),
          resolveAuthenticatedUserId: async () => null,
          sleep: async () => {},
          emitMetric: () => {},
          fetchImpl: async () =>
            new Response(upstreamSseStream, {
              status: 200,
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            }),
        }),
        500,
        'assistant-dosclaw SSE relay open'
      );
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.body, 'SSE response must expose a body stream');
      const downstreamReader = sseRes.body.getReader();
      // Read the first SSE event, then trigger a pending second pull before cancelling
      const firstEvent = await raceWithTimeout(
        downstreamReader.read(),
        500,
        'assistant-dosclaw SSE first event'
      );
      assert.equal(firstEvent.done, false);
      const pendingSecondRead = downstreamReader.read();
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      await raceWithTimeout(
        downstreamReader.cancel(),
        500,
        'assistant-dosclaw SSE downstream cancel with never-settling upstream cancel()'
      );
      await raceWithTimeout(
        pendingSecondRead,
        500,
        'assistant-dosclaw SSE pending read settlement after cancel'
      );
      downstreamReader.releaseLock();
      assert.equal(upstreamCancelCalls, 1);
      assert.equal(upstreamSseStream.locked, false);

      // Wait briefly to ensure any rejected cancel() promises would have triggered unhandledRejection
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(
        unhandledRejections,
        [],
        'Wave 120 stream cancel handlers must never emit unhandledRejection'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
