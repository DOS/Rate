import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  EMAIL_PREFERENCES_HEADERS,
  handleEmailPreferencesGet,
  handleEmailPreferencesPatch,
  isTrustedSameOriginPatch,
  type EmailPreferencesDbError,
  type SetEmailPreferencesRpcRow,
  type UserEmailPreferencesRow,
  type UserOnboardingEmailRow,
} from '../email-preferences-handler';
import { verifyEmailUnsubscribeWebhookSignature } from '../email-unsubscribe-token';
import { OPTIONS as routeOptions } from '@/app/api/v1/rate/email/preferences/route';
import { localeProxy } from '@/proxy';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';

const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const TEST_EMAIL = 'private-buyer@example.com';
const TEST_DISPLAY_NAME = 'Private Tester';
const TEST_CLAIM_NONCE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TEST_PROVIDER_MSG_ID = '<secret-brevo-msg-id@brevo>';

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

interface RecordedSelect {
  table: string;
  columns: string;
  options?: unknown;
  filters: Array<{ column: string; value: string | boolean }>;
}

interface RecordedRpc {
  fn: string;
  args: Record<string, unknown>;
}

function createFakeRateClient(options: {
  prefsData?: UserEmailPreferencesRow | null;
  prefsError?: EmailPreferencesDbError | null;
  prefsThrow?: unknown;
  onboardingData?: UserOnboardingEmailRow | null;
  onboardingError?: EmailPreferencesDbError | null;
  onboardingThrow?: unknown;
  priceAlertsCount?: number | null;
  priceAlertsError?: EmailPreferencesDbError | null;
  priceAlertsThrow?: unknown;
  rpcData?: SetEmailPreferencesRpcRow | SetEmailPreferencesRpcRow[] | null;
  rpcError?: EmailPreferencesDbError | null;
  rpcThrow?: unknown;
}) {
  const selects: RecordedSelect[] = [];
  const rpcs: RecordedRpc[] = [];

  const rateClient = {
    from(table: string) {
      return {
        select(columns: string, selectOptions?: unknown) {
          const record: RecordedSelect = {
            table,
            columns,
            options: selectOptions,
            filters: [],
          };
          selects.push(record);

          if (table === 'price_alerts') {
            const chain = {
              eq(column: string, value: string | boolean) {
                record.filters.push({ column, value });
                return chain;
              },
              then(
                onFulfilled?: (value: unknown) => unknown,
                onRejected?: (reason: unknown) => unknown
              ) {
                const promise = (async () => {
                  if (options.priceAlertsThrow !== undefined) {
                    throw options.priceAlertsThrow;
                  }
                  return {
                    data: null,
                    count: options.priceAlertsCount ?? 0,
                    error: options.priceAlertsError ?? null,
                  };
                })();
                return promise.then(onFulfilled, onRejected);
              },
            };
            return chain;
          }

          const singleChain = {
            eq(column: string, value: string) {
              record.filters.push({ column, value });
              return singleChain;
            },
            async maybeSingle() {
              if (table === 'user_email_preferences') {
                if (options.prefsThrow !== undefined) {
                  throw options.prefsThrow;
                }
                return {
                  data: options.prefsData ?? null,
                  error: options.prefsError ?? null,
                };
              }
              if (table === 'user_onboarding_emails') {
                if (options.onboardingThrow !== undefined) {
                  throw options.onboardingThrow;
                }
                return {
                  data: options.onboardingData ?? null,
                  error: options.onboardingError ?? null,
                };
              }
              return {
                data: null,
                error: { code: 'PGRST205', message: 'not found' },
              };
            },
          };
          return singleChain;
        },
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      if (options.rpcThrow !== undefined) {
        throw options.rpcThrow;
      }
      return {
        data: options.rpcData ?? null,
        error: options.rpcError ?? null,
      };
    },
  };

  return {
    rateClient: rateClient as unknown as AuthenticatedRateRequest['rateClient'],
    selects,
    rpcs,
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: TEST_USER_ID,
    email: TEST_EMAIL,
    email_confirmed_at: '2026-12-19T00:00:00.000Z',
    user_metadata: { full_name: TEST_DISPLAY_NAME },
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
    RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
    ...overrides,
  };
}

function makeGetRequest(extraHeaders: Record<string, string> = {}) {
  return new Request('https://rate.vn/api/v1/rate/email/preferences', {
    method: 'GET',
    headers: {
      'x-forwarded-for': '203.0.113.10',
      ...extraHeaders,
    },
  });
}

function makePatchRequest(
  body: string | Record<string, unknown> | undefined = {
    marketingOptIn: false,
  },
  extraHeaders: Record<string, string> = {},
  url = 'https://rate.vn/api/v1/rate/email/preferences'
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: 'https://rate.vn',
    'Sec-Fetch-Site': 'same-origin',
    'x-forwarded-for': '203.0.113.10',
    ...extraHeaders,
  };
  return new Request(url, {
    method: 'PATCH',
    headers,
    body: typeof body === 'string' ? body : body ? JSON.stringify(body) : '',
  });
}

function assertPrivateNoStore(res: Response, label: string) {
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: must emit Cache-Control: private, no-store`
  );
}

function assertNoPiiOrSecrets(bodyText: string, label: string) {
  for (const sensitive of [
    TEST_EMAIL,
    TEST_DISPLAY_NAME,
    TEST_SECRET,
    TEST_CLAIM_NONCE,
    TEST_PROVIDER_MSG_ID,
    'claim_nonce',
    'provider_message_id',
    'subscriber_email',
  ]) {
    assert.equal(
      bodyText.includes(sensitive),
      false,
      `${label}: response leaked sensitive string "${sensitive}"`
    );
  }
}

test('GET /api/v1/rate/email/preferences returns 401 with private, no-store when unauthenticated', async () => {
  const res = await handleEmailPreferencesGet(makeGetRequest(), {
    preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
    getRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async (_req, _action, headers) => ({
      ok: false,
      response: NextResponse.json(
        { ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized' },
        { status: 401, headers }
      ),
    }),
  });
  assert.equal(res.status, 401);
  assertPrivateNoStore(res, 'GET 401');

  // Real default auth path without any cookie or Bearer header returns 401 AUTH_REQUIRED
  const unauthDefaultRes = await handleEmailPreferencesGet(makeGetRequest(), {
    preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
    getRateLimiter: ALLOW_ALL_LIMITER,
  });
  assert.equal(unauthDefaultRes.status, 401);
  assertPrivateNoStore(unauthDefaultRes, 'GET default 401');
  assert.equal(
    ((await unauthDefaultRes.json()) as { code?: string }).code,
    'AUTH_REQUIRED'
  );
});

test('GET authenticates same-origin browser cookie session without Origin via real authenticateRateRequest and rejects cross-site cookie GET', async () => {
  const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const originalFetch = globalThis.fetch;

  const cookieJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.cookie.jwt';
  const sessionPayload = Buffer.from(
    JSON.stringify({ access_token: cookieJwt }),
    'utf8'
  ).toString('base64url');
  const authCookieHeader = `sb-testref-auth-token=base64-${sessionPayload}`;

  // Cross-site cookie GET is rejected with 403 before touching Supabase
  const crossSiteGetHeaders: Array<Record<string, string>> = [
    { Cookie: authCookieHeader, 'Sec-Fetch-Site': 'cross-site' },
    { Cookie: authCookieHeader, 'Sec-Fetch-Site': 'same-site' },
    { Cookie: authCookieHeader, Origin: 'https://evil.example' },
  ];
  for (const extraHeaders of crossSiteGetHeaders) {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 500 });
    }) as typeof fetch;
    try {
      const blocked = await handleEmailPreferencesGet(
        makeGetRequest(extraHeaders),
        {
          env: makeEnv(),
          preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
          getRateLimiter: ALLOW_ALL_LIMITER,
        }
      );
      assert.equal(blocked.status, 403);
      assert.equal(fetchCalled, false);
      assertPrivateNoStore(blocked, 'GET cross-site cookie reject');
      assert.equal(
        ((await blocked.json()) as { code?: string }).code,
        'CROSS_SITE'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // Same-origin browser GET with session cookie and NO Origin header succeeds via real authenticateRateRequest
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  const seenAuthHeaders: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const authHeader = headers.get('authorization') ?? '';
    if (authHeader) seenAuthHeaders.push(authHeader);

    if (url.includes('/auth/v1/user')) {
      return new Response(
        JSON.stringify({
          id: TEST_USER_ID,
          email: TEST_EMAIL,
          email_confirmed_at: '2026-12-19T00:00:00.000Z',
          aud: 'authenticated',
          created_at: '2026-12-19T00:00:00.000Z',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    if (url.includes('/rest/v1/user_email_preferences')) {
      return new Response(
        JSON.stringify({
          marketing_unsubscribed_at: null,
          updated_at: '2026-12-19T09:00:00.000Z',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    if (url.includes('/rest/v1/user_onboarding_emails')) {
      return new Response(JSON.stringify(null), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/price_alerts')) {
      return new Response(null, {
        status: 200,
        headers: { 'Content-Range': '0-1/2' },
      });
    }
    return new Response(JSON.stringify({ message: 'unexpected url' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const browserGetReq = new Request(
      'https://rate.vn/api/v1/rate/email/preferences',
      {
        method: 'GET',
        headers: {
          Cookie: authCookieHeader,
          'Sec-Fetch-Site': 'same-origin',
          'x-forwarded-for': '203.0.113.77',
        },
      }
    );
    const res = await handleEmailPreferencesGet(browserGetReq, {
      env: makeEnv(),
      preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
      getRateLimiter: ALLOW_ALL_LIMITER,
    });
    assert.equal(res.status, 200);
    assertPrivateNoStore(res, 'GET real cookie auth without Origin');
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      schemaReady: true,
      preferences: {
        marketingOptIn: true,
        marketingUnsubscribedAt: null,
        updatedAt: '2026-12-19T09:00:00.000Z',
      },
      onboardingEmail: null,
      activePriceAlerts: 2,
    });
    assert.ok(
      seenAuthHeaders.includes(`Bearer ${cookieJwt}`),
      'Real authenticateRateRequest must validate the extracted cookie JWT'
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
    }
    if (originalSupabaseAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalSupabaseAnonKey;
    }
  }
});

test('GET and PATCH enforce pre-auth IP rate limit before calling authenticate', async () => {
  let authCalled = false;
  const denyLimiter = { allow: () => false };

  const getRes = await handleEmailPreferencesGet(makeGetRequest(), {
    preAuthIpRateLimiter: denyLimiter,
    getRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async () => {
      authCalled = true;
      return makeAuth(createFakeRateClient({}));
    },
  });
  assert.equal(getRes.status, 429);
  assertPrivateNoStore(getRes, 'GET pre-auth 429');
  assert.equal(getRes.headers.get('ratelimit-limit'), '120');
  assert.equal(getRes.headers.get('ratelimit-policy'), '120;w=60');
  assert.ok(
    (getRes.headers.get('access-control-expose-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .includes('ratelimit-policy'),
    'GET pre-auth 429 must expose RateLimit-Policy'
  );
  assert.equal(authCalled, false);

  const patchRes = await handleEmailPreferencesPatch(makePatchRequest(), {
    env: makeEnv(),
    preAuthIpRateLimiter: denyLimiter,
    patchRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async () => {
      authCalled = true;
      return makeAuth(createFakeRateClient({}));
    },
  });
  assert.equal(patchRes.status, 429);
  assertPrivateNoStore(patchRes, 'PATCH pre-auth 429');
  assert.equal(patchRes.headers.get('ratelimit-limit'), '120');
  assert.equal(patchRes.headers.get('ratelimit-policy'), '120;w=60');
  assert.ok(
    (patchRes.headers.get('access-control-expose-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .includes('ratelimit-policy'),
    'PATCH pre-auth 429 must expose RateLimit-Policy'
  );
  assert.equal(authCalled, false);
});

test('GET enforces BoundedSlidingWindowRateLimiter keyed by userId + client IP', async () => {
  const seenKeys: string[] = [];
  const fake = createFakeRateClient({ priceAlertsCount: 1 });
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxBuckets: 100,
  });

  const wrappedLimiter = {
    allow(key: string) {
      seenKeys.push(key);
      return limiter.allow(key);
    },
    check(key: string) {
      seenKeys.push(key);
      return limiter.check(key);
    },
  };

  for (let i = 0; i < 2; i += 1) {
    const res = await handleEmailPreferencesGet(makeGetRequest(), {
      preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
      getRateLimiter: wrappedLimiter,
      authenticate: async () => makeAuth(fake),
    });
    assert.equal(res.status, 200);
    assertPrivateNoStore(res, `GET allowed #${i + 1}`);
  }

  const limited = await handleEmailPreferencesGet(makeGetRequest(), {
    preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
    getRateLimiter: wrappedLimiter,
    authenticate: async () => makeAuth(fake),
  });
  assert.equal(limited.status, 429);
  assertPrivateNoStore(limited, 'GET 429');
  assert.equal(limited.headers.get('ratelimit-limit'), '2');
  assert.equal(limited.headers.get('ratelimit-remaining'), '0');
  assert.equal(limited.headers.get('ratelimit-policy'), '2;w=60');
  assert.ok(
    (limited.headers.get('access-control-expose-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .includes('ratelimit-policy'),
    'GET 429 must expose RateLimit-Policy'
  );
  assert.equal(seenKeys.length, 3);
  for (const key of seenKeys) {
    assert.ok(key.startsWith(`${TEST_USER_ID}:`), `key must include userId`);
    assert.ok(key.length > TEST_USER_ID.length + 1, `key must include IP`);
  }
});

test('GET returns preferences, onboarding summary, and activePriceAlerts with safe column projection and zero PII', async () => {
  const fake = createFakeRateClient({
    prefsData: {
      marketing_unsubscribed_at: '2026-12-19T08:00:00.000Z',
      updated_at: '2026-12-19T08:00:00.000Z',
    },
    onboardingData: {
      status: 'sent',
      locale: 'en',
      sent_at: '2026-12-18T12:00:00.000Z',
      updated_at: '2026-12-18T12:00:05.000Z',
    },
    priceAlertsCount: 4,
  });

  const res = await handleEmailPreferencesGet(makeGetRequest(), {
    getRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async () => makeAuth(fake),
  });
  assert.equal(res.status, 200);
  assertPrivateNoStore(res, 'GET happy path');
  const bodyText = await res.text();
  assertNoPiiOrSecrets(bodyText, 'GET happy path');

  assert.deepEqual(JSON.parse(bodyText), {
    ok: true,
    schemaReady: true,
    preferences: {
      marketingOptIn: false,
      marketingUnsubscribedAt: '2026-12-19T08:00:00.000Z',
      updatedAt: '2026-12-19T08:00:00.000Z',
    },
    onboardingEmail: {
      status: 'sent',
      locale: 'en',
      sentAt: '2026-12-18T12:00:00.000Z',
      updatedAt: '2026-12-18T12:00:05.000Z',
    },
    activePriceAlerts: 4,
  });

  const onboardingSelect = fake.selects.find(
    (s) => s.table === 'user_onboarding_emails'
  );
  assert.ok(onboardingSelect);
  assert.equal(onboardingSelect.columns, 'status, locale, sent_at, updated_at');
  assert.equal(onboardingSelect.columns.includes('claim_nonce'), false);
  assert.equal(onboardingSelect.columns.includes('provider_message_id'), false);
});

test('GET defaults to opted-in when user has no preferences or onboarding rows', async () => {
  const fake = createFakeRateClient({
    prefsData: null,
    onboardingData: null,
    priceAlertsCount: 0,
  });

  const res = await handleEmailPreferencesGet(makeGetRequest(), {
    getRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async () => makeAuth(fake),
  });
  assert.equal(res.status, 200);
  assertPrivateNoStore(res, 'GET empty rows');
  assert.deepEqual(await res.json(), {
    ok: true,
    schemaReady: true,
    preferences: {
      marketingOptIn: true,
      marketingUnsubscribedAt: null,
      updatedAt: null,
    },
    onboardingEmail: null,
    activePriceAlerts: 0,
  });
});

test('GET fails open with schemaReady: false on PGRST205, PGRST202, 42P01, 42883 (returned and thrown)', async () => {
  for (const code of ['PGRST205', 'PGRST202', '42P01', '42883']) {
    const fakeReturned = createFakeRateClient({
      prefsError: { code, message: 'relation does not exist' },
      onboardingError: { code, message: 'relation does not exist' },
      priceAlertsCount: 3,
    });
    const res1 = await handleEmailPreferencesGet(makeGetRequest(), {
      getRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fakeReturned),
    });
    assert.equal(res1.status, 200);
    assertPrivateNoStore(res1, `GET missing schema returned ${code}`);
    assert.deepEqual(await res1.json(), {
      ok: true,
      schemaReady: false,
      preferences: {
        marketingOptIn: null,
        marketingUnsubscribedAt: null,
        updatedAt: null,
      },
      onboardingEmail: null,
      activePriceAlerts: 3,
    });

    const fakeThrown = createFakeRateClient({
      prefsThrow: { code },
      onboardingThrow: { code },
      priceAlertsError: { code, message: 'unavailable' },
    });
    const res2 = await handleEmailPreferencesGet(makeGetRequest(), {
      getRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fakeThrown),
    });
    assert.equal(res2.status, 200);
    assertPrivateNoStore(res2, `GET missing schema thrown ${code}`);
    assert.deepEqual(await res2.json(), {
      ok: true,
      schemaReady: false,
      preferences: {
        marketingOptIn: null,
        marketingUnsubscribedAt: null,
        updatedAt: null,
      },
      onboardingEmail: null,
      activePriceAlerts: null,
    });
  }
});

test('GET returns 500 without leaking DB details on non-schema preferences query failure', async () => {
  const fake = createFakeRateClient({
    prefsError: {
      code: '08006',
      message: 'connection failure on internal_secret_host',
    },
  });
  const res = await handleEmailPreferencesGet(makeGetRequest(), {
    getRateLimiter: ALLOW_ALL_LIMITER,
    authenticate: async () => makeAuth(fake),
  });
  assert.equal(res.status, 500);
  assertPrivateNoStore(res, 'GET 500');
  const text = await res.text();
  assert.equal(text.includes('internal_secret_host'), false);
  assert.deepEqual(JSON.parse(text), {
    ok: false,
    code: 'PREFERENCES_LOAD_FAILED',
    error: 'Failed to load email preferences.',
  });
});

test('PATCH returns 401 with private, no-store when unauthenticated', async () => {
  const res = await handleEmailPreferencesPatch(
    new Request('https://rate.vn/api/v1/rate/email/preferences', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketingOptIn: false }),
    }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async (_req, _action, headers) => ({
        ok: false,
        response: NextResponse.json(
          { ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized' },
          { status: 401, headers }
        ),
      }),
    }
  );
  assert.equal(res.status, 401);
  assertPrivateNoStore(res, 'PATCH 401');
});

test('PATCH enforces strict same-origin / CSRF checks on cookie-authenticated requests while allowing Bearer API requests', async () => {
  const fake = createFakeRateClient({
    rpcData: [
      {
        marketing_opt_in: false,
        marketing_unsubscribed_at: '2026-12-20T01:00:00.000Z',
        updated_at: '2026-12-20T01:00:00.000Z',
      },
    ],
  });

  // Pre-auth cross-site rejection when Cookie header is present (never hits authenticate)
  let authCalled = false;
  const preAuthBlocked = await handleEmailPreferencesPatch(
    new Request('https://rate.vn/api/v1/rate/email/preferences', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'sb-dos-auth-token=fake',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ marketingOptIn: false }),
    }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => {
        authCalled = true;
        return makeAuth(fake);
      },
    }
  );
  assert.equal(preAuthBlocked.status, 403);
  assert.equal(authCalled, false);
  assertPrivateNoStore(preAuthBlocked, 'PATCH pre-auth CSRF');
  assert.equal(
    ((await preAuthBlocked.json()) as { code?: string }).code,
    'CROSS_SITE'
  );

  // Post-auth CSRF rejections for cookie-authenticated requests (missing Origin, cross-site Origin, bad Sec-Fetch-Site, spoofed x-forwarded-host)
  const csrfCases: Array<Record<string, string>> = [
    { 'Content-Type': 'application/json' },
    {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'same-origin',
    },
    {
      'Content-Type': 'application/json',
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'cross-site',
    },
    {
      'Content-Type': 'application/json',
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'same-site',
    },
    {
      'Content-Type': 'application/json',
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'none',
    },
    {
      'Content-Type': 'application/json',
      Origin: 'null',
    },
    {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'x-forwarded-host': 'evil.example',
    },
  ];

  for (const headers of csrfCases) {
    const res = await handleEmailPreferencesPatch(
      new Request('https://rate.vn/api/v1/rate/email/preferences', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ marketingOptIn: false }),
      }),
      {
        env: makeEnv(),
        patchRateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => makeAuth(fake),
      }
    );
    assert.equal(res.status, 403);
    assertPrivateNoStore(res, 'PATCH CSRF reject');
    assert.equal(((await res.json()) as { code?: string }).code, 'CROSS_SITE');
  }

  // Loopback and Vercel preview origins are accepted when matching request host
  assert.equal(
    isTrustedSameOriginPatch(
      new Request('http://localhost:3000/api/v1/rate/email/preferences', {
        method: 'PATCH',
        headers: {
          Origin: 'http://localhost:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      }),
      makeEnv()
    ),
    true
  );
  assert.equal(
    isTrustedSameOriginPatch(
      new Request(
        'https://rate-git-feat.vercel.app/api/v1/rate/email/preferences',
        {
          method: 'PATCH',
          headers: {
            Origin: 'https://rate-git-feat.vercel.app',
            'Sec-Fetch-Site': 'same-origin',
          },
        }
      ),
      makeEnv({ VERCEL_URL: 'rate-git-feat.vercel.app' })
    ),
    true
  );

  // Bearer token API request succeeds WITHOUT Origin and even with cross-site Sec-Fetch-Site
  const bearerRes = await handleEmailPreferencesPatch(
    new Request('https://api.rate.vn/api/v1/rate/email/preferences', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer valid.api.jwt.token',
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ marketingOptIn: false }),
    }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(bearerRes.status, 200);
  assertPrivateNoStore(bearerRes, 'PATCH Bearer API');
  const bearerJson = (await bearerRes.json()) as Record<string, unknown>;
  assert.equal(bearerJson.persistedVia, 'rpc');
});

test('PATCH enforces 20 req/min per user + IP rate limiter', async () => {
  const seenKeys: string[] = [];
  const fake = createFakeRateClient({
    rpcData: [
      {
        marketing_opt_in: true,
        marketing_unsubscribed_at: null,
        updated_at: '2026-12-20T01:00:00.000Z',
      },
    ],
  });
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 1,
    maxBuckets: 100,
  });
  const wrappedLimiter = {
    allow(key: string) {
      seenKeys.push(key);
      return limiter.allow(key);
    },
    check(key: string) {
      seenKeys.push(key);
      return limiter.check(key);
    },
  };

  const first = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: true }),
    {
      env: makeEnv(),
      patchRateLimiter: wrappedLimiter,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(first.status, 200);

  const second = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: true }),
    {
      env: makeEnv(),
      patchRateLimiter: wrappedLimiter,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(second.status, 429);
  assertPrivateNoStore(second, 'PATCH 429');
  assert.equal(second.headers.get('ratelimit-limit'), '1');
  assert.equal(second.headers.get('ratelimit-policy'), '1;w=60');
  assert.ok(
    (second.headers.get('access-control-expose-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .includes('ratelimit-policy'),
    'PATCH 429 must expose RateLimit-Policy'
  );
  assert.equal(seenKeys.length, 2);
  assert.ok(seenKeys[0]!.startsWith(`${TEST_USER_ID}:`));
});

test('PATCH rejects oversized (>2,048 bytes), non-JSON, malformed, prototype-polluting, unknown-key, and non-boolean bodies', async () => {
  const fake = createFakeRateClient({});

  // Declared oversized Content-Length -> 413
  const oversizedHeaderRes = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: true }, { 'Content-Length': '2049' }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(oversizedHeaderRes.status, 413);
  assertPrivateNoStore(oversizedHeaderRes, 'PATCH 413 header');

  // Actual oversized streaming body (> 2,048 bytes) -> 413
  const hugePayload = `{"marketingOptIn":true,"pad":"${'a'.repeat(2100)}"}`;
  const oversizedBodyRes = await handleEmailPreferencesPatch(
    makePatchRequest(hugePayload),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(oversizedBodyRes.status, 413);
  assertPrivateNoStore(oversizedBodyRes, 'PATCH 413 stream');

  // Non-JSON Content-Type -> 400 INVALID_BODY
  const badContentTypeRes = await handleEmailPreferencesPatch(
    makePatchRequest(
      { marketingOptIn: true },
      { 'Content-Type': 'text/plain' }
    ),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
    }
  );
  assert.equal(badContentTypeRes.status, 400);
  assertPrivateNoStore(badContentTypeRes, 'PATCH bad Content-Type');
  assert.equal(
    ((await badContentTypeRes.json()) as { code?: string }).code,
    'INVALID_BODY'
  );

  // Invalid JSON / unknown keys / prototype pollution / non-boolean values -> 400 INVALID_BODY
  const badBodies = [
    '',
    'not-json',
    'null',
    'true',
    '[]',
    '{}',
    '{"marketingOptIn":"true"}',
    '{"marketingOptIn":1}',
    '{"marketingOptIn":0}',
    '{"marketingOptIn":null}',
    '{"marketingOptIn":{}}',
    '{"marketingOptIn":true,"extra":false}',
    '{"marketingOptIn":true,"marketingOptIn":false}',
    '{"other":true}',
    '{"__proto__":{"polluted":true},"marketingOptIn":true}',
    '{"constructor":{"prototype":{"polluted":true}},"marketingOptIn":true}',
    '{"prototype":{},"marketingOptIn":true}',
    '{"__proto__":{"polluted":true}}',
  ];

  for (const rawBody of badBodies) {
    const res = await handleEmailPreferencesPatch(makePatchRequest(rawBody), {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake),
    });
    assert.equal(res.status, 400, `Expected 400 for body: ${rawBody}`);
    assertPrivateNoStore(res, `PATCH 400 ${rawBody}`);
    const json = (await res.json()) as { ok?: boolean; code?: string };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'INVALID_BODY');
  }
  assert.equal(fake.rpcs.length, 0);
  assert.equal(
    ({} as Record<string, unknown>).polluted,
    undefined,
    'Object.prototype must not be polluted'
  );
});

test('PATCH primary RPC path persists opt-out and opt-in cleanly with zero PII', async () => {
  // Opt-out
  {
    const fake = createFakeRateClient({
      rpcData: [
        {
          marketing_opt_in: false,
          marketing_unsubscribed_at: '2026-12-20T01:05:00.000Z',
          updated_at: '2026-12-20T01:05:00.000Z',
        },
      ],
    });
    const res = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: false }),
      {
        env: makeEnv(),
        patchRateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => makeAuth(fake),
      }
    );
    assert.equal(res.status, 200);
    assertPrivateNoStore(res, 'PATCH RPC opt-out');
    const bodyText = await res.text();
    assertNoPiiOrSecrets(bodyText, 'PATCH RPC opt-out');
    assert.deepEqual(JSON.parse(bodyText), {
      ok: true,
      schemaReady: true,
      persistedVia: 'rpc',
      preferences: {
        marketingOptIn: false,
        marketingUnsubscribedAt: '2026-12-20T01:05:00.000Z',
        updatedAt: '2026-12-20T01:05:00.000Z',
      },
    });
    assert.deepEqual(fake.rpcs, [
      { fn: 'set_email_preferences', args: { p_marketing_opt_in: false } },
    ]);
  }

  // Opt-in
  {
    const fake = createFakeRateClient({
      rpcData: {
        marketing_opt_in: true,
        marketing_unsubscribed_at: null,
        updated_at: '2026-12-20T01:06:00.000Z',
      },
    });
    const res = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: true }),
      {
        env: makeEnv(),
        patchRateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => makeAuth(fake),
      }
    );
    assert.equal(res.status, 200);
    assertPrivateNoStore(res, 'PATCH RPC opt-in');
    assert.deepEqual(await res.json(), {
      ok: true,
      schemaReady: true,
      persistedVia: 'rpc',
      preferences: {
        marketingOptIn: true,
        marketingUnsubscribedAt: null,
        updatedAt: '2026-12-20T01:06:00.000Z',
      },
    });
    assert.deepEqual(fake.rpcs, [
      { fn: 'set_email_preferences', args: { p_marketing_opt_in: true } },
    ]);
  }
});

test('PATCH missing-schema fallback forwards signed webhook for marketingOptIn: false and returns 503 SCHEMA_NOT_READY otherwise', async () => {
  for (const code of ['PGRST202', '42883', 'PGRST205', '42P01']) {
    // 1. marketingOptIn: false with valid secret + public webhook URL -> 200 persistedVia: 'webhook'
    let capturedUrl = '';
    let capturedSig = '';
    let capturedBody = '';
    const fakeOptOut = createFakeRateClient({
      rpcError: { code, message: 'function not found' },
    });
    const resOptOut = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: false }),
      {
        env: makeEnv(),
        preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
        patchRateLimiter: ALLOW_ALL_LIMITER,
        webhookUidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        nowIso: () => '2026-12-20T01:10:00.000Z',
        authenticate: async () => makeAuth(fakeOptOut),
        fetchImpl: async (input, init) => {
          capturedUrl = String(input);
          const headers = init?.headers as Record<string, string>;
          capturedSig = headers['X-Rate-Unsubscribe-Signature'] ?? '';
          capturedBody = String(init?.body ?? '');
          assert.equal(init?.redirect, 'error');
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }
    );
    assert.equal(resOptOut.status, 200);
    assertPrivateNoStore(resOptOut, `PATCH webhook fallback ${code}`);
    const bodyText = await resOptOut.text();
    assertNoPiiOrSecrets(bodyText, `PATCH webhook fallback ${code}`);
    assert.deepEqual(JSON.parse(bodyText), {
      ok: true,
      schemaReady: false,
      persistedVia: 'webhook',
      preferences: {
        marketingOptIn: false,
        marketingUnsubscribedAt: '2026-12-20T01:10:00.000Z',
        updatedAt: '2026-12-20T01:10:00.000Z',
      },
    });
    assert.equal(capturedUrl, TEST_WEBHOOK_URL);
    assert.equal(
      verifyEmailUnsubscribeWebhookSignature(
        capturedBody,
        capturedSig,
        TEST_SECRET
      ),
      true
    );
    assert.deepEqual(JSON.parse(capturedBody), {
      uid: TEST_USER_ID,
      purpose: 'marketing',
      unsubscribedAt: '2026-12-20T01:10:00.000Z',
    });

    // 2. marketingOptIn: true -> 503 SCHEMA_NOT_READY without calling webhook
    let webhookCalled = false;
    const fakeOptIn = createFakeRateClient({
      rpcThrow: { code },
    });
    const resOptIn = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: true }),
      {
        env: makeEnv(),
        patchRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fakeOptIn),
        fetchImpl: async () => {
          webhookCalled = true;
          return new Response(null, { status: 200 });
        },
      }
    );
    assert.equal(resOptIn.status, 503);
    assert.equal(webhookCalled, false);
    assertPrivateNoStore(resOptIn, `PATCH 503 opt-in ${code}`);
    assert.deepEqual(await resOptIn.json(), {
      ok: false,
      code: 'SCHEMA_NOT_READY',
      schemaReady: false,
      error:
        'Email preference updates are temporarily unavailable while cloud sync rolls out.',
    });
  }
});

test('PATCH webhook fallback returns 503 SCHEMA_NOT_READY when secret/URL invalid or DNS resolves private, and 502 on upstream failure', async () => {
  const fake = createFakeRateClient({
    rpcError: { code: 'PGRST202', message: 'missing rpc' },
  });

  // Invalid env configs never call fetch
  for (const overrides of [
    { RATE_EMAIL_UNSUBSCRIBE_SECRET: '' },
    { RATE_EMAIL_UNSUBSCRIBE_SECRET: 'too-short' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: '' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'http://example.com/hook' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://127.0.0.1/hook' },
    { RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: 'https://localhost/hook' },
  ]) {
    let fetchCalled = false;
    const res = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: false }),
      {
        env: makeEnv(overrides),
        patchRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(fake),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(null, { status: 200 });
        },
      }
    );
    assert.equal(res.status, 503);
    assert.equal(fetchCalled, false);
    assertPrivateNoStore(res, 'PATCH 503 invalid webhook env');
    assert.equal(
      ((await res.json()) as { code?: string }).code,
      'SCHEMA_NOT_READY'
    );
  }

  // Private/failing DNS lookups never call fetch
  for (const failingLookup of PRIVATE_DNS_LOOKUPS) {
    let fetchCalled = false;
    const res = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: false }),
      {
        env: makeEnv(),
        preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
        patchRateLimiter: ALLOW_ALL_LIMITER,
        webhookUidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: async () => failingLookup(),
        authenticate: async () => makeAuth(fake),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(null, { status: 200 });
        },
      }
    );
    assert.equal(res.status, 503);
    assert.equal(fetchCalled, false);
    assertPrivateNoStore(res, 'PATCH 503 private DNS');
  }

  // Shared per-account webhook UID limiter blocks fallback before DNS lookup or fetch
  {
    let dnsLookupCalls = 0;
    let fetchCalled = false;
    const resUidLimited = await handleEmailPreferencesPatch(
      makePatchRequest({ marketingOptIn: false }),
      {
        env: makeEnv(),
        preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
        patchRateLimiter: ALLOW_ALL_LIMITER,
        webhookUidRateLimiter: { allow: () => false },
        dnsLookup: async () => {
          dnsLookupCalls += 1;
          return PUBLIC_DNS_LOOKUP();
        },
        authenticate: async () => makeAuth(fake),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(null, { status: 200 });
        },
      }
    );
    assert.equal(resUidLimited.status, 429);
    assert.equal(dnsLookupCalls, 0);
    assert.equal(fetchCalled, false);
    assertPrivateNoStore(resUidLimited, 'PATCH 429 webhook uid limit');
    assert.equal(resUidLimited.headers.get('ratelimit-limit'), '20');
    assert.equal(resUidLimited.headers.get('ratelimit-policy'), '20;w=60');
    assert.ok(
      (resUidLimited.headers.get('access-control-expose-headers') ?? '')
        .toLowerCase()
        .split(',')
        .map((h) => h.trim())
        .includes('ratelimit-policy'),
      'PATCH webhook uid 429 must expose RateLimit-Policy'
    );
  }

  // Upstream non-2xx -> 502 PERSIST_FAILED
  const res502 = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: false }),
    {
      env: makeEnv(),
      preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
      patchRateLimiter: ALLOW_ALL_LIMITER,
      webhookUidRateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      authenticate: async () => makeAuth(fake),
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
    }
  );
  assert.equal(res502.status, 502);
  assertPrivateNoStore(res502, 'PATCH 502 webhook non-2xx');
  const text502 = await res502.text();
  assertNoPiiOrSecrets(text502, 'PATCH 502');
  assert.deepEqual(JSON.parse(text502), {
    ok: false,
    code: 'PERSIST_FAILED',
    schemaReady: false,
    error: 'Could not persist email preference update.',
  });

  // Upstream throws -> 502 PERSIST_FAILED
  const resThrow = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: false }),
    {
      env: makeEnv(),
      preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
      patchRateLimiter: ALLOW_ALL_LIMITER,
      webhookUidRateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      authenticate: async () => makeAuth(fake),
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }
  );
  assert.equal(resThrow.status, 502);
  assertPrivateNoStore(resThrow, 'PATCH 502 webhook threw');
});

test('PATCH webhook fallback enforces shared UID rate limit BEFORE DNS lookup (0 DNS lookups on 429)', async () => {
  const fake = createFakeRateClient({
    rpcError: { code: 'PGRST202', message: 'missing rpc' },
  });
  const sharedUidLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 1,
    maxBuckets: 100,
  });

  // Pre-exhaust the shared UID budget (simulating a caller already over budget
  // via POST /email/unsubscribe or a previous PATCH fallback).
  assert.equal(sharedUidLimiter.check(TEST_USER_ID).allowed, true);

  let dnsLookupCalls = 0;
  let fetchCalls = 0;
  const res = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: false }),
    {
      env: makeEnv(),
      preAuthIpRateLimiter: ALLOW_ALL_LIMITER,
      patchRateLimiter: ALLOW_ALL_LIMITER,
      webhookUidRateLimiter: sharedUidLimiter,
      dnsLookup: async () => {
        dnsLookupCalls += 1;
        return PUBLIC_DNS_LOOKUP();
      },
      authenticate: async () => makeAuth(fake),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }
  );

  assert.equal(res.status, 429);
  assertPrivateNoStore(res, 'PATCH 429 deferred DNS');
  assert.equal(res.headers.get('ratelimit-limit'), '1');
  assert.equal(res.headers.get('ratelimit-remaining'), '0');
  assert.equal(res.headers.get('ratelimit-policy'), '1;w=60');
  assert.ok(
    (res.headers.get('access-control-expose-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
      .includes('ratelimit-policy'),
    'PATCH deferred DNS 429 must expose RateLimit-Policy'
  );
  assert.equal(
    dnsLookupCalls,
    0,
    'rate-limited UID must not trigger DNS lookup'
  );
  assert.equal(fetchCalls, 0, 'rate-limited UID must not trigger webhook POST');
});

test('PATCH returns 403 on 42501 and 500 on unexpected RPC error without leaking DB messages', async () => {
  const fake403 = createFakeRateClient({
    rpcError: { code: '42501', message: 'secret_internal_policy_name' },
  });
  const res403 = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: false }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake403),
    }
  );
  assert.equal(res403.status, 403);
  assertPrivateNoStore(res403, 'PATCH 42501');
  const text403 = await res403.text();
  assert.equal(text403.includes('secret_internal_policy_name'), false);
  assert.equal((JSON.parse(text403) as { code?: string }).code, 'FORBIDDEN');

  const fake500 = createFakeRateClient({
    rpcError: { code: '23505', message: 'secret_constraint_name' },
  });
  const res500 = await handleEmailPreferencesPatch(
    makePatchRequest({ marketingOptIn: true }),
    {
      env: makeEnv(),
      patchRateLimiter: ALLOW_ALL_LIMITER,
      authenticate: async () => makeAuth(fake500),
    }
  );
  assert.equal(res500.status, 500);
  assertPrivateNoStore(res500, 'PATCH 500');
  const text500 = await res500.text();
  assert.equal(text500.includes('secret_constraint_name'), false);
  assert.equal(
    (JSON.parse(text500) as { code?: string }).code,
    'PREFERENCES_UPDATE_FAILED'
  );
});

test('Route OPTIONS, proxy.ts api.rate.vn registration, and OpenAPI spec are aligned', async () => {
  const optionsRes = await routeOptions();
  assert.equal(optionsRes.status, 204);
  assert.equal(
    optionsRes.headers.get('cache-control'),
    EMAIL_PREFERENCES_HEADERS['Cache-Control']
  );
  assert.equal(optionsRes.headers.get('allow'), 'GET, PATCH, OPTIONS');

  const apiProxyRes = localeProxy(
    new NextRequest('https://api.rate.vn/v1/email/preferences', {
      headers: {
        host: 'api.rate.vn',
        'x-forwarded-proto': 'https',
      },
    })
  );
  assert.equal(apiProxyRes.status, 200);
  assert.equal(
    apiProxyRes.headers.get('x-middleware-rewrite'),
    'https://api.rate.vn/api/v1/rate/email/preferences'
  );

  const spec = buildRateOpenApiSpec('https://rate.vn');
  const pathItem = spec.paths['/api/v1/rate/email/preferences'];
  assert.ok(pathItem?.get, 'OpenAPI must document GET /email/preferences');
  assert.ok(pathItem?.patch, 'OpenAPI must document PATCH /email/preferences');
  assert.equal(pathItem.get.operationId, 'getRateEmailPreferences');
  assert.equal(pathItem.patch.operationId, 'updateRateEmailPreferences');

  const get200Schema = (
    pathItem.get.responses as Record<
      string,
      {
        content?: {
          'application/json'?: {
            schema?: {
              properties?: {
                preferences?: {
                  properties?: {
                    marketingOptIn?: { type?: unknown };
                  };
                };
                activePriceAlerts?: {
                  type?: unknown;
                  minimum?: unknown;
                  description?: unknown;
                };
              };
            };
          };
        };
      }
    >
  )['200']?.content?.['application/json']?.schema;
  assert.deepEqual(
    get200Schema?.properties?.preferences?.properties?.marketingOptIn?.type,
    ['boolean', 'null'],
    'OpenAPI GET /email/preferences must document marketingOptIn as nullable'
  );
  assert.deepEqual(
    get200Schema?.properties?.activePriceAlerts?.type,
    ['integer', 'null'],
    'OpenAPI GET /email/preferences must document activePriceAlerts as nullable integer'
  );
  assert.equal(
    get200Schema?.properties?.activePriceAlerts?.minimum,
    0,
    'OpenAPI GET /email/preferences must keep minimum: 0 for activePriceAlerts'
  );
  assert.equal(
    typeof get200Schema?.properties?.activePriceAlerts?.description,
    'string',
    'OpenAPI GET /email/preferences must describe activePriceAlerts null fallback'
  );

  const get429Headers = (
    pathItem.get.responses as Record<
      string,
      { headers?: Record<string, { schema?: { example?: unknown } }> }
    >
  )['429']?.headers;
  assert.equal(get429Headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(get429Headers?.['RateLimit-Policy']?.schema?.example, '60;w=60');

  const patch429Headers = (
    pathItem.patch.responses as Record<
      string,
      { headers?: Record<string, { schema?: { example?: unknown } }> }
    >
  )['429']?.headers;
  assert.equal(patch429Headers?.['RateLimit-Limit']?.schema?.example, 20);
  assert.equal(
    patch429Headers?.['RateLimit-Policy']?.schema?.example,
    '20;w=60'
  );

  const declaredSchemes = new Set(
    Object.keys(spec.components.securitySchemes ?? {})
  );
  for (const op of [pathItem.get, pathItem.patch]) {
    const reqs = (op.security ?? []) as Array<Record<string, unknown>>;
    assert.ok(reqs.length > 0, 'operation must declare security requirements');
    for (const req of reqs) {
      for (const schemeName of Object.keys(req)) {
        assert.ok(
          declaredSchemes.has(schemeName),
          `security scheme "${schemeName}" must be declared in components.securitySchemes`
        );
      }
    }
  }
});
