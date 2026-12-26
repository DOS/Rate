import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  executeEmailPreferencesGet,
  executeEmailPreferencesPatch,
  isValidEmailPreferencesOkEnvelope,
  isValidEmailPreferencesPatchEnvelope,
  mergeEmailPreferencesPatchPayload,
  type EmailPreferencesData,
} from '@/components/email/EmailPreferencesCard';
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

const here = dirname(fileURLToPath(import.meta.url));
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa128';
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

const VALID_UNSUB_ROW: UserEmailPreferencesRow = {
  marketing_unsubscribed_at: '2026-12-20T08:00:00.000Z',
  updated_at: '2026-12-20T08:00:00.000Z',
};

const VALID_RPC_ROW: SetEmailPreferencesRpcRow = {
  marketing_opt_in: false,
  marketing_unsubscribed_at: '2026-12-20T09:00:00.000Z',
  updated_at: '2026-12-20T09:00:00.000Z',
};

const BASE_CARD_DATA: EmailPreferencesData = {
  schemaReady: true,
  marketingOptIn: true,
  marketingUnsubscribedAt: null,
  updatedAt: '2026-12-20T08:00:00.000Z',
  onboardingEmail: {
    status: 'sent',
    locale: 'en',
    sentAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T08:00:05.000Z',
  },
  activePriceAlerts: 3,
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
                : { data: null, error: null, status: 200 }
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

const INVALID_AND_NON_2XX_STATUSES: readonly unknown[] = [
  0,
  -0,
  -1,
  99,
  100,
  199,
  204,
  300,
  302,
  304,
  400,
  401,
  403,
  404,
  406,
  429,
  500,
  502,
  503,
  504,
  600,
  200.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  null,
  '200',
  '503',
  {},
];

describe('email-preferences-handler GET outage and envelope guards (DOS/Rate#5113)', () => {
  it('fails closed with 503 PREFERENCES_LOAD_FAILED on error-less non-2xx and invalid PostgREST statuses', async () => {
    for (const status of INVALID_AND_NON_2XX_STATUSES) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: { data: null, error: null, status },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(
        res.status,
        503,
        `expected 503 for primary preferences status=${String(status)}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
    }
  });

  it('rejects missing-schema error codes when paired with outage/non-400/404 statuses', async () => {
    const outageCases = [
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', message: 'rate limited' },
          status: 429,
        },
      },
      {
        prefsRes: {
          data: null,
          error: { code: '42P01', message: 'transport failure' },
          status: 0,
        },
      },
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', message: 'empty' },
          status: 204,
        },
      },
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', status: 429, message: 'rate limited' },
        },
      },
      {
        prefsRes: {
          data: null,
          error: { code: 'PGRST205', status: Number.NaN, message: 'corrupt' },
        },
      },
      {
        prefsThrow: { code: 'PGRST205', status: 429, message: 'rate limited' },
      },
      {
        prefsThrow: { code: '42P01', status: 0, message: 'offline' },
      },
    ];

    for (const opts of outageCases) {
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

    // Legitimate 404/400/undefined missing-schema responses still fail open with marketingOptIn: null
    for (const status of [undefined, 400, 404] as const) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: {
                data: null,
                error: { code: 'PGRST205', message: 'not found' },
                ...(status !== undefined ? { status } : {}),
              },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok?: boolean;
        schemaReady?: boolean;
        preferences?: { marketingOptIn?: boolean | null };
      };
      assert.equal(body.ok, true);
      assert.equal(body.schemaReady, false);
      assert.equal(body.preferences?.marketingOptIn, null);
    }
  });

  it('rejects malformed primary preferences data shapes and throwing getters instead of defaulting to opted-in', async () => {
    const throwingDataGetter = {
      error: null,
      status: 200,
      get data() {
        throw new Error('hostile getter');
      },
    };
    const throwingUnsubGetter = {
      error: null,
      status: 200,
      data: {
        get marketing_unsubscribed_at() {
          throw new Error('hostile row getter');
        },
        updated_at: null,
      },
    };

    const malformedEnvelopes: unknown[] = [
      {},
      { error: null, status: 200 },
      { data: undefined, error: null, status: 200 },
      { data: [], error: null, status: 200 },
      { data: '<html>502</html>', error: null, status: 200 },
      { data: 123, error: null, status: 200 },
      { data: true, error: null, status: 200 },
      { data: new Date(), error: null, status: 200 },
      {
        data: Object.create({ marketing_unsubscribed_at: null }),
        error: null,
        status: 200,
      },
      { data: {}, error: null, status: 200 },
      {
        data: {
          marketing_unsubscribed_at: 'not-a-timestamp',
          updated_at: null,
        },
        error: null,
        status: 200,
      },
      {
        data: { marketing_unsubscribed_at: 1700000000, updated_at: null },
        error: null,
        status: 200,
      },
      {
        data: {
          marketing_unsubscribed_at: null,
          updated_at: 'invalid-date',
        },
        error: null,
        status: 200,
      },
      { data: VALID_UNSUB_ROW, error: '', status: 200 },
      { data: VALID_UNSUB_ROW, error: 0, status: 200 },
      { data: VALID_UNSUB_ROW, error: false, status: 200 },
      throwingDataGetter,
      throwingUnsubGetter,
    ];

    for (const prefsRes of malformedEnvelopes) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () => makeAuth(makePreferencesClient({ prefsRes })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
    }
  });

  it('rejects non-2xx/invalid statuses and malformed shapes in onboarding summary and price alerts count', async () => {
    for (const status of [0, 204, 403, 429, 503, 200.5, Number.NaN, '200']) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
              onboardingRes: {
                data: {
                  status: 'sent',
                  locale: 'en',
                  sent_at: '2026-12-19T00:00:00.000Z',
                  updated_at: '2026-12-19T00:00:00.000Z',
                },
                error: null,
                status,
              },
              alertsRes: { count: 9, error: null, status },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok?: boolean;
        schemaReady?: boolean;
        preferences?: { marketingOptIn?: boolean | null };
        onboardingEmail?: unknown;
        activePriceAlerts?: number | null;
      };
      assert.equal(body.ok, true);
      assert.equal(body.schemaReady, true);
      assert.equal(body.preferences?.marketingOptIn, false);
      assert.equal(body.onboardingEmail, null);
      assert.equal(body.activePriceAlerts, null);
    }

    // Onboarding missing-schema code with 429 does not falsely downgrade schemaReady
    const res429Onboarding = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            onboardingRes: {
              data: null,
              error: { code: 'PGRST205', message: 'rate limited' },
              status: 429,
            },
            alertsRes: { count: -0, error: null, status: 200 },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(res429Onboarding.status, 200);
    const body429 = (await res429Onboarding.json()) as {
      schemaReady?: boolean;
      onboardingEmail?: unknown;
      activePriceAlerts?: number | null;
    };
    assert.equal(body429.schemaReady, true);
    assert.equal(body429.onboardingEmail, null);
    assert.equal(body429.activePriceAlerts, null);

    // Malformed onboarding data and malformed/throwing alert counts degrade safely to null
    const throwingCountGetter = {
      error: null,
      status: 200,
      get count() {
        throw new Error('hostile count getter');
      },
    };
    for (const [onboardingRes, alertsRes] of [
      [
        { error: null, status: 200 },
        { error: null, status: 200 },
      ],
      [
        { data: [], error: null, status: 200 },
        { count: '5', error: null, status: 200 },
      ],
      [
        { data: { status: 'invalid-status' }, error: null, status: 200 },
        { count: 1.5, error: null, status: 200 },
      ],
      [
        { data: 'corrupt', error: null, status: 200 },
        { count: -2, error: null, status: 200 },
      ],
      [
        { data: null, error: null, status: 200 },
        { count: null, error: null, status: 200 },
      ],
      [
        { data: null, error: null, status: 200 },
        { count: Number.MAX_SAFE_INTEGER + 1, error: null, status: 200 },
      ],
      [
        { data: null, error: null, status: 200 },
        { count: 2, error: { code: '57014', message: 'timeout' }, status: 200 },
      ],
      [
        { data: null, error: null, status: 200 },
        { count: 2, error: null, status: -0 },
      ],
      [{ data: null, error: null, status: 200 }, null],
      [{ data: null, error: null, status: 200 }, []],
      [
        { data: null, error: null, status: 200 },
        Object.create({ count: 3, error: null, status: 200 }),
      ],
      [{ data: null, error: null, status: 200 }, throwingCountGetter],
    ] as const) {
      const res = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: { data: VALID_UNSUB_ROW, error: null },
              onboardingRes,
              alertsRes,
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        schemaReady?: boolean;
        onboardingEmail?: unknown;
        activePriceAlerts?: number | null;
      };
      assert.equal(body.schemaReady, true);
      assert.equal(body.onboardingEmail, null);
      assert.equal(body.activePriceAlerts, null);
    }

    // Thrown alert count query degrades to null rather than fabricating 0
    const resAlertsThrown = await handleEmailPreferencesGet(makeGetReq(), {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
            alertsThrow: new Error('price_alerts connection reset'),
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(resAlertsThrown.status, 200);
    const bodyAlertsThrown = (await resAlertsThrown.json()) as {
      ok?: boolean;
      schemaReady?: boolean;
      activePriceAlerts?: number | null;
    };
    assert.equal(bodyAlertsThrown.ok, true);
    assert.equal(bodyAlertsThrown.schemaReady, true);
    assert.equal(bodyAlertsThrown.activePriceAlerts, null);

    // Legitimate 2xx zero count preserves exact 0 (never downgraded to null)
    for (const alertsRes of [
      { count: 0, error: null, status: 200 },
      { count: 0, error: null },
    ]) {
      const resZero = await handleEmailPreferencesGet(makeGetReq(), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              prefsRes: { data: VALID_UNSUB_ROW, error: null, status: 200 },
              alertsRes,
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(resZero.status, 200);
      const bodyZero = (await resZero.json()) as {
        activePriceAlerts?: number | null;
      };
      assert.equal(Object.is(bodyZero.activePriceAlerts, 0), true);
    }
  });
});

describe('email-preferences-handler PATCH outage and RPC envelope guards (DOS/Rate#5113)', () => {
  it('fails closed with 503 PREFERENCES_UPDATE_FAILED on non-2xx and invalid RPC statuses without firing webhook', async () => {
    let webhookCalled = false;
    for (const status of INVALID_AND_NON_2XX_STATUSES) {
      const res = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () =>
          makeAuth(
            makePreferencesClient({
              rpcRes: { data: [VALID_RPC_ROW], error: null, status },
            })
          ),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: (async () => {
          webhookCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
        env: {
          RATE_EMAIL_UNSUBSCRIBE_SECRET: 'a'.repeat(32),
          RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://hooks.example.com/unsub',
        },
      });
      assert.equal(
        res.status,
        503,
        `expected 503 for RPC status=${String(status)}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_UPDATE_FAILED');
    }
    assert.equal(webhookCalled, false);
  });

  it('rejects null, empty, and malformed RPC data instead of fabricating 200 persistedVia: rpc', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const sparse = new Array(1);
    const throwingRow = {
      get marketing_opt_in() {
        throw new Error('hostile getter');
      },
    };

    const malformedRpcResponses: unknown[] = [
      {},
      { error: null, status: 200 },
      { data: null, error: null, status: 200 },
      { data: null, error: null },
      { data: undefined, error: null, status: 200 },
      { data: [], error: null, status: 200 },
      { data: [null], error: null, status: 200 },
      { data: [{}], error: null, status: 200 },
      { data: [VALID_RPC_ROW, VALID_RPC_ROW], error: null, status: 200 },
      { data: sparse, error: null, status: 200 },
      { data: 'ok', error: null, status: 200 },
      { data: 123, error: null, status: 200 },
      { data: true, error: null, status: 200 },
      { data: {}, error: null, status: 200 },
      { data: { marketing_opt_in: 'false' }, error: null, status: 200 },
      { data: { marketing_opt_in: null }, error: null, status: 200 },
      {
        data: {
          marketing_opt_in: false,
          marketing_unsubscribed_at: 'bad-timestamp',
        },
        error: null,
        status: 200,
      },
      {
        data: {
          marketing_opt_in: false,
          marketing_unsubscribed_at: '2026-12-20T09:00:00.000Z',
          updated_at: 'bad-timestamp',
        },
        error: null,
        status: 200,
      },
      {
        data: Object.create({ marketing_opt_in: false }),
        error: null,
        status: 200,
      },
      { data: revoked.proxy, error: null, status: 200 },
      { data: throwingRow, error: null, status: 200 },
      { data: [VALID_RPC_ROW], error: '', status: 200 },
      { data: [VALID_RPC_ROW], error: false, status: 200 },
    ];

    for (const rpcRes of malformedRpcResponses) {
      const res = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () => makeAuth(makePreferencesClient({ rpcRes })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_UPDATE_FAILED');
    }
  });

  it('rejects PGRST202 and 42501 on outage statuses (0/204/429/503/NaN) with 503 PREFERENCES_UPDATE_FAILED', async () => {
    let webhookCalled = false;
    for (const opts of [
      {
        rpcRes: {
          data: null,
          error: { code: 'PGRST202', message: 'rate limited' },
          status: 429,
        },
      },
      {
        rpcRes: {
          data: null,
          error: { code: 'PGRST202', message: 'offline' },
          status: 0,
        },
      },
      {
        rpcRes: {
          data: null,
          error: { code: '42501', message: 'rate limited' },
          status: 429,
        },
      },
      {
        rpcRes: {
          data: null,
          error: { code: '42501', status: 0, message: 'offline' },
        },
      },
      {
        rpcThrow: { code: 'PGRST202', status: 429, message: 'rate limited' },
      },
      {
        rpcThrow: { code: 'PGRST202', status: Number.NaN, message: 'corrupt' },
      },
    ]) {
      const res = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () => makeAuth(makePreferencesClient(opts)),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: (async () => {
          webhookCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
        env: {
          RATE_EMAIL_UNSUBSCRIBE_SECRET: 'a'.repeat(32),
          RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://hooks.example.com/unsub',
        },
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_UPDATE_FAILED');
    }
    assert.equal(webhookCalled, false);
  });

  it('preserves 200 RPC success for valid single-row array and plain object payloads with status 200 or undefined', async () => {
    for (const rpcRes of [
      { data: [VALID_RPC_ROW], error: null, status: 200 },
      { data: VALID_RPC_ROW, error: null },
    ]) {
      const res = await handleEmailPreferencesPatch(makePatchReq(false), {
        authenticate: async () => makeAuth(makePreferencesClient({ rpcRes })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok?: boolean;
        persistedVia?: string;
        preferences?: { marketingOptIn?: boolean };
      };
      assert.equal(body.ok, true);
      assert.equal(body.persistedVia, 'rpc');
      assert.equal(body.preferences?.marketingOptIn, false);
    }
  });
});

describe('EmailPreferencesCard GET no-store and PATCH 2xx/204 envelope guards (DOS/Rate#5113)', () => {
  it('uses cache: no-store on GET and fails closed on 204 or malformed/ok:false 2xx envelopes', async () => {
    let seenInit: RequestInit | undefined;
    const okResult = await executeEmailPreferencesGet({
      fetchImpl: (async (_input, init) => {
        seenInit = init;
        return new Response(
          JSON.stringify({
            ok: true,
            schemaReady: true,
            preferences: {
              marketingOptIn: false,
              marketingUnsubscribedAt: '2026-12-20T08:00:00.000Z',
              updatedAt: '2026-12-20T08:00:00.000Z',
            },
            onboardingEmail: null,
            activePriceAlerts: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(seenInit?.method, 'GET');
    assert.equal(seenInit?.cache, 'no-store');
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.equal(seenInit?.redirect, 'error');
    assert.equal(okResult?.view.kind, 'ready');
    if (okResult?.view.kind === 'ready') {
      assert.equal(okResult.view.data.marketingOptIn, false);
    }

    // 204 No Content must fail closed into error view without parsing JSON
    let jsonCalled = false;
    const res204 = await executeEmailPreferencesGet({
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 204,
          body: null,
          json: async () => {
            jsonCalled = true;
            return { ok: true, preferences: { marketingOptIn: true } };
          },
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(jsonCalled, false);
    assert.deepEqual(res204, { view: { kind: 'error' } });

    // Malformed / { ok: false } / missing ok 200 responses must fail closed
    for (const payload of [
      null,
      '<html>proxy</html>',
      [],
      { ok: false, preferences: { marketingOptIn: true } },
      { preferences: { marketingOptIn: true } },
      { ok: 'true', preferences: { marketingOptIn: true } },
    ]) {
      const result = await executeEmailPreferencesGet({
        fetchImpl: (async () =>
          new Response(
            typeof payload === 'string' ? payload : JSON.stringify(payload),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      });
      assert.deepEqual(result, { view: { kind: 'error' } });
    }
  });

  it('rejects 204 and malformed/{ ok: false } 2xx PATCH responses with saveGenericError without mutating state', async () => {
    // 204 No Content cancels unread body and returns saveGenericError
    let jsonCalled = false;
    let bodyCancelled = false;
    const res204 = await executeEmailPreferencesPatch(BASE_CARD_DATA, false, {
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 204,
          body: {
            cancel: async () => {
              bodyCancelled = true;
            },
          },
          json: async () => {
            jsonCalled = true;
            return { ok: true };
          },
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(jsonCalled, false);
    assert.equal(bodyCancelled, true);
    assert.deepEqual(res204, {
      feedback: { tone: 'error', key: 'saveGenericError' },
    });

    const malformed2xxPayloads: unknown[] = [
      null,
      'not-json',
      [],
      {},
      { ok: false },
      { ok: false, preferences: { marketingOptIn: false } },
      { ok: 'true', preferences: { marketingOptIn: false } },
      { ok: 1, preferences: { marketingOptIn: false } },
      { ok: true },
      { ok: true, preferences: {} },
      { ok: true, preferences: { marketingOptIn: null } },
      { ok: true, preferences: null },
      { ok: true, preferences: [] },
      { ok: true, preferences: 'corrupt' },
      { ok: true, preferences: { marketingOptIn: 'false' } },
      { ok: true, marketingOptIn: 'false' },
      { ok: true, schemaReady: 'yes' },
    ];

    for (const payload of malformed2xxPayloads) {
      const result = await executeEmailPreferencesPatch(BASE_CARD_DATA, false, {
        fetchImpl: (async () =>
          new Response(
            typeof payload === 'string' ? payload : JSON.stringify(payload),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      });
      assert.deepEqual(
        result,
        { feedback: { tone: 'error', key: 'saveGenericError' } },
        `expected saveGenericError for PATCH 200 payload=${JSON.stringify(payload)}`
      );
    }

    // Prototype-inherited { ok: true } is rejected by envelope guards
    assert.equal(
      isValidEmailPreferencesOkEnvelope(Object.create({ ok: true })),
      false
    );
    assert.equal(
      isValidEmailPreferencesPatchEnvelope(Object.create({ ok: true })),
      false
    );
  });

  it('merges valid 200 { ok: true } PATCH envelopes, preserves 401/429/503 flows, and keeps mergeEmailPreferencesPatchPayload backwards compatible', async () => {
    const validRes = await executeEmailPreferencesPatch(BASE_CARD_DATA, false, {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            schemaReady: true,
            persistedVia: 'rpc',
            preferences: {
              marketingOptIn: false,
              marketingUnsubscribedAt: '2026-12-20T10:00:00.000Z',
              updatedAt: '2026-12-20T10:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.equal(validRes?.view?.kind, 'ready');
    if (validRes?.view?.kind === 'ready') {
      assert.equal(validRes.view.data.marketingOptIn, false);
      assert.equal(
        validRes.view.data.marketingUnsubscribedAt,
        '2026-12-20T10:00:00.000Z'
      );
      assert.equal(validRes.view.data.activePriceAlerts, 3);
    }
    assert.deepEqual(validRes?.feedback, {
      tone: 'success',
      key: 'saveSuccessOff',
    });

    const res401 = await executeEmailPreferencesPatch(BASE_CARD_DATA, false, {
      fetchImpl: (async () =>
        new Response(null, { status: 401 })) as typeof fetch,
    });
    assert.deepEqual(res401, { view: { kind: 'signed_out' } });

    const res429 = await executeEmailPreferencesPatch(BASE_CARD_DATA, false, {
      fetchImpl: (async () =>
        new Response(null, { status: 429 })) as typeof fetch,
    });
    assert.deepEqual(res429, {
      feedback: { tone: 'warning', key: 'saveRateLimited' },
    });

    const res503Schema = await executeEmailPreferencesPatch(
      BASE_CARD_DATA,
      true,
      {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'SCHEMA_NOT_READY',
              schemaReady: false,
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      }
    );
    assert.deepEqual(res503Schema, {
      view: {
        kind: 'ready',
        data: { ...BASE_CARD_DATA, schemaReady: false },
      },
      feedback: { tone: 'warning', key: 'saveRolloutUnavailable' },
    });

    // Direct call to mergeEmailPreferencesPatchPayload remains backwards compatible
    const fallbackMerged = mergeEmailPreferencesPatchPayload(
      BASE_CARD_DATA,
      null,
      false
    );
    assert.equal(fallbackMerged.marketingOptIn, false);
    assert.equal(fallbackMerged.activePriceAlerts, 3);

    // GET accepts activePriceAlerts: null and PATCH preserves null when omitted
    const nullAlertsGet = await executeEmailPreferencesGet({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            schemaReady: true,
            preferences: {
              marketingOptIn: true,
              marketingUnsubscribedAt: null,
              updatedAt: '2026-12-20T08:00:00.000Z',
            },
            onboardingEmail: null,
            activePriceAlerts: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.equal(nullAlertsGet?.view.kind, 'ready');
    if (nullAlertsGet?.view.kind === 'ready') {
      assert.equal(nullAlertsGet.view.data.activePriceAlerts, null);
      const patchKeepingNull = await executeEmailPreferencesPatch(
        nullAlertsGet.view.data,
        false,
        {
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                ok: true,
                schemaReady: true,
                persistedVia: 'rpc',
                preferences: {
                  marketingOptIn: false,
                  marketingUnsubscribedAt: '2026-12-20T10:00:00.000Z',
                  updatedAt: '2026-12-20T10:00:00.000Z',
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )) as typeof fetch,
        }
      );
      assert.equal(patchKeepingNull?.view?.kind, 'ready');
      if (patchKeepingNull?.view?.kind === 'ready') {
        assert.equal(patchKeepingNull.view.data.activePriceAlerts, null);
      }
    }

    // Source guard confirms cache: 'no-store' is wired in EmailPreferencesCard.tsx
    const cardSource = readFileSync(
      join(
        here,
        '..',
        '..',
        '..',
        'components',
        'email',
        'EmailPreferencesCard.tsx'
      ),
      'utf8'
    );
    assert.match(cardSource, /cache:\s*['"]no-store['"]/);
  });
});
