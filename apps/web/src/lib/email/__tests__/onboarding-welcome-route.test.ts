import assert from 'node:assert/strict';
import { NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import type { BrevoSendInput, BrevoSendOutcome } from '../brevo-client';
import {
  handleOnboardingWelcomePost,
  type OnboardingEmailClaimRow,
  type OnboardingEmailRpcError,
} from '../onboarding-welcome-handler';
import { verifyEmailUnsubscribeToken } from '../email-unsubscribe-token';

const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_BREVO_KEY = ['xkeysib', 'synthetic', 'route', 'key'].join('-');
const TEST_WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const TEST_CLAIM_NONCE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

interface RpcCallRecord {
  fn: string;
  args: Record<string, unknown>;
}

function createFakeRateClient(options: {
  claimData?: OnboardingEmailClaimRow | OnboardingEmailClaimRow[] | null;
  claimError?: OnboardingEmailRpcError | null;
  completeError?: OnboardingEmailRpcError | null;
}) {
  const calls: RpcCallRecord[] = [];
  const rateClient = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'claim_onboarding_email') {
        return {
          data: options.claimData ?? null,
          error: options.claimError ?? null,
        };
      }
      if (fn === 'complete_onboarding_email') {
        return {
          data: null,
          error: options.completeError ?? null,
        };
      }
      return { data: null, error: { code: 'PGRST202', message: 'not found' } };
    },
  };
  return {
    rateClient: rateClient as unknown as AuthenticatedRateRequest['rateClient'],
    calls,
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: TEST_USER_ID,
    email: 'buyer@example.com',
    email_confirmed_at: '2026-12-19T00:00:00.000Z',
    user_metadata: { full_name: 'Minh Nguyen' },
    app_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-19T00:00:00.000Z',
    ...overrides,
  } as User;
}

function makeAuth(
  fake: ReturnType<typeof createFakeRateClient>,
  userOverrides: Partial<User> = {}
): AuthenticatedRateRequest {
  const user = makeUser(userOverrides);
  return {
    ok: true,
    userId: user.id,
    email: user.email ?? null,
    user,
    rateClient: fake.rateClient,
  };
}

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    APP_PUBLIC_URL: 'https://rate.vn',
    RATE_ONBOARDING_EMAIL_ENABLED: 'true',
    BREVO_API_KEY: TEST_BREVO_KEY,
    RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
    ...overrides,
  };
}

function makeRequest(
  body?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
) {
  return new Request('https://rate.vn/api/v1/rate/onboarding/welcome', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : '{}',
  });
}

const ALLOW_ALL_LIMITER = { allow: () => true };
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_DNS_LOOKUPS = [
  async () => [{ address: '127.0.0.1', family: 4 }],
  async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ],
  async () => [{ address: '169.254.169.254', family: 4 }],
  async () => [{ address: '::1', family: 6 }],
  async () => [],
  async () => {
    throw new Error('ENOTFOUND');
  },
];

async function runTests() {
  // 1. Unauthenticated request returns 401 with private, no-store
  {
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async (_req, _action, headers) => ({
        ok: false,
        response: NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401, headers }
        ),
      }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  }

  // 2. Rate limited returns 429 with exact 20;w=60 RateLimit headers
  {
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv(),
      rateLimiter: { allow: () => false },
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('retry-after'), '60');
    assert.equal(res.headers.get('ratelimit-limit'), '20');
    assert.equal(res.headers.get('ratelimit-remaining'), '0');
    assert.equal(res.headers.get('ratelimit-reset'), '60');
    assert.equal(res.headers.get('ratelimit-policy'), '20;w=60');
    const exposed = (res.headers.get('access-control-expose-headers') ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase());
    for (const requiredHeader of [
      'retry-after',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ]) {
      assert.ok(
        exposed.includes(requiredHeader),
        `429 must expose ${requiredHeader} in Access-Control-Expose-Headers`
      );
    }
  }

  // 3. Kill-switch off -> 200 skipped/disabled without calling RPC or Brevo
  {
    let brevoCalled = false;
    const fake = createFakeRateClient({});
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv({ RATE_ONBOARDING_EMAIL_ENABLED: 'false' }),
      rateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
      sendEmail: async () => {
        brevoCalled = true;
        return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(fake.calls.length, 0);
    assert.equal(brevoCalled, false);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, { ok: true, status: 'skipped', reason: 'disabled' });
  }

  // 4. Missing or invalid config (BREVO_API_KEY, secret, unsubscribe webhook URL, non-HTTPS APP_PUBLIC_URL, invalid From/Reply-To) skips BEFORE calling claim RPC or Brevo
  for (const overrides of [
    { BREVO_API_KEY: '' },
    { RATE_EMAIL_UNSUBSCRIBE_SECRET: '' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: undefined },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: '' },
    {
      RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL:
        'http://example-project.supabase.co/functions/v1/rate-email-unsubscribe',
    },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://127.0.0.1/hook' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://localhost/hook' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://internal.local/hook' },
    {
      RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://user:pass@example.com/hook',
    },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://example.com:8443/hook' },
    { APP_PUBLIC_URL: 'http://rate.vn' },
    { RATE_ONBOARDING_EMAIL_FROM: 'not-an-email' },
    { RATE_ONBOARDING_EMAIL_REPLY_TO: 'not-an-email' },
  ]) {
    let brevoCalled = false;
    let dnsLookupCalls = 0;
    const fake = createFakeRateClient({});
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv(overrides),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: async () => {
        dnsLookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      authenticate: async () => makeAuth(fake),
      sendEmail: async () => {
        brevoCalled = true;
        return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(dnsLookupCalls, 0);
    assert.equal(fake.calls.length, 0);
    assert.equal(brevoCalled, false);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: 'skipped',
      reason: 'unconfigured',
    });
  }

  // 4b. Webhook URL resolving to loopback/private/link-local/empty/failing DNS skips BEFORE calling claim RPC or Brevo
  for (const failingDnsLookup of PRIVATE_DNS_LOOKUPS) {
    let brevoCalled = false;
    let dnsLookupCalledWith = '';
    const fake = createFakeRateClient({});
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: async (hostname) => {
        dnsLookupCalledWith = hostname;
        return failingDnsLookup();
      },
      authenticate: async () => makeAuth(fake),
      sendEmail: async () => {
        brevoCalled = true;
        return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(dnsLookupCalledWith, 'example-project.supabase.co');
    assert.equal(fake.calls.length, 0);
    assert.equal(brevoCalled, false);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: 'skipped',
      reason: 'unconfigured',
    });
  }

  // 5. Unconfirmed or missing email -> skipped/email_unconfirmed without invoking dnsLookup, RPC, or Brevo
  for (const userOverrides of [
    { email_confirmed_at: undefined },
    { email: '' },
    { email: '   ' },
  ] satisfies Partial<User>[]) {
    let dnsLookupCalls = 0;
    let brevoCalled = false;
    const fake = createFakeRateClient({});
    const res = await handleOnboardingWelcomePost(makeRequest(), {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: async () => {
        dnsLookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      authenticate: async () => makeAuth(fake, userOverrides),
      sendEmail: async () => {
        brevoCalled = true;
        return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(dnsLookupCalls, 0);
    assert.equal(fake.calls.length, 0);
    assert.equal(brevoCalled, false);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: 'skipped',
      reason: 'email_unconfirmed',
    });
  }

  // 6. Missing RPC/table codes fail open gracefully
  for (const code of ['PGRST202', 'PGRST205', '42883', '42P01']) {
    const fake = createFakeRateClient({
      claimError: { code, message: 'missing relation/function' },
    });
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'en' }),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
      }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: 'skipped',
      reason: 'rpc_unavailable',
    });
  }

  // 7. Already claimed / race lost (claimed: false) -> never sends Brevo email
  {
    const fake = createFakeRateClient({
      claimData: [{ claimed: false, claim_nonce: null, status: 'sent' }],
    });
    let brevoCalled = false;
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'vi' }),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
        sendEmail: async () => {
          brevoCalled = true;
          return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(brevoCalled, false);
    assert.equal(fake.calls.length, 1);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, { ok: true, status: 'sent', claimed: false });
  }

  // 8. Happy path: public DNS + claimed -> Brevo sent -> complete_onboarding_email('sent') + valid signed unsubscribe link + zero PII in response
  {
    const fake = createFakeRateClient({
      claimData: [
        { claimed: true, claim_nonce: TEST_CLAIM_NONCE, status: 'pending' },
      ],
    });
    let sentPayload: BrevoSendInput | null = null;
    let resolvedHost = '';
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'cs' }),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: async (hostname) => {
          resolvedHost = hostname;
          return [{ address: '93.184.216.34', family: 4 }];
        },
        nowSec: () => 1_766_000_000,
        authenticate: async () => makeAuth(fake),
        sendEmail: async (input) => {
          sentPayload = input;
          return {
            status: 'sent',
            httpStatus: 201,
            providerMessageId: '<msg-123@brevo>',
          };
        },
      }
    );

    assert.equal(res.status, 200);
    assert.equal(resolvedHost, 'example-project.supabase.co');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const bodyText = await res.text();
    assert.equal(bodyText.includes('buyer@example.com'), false);
    assert.equal(bodyText.includes('Minh Nguyen'), false);
    assert.deepEqual(JSON.parse(bodyText), {
      ok: true,
      status: 'sent',
      locale: 'cs',
    });

    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[0], {
      fn: 'claim_onboarding_email',
      args: { p_locale: 'cs' },
    });
    assert.deepEqual(fake.calls[1], {
      fn: 'complete_onboarding_email',
      args: {
        p_claim_nonce: TEST_CLAIM_NONCE,
        p_status: 'sent',
        p_provider_message_id: '<msg-123@brevo>',
        p_last_error_code: null,
      },
    });

    assert.ok(sentPayload);
    const captured = sentPayload as BrevoSendInput;
    assert.equal(captured.from, 'Rate <hi@rate.vn>');
    assert.equal(captured.replyTo, 'hi@rate.vn');
    assert.equal(captured.locale, 'cs');
    assert.equal(
      captured.subject,
      'Vítejte na Rate - Nakupujte chytře se skutečnou historií cen'
    );
    const unsubUrl = new URL(captured.unsubscribeUrl);
    assert.equal(unsubUrl.pathname, '/api/v1/rate/email/unsubscribe');
    assert.equal(unsubUrl.searchParams.get('locale'), 'cs');
    const token = unsubUrl.searchParams.get('token') ?? '';
    const verified = verifyEmailUnsubscribeToken(token, TEST_SECRET);
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.payload.uid, TEST_USER_ID);
      assert.equal(verified.payload.purpose, 'onboarding');
    }
  }

  // 8b. Env overrides RATE_ONBOARDING_EMAIL_FROM and RATE_ONBOARDING_EMAIL_REPLY_TO remain honored
  {
    const fake = createFakeRateClient({
      claimData: [
        { claimed: true, claim_nonce: TEST_CLAIM_NONCE, status: 'pending' },
      ],
    });
    let sentPayload: BrevoSendInput | null = null;
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'en' }),
      {
        env: makeEnv({
          RATE_ONBOARDING_EMAIL_FROM: 'Rate Team <welcome@rate.vn>',
          RATE_ONBOARDING_EMAIL_REPLY_TO: 'replies@rate.vn',
        }),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
        sendEmail: async (input) => {
          sentPayload = input;
          return {
            status: 'sent',
            httpStatus: 201,
            providerMessageId: '<msg-override@brevo>',
          };
        },
      }
    );
    assert.equal(res.status, 200);
    assert.ok(sentPayload);
    const captured = sentPayload as BrevoSendInput;
    assert.equal(captured.from, 'Rate Team <welcome@rate.vn>');
    assert.equal(captured.replyTo, 'replies@rate.vn');
  }

  // 9. Brevo 429 -> failed, Brevo 503/timeout -> unknown (both recorded cleanly via complete_onboarding_email)
  for (const outcome of [
    { status: 'failed', errorCode: 'HTTP_429', httpStatus: 429 },
    { status: 'unknown', errorCode: 'TIMEOUT' },
  ] satisfies BrevoSendOutcome[]) {
    const fake = createFakeRateClient({
      claimData: {
        claimed: true,
        claim_nonce: TEST_CLAIM_NONCE,
        status: 'pending',
      },
    });
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'en' }),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
        sendEmail: async () => outcome,
      }
    );
    assert.equal(res.status, 202);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: outcome.status,
      locale: 'en',
      errorCode: outcome.errorCode,
    });
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[1], {
      fn: 'complete_onboarding_email',
      args: {
        p_claim_nonce: TEST_CLAIM_NONCE,
        p_status: outcome.status,
        p_provider_message_id: null,
        p_last_error_code: outcome.errorCode,
      },
    });
  }

  // 10. Unexpected throw from sendEmail completes claim as unknown (never stuck in pending)
  {
    const fake = createFakeRateClient({
      claimData: {
        claimed: true,
        claim_nonce: TEST_CLAIM_NONCE,
        status: 'pending',
      },
    });
    const res = await handleOnboardingWelcomePost(
      makeRequest({ locale: 'vi' }),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
        sendEmail: async () => {
          throw new Error('unexpected crash');
        },
      }
    );
    assert.equal(res.status, 202);
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      status: 'unknown',
      locale: 'vi',
      errorCode: 'SEND_THREW',
    });
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[1], {
      fn: 'complete_onboarding_email',
      args: {
        p_claim_nonce: TEST_CLAIM_NONCE,
        p_status: 'unknown',
        p_provider_message_id: null,
        p_last_error_code: 'SEND_THREW',
      },
    });
  }

  console.warn('✅ onboarding-welcome-route.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
