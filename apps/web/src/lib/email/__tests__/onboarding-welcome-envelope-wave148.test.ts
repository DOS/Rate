/**
 * Wave 148 regression suite for DOS/Rate#5374:
 * Hardens PostgREST RPC envelope validation, HTTP status parsing,
 * missing-schema classification, claim-row parsing, `auth.response`
 * Cache-Control enforcement, and `completeClaimSafely` warning hygiene in
 * `apps/web/src/lib/email/onboarding-welcome-handler.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  handleOnboardingWelcomePost,
  isMissingSchemaError,
  parseClaimRow,
  readResponseHttpStatus,
  type OnboardingEmailClaimRow,
  type OnboardingEmailRpcClient,
  type OnboardingEmailRpcResult,
} from '../onboarding-welcome-handler';

const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_BREVO_KEY = ['xkeysib', 'synthetic', 'wave148', 'key'].join('-');
const TEST_WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const TEST_USER_ID = '11111111-2222-4333-8444-555555555374';
const TEST_CLAIM_NONCE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee5374';
const ALLOW_ALL_LIMITER = { allow: () => true };
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

const BASE_ENV: Record<string, string> = {
  APP_PUBLIC_URL: 'https://rate.vn',
  RATE_ONBOARDING_EMAIL_ENABLED: 'true',
  BREVO_API_KEY: TEST_BREVO_KEY,
  RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
  RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: TEST_WEBHOOK_URL,
};

function makeUser(): User {
  return {
    id: TEST_USER_ID,
    email: 'wave148-buyer@example.com',
    email_confirmed_at: '2026-12-20T00:00:00.000Z',
    user_metadata: { full_name: 'Wave 148 Buyer' },
    app_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-20T00:00:00.000Z',
  } as User;
}

function makeAuth(rateClient: unknown): AuthenticatedRateRequest {
  const user = makeUser();
  return {
    ok: true,
    userId: user.id,
    email: user.email ?? null,
    user,
    rateClient: rateClient as AuthenticatedRateRequest['rateClient'],
  };
}

function makeRequest(body: Record<string, unknown> = { locale: 'en' }) {
  return new Request('https://rate.vn/api/v1/rate/onboarding/welcome', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer synthetic-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function makeRpcClient(opts: {
  claimRes?: unknown;
  claimThrow?: unknown;
  completeRes?: unknown;
  completeThrow?: unknown;
}): OnboardingEmailRpcClient {
  return {
    async rpc(fn: string) {
      if (fn === 'claim_onboarding_email') {
        if ('claimThrow' in opts) {
          throw opts.claimThrow;
        }
        return (
          'claimRes' in opts ? opts.claimRes : { data: null, error: null }
        ) as OnboardingEmailRpcResult<
          OnboardingEmailClaimRow | OnboardingEmailClaimRow[]
        >;
      }
      if ('completeThrow' in opts) {
        throw opts.completeThrow;
      }
      return (
        'completeRes' in opts ? opts.completeRes : { data: null, error: null }
      ) as OnboardingEmailRpcResult<unknown>;
    },
  } as unknown as OnboardingEmailRpcClient;
}

function makeThrowingPropObject(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`simulated ${key} getter failure`);
    },
  });
  return obj;
}

function makeOwnProtoRecord(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

async function captureConsoleErrors<T>(
  fn: () => Promise<T>
): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.error = original;
  }
}

describe('readResponseHttpStatus (DOS/Rate#5374)', () => {
  it('accepts omitted status and integer HTTP statuses 100..599 (including clean 3-digit strings)', () => {
    assert.deepEqual(readResponseHttpStatus(undefined), {
      ok: true,
      status: undefined,
    });
    assert.deepEqual(readResponseHttpStatus(null), {
      ok: true,
      status: undefined,
    });
    assert.deepEqual(readResponseHttpStatus({}), {
      ok: true,
      status: undefined,
    });
    assert.deepEqual(readResponseHttpStatus({ status: undefined }), {
      ok: true,
      status: undefined,
    });

    for (const status of [
      100, 199, 200, 201, 204, 205, 206, 302, 400, 401, 403, 404, 429, 500, 503,
      599,
    ]) {
      assert.deepEqual(readResponseHttpStatus({ status }), {
        ok: true,
        status,
      });
    }

    for (const [raw, expected] of [
      ['100', 100],
      ['200', 200],
      [' 400 ', 400],
      ['  404  ', 404],
      ['503', 503],
      ['599', 599],
    ] as const) {
      assert.deepEqual(readResponseHttpStatus({ status: raw }), {
        ok: true,
        status: expected,
      });
    }

    class SubclassHttpError extends Error {
      get status(): number {
        return 503;
      }
    }
    assert.deepEqual(readResponseHttpStatus(new SubclassHttpError('outage')), {
      ok: true,
      status: 503,
    });
  });

  it('rejects 0, -0, floats, out-of-range numbers, invalid/control-char strings, null, and throwing getters', () => {
    const invalidStatuses: unknown[] = [
      0,
      -0,
      99,
      600,
      -200,
      200.5,
      404.1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      true,
      false,
      {},
      [],
      '',
      '   ',
      '0',
      '-0',
      '000',
      '99',
      '600',
      '0200',
      '+200',
      '200.0',
      '200 OK',
      '200\n',
      '200\r',
      '200\t',
      '\u0000200',
      '\u00a0200',
      '200\uD800',
      `${' '.repeat(14)}200`,
    ];

    for (const status of invalidStatuses) {
      assert.deepEqual(
        readResponseHttpStatus({ status }),
        { ok: false },
        `expected invalid status ${String(status)}`
      );
    }

    assert.deepEqual(readResponseHttpStatus(makeThrowingPropObject('status')), {
      ok: false,
    });
    assert.deepEqual(readResponseHttpStatus('200'), { ok: false });
    assert.deepEqual(readResponseHttpStatus(200), { ok: false });
    assert.deepEqual(readResponseHttpStatus([]), { ok: false });

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    assert.deepEqual(readResponseHttpStatus(revoked.proxy), { ok: false });

    class ThrowingStatusError extends Error {
      get status(): number {
        throw new Error('boom');
      }
    }
    assert.deepEqual(readResponseHttpStatus(new ThrowingStatusError('fail')), {
      ok: false,
    });
  });
});

describe('isMissingSchemaError (DOS/Rate#5374)', () => {
  it('allows only undefined, 400, or 404 independently on both response and error status', () => {
    for (const code of ['PGRST202', 'PGRST205', '42883', '42P01']) {
      assert.equal(isMissingSchemaError(code, { code }), true);
      assert.equal(
        isMissingSchemaError(
          code,
          { code, status: 400 },
          { ok: true, status: 404 }
        ),
        true
      );
      assert.equal(
        isMissingSchemaError(code, { code, status: '404' }, 400),
        true
      );
      assert.equal(
        isMissingSchemaError(
          code,
          Object.assign(new Error('missing'), { code, status: 404 })
        ),
        true
      );
    }

    assert.equal(isMissingSchemaError('', { code: '' }), false);
    assert.equal(isMissingSchemaError('42501', { code: '42501' }, 404), false);
    assert.equal(
      isMissingSchemaError('PGRST202', Object.create({ code: 'PGRST202' })),
      false
    );
  });

  it('rejects 0/-0/1xx/200/204/205/3xx/401/403/429/>=500 and invalid statuses on either response or error', () => {
    const disallowedStatuses: unknown[] = [
      0,
      -0,
      100,
      102,
      200,
      204,
      205,
      301,
      302,
      304,
      401,
      403,
      409,
      429,
      500,
      502,
      503,
      600,
      404.5,
      null,
      '0',
      '403',
      '404\n',
    ];

    for (const badStatus of disallowedStatuses) {
      assert.equal(
        isMissingSchemaError(
          'PGRST202',
          { code: 'PGRST202', status: badStatus },
          404
        ),
        false,
        `error.status=${String(badStatus)} must not be classified as missing schema`
      );
      const parsedBad = readResponseHttpStatus({ status: badStatus });
      assert.equal(
        isMissingSchemaError(
          'PGRST202',
          { code: 'PGRST202', status: 404 },
          parsedBad
        ),
        false,
        `response status=${String(badStatus)} must not be classified as missing schema`
      );
    }

    assert.equal(
      isMissingSchemaError(
        'PGRST202',
        makeThrowingPropObject('status', { code: 'PGRST202' }),
        404
      ),
      false
    );
  });
});

describe('parseClaimRow (DOS/Rate#5374)', () => {
  it('accepts valid single-object and 1-element dense-array claim rows', () => {
    assert.deepEqual(
      parseClaimRow({
        claimed: true,
        claim_nonce: `  ${TEST_CLAIM_NONCE.toUpperCase()}  `,
        status: 'pending',
      }),
      {
        claimed: true,
        claim_nonce: TEST_CLAIM_NONCE,
        status: 'pending',
      }
    );

    assert.deepEqual(
      parseClaimRow([{ claimed: false, claim_nonce: null, status: 'sent' }]),
      {
        claimed: false,
        claim_nonce: null,
        status: 'sent',
      }
    );

    const nullProtoRow = Object.assign(Object.create(null), {
      claimed: false,
    });
    assert.deepEqual(parseClaimRow(nullProtoRow), {
      claimed: false,
      claim_nonce: null,
      status: null,
    });
  });

  it('rejects null, primitives, non-plain objects, empty/multi-row/sparse arrays, bad claimed/nonce, and throwing getters', () => {
    const validRow = {
      claimed: true,
      claim_nonce: TEST_CLAIM_NONCE,
      status: 'pending',
    };
    const sparseArray = new Array<unknown>(1);
    const throwingIndexArray = [validRow];
    Object.defineProperty(throwingIndexArray, '0', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('array index 0 getter failed');
      },
    });
    class ArraySubclass extends Array<unknown> {}
    const subArr = new ArraySubclass();
    subArr.push(validRow);

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const invalidInputs: unknown[] = [
      null,
      undefined,
      'claimed',
      123,
      true,
      false,
      new Date(),
      new Map(),
      Object.create(validRow),
      makeOwnProtoRecord(validRow),
      revoked.proxy,
      [],
      [validRow, { claimed: false, claim_nonce: null, status: 'sent' }],
      sparseArray,
      throwingIndexArray,
      subArr,
      [null],
      [new Date()],
      [Object.create(validRow)],
      {},
      { claim_nonce: TEST_CLAIM_NONCE, status: 'pending' },
      { claimed: 'true', claim_nonce: TEST_CLAIM_NONCE, status: 'pending' },
      { claimed: 1, claim_nonce: TEST_CLAIM_NONCE, status: 'pending' },
      { claimed: null, claim_nonce: null, status: 'sent' },
      { claimed: true, status: 'pending' },
      { claimed: true, claim_nonce: null, status: 'pending' },
      { claimed: true, claim_nonce: '', status: 'pending' },
      { claimed: true, claim_nonce: 'not-a-uuid', status: 'pending' },
      {
        claimed: true,
        claim_nonce: `${TEST_CLAIM_NONCE}\n`,
        status: 'pending',
      },
      {
        claimed: true,
        claim_nonce: `${TEST_CLAIM_NONCE}\uD800`,
        status: 'pending',
      },
      { claimed: false, claim_nonce: 'not-a-uuid', status: 'sent' },
      { claimed: false, claim_nonce: 123, status: 'sent' },
      makeThrowingPropObject('claimed', {
        claim_nonce: TEST_CLAIM_NONCE,
        status: 'pending',
      }),
      makeThrowingPropObject('claim_nonce', {
        claimed: true,
        status: 'pending',
      }),
      makeThrowingPropObject('status', {
        claimed: false,
        claim_nonce: null,
      }),
    ];

    for (const input of invalidInputs) {
      assert.equal(parseClaimRow(input), null);
    }
  });
});

describe('handleOnboardingWelcomePost envelope, status, and Cache-Control guards (DOS/Rate#5374)', () => {
  it('enforces Cache-Control: private, no-store on auth.response including missing, public, and immutable headers', async () => {
    // 1. Missing Cache-Control header
    {
      const res = await handleOnboardingWelcomePost(makeRequest(), {
        env: BASE_ENV,
        rateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => ({
          ok: false,
          response: NextResponse.json(
            { error: 'Unauthorized' },
            { status: 401 }
          ),
        }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    }

    // 2. Overriding public Cache-Control header
    {
      const res = await handleOnboardingWelcomePost(makeRequest(), {
        env: BASE_ENV,
        rateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => ({
          ok: false,
          response: NextResponse.json(
            { error: 'Unauthorized' },
            {
              status: 401,
              headers: { 'Cache-Control': 'public, max-age=300' },
            }
          ),
        }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    }

    // 3. Immutable headers (set() throws TypeError)
    {
      const immutableResponse = NextResponse.json(
        { error: 'Forbidden' },
        { status: 403, headers: { 'X-Auth-Reason': 'expired' } }
      );
      immutableResponse.headers.set = () => {
        throw new TypeError('Headers are immutable');
      };
      const res = await handleOnboardingWelcomePost(makeRequest(), {
        env: BASE_ENV,
        rateLimiter: ALLOW_ALL_LIMITER,
        authenticate: async () => ({
          ok: false,
          response: immutableResponse,
        }),
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('x-auth-reason'), 'expired');
      assert.deepEqual(await res.json(), { error: 'Forbidden' });
    }
  });

  it('preserves 200 skipped / rpc_unavailable for legitimate PGRST202/PGRST205/42883/42P01 with status undefined, 400, or 404', async () => {
    for (const code of ['PGRST202', 'PGRST205', '42883', '42P01']) {
      for (const claimRes of [
        { data: null, error: { code, message: 'missing' } },
        { data: null, error: { code, message: 'missing' }, status: 400 },
        { data: null, error: { code, message: 'missing' }, status: 404 },
        {
          data: null,
          error: { code, status: '404', message: 'missing' },
          status: '400',
        },
      ]) {
        const res = await handleOnboardingWelcomePost(makeRequest(), {
          env: BASE_ENV,
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          authenticate: async () => makeAuth(makeRpcClient({ claimRes })),
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await res.json(), {
          ok: true,
          status: 'skipped',
          reason: 'rpc_unavailable',
        });
      }
    }
  });

  it('returns 202 deferred (claim_error) when missing-schema codes are paired with 0/-0/1xx/200/204/205/3xx/401/403/429/>=500 or invalid statuses', async () => {
    const badStatuses: unknown[] = [
      0,
      -0,
      100,
      200,
      204,
      205,
      302,
      401,
      403,
      429,
      500,
      503,
      404.5,
      600,
      null,
      '403',
      '404\n',
    ];

    for (const badStatus of badStatuses) {
      for (const opts of [
        {
          claimRes: {
            data: null,
            error: { code: 'PGRST202', message: 'missing' },
            status: badStatus,
          },
        },
        {
          claimRes: {
            data: null,
            error: { code: '42883', status: badStatus, message: 'missing' },
            status: 404,
          },
        },
        {
          claimThrow: { code: '42P01', status: badStatus, message: 'missing' },
        },
      ]) {
        let sendCalled = false;
        const res = await handleOnboardingWelcomePost(makeRequest(), {
          env: BASE_ENV,
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          authenticate: async () => makeAuth(makeRpcClient(opts)),
          sendEmail: async () => {
            sendCalled = true;
            return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
          },
        });
        assert.equal(res.status, 202);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(sendCalled, false);
        assert.deepEqual(await res.json(), {
          ok: true,
          status: 'deferred',
          reason: 'claim_error',
        });
      }
    }
  });

  it('returns 202 deferred (claim_error) for empty envelopes, throwing getters, falsy errors, error-less bad statuses, and malformed data', async () => {
    const validClaim = {
      claimed: true,
      claim_nonce: TEST_CLAIM_NONCE,
      status: 'pending',
    };
    const sparse = new Array<unknown>(1);

    const malformedEnvelopes: unknown[] = [
      {},
      { status: 200 },
      { error: null },
      makeOwnProtoRecord({ data: [validClaim], error: null, status: 200 }),
      makeThrowingPropObject('status', { data: [validClaim], error: null }),
      makeThrowingPropObject('error', { data: [validClaim], status: 200 }),
      makeThrowingPropObject('data', { error: null, status: 200 }),
      { data: [validClaim], error: '', status: 200 },
      { data: [validClaim], error: 0, status: 200 },
      { data: [validClaim], error: false, status: 200 },
      { data: [validClaim], error: Number.NaN, status: 200 },
      // Error-less disallowed / invalid statuses
      { data: [validClaim], error: null, status: 0 },
      { data: [validClaim], error: null, status: -0 },
      { data: [validClaim], error: null, status: 100 },
      { data: [validClaim], error: null, status: 199 },
      { data: [validClaim], error: null, status: 204 },
      { data: [validClaim], error: null, status: 205 },
      { data: [validClaim], error: null, status: 301 },
      { data: [validClaim], error: null, status: 302 },
      { data: [validClaim], error: null, status: 304 },
      { data: [validClaim], error: null, status: 400 },
      { data: [validClaim], error: null, status: 401 },
      { data: [validClaim], error: null, status: 403 },
      { data: [validClaim], error: null, status: 404 },
      { data: [validClaim], error: null, status: 429 },
      { data: [validClaim], error: null, status: 500 },
      { data: [validClaim], error: null, status: 200.5 },
      { data: [validClaim], error: null, status: 600 },
      { data: [validClaim], error: null, status: null },
      { data: [validClaim], error: null, status: '204' },
      { data: [validClaim], error: null, status: '200\n' },
      // Malformed claim_onboarding_email data shapes
      { data: null, error: null, status: 200 },
      { data: undefined, error: null, status: 200 },
      { data: 'string-data', error: null, status: 200 },
      { data: 42, error: null, status: 200 },
      { data: new Date(), error: null, status: 200 },
      { data: Object.create(validClaim), error: null, status: 200 },
      { data: [], error: null, status: 200 },
      { data: [validClaim, validClaim], error: null, status: 200 },
      { data: sparse, error: null, status: 200 },
      { data: [{}], error: null, status: 200 },
      {
        data: [{ claimed: 'true', claim_nonce: TEST_CLAIM_NONCE }],
        error: null,
        status: 200,
      },
      {
        data: [{ claimed: true, claim_nonce: null }],
        error: null,
        status: 200,
      },
      {
        data: [{ claimed: true, claim_nonce: 'bad-nonce' }],
        error: null,
        status: 200,
      },
      {
        data: [
          makeThrowingPropObject('claimed', {
            claim_nonce: TEST_CLAIM_NONCE,
          }),
        ],
        error: null,
        status: 200,
      },
    ];

    for (const claimRes of malformedEnvelopes) {
      let sendCalled = false;
      const res = await handleOnboardingWelcomePost(makeRequest(), {
        env: BASE_ENV,
        rateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        authenticate: async () => makeAuth(makeRpcClient({ claimRes })),
        sendEmail: async () => {
          sendCalled = true;
          return { status: 'sent', httpStatus: 201, providerMessageId: 'x' };
        },
      });
      assert.equal(res.status, 202);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(sendCalled, false);
      assert.deepEqual(await res.json(), {
        ok: true,
        status: 'deferred',
        reason: 'claim_error',
      });
    }
  });
});

describe('completeClaimSafely warnings and non-throwing guarantees (DOS/Rate#5374)', () => {
  const validClaimRes = {
    data: [
      {
        claimed: true,
        claim_nonce: TEST_CLAIM_NONCE,
        status: 'pending',
      },
    ],
    error: null,
    status: 200,
  };

  it('does not warn on valid { data: null, error: null } with omitted, undefined, 200, 201, or clean string 200 status', async () => {
    for (const completeRes of [
      { data: null, error: null },
      { data: null, error: null, status: undefined },
      { data: null, error: null, status: 200 },
      { data: null, error: null, status: 201 },
      { data: null, error: null, status: '200' },
    ]) {
      const { result: res, lines } = await captureConsoleErrors(() =>
        handleOnboardingWelcomePost(makeRequest(), {
          env: BASE_ENV,
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          authenticate: async () =>
            makeAuth(
              makeRpcClient({
                claimRes: validClaimRes,
                completeRes,
              })
            ),
          sendEmail: async () => ({
            status: 'sent',
            httpStatus: 201,
            providerMessageId: '<msg-ok@brevo>',
          }),
        })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        status: 'sent',
        locale: 'en',
      });
      assert.deepEqual(
        lines,
        [],
        `expected zero warnings for valid completeRes ${JSON.stringify(completeRes)}`
      );
    }
  });

  it('warns without throwing on 0/-0/1xx/204/205/3xx/4xx/5xx/invalid statuses, missing own data/error, falsy errors, and throwing getters', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const warningCases: Array<{
      label: string;
      completeRes?: unknown;
      completeThrow?: unknown;
      expectedCode: string;
    }> = [
      {
        label: 'status 0',
        completeRes: { data: null, error: null, status: 0 },
        expectedCode: 'COMPLETE_RPC_INVALID_STATUS',
      },
      {
        label: 'status -0',
        completeRes: { data: null, error: null, status: -0 },
        expectedCode: 'COMPLETE_RPC_INVALID_STATUS',
      },
      {
        label: 'status 100',
        completeRes: { data: null, error: null, status: 100 },
        expectedCode: 'HTTP_100',
      },
      {
        label: 'status 204',
        completeRes: { data: null, error: null, status: 204 },
        expectedCode: 'HTTP_204',
      },
      {
        label: 'status 205',
        completeRes: { data: null, error: null, status: 205 },
        expectedCode: 'HTTP_205',
      },
      {
        label: 'status 302',
        completeRes: { data: null, error: null, status: 302 },
        expectedCode: 'HTTP_302',
      },
      {
        label: 'status 400',
        completeRes: { data: null, error: null, status: 400 },
        expectedCode: 'HTTP_400',
      },
      {
        label: 'status 401',
        completeRes: { data: null, error: null, status: 401 },
        expectedCode: 'HTTP_401',
      },
      {
        label: 'status 403',
        completeRes: { data: null, error: null, status: 403 },
        expectedCode: 'HTTP_403',
      },
      {
        label: 'status 404',
        completeRes: { data: null, error: null, status: 404 },
        expectedCode: 'HTTP_404',
      },
      {
        label: 'status 429',
        completeRes: { data: null, error: null, status: 429 },
        expectedCode: 'HTTP_429',
      },
      {
        label: 'status 503',
        completeRes: { data: null, error: null, status: 503 },
        expectedCode: 'HTTP_503',
      },
      {
        label: 'float status',
        completeRes: { data: null, error: null, status: 200.5 },
        expectedCode: 'COMPLETE_RPC_INVALID_STATUS',
      },
      {
        label: 'null status',
        completeRes: { data: null, error: null, status: null },
        expectedCode: 'COMPLETE_RPC_INVALID_STATUS',
      },
      {
        label: 'control-char string status',
        completeRes: { data: null, error: null, status: '200\n' },
        expectedCode: 'COMPLETE_RPC_INVALID_STATUS',
      },
      {
        label: 'empty object envelope',
        completeRes: {},
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'status-only envelope',
        completeRes: { status: 200 },
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'missing own error',
        completeRes: { data: null },
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'missing own data',
        completeRes: { error: null },
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'falsy empty string error',
        completeRes: { data: null, error: '' },
        expectedCode: 'COMPLETE_RPC_ERROR',
      },
      {
        label: 'falsy false error',
        completeRes: { data: null, error: false },
        expectedCode: 'COMPLETE_RPC_ERROR',
      },
      {
        label: 'non-plain response',
        completeRes: new Date(),
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'revoked proxy',
        completeRes: revoked.proxy,
        expectedCode: 'COMPLETE_RPC_THREW',
      },
      {
        label: 'throwing status getter',
        completeRes: makeThrowingPropObject('status', {
          data: null,
          error: null,
        }),
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'throwing error getter',
        completeRes: makeThrowingPropObject('error', { data: null }),
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'throwing data getter',
        completeRes: makeThrowingPropObject('data', { error: null }),
        expectedCode: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      },
      {
        label: 'rpc threw',
        completeThrow: new Error('network down'),
        expectedCode: 'COMPLETE_RPC_THREW',
      },
    ];

    for (const tc of warningCases) {
      const rpcOpts =
        'completeThrow' in tc
          ? { claimRes: validClaimRes, completeThrow: tc.completeThrow }
          : { claimRes: validClaimRes, completeRes: tc.completeRes };
      const { result: res, lines } = await captureConsoleErrors(() =>
        handleOnboardingWelcomePost(makeRequest(), {
          env: BASE_ENV,
          rateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          authenticate: async () => makeAuth(makeRpcClient(rpcOpts)),
          sendEmail: async () => ({
            status: 'sent',
            httpStatus: 201,
            providerMessageId: '<msg-warn@brevo>',
          }),
        })
      );
      assert.equal(res.status, 200, `${tc.label}: must not fail sent response`);
      assert.deepEqual(await res.json(), {
        ok: true,
        status: 'sent',
        locale: 'en',
      });
      assert.equal(
        lines.length,
        1,
        `${tc.label}: expected 1 warning log, got ${lines.length}`
      );
      const parsed = JSON.parse(lines[0]!) as {
        level?: string;
        code?: string;
      };
      assert.equal(parsed.level, 'warn', `${tc.label}: expected warn level`);
      assert.equal(
        parsed.code,
        tc.expectedCode,
        `${tc.label}: unexpected warning code`
      );
    }
  });
});
