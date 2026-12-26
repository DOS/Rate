import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  handleEmailPreferencesGet,
  handleEmailPreferencesPatch,
  type EmailPreferencesCountResult,
  type EmailPreferencesQueryResult,
  type EmailPreferencesRateClient,
  type SetEmailPreferencesRpcRow,
  type UserEmailPreferencesRow,
  type UserOnboardingEmailRow,
} from '../email-preferences-handler';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa150';
const TEST_SECRET = 'w'.repeat(32);
const TEST_WEBHOOK_URL = 'https://hooks.example.com/rate-email-unsub';

const ALLOW_LIMITER = {
  allow: () => true,
  check: () => ({
    allowed: true,
    limit: 60,
    remaining: 59,
    resetSeconds: 60,
    retryAfterSec: 0,
  }),
};

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

const VALID_UNSUB_ROW: UserEmailPreferencesRow = {
  marketing_unsubscribed_at: '2026-12-20T08:00:00.000Z',
  updated_at: '2026-12-20T08:00:00.000Z',
};

const VALID_ONBOARDING_ROW: UserOnboardingEmailRow = {
  status: 'sent',
  locale: 'en',
  sent_at: '2026-12-19T08:00:00.000Z',
  updated_at: '2026-12-19T08:00:05.000Z',
};

const VALID_RPC_ROW: SetEmailPreferencesRpcRow = {
  marketing_opt_in: false,
  marketing_unsubscribed_at: '2026-12-20T09:00:00.000Z',
  updated_at: '2026-12-20T09:00:00.000Z',
};

function makeAuth(rateClient: unknown): AuthenticatedRateRequest {
  return {
    ok: true,
    userId: USER_ID,
    email: 'member@example.com',
    user: {
      id: USER_ID,
      email: 'member@example.com',
      email_confirmed_at: '2026-12-01T00:00:00Z',
      user_metadata: { full_name: 'Test Member' },
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: rateClient as AuthenticatedRateRequest['rateClient'],
  };
}

function makePreferencesClient(opts: {
  prefsRes?: unknown;
  prefsThrow?: unknown;
  onboardingRes?: unknown;
  onboardingThrow?: unknown;
  alertsRes?: unknown;
  alertsThrow?: unknown;
  rpcRes?: unknown;
  rpcThrow?: unknown;
}): EmailPreferencesRateClient {
  const client = {
    from(table: string) {
      if (table === 'user_email_preferences') {
        const q = {
          eq: () => q,
          maybeSingle: async () => {
            if (opts.prefsThrow !== undefined) {
              throw opts.prefsThrow;
            }
            return (
              opts.prefsRes !== undefined
                ? opts.prefsRes
                : { data: VALID_UNSUB_ROW, error: null, status: 200 }
            ) as EmailPreferencesQueryResult<UserEmailPreferencesRow>;
          },
        };
        return { select: () => q };
      }
      if (table === 'user_onboarding_emails') {
        const q = {
          eq: () => q,
          maybeSingle: async () => {
            if (opts.onboardingThrow !== undefined) {
              throw opts.onboardingThrow;
            }
            return (
              opts.onboardingRes !== undefined
                ? opts.onboardingRes
                : { data: VALID_ONBOARDING_ROW, error: null, status: 200 }
            ) as EmailPreferencesQueryResult<UserOnboardingEmailRow>;
          },
        };
        return { select: () => q };
      }
      const q: Record<string, unknown> = {
        eq: () => q,
        then: (
          onFulfilled?: (value: EmailPreferencesCountResult) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          const promise = (async () => {
            if (opts.alertsThrow !== undefined) {
              throw opts.alertsThrow;
            }
            return (
              opts.alertsRes !== undefined
                ? opts.alertsRes
                : { count: 2, error: null, status: 200 }
            ) as EmailPreferencesCountResult;
          })();
          return promise.then(onFulfilled, onRejected);
        },
      };
      return { select: () => q };
    },
    async rpc() {
      if (opts.rpcThrow !== undefined) {
        throw opts.rpcThrow;
      }
      return (
        opts.rpcRes !== undefined
          ? opts.rpcRes
          : { data: [VALID_RPC_ROW], error: null, status: 200 }
      ) as EmailPreferencesQueryResult<
        SetEmailPreferencesRpcRow | SetEmailPreferencesRpcRow[]
      >;
    },
  };
  return client as unknown as EmailPreferencesRateClient;
}

function makeGetReq(): Request {
  return new Request('https://rate.vn/api/v1/rate/email/preferences', {
    method: 'GET',
    headers: { Authorization: 'Bearer test-token' },
  });
}

function makePatchReq(marketingOptIn = false): Request {
  return new Request('https://rate.vn/api/v1/rate/email/preferences', {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ marketingOptIn }),
  });
}

function makeWebhookEnv(): Record<string, string> {
  return {
    APP_PUBLIC_URL: 'https://rate.vn',
    RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
  };
}

describe('email-preferences-handler Wave 150: HTTP 205 and HEAD count status guards (DOS/Rate#5400)', () => {
  it('fails closed on HTTP 205 across all 4 PostgREST calls without reporting opted-out users as opted in', async () => {
    // 1. Primary preferences GET with 205 (null data, valid data, or PGRST205 error) -> 503
    for (const opts of [
      { prefsRes: { data: null, error: null, status: 205 } },
      { prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 205 } },
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', message: 'reset' },
          status: 205,
        },
      },
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', status: 205, message: 'reset' },
        },
      },
      {
        prefsThrow: { code: 'PGRST205', status: 205, message: 'reset' },
      },
    ]) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () => makeAuth(makePreferencesClient(opts)),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
    }

    // 2. Onboarding summary & active price alerts count with 205 degrade non-blockingly to null
    const getRes = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            onboardingRes: {
              data: VALID_ONBOARDING_ROW,
              error: null,
              status: 205,
            },
            alertsRes: { count: 4, error: null, status: 205 },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      ok?: boolean;
      schemaReady?: boolean;
      preferences?: { marketingOptIn?: boolean | null };
      onboardingEmail?: unknown;
      activePriceAlerts?: number | null;
    };
    assert.equal(getBody.ok, true);
    assert.equal(getBody.schemaReady, true);
    assert.equal(getBody.preferences?.marketingOptIn, false);
    assert.equal(getBody.onboardingEmail, null);
    assert.equal(getBody.activePriceAlerts, null);

    // 3. Onboarding PGRST205 paired with 205 must not falsely flip schemaReady to false
    const getOnboardingErr205 = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            onboardingRes: {
              data: null,
              error: { code: 'PGRST205', message: 'reset' },
              status: 205,
            },
            alertsRes: { count: 2, error: null, status: 200 },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(getOnboardingErr205.status, 200);
    const bodyOnboardingErr205 = (await getOnboardingErr205.json()) as {
      schemaReady?: boolean;
      onboardingEmail?: unknown;
    };
    assert.equal(bodyOnboardingErr205.schemaReady, true);
    assert.equal(bodyOnboardingErr205.onboardingEmail, null);

    // 4. PATCH RPC with 205 (error-less, PGRST202, 42501, or thrown) -> 503 without calling webhook
    let webhookCalled = false;
    for (const opts of [
      { rpcRes: { data: [VALID_RPC_ROW], error: null, status: 205 } },
      {
        rpcRes: {
          data: null,
          error: { code: 'PGRST202', message: 'reset' },
          status: 205,
        },
      },
      {
        rpcRes: {
          data: null,
          error: { code: '42501', message: 'reset' },
          status: 205,
        },
      },
      {
        rpcThrow: { code: 'PGRST202', status: 205, message: 'reset' },
      },
    ]) {
      const patchRes = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () => makeAuth(makePreferencesClient(opts)),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
        webhookUidRateLimiter: ALLOW_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        env: makeWebhookEnv(),
        fetchImpl: (async () => {
          webhookCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(patchRes.status, 503);
      assert.equal(patchRes.headers.get('cache-control'), 'private, no-store');
      const patchBody = (await patchRes.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(patchBody.ok, false);
      assert.equal(patchBody.code, 'PREFERENCES_UPDATE_FAILED');
    }
    assert.equal(webhookCalled, false);
  });

  it('restricts queryActivePriceAlertsCount HEAD count statuses to undefined, 200, or 206', async () => {
    // Allowed statuses preserve exact count (including 0 and >0)
    for (const [alertsRes, expectedCount] of [
      [{ count: 0, error: null }, 0],
      [{ count: 3, error: null, status: 200 }, 3],
      [{ count: 7, error: null, status: 206 }, 7],
      [{ count: 0, error: null, status: 206 }, 0],
    ] as const) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(makePreferencesClient({ alertsRes })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { activePriceAlerts?: number | null };
      assert.equal(Object.is(body.activePriceAlerts, expectedCount), true);
    }

    // Non-read 2xx statuses and Wave 128 string statuses degrade to null
    for (const status of [
      201,
      202,
      203,
      204,
      205,
      207,
      208,
      226,
      299,
      '200',
      '206',
    ]) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              alertsRes: { count: 5, error: null, status },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { activePriceAlerts?: number | null };
      assert.equal(
        body.activePriceAlerts,
        null,
        `expected activePriceAlerts=null for HEAD count status=${String(status)}`
      );
    }
  });
});

describe('email-preferences-handler Wave 150: contradictory 2xx + error envelopes (DOS/Rate#5400)', () => {
  const CONTRADICTORY_2XX_STATUSES = [200, 201, 202, 206, 299] as const;

  it('classifies contradictory 2xx + non-null error as 503 outage in GET queryUserEmailPreferences', async () => {
    for (const status of CONTRADICTORY_2XX_STATUSES) {
      for (const opts of [
        {
          prefsRes: {
            data: null,
            error: { code: '08006', message: 'db error' },
            status,
          },
        },
        {
          prefsRes: {
            data: VALID_UNSUB_ROW,
            error: { message: 'proxy error' },
            status,
          },
        },
        {
          prefsRes: {
            data: null,
            error: { code: 'PGRST205', message: 'missing relation' },
            status,
          },
        },
        {
          prefsRes: {
            data: null,
            error: { code: '08006', status, message: 'contradictory err' },
          },
        },
        {
          prefsThrow: { code: '08006', status, message: 'thrown 2xx err' },
        },
        {
          prefsThrow: Object.assign(new Error('thrown 2xx Error'), { status }),
        },
      ]) {
        const res = await handleEmailPreferencesGet(makeGetReq(), {
          authenticate: async () => makeAuth(makePreferencesClient(opts)),
          preAuthIpRateLimiter: ALLOW_LIMITER,
          getRateLimiter: ALLOW_LIMITER,
        });
        assert.equal(
          res.status,
          503,
          `expected 503 for GET contradictory 2xx status=${status}`
        );
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        const body = (await res.json()) as { ok?: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
      }
    }

    // Onboarding contradictory 200 + PGRST205 stays non-blocking (null) without downgrading schemaReady
    const resOnboarding200Err = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            onboardingRes: {
              data: null,
              error: { code: 'PGRST205', message: 'contradictory' },
              status: 200,
            },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(resOnboarding200Err.status, 200);
    const bodyOnboarding200Err = (await resOnboarding200Err.json()) as {
      schemaReady?: boolean;
      onboardingEmail?: unknown;
    };
    assert.equal(bodyOnboarding200Err.schemaReady, true);
    assert.equal(bodyOnboarding200Err.onboardingEmail, null);
  });

  it('classifies contradictory 2xx + non-null error as 503 outage in PATCH handleEmailPreferencesPatch without calling webhook', async () => {
    let webhookCalled = false;
    for (const status of CONTRADICTORY_2XX_STATUSES) {
      for (const opts of [
        {
          rpcRes: {
            data: null,
            error: { code: '23505', message: 'conflict' },
            status,
          },
        },
        {
          rpcRes: {
            data: [VALID_RPC_ROW],
            error: { message: 'proxy error' },
            status,
          },
        },
        {
          rpcRes: {
            data: null,
            error: { code: 'PGRST202', message: 'missing rpc' },
            status,
          },
        },
        {
          rpcRes: {
            data: null,
            error: { code: '42501', message: 'forbidden' },
            status,
          },
        },
        {
          rpcRes: {
            data: null,
            error: { code: '23505', status, message: 'contradictory err' },
          },
        },
        {
          rpcRes: {
            data: null,
            error: { code: '42501', status, message: 'contradictory 42501' },
          },
        },
        {
          rpcThrow: { code: '23505', status, message: 'thrown 2xx err' },
        },
        {
          rpcThrow: Object.assign(new Error('thrown 2xx Error'), { status }),
        },
      ]) {
        const res = await handleEmailPreferencesPatch(makePatchReq(false), {
          authenticate: async () => makeAuth(makePreferencesClient(opts)),
          preAuthIpRateLimiter: ALLOW_LIMITER,
          patchRateLimiter: ALLOW_LIMITER,
          webhookUidRateLimiter: ALLOW_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          env: makeWebhookEnv(),
          fetchImpl: (async () => {
            webhookCalled = true;
            return new Response(null, { status: 200 });
          }) as typeof fetch,
        });
        assert.equal(
          res.status,
          503,
          `expected 503 for PATCH contradictory 2xx status=${status}`
        );
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        const body = (await res.json()) as { ok?: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PREFERENCES_UPDATE_FAILED');
      }
    }
    assert.equal(webhookCalled, false);
  });
});

describe('email-preferences-handler Wave 150: non-plain, non-Error malformed errors (DOS/Rate#5400)', () => {
  it('treats Date, Map, Set, RegExp, prototype-delegated objects, revoked Proxy, and throwing code getters as 503 malformed errors', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const throwingCodeGetter = {
      get code() {
        throw new Error('hostile code getter');
      },
    };

    const malformedErrors: unknown[] = [
      new Date(),
      new Map([['code', '08006']]),
      new Set(['08006']),
      /database-error/,
      Object.assign(new Date(), { code: 'PGRST205' }),
      Object.assign(new Map(), { code: 'PGRST202' }),
      Object.assign(new Set(), { code: '42501' }),
      Object.assign(/regex/, { code: 'PGRST202' }),
      Object.create({ code: 'PGRST205' }),
      revoked.proxy,
      throwingCodeGetter,
    ];

    let webhookCalled = false;
    for (const malformedErr of malformedErrors) {
      // GET returned error
      const getRet = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: { data: null, error: malformedErr },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(getRet.status, 503);
      assert.equal(
        ((await getRet.json()) as { code?: string }).code,
        'PREFERENCES_LOAD_FAILED'
      );

      // GET thrown error
      const getThrow = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(makePreferencesClient({ prefsThrow: malformedErr })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(getThrow.status, 503);
      assert.equal(
        ((await getThrow.json()) as { code?: string }).code,
        'PREFERENCES_LOAD_FAILED'
      );

      // PATCH returned error (never triggers webhook or 403)
      const patchRet = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              rpcRes: { data: null, error: malformedErr },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
        webhookUidRateLimiter: ALLOW_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        env: makeWebhookEnv(),
        fetchImpl: (async () => {
          webhookCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(patchRet.status, 503);
      assert.equal(
        ((await patchRet.json()) as { code?: string }).code,
        'PREFERENCES_UPDATE_FAILED'
      );

      // PATCH thrown error (never triggers webhook)
      const patchThrow = await handleEmailPreferencesPatch(
        makePatchReq(false),
        {
          authenticate: async () =>
            makeAuth(makePreferencesClient({ rpcThrow: malformedErr })),
          preAuthIpRateLimiter: ALLOW_LIMITER,
          patchRateLimiter: ALLOW_LIMITER,
          webhookUidRateLimiter: ALLOW_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          env: makeWebhookEnv(),
          fetchImpl: (async () => {
            webhookCalled = true;
            return new Response(null, { status: 200 });
          }) as typeof fetch,
        }
      );
      assert.equal(patchThrow.status, 503);
      assert.equal(
        ((await patchThrow.json()) as { code?: string }).code,
        'PREFERENCES_UPDATE_FAILED'
      );
    }
    assert.equal(webhookCalled, false);

    // Onboarding spoofed PGRST205 on Date does not downgrade schemaReady
    const getOnboardingSpoof = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            onboardingRes: {
              data: null,
              error: Object.assign(new Date(), { code: 'PGRST205' }),
            },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(getOnboardingSpoof.status, 200);
    const bodyOnboardingSpoof = (await getOnboardingSpoof.json()) as {
      schemaReady?: boolean;
      onboardingEmail?: unknown;
    };
    assert.equal(bodyOnboardingSpoof.schemaReady, true);
    assert.equal(bodyOnboardingSpoof.onboardingEmail, null);

    // Genuine Error instances without outage status remain structured errors (500)
    const getRealError = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsThrow: new Error('unexpected runtime failure'),
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(getRealError.status, 500);

    const patchRealError = await handleEmailPreferencesPatch(
      makePatchReq(false),
      {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              rpcThrow: new Error('unexpected rpc runtime failure'),
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
      }
    );
    assert.equal(patchRealError.status, 500);
  });
});

describe('email-preferences-handler Wave 150: webhook response getter, 205, status, and body-cancel hardening (DOS/Rate#5400)', () => {
  function runWebhookFallback(fetchImpl: typeof fetch) {
    return handleEmailPreferencesPatch(makePatchReq(false), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            rpcRes: {
              data: null,
              error: { code: 'PGRST202', message: 'missing rpc' },
              status: 404,
            },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      patchRateLimiter: ALLOW_LIMITER,
      webhookUidRateLimiter: ALLOW_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      nowIso: () => '2026-12-26T12:00:00.000Z',
      env: makeWebhookEnv(),
      fetchImpl,
    });
  }

  it('rejects 205, non-integer, non-200..299, and non-boolean ok webhook responses with 502 and cancels unread bodies', async () => {
    // Real Response with HTTP 205 Reset Content -> 502
    const real205 = await runWebhookFallback(
      (async () => new Response(null, { status: 205 })) as typeof fetch
    );
    assert.equal(real205.status, 502);
    assert.equal(real205.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await real205.json(), {
      ok: false,
      code: 'PERSIST_FAILED',
      schemaReady: false,
      error: 'Could not persist email preference update.',
    });

    const badWebhookResponses: Array<{ ok: unknown; status: unknown }> = [
      { ok: true, status: 205 },
      { ok: true, status: 0 },
      { ok: true, status: -0 },
      { ok: true, status: 100 },
      { ok: true, status: 199 },
      { ok: true, status: 200.5 },
      { ok: true, status: 300 },
      { ok: true, status: 302 },
      { ok: true, status: 400 },
      { ok: true, status: 500 },
      { ok: true, status: Number.NaN },
      { ok: true, status: Number.POSITIVE_INFINITY },
      { ok: true, status: Number.NEGATIVE_INFINITY },
      { ok: true, status: '200' },
      { ok: true, status: null },
      { ok: true, status: undefined },
      { ok: 'true', status: 200 },
      { ok: 1, status: 200 },
      { ok: false, status: 200 },
    ];

    for (const candidate of badWebhookResponses) {
      let cancelCount = 0;
      const res = await runWebhookFallback(
        (async () =>
          ({
            ok: candidate.ok,
            status: candidate.status,
            body: {
              cancel: async () => {
                cancelCount += 1;
              },
            },
          }) as unknown as Response) as typeof fetch
      );
      assert.equal(
        res.status,
        502,
        `expected 502 for webhook ok=${String(candidate.ok)} status=${String(candidate.status)}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        cancelCount,
        1,
        `expected unread body cancel for webhook ok=${String(candidate.ok)} status=${String(candidate.status)}`
      );
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    }
  });

  it('guards throwing res.ok/res.status getters and malformed fetch responses while still cancelling unread bodies', async () => {
    // Throwing res.ok getter -> 502 and body still cancelled
    let okThrowCancelCount = 0;
    const okThrowRes = await runWebhookFallback(
      (async () =>
        ({
          get ok() {
            throw new Error('hostile ok getter');
          },
          status: 200,
          body: {
            cancel: async () => {
              okThrowCancelCount += 1;
            },
          },
        }) as unknown as Response) as typeof fetch
    );
    assert.equal(okThrowRes.status, 502);
    assert.equal(okThrowCancelCount, 1);

    // Throwing res.status getter -> 502 and body still cancelled
    let statusThrowCancelCount = 0;
    const statusThrowRes = await runWebhookFallback(
      (async () =>
        ({
          ok: true,
          get status() {
            throw new Error('hostile status getter');
          },
          body: {
            cancel: async () => {
              statusThrowCancelCount += 1;
            },
          },
        }) as unknown as Response) as typeof fetch
    );
    assert.equal(statusThrowRes.status, 502);
    assert.equal(statusThrowCancelCount, 1);

    // Malformed non-object and revoked Proxy responses -> 502 without throwing
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const badRes of [null, undefined, 'ok', 200, revoked.proxy]) {
      const res = await runWebhookFallback(
        (async () => badRes as unknown as Response) as typeof fetch
      );
      assert.equal(res.status, 502);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    }

    // Rejecting body.cancel() does not cause unhandled rejection or break 502
    const rejectingCancelRes = await runWebhookFallback(
      (async () =>
        ({
          ok: true,
          status: 205,
          body: {
            cancel: () => Promise.reject(new Error('cancel failed')),
          },
        }) as unknown as Response) as typeof fetch
    );
    assert.equal(rejectingCancelRes.status, 502);
  });

  it('accepts valid 200/202/204 webhook responses and cancels unread bodies on success', async () => {
    for (const status of [200, 202, 204] as const) {
      let cancelCount = 0;
      const res = await runWebhookFallback(
        (async () =>
          ({
            ok: true,
            status,
            body: {
              cancel: async () => {
                cancelCount += 1;
              },
            },
          }) as unknown as Response) as typeof fetch
      );
      assert.equal(
        res.status,
        200,
        `expected 200 for webhook status=${status}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(cancelCount, 1);
      const body = (await res.json()) as {
        ok?: boolean;
        schemaReady?: boolean;
        persistedVia?: string;
        preferences?: { marketingOptIn?: boolean };
      };
      assert.equal(body.ok, true);
      assert.equal(body.schemaReady, false);
      assert.equal(body.persistedVia, 'webhook');
      assert.equal(body.preferences?.marketingOptIn, false);
    }
  });
});
