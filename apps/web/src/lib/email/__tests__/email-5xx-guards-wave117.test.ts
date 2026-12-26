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
import {
  handleOnboardingWelcomePost,
  type OnboardingEmailClaimRow,
  type OnboardingEmailRpcClient,
  type OnboardingEmailRpcResult,
} from '../onboarding-welcome-handler';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa117';
const CLAIM_NONCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb117';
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
  onboardingRes?: unknown;
  alertsRes?: unknown;
  rpcRes?: unknown;
  rpcThrow?: unknown;
}): EmailPreferencesRateClient {
  const client = {
    from(table: string) {
      if (table === 'user_email_preferences') {
        const q = {
          eq: () => q,
          maybeSingle: async () =>
            (opts.prefsRes !== undefined
              ? opts.prefsRes
              : {
                  data: null,
                  error: null,
                }) as EmailPreferencesQueryResult<UserEmailPreferencesRow>,
        };
        return { select: () => q };
      }
      if (table === 'user_onboarding_emails') {
        const q = {
          eq: () => q,
          maybeSingle: async () =>
            (opts.onboardingRes !== undefined
              ? opts.onboardingRes
              : {
                  data: null,
                  error: null,
                }) as EmailPreferencesQueryResult<UserOnboardingEmailRow>,
        };
        return { select: () => q };
      }
      const countResult = (
        opts.alertsRes !== undefined
          ? opts.alertsRes
          : { count: 2, error: null }
      ) as EmailPreferencesCountResult;
      const q: Record<string, unknown> = {
        eq: () => q,
        then: (
          onFulfilled?: (value: EmailPreferencesCountResult) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => Promise.resolve(countResult).then(onFulfilled, onRejected),
      };
      return { select: () => q };
    },
    async rpc() {
      if (opts.rpcThrow !== undefined) {
        throw opts.rpcThrow;
      }
      return (
        opts.rpcRes !== undefined ? opts.rpcRes : { data: null, error: null }
      ) as EmailPreferencesQueryResult<
        SetEmailPreferencesRpcRow | SetEmailPreferencesRpcRow[]
      >;
    },
  };
  return client as unknown as EmailPreferencesRateClient;
}

describe('email-preferences-handler 5xx and malformed envelope guards (DOS/Rate#4954)', () => {
  it('GET returns 503 PREFERENCES_LOAD_FAILED on error-less 503 instead of reporting unsubscribed user as opted-in', async () => {
    const req = new Request('https://rate.vn/api/v1/rate/email/preferences', {
      method: 'GET',
      headers: { Authorization: 'Bearer test-token' },
    });
    const res = await handleEmailPreferencesGet(req, {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: { data: null, error: null, status: 503 },
          })
        ),
      preAuthIpRateLimiter: ALLOW_LIMITER,
      getRateLimiter: ALLOW_LIMITER,
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const body = (await res.json()) as { ok?: boolean; code?: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
  });

  it('GET returns 503 on malformed non-record envelopes and 503+missing-schema code on user_email_preferences', async () => {
    for (const prefsRes of [
      null,
      [],
      Object.create({ data: null, error: null }),
      new Date(),
      new Map(),
      { data: null, error: { code: '42P01', message: 'missing' }, status: 503 },
      {
        data: null,
        error: { code: 'PGRST205', status: 503, message: 'outage' },
      },
    ]) {
      const req = new Request('https://rate.vn/api/v1/rate/email/preferences', {
        method: 'GET',
        headers: { Authorization: 'Bearer test-token' },
      });
      const res = await handleEmailPreferencesGet(req, {
        authenticate: async () => makeAuth(makePreferencesClient({ prefsRes })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_LOAD_FAILED');
    }

    // Revoked Proxy throws during await assimilation and is caught cleanly (500 PREFERENCES_LOAD_FAILED)
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const revokedRes = await handleEmailPreferencesGet(
      new Request('https://rate.vn/api/v1/rate/email/preferences', {
        method: 'GET',
        headers: { Authorization: 'Bearer test-token' },
      }),
      {
        authenticate: async () =>
          makeAuth(makePreferencesClient({ prefsRes: revoked.proxy })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        getRateLimiter: ALLOW_LIMITER,
      }
    );
    assert.equal(revokedRes.status, 500);
    const revokedBody = (await revokedRes.json()) as {
      ok?: boolean;
      code?: string;
    };
    assert.equal(revokedBody.ok, false);
    assert.equal(revokedBody.code, 'PREFERENCES_LOAD_FAILED');
  });

  it('GET handles error-less 503 on onboarding summary and price alerts count without falsely setting schemaReady: false', async () => {
    const req = new Request('https://rate.vn/api/v1/rate/email/preferences', {
      method: 'GET',
      headers: { Authorization: 'Bearer test-token' },
    });
    const res = await handleEmailPreferencesGet(req, {
      authenticate: async () =>
        makeAuth(
          makePreferencesClient({
            prefsRes: {
              data: {
                marketing_unsubscribed_at: '2026-12-01T00:00:00Z',
                updated_at: '2026-12-01T00:00:00Z',
              },
              error: null,
              status: 200,
            },
            onboardingRes: { data: null, error: null, status: 503 },
            alertsRes: { count: null, error: null, status: 503 },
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
  });

  it('PATCH returns 503 PREFERENCES_UPDATE_FAILED on error-less 503, malformed response, and 503+PGRST202/42501', async () => {
    let webhookFetchCalled = false;
    for (const opts of [
      { rpcRes: { data: null, error: null, status: 503 } },
      { rpcRes: null },
      { rpcRes: [] },
      { rpcRes: Object.create({ data: null, error: null }) },
      { rpcRes: new Date() },
      {
        rpcRes: {
          data: null,
          error: { code: 'PGRST202', message: 'missing fn' },
          status: 503,
        },
      },
      {
        rpcRes: {
          data: null,
          error: { code: '42501', message: 'forbidden' },
          status: 503,
        },
      },
      { rpcThrow: { code: 'PGRST202', status: 503, message: 'outage' } },
    ]) {
      const req = new Request('https://rate.vn/api/v1/rate/email/preferences', {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ marketingOptIn: false }),
      });
      const res = await handleEmailPreferencesPatch(req, {
        authenticate: async () => makeAuth(makePreferencesClient(opts)),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: (async () => {
          webhookFetchCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
        env: {
          RATE_EMAIL_UNSUBSCRIBE_SECRET: 'a'.repeat(32),
          RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://hooks.example.com/unsub',
        },
      });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'PREFERENCES_UPDATE_FAILED');
    }

    // Revoked Proxy throws during await assimilation and is caught cleanly (500 PREFERENCES_UPDATE_FAILED)
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const revokedPatchRes = await handleEmailPreferencesPatch(
      new Request('https://rate.vn/api/v1/rate/email/preferences', {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ marketingOptIn: false }),
      }),
      {
        authenticate: async () =>
          makeAuth(makePreferencesClient({ rpcRes: revoked.proxy })),
        preAuthIpRateLimiter: ALLOW_LIMITER,
        patchRateLimiter: ALLOW_LIMITER,
      }
    );
    assert.equal(revokedPatchRes.status, 500);
    assert.equal(webhookFetchCalled, false);
  });
});

describe('onboarding-welcome-handler 5xx and malformed envelope guards (DOS/Rate#4954)', () => {
  const baseEnv: Record<string, string> = {
    RATE_ONBOARDING_EMAIL_ENABLED: 'true',
    BREVO_API_KEY: 'xkeysib-test-key',
    RATE_EMAIL_UNSUBSCRIBE_SECRET: 's'.repeat(32),
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://hooks.example.com/unsub',
    APP_PUBLIC_URL: 'https://rate.vn',
  };

  function makeWelcomeClient(opts: {
    claimRes?: unknown;
    claimThrow?: unknown;
    completeRes?: unknown;
  }): OnboardingEmailRpcClient {
    return {
      async rpc(fn: string) {
        if (fn === 'claim_onboarding_email') {
          if (opts.claimThrow !== undefined) {
            throw opts.claimThrow;
          }
          return (
            opts.claimRes !== undefined
              ? opts.claimRes
              : { data: null, error: null }
          ) as OnboardingEmailRpcResult<
            OnboardingEmailClaimRow | OnboardingEmailClaimRow[]
          >;
        }
        return (
          opts.completeRes !== undefined
            ? opts.completeRes
            : { data: null, error: null }
        ) as OnboardingEmailRpcResult<unknown>;
      },
    } as unknown as OnboardingEmailRpcClient;
  }

  it('returns 202 deferred (not 200 skipped) on error-less 503, malformed response, and 503+missing-schema code', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const opts of [
      { claimRes: { data: null, error: null, status: 503 } },
      { claimRes: { data: [], error: null, status: 502 } },
      { claimRes: null },
      { claimRes: [] },
      { claimRes: Object.create({ data: null, error: null }) },
      { claimRes: new Date() },
      { claimRes: new Map() },
      { claimRes: revoked.proxy },
      {
        claimRes: {
          data: null,
          error: { code: 'PGRST202', message: 'missing fn' },
          status: 503,
        },
      },
      {
        claimRes: {
          data: null,
          error: { code: '42883', status: 503, message: 'outage' },
        },
      },
      { claimThrow: { code: 'PGRST202', status: 503, message: 'outage' } },
    ]) {
      const req = new Request(
        'https://rate.vn/api/v1/rate/onboarding/welcome',
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ locale: 'en' }),
        }
      );
      const res = await handleOnboardingWelcomePost(req, {
        authenticate: async () => makeAuth(makeWelcomeClient(opts)),
        rateLimiter: ALLOW_LIMITER,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        env: baseEnv,
      });
      assert.equal(res.status, 202);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as {
        ok?: boolean;
        status?: string;
        reason?: string;
      };
      assert.equal(body.ok, true);
      assert.equal(body.status, 'deferred');
      assert.equal(body.reason, 'claim_error');
    }
  });

  it('preserves 200 skipped for legitimate PGRST202 without 5xx and tolerates error-less 503 on complete RPC', async () => {
    const reqMissing = new Request(
      'https://rate.vn/api/v1/rate/onboarding/welcome',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ locale: 'en' }),
      }
    );
    const resMissing = await handleOnboardingWelcomePost(reqMissing, {
      authenticate: async () =>
        makeAuth(
          makeWelcomeClient({
            claimRes: {
              data: null,
              error: { code: 'PGRST202', message: 'missing fn' },
              status: 404,
            },
          })
        ),
      rateLimiter: ALLOW_LIMITER,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      env: baseEnv,
    });
    assert.equal(resMissing.status, 200);
    const missingBody = (await resMissing.json()) as {
      status?: string;
      reason?: string;
    };
    assert.equal(missingBody.status, 'skipped');
    assert.equal(missingBody.reason, 'rpc_unavailable');

    // Error-less 503 on complete_onboarding_email logs warning and does not throw
    const reqComplete503 = new Request(
      'https://rate.vn/api/v1/rate/onboarding/welcome',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ locale: 'en' }),
      }
    );
    const resComplete503 = await handleOnboardingWelcomePost(reqComplete503, {
      authenticate: async () =>
        makeAuth(
          makeWelcomeClient({
            claimRes: {
              data: {
                claimed: true,
                claim_nonce: CLAIM_NONCE,
                status: 'sending',
              },
              error: null,
            },
            completeRes: { data: null, error: null, status: 503 },
          })
        ),
      sendEmail: async () => ({
        status: 'sent',
        httpStatus: 201,
        providerMessageId: '<msg-wave117@brevo>',
      }),
      rateLimiter: ALLOW_LIMITER,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      env: baseEnv,
    });
    assert.equal(resComplete503.status, 200);
    const completeBody = (await resComplete503.json()) as { status?: string };
    assert.equal(completeBody.status, 'sent');
  });
});
