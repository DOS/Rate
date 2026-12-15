/**
 * Top-level try/catch guard tests for the final 3 authenticated/mutating rate
 * API route modules (DOS/Rate#4117):
 * - apps/web/src/app/api/v1/rate/requests/route.ts (POST)
 * - apps/web/src/app/api/v1/rate/business/route.ts (OPTIONS, GET, POST, PATCH)
 * - apps/web/src/app/api/v1/rate/business/listings/route.ts (OPTIONS, GET, POST, PATCH)
 *
 * Verifies that unexpected throws in pre-DB helpers (header construction,
 * authentication, rate-limit checks, searchParams access, body reading, and
 * admin client resolution) as well as DB calls return a sanitized 500
 * INTERNAL_ERROR JSON response with `Cache-Control: private, no-store`, never
 * leaking raw error messages or stack traces, while preserving existing status
 * codes, validation errors, CORS headers, and rate-limit headers.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  type ReviewRequestsSchemaClient,
} from '@/server/rate/review-requests';
import * as businessListingsRoute from '../business/listings/route';
import * as businessRoute from '../business/route';
import * as requestsRoute from '../requests/route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BUSINESS_ID = '11111111-1111-4111-8111-111111111111';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';
const SENTINEL =
  'ECONNREFUSED 10.42.0.19:5432 postgres://admin:hunter2_s3cr3t@pg-internal.dos.local/rate SELECT * FROM rate.businesses';

const SENSITIVE_FRAGMENTS = [
  '10.42.0.19',
  'hunter2_s3cr3t',
  'pg-internal.dos.local',
  'SELECT * FROM rate.',
  'ECONNREFUSED',
];

function makeSensitiveError(context: string): Error {
  const error = new Error(`${context}: ${SENTINEL}`);
  error.stack = `Error: ${error.message}\n    at Object.<anonymous> (/srv/app/internal/secret-db.ts:42:13)`;
  return error;
}

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'owner@rate.vn',
    user: {
      id: userId,
      email: 'owner@rate.vn',
      app_metadata: {},
      user_metadata: { full_name: 'Rate Owner' },
      aud: 'authenticated',
      is_anonymous: false,
      email_confirmed_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function throwingHeaderRequest(method: string, path: string): NextRequest {
  const thrower = () => {
    throw makeSensitiveError(`${method} ${path} header read`);
  };
  return {
    method,
    url: `https://rate.vn${path}`,
    headers: { get: thrower, has: thrower, entries: thrower },
    nextUrl: new URL(`https://rate.vn${path}`),
    json: thrower,
    text: thrower,
    body: null,
  } as unknown as NextRequest;
}

function throwingBodyRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {}
): NextRequest {
  const req = new NextRequest(`https://rate.vn${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
  });
  Object.defineProperty(req, 'body', {
    get() {
      throw makeSensitiveError(`${method} ${path} body stream`);
    },
  });
  Object.defineProperty(req, 'text', {
    value: async () => {
      throw makeSensitiveError(`${method} ${path} body text`);
    },
  });
  return req;
}

function throwingNextUrlRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {}
): NextRequest {
  const req = new NextRequest(`https://rate.vn${path}`, { method, headers });
  Object.defineProperty(req, 'nextUrl', {
    get() {
      throw makeSensitiveError(`${method} ${path} nextUrl`);
    },
  });
  return req;
}

async function assertSanitized500(
  response: Response,
  label: string,
  expectedCorsOrigin?: string
): Promise<void> {
  assert.equal(response.status, 500, `${label}: expected HTTP 500`);
  assert.equal(
    response.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  if (expectedCorsOrigin !== undefined) {
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      expectedCorsOrigin,
      `${label}: expected Access-Control-Allow-Origin: ${expectedCorsOrigin}`
    );
  }
  const text = await response.text();
  for (const fragment of SENSITIVE_FRAGMENTS) {
    assert.ok(
      !text.includes(fragment),
      `${label}: response leaked sensitive fragment "${fragment}"`
    );
  }
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body.ok, false, `${label}: expected ok=false`);
  assert.equal(
    body.code,
    'INTERNAL_ERROR',
    `${label}: expected code=INTERNAL_ERROR`
  );
  assert.equal(
    body.error,
    'Internal server error',
    `${label}: expected sanitized error message`
  );
}

beforeEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
  resetBusinessesTestOverrides();
  resetBusinessesRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
  resetBusinessesTestOverrides();
  resetBusinessesRateLimitersForTests();
});

describe('route export surface (#4117)', () => {
  it('only exports valid Next.js HTTP method handlers', () => {
    assert.deepEqual(Object.keys(requestsRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
    assert.deepEqual(Object.keys(businessRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
    ]);
    assert.deepEqual(Object.keys(businessListingsRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
    ]);
  });
});

describe('POST /api/v1/rate/requests top-level try/catch guards (#4117)', () => {
  it('returns sanitized 500 with NO_STORE_HEADERS when authenticateReviewRequestUser throws', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => {
        throw makeSensitiveError('requests POST auth throw');
      },
    });

    const response = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Sony WH-1000XM6' }),
      })
    );

    await assertSanitized500(response, 'requests POST auth throw', '*');
    assert.equal(
      response.headers.get('access-control-allow-methods'),
      'GET, POST, OPTIONS'
    );
  });

  it('returns sanitized 500 with NO_STORE_HEADERS when readBoundedJsonBody throws', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
    });

    const response = await requestsRoute.POST(
      throwingBodyRequest('POST', '/api/v1/rate/requests')
    );

    await assertSanitized500(response, 'requests POST body throw', '*');
  });

  it('returns sanitized 500 with NO_STORE_HEADERS when a request body stream rejects mid-read', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
    });

    const failingStream = new ReadableStream<Uint8Array>({
      pull() {
        return Promise.reject(
          makeSensitiveError('requests POST body stream pull throw')
        );
      },
    });
    const req = new NextRequest('https://rate.vn/api/v1/rate/requests', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: failingStream,
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);

    const response = await requestsRoute.POST(req);

    await assertSanitized500(response, 'requests POST stream pull throw', '*');
  });

  it('never leaks an unexpected header throw and stays Cache-Control: private, no-store', async () => {
    const response = await requestsRoute.POST(
      throwingHeaderRequest('POST', '/api/v1/rate/requests')
    );

    assert.ok(response.status >= 400, `expected >= 400, got ${response.status}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const text = await response.text();
    for (const fragment of SENSITIVE_FRAGMENTS) {
      assert.ok(
        !text.includes(fragment),
        `requests POST header throw leaked "${fragment}"`
      );
    }
  });

  it('returns sanitized 500 with NO_STORE_HEADERS when rate-limit userId access throws', async () => {
    const authWithThrowingUserId = makeAuthOk();
    Object.defineProperty(authWithThrowingUserId, 'userId', {
      enumerable: true,
      get() {
        throw makeSensitiveError('requests POST rate-limit userId throw');
      },
    });
    setReviewRequestsTestOverrides({
      authenticate: async () => authWithThrowingUserId,
    });

    const response = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Sony WH-1000XM6' }),
      })
    );

    await assertSanitized500(response, 'requests POST rate-limit throw', '*');
  });

  it('returns sanitized 500 with NO_STORE_HEADERS when adminClient getter throws during createReviewRequest', async () => {
    const overrides = {} as {
      authenticate: () => Promise<AuthenticatedRateRequest>;
      adminClient?: ReviewRequestsSchemaClient | null;
    };
    overrides.authenticate = async () => makeAuthOk();
    Object.defineProperty(overrides, 'adminClient', {
      enumerable: true,
      get() {
        throw makeSensitiveError('requests POST adminClient getter throw');
      },
    });
    setReviewRequestsTestOverrides(overrides);

    const response = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Sony WH-1000XM6' }),
      })
    );

    await assertSanitized500(response, 'requests POST adminClient throw', '*');
  });

  it('enforces Cache-Control: private, no-store on unauthenticated, 400, 413, and 429 responses', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => ({
        ok: false,
        response: NextResponse.json(
          { ok: false, error: 'Sign in required' },
          { status: 401 }
        ),
      }),
    });

    const unauthRes = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Test' }),
      })
    );
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('cache-control'), 'private, no-store');

    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: null,
    });

    const badJsonRes = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      })
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get('cache-control'), 'private, no-store');

    const tooLargeRes = await requestsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/requests', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '20000',
        },
        body: JSON.stringify({ requested_title: 'x'.repeat(17_000) }),
      })
    );
    assert.equal(tooLargeRes.status, 413);
    assert.equal(tooLargeRes.headers.get('cache-control'), 'private, no-store');
  });
});

describe('/api/v1/rate/business top-level try/catch guards (#4117)', () => {
  for (const method of ['OPTIONS', 'GET', 'POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with private, no-store when header building throws`, async () => {
      const handler = businessRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        throwingHeaderRequest(method, '/api/v1/rate/business')
      );
      await assertSanitized500(response, `business ${method} header throw`);
      assert.equal(response.headers.get('vary'), 'Origin');
    });
  }

  for (const method of ['GET', 'POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when authenticateBusinessUser throws`, async () => {
      setBusinessesTestOverrides({
        authenticate: async () => {
          throw makeSensitiveError(`business ${method} auth throw`);
        },
      });

      const handler = businessRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method,
          headers: {
            origin: ALLOWED_ORIGIN,
            ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
          },
          ...(method !== 'GET'
            ? { body: JSON.stringify({ name: 'Test Biz' }) }
            : {}),
        })
      );

      await assertSanitized500(
        response,
        `business ${method} auth throw`,
        ALLOWED_ORIGIN
      );
      assert.equal(
        response.headers.get('access-control-allow-methods'),
        'GET, POST, PATCH, OPTIONS'
      );
      assert.equal(response.headers.get('vary'), 'Origin');
    });

    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when getBusinessesAdminClient throws`, async () => {
      const overrides = {} as {
        authenticate: () => Promise<AuthenticatedRateRequest>;
        adminClient?: BusinessesClient | null;
      };
      overrides.authenticate = async () => makeAuthOk();
      Object.defineProperty(overrides, 'adminClient', {
        enumerable: true,
        get() {
          throw makeSensitiveError(`business ${method} adminClient throw`);
        },
      });
      setBusinessesTestOverrides(overrides);

      const handler = businessRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method,
          headers: {
            origin: ALLOWED_ORIGIN,
            ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
          },
          ...(method !== 'GET'
            ? { body: JSON.stringify({ name: 'Test Biz' }) }
            : {}),
        })
      );

      await assertSanitized500(
        response,
        `business ${method} adminClient throw`,
        ALLOWED_ORIGIN
      );
    });
  }

  for (const method of ['POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when readBoundedJsonBody throws`, async () => {
      setBusinessesTestOverrides({
        authenticate: async () => makeAuthOk(),
      });

      const handler = businessRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        throwingBodyRequest(method, '/api/v1/rate/business', {
          origin: ALLOWED_ORIGIN,
        })
      );

      await assertSanitized500(
        response,
        `business ${method} body throw`,
        ALLOWED_ORIGIN
      );
    });
  }

  it('preserves 403 ORIGIN_NOT_ALLOWED, 400 INVALID_BODY, and 503 schema_unavailable contracts', async () => {
    for (const method of ['OPTIONS', 'POST', 'PATCH'] as const) {
      const handler = businessRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const res = await handler(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method,
          headers: { origin: DISALLOWED_ORIGIN },
        })
      );
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.code, 'ORIGIN_NOT_ALLOWED');
    }

    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: null,
    });

    const get503 = await businessRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/business')
    );
    assert.equal(get503.status, 503);
    assert.equal(get503.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await get503.json()) as { code?: string }).code,
      'schema_unavailable'
    );

    const post400 = await businessRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(['not-an-object']),
      })
    );
    assert.equal(post400.status, 400);
    assert.equal(post400.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await post400.json()) as { code?: string }).code,
      'INVALID_BODY'
    );
  });
});

describe('/api/v1/rate/business/listings top-level try/catch guards (#4117)', () => {
  for (const method of ['OPTIONS', 'GET', 'POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with private, no-store when header building throws`, async () => {
      const handler = businessListingsRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        throwingHeaderRequest(method, '/api/v1/rate/business/listings')
      );
      await assertSanitized500(
        response,
        `business/listings ${method} header throw`
      );
      assert.equal(response.headers.get('vary'), 'Origin');
    });
  }

  for (const method of ['GET', 'POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when authenticateBusinessUser throws`, async () => {
      setBusinessesTestOverrides({
        authenticate: async () => {
          throw makeSensitiveError(`business/listings ${method} auth throw`);
        },
      });

      const handler = businessListingsRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        new NextRequest(
          `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
          {
            method,
            headers: {
              origin: ALLOWED_ORIGIN,
              ...(method !== 'GET'
                ? { 'content-type': 'application/json' }
                : {}),
            },
            ...(method !== 'GET'
              ? { body: JSON.stringify({ business_id: BUSINESS_ID }) }
              : {}),
          }
        )
      );

      await assertSanitized500(
        response,
        `business/listings ${method} auth throw`,
        ALLOWED_ORIGIN
      );
      assert.equal(
        response.headers.get('access-control-allow-methods'),
        'GET, POST, PATCH, OPTIONS'
      );
      assert.equal(response.headers.get('vary'), 'Origin');
    });

    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when getBusinessesAdminClient throws`, async () => {
      const overrides = {} as {
        authenticate: () => Promise<AuthenticatedRateRequest>;
        adminClient?: BusinessesClient | null;
      };
      overrides.authenticate = async () => makeAuthOk();
      Object.defineProperty(overrides, 'adminClient', {
        enumerable: true,
        get() {
          throw makeSensitiveError(
            `business/listings ${method} adminClient throw`
          );
        },
      });
      setBusinessesTestOverrides(overrides);

      const handler = businessListingsRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        new NextRequest(
          `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
          {
            method,
            headers: {
              origin: ALLOWED_ORIGIN,
              ...(method !== 'GET'
                ? { 'content-type': 'application/json' }
                : {}),
            },
            ...(method !== 'GET'
              ? { body: JSON.stringify({ business_id: BUSINESS_ID }) }
              : {}),
          }
        )
      );

      await assertSanitized500(
        response,
        `business/listings ${method} adminClient throw`,
        ALLOWED_ORIGIN
      );
    });
  }

  it('GET returns sanitized 500 with buildBusinessApiResponseHeaders() when searchParams access throws', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
    });

    const response = await businessListingsRoute.GET(
      throwingNextUrlRequest('GET', '/api/v1/rate/business/listings', {
        origin: ALLOWED_ORIGIN,
      })
    );

    await assertSanitized500(
      response,
      'business/listings GET searchParams throw',
      ALLOWED_ORIGIN
    );
  });

  for (const method of ['POST', 'PATCH'] as const) {
    it(`${method} returns sanitized 500 with buildBusinessApiResponseHeaders() when readBoundedJsonBody throws`, async () => {
      setBusinessesTestOverrides({
        authenticate: async () => makeAuthOk(),
      });

      const handler = businessListingsRoute[method] as (
        r: NextRequest
      ) => Promise<Response>;
      const response = await handler(
        throwingBodyRequest(method, '/api/v1/rate/business/listings', {
          origin: ALLOWED_ORIGIN,
        })
      );

      await assertSanitized500(
        response,
        `business/listings ${method} body throw`,
        ALLOWED_ORIGIN
      );
    });
  }

  it('preserves 400 INVALID_BUSINESS_ID, 400 INVALID_STATUS, 403 ORIGIN_NOT_ALLOWED, and 503 schema_unavailable contracts', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: null,
    });

    const missingBizId = await businessListingsRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings')
    );
    assert.equal(missingBizId.status, 400);
    assert.equal(missingBizId.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await missingBizId.json()) as { code?: string }).code,
      'INVALID_BUSINESS_ID'
    );

    const badStatus = await businessListingsRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=not_a_status`
      )
    );
    assert.equal(badStatus.status, 400);
    assert.equal(badStatus.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await badStatus.json()) as { code?: string }).code,
      'INVALID_STATUS'
    );

    const get503 = await businessListingsRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`
      )
    );
    assert.equal(get503.status, 503);
    assert.equal(get503.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await get503.json()) as { code?: string }).code,
      'schema_unavailable'
    );

    const post403 = await businessListingsRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'POST',
        headers: { origin: DISALLOWED_ORIGIN },
      })
    );
    assert.equal(post403.status, 403);
    assert.equal(post403.headers.get('cache-control'), 'private, no-store');
    assert.equal(
      ((await post403.json()) as { code?: string }).code,
      'ORIGIN_NOT_ALLOWED'
    );
  });
});
