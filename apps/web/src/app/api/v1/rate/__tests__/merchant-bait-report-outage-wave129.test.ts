import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET, POST } from '../merchants/[id]/bait-report/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const ALLOWED_ORIGIN = 'https://rate.vn';
const CROSS_SITE_ALLOWED_ORIGIN = 'https://www.rate.vn';
const MERCHANT_ID = '11111111-1111-4111-8111-111111115124';
const PRODUCT_ID = '22222222-2222-4222-8222-222222225124';
const REPORT_ID = '33333333-3333-4333-8333-333333335124';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5124';
const BEARER_TOKEN = 'valid-wave129-token';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'tester@rate.vn',
  is_anonymous: false,
  email_confirmed_at: '2025-01-01T00:00:00.000Z',
  created_at: '2025-01-01T00:00:00.000Z',
};

const VALID_ACTIVE_ROW = {
  id: REPORT_ID,
  merchant_id: MERCHANT_ID,
  product_id: null,
  reason: 'messaged_out_of_stock',
  listed_price_vnd: 5_000_000,
  quoted_price_vnd: null,
  status: 'active',
  updated_at: '2026-12-26T08:00:00.000Z',
};

const VALID_RETRACTED_ROW = {
  ...VALID_ACTIVE_ROW,
  status: 'retracted',
};

const VALID_DISMISSED_ROW = {
  ...VALID_ACTIVE_ROW,
  status: 'dismissed',
};

const VALID_REPORT_BODY = {
  reason: 'messaged_out_of_stock',
  listedPriceVnd: 5_000_000,
};

const PostgrestBuilderProto = Object.getPrototypeOf(
  Object.getPrototypeOf(
    createClient(SUPABASE_URL, ANON_KEY)
      .schema('rate')
      .from('merchant_bait_reports')
      .select('id')
  )
) as {
  then: (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null
  ) => Promise<unknown>;
};

const ORIGINAL_POSTGREST_THEN = PostgrestBuilderProto.then;

function routeCtx(id = MERCHANT_ID) {
  return { params: Promise.resolve({ id }) };
}

function makeGetReq(options?: {
  origin?: string | null;
  authorization?: string | null;
  cookie?: string | null;
  productId?: string | null;
}): NextRequest {
  const headers = new Headers();
  if (options?.origin !== null) {
    headers.set('Origin', options?.origin ?? ALLOWED_ORIGIN);
  }
  if (options?.authorization !== null) {
    headers.set(
      'Authorization',
      options?.authorization ?? `Bearer ${BEARER_TOKEN}`
    );
  }
  if (options?.cookie) {
    headers.set('Cookie', options.cookie);
  }
  const query = options?.productId
    ? `?productId=${encodeURIComponent(options.productId)}`
    : '';
  return new NextRequest(
    `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report${query}`,
    { method: 'GET', headers }
  );
}

function makePostReq(
  body: unknown,
  options?: {
    origin?: string | null;
    authorization?: string | null;
    cookie?: string | null;
  }
): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (options?.origin !== null) {
    headers.set('Origin', options?.origin ?? ALLOWED_ORIGIN);
  }
  if (options?.authorization !== null) {
    headers.set(
      'Authorization',
      options?.authorization ?? `Bearer ${BEARER_TOKEN}`
    );
  }
  if (options?.cookie) {
    headers.set('Cookie', options.cookie);
  }
  return new NextRequest(
    `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }
  );
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cc = (res.headers.get('cache-control') ?? '').toLowerCase();
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control private, no-store, got "${cc}"`
  );
  assert.equal(res.headers.get('vary'), 'Origin', `${label}: Vary mismatch`);
}

function assertAllowedCors(res: Response, origin: string, label: string): void {
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    origin,
    `${label}: ACAO mismatch`
  );
  assert.equal(
    res.headers.get('access-control-allow-credentials'),
    'true',
    `${label}: ACAC mismatch`
  );
}

function assertNoCorsOrigin(res: Response, label: string): void {
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    null,
    `${label}: must not emit ACAO when Origin header is absent`
  );
}

function assertPostRateLimitHeaders(res: Response, label: string): void {
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '10',
    `${label}: POST RateLimit-Limit mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-remaining'),
    '10',
    `${label}: POST RateLimit-Remaining mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-reset'),
    '86400',
    `${label}: POST RateLimit-Reset mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '10;w=86400',
    `${label}: POST RateLimit-Policy mismatch`
  );
}

function assertThrottled429Headers(res: Response, label: string): void {
  assert.equal(res.status, 429, `${label}: expected 429`);
  assertPrivateNoStore(res, label);
  assert.equal(
    res.headers.get('retry-after'),
    '86400',
    `${label}: Retry-After mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '10',
    `${label}: 429 RateLimit-Limit mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-remaining'),
    '0',
    `${label}: 429 RateLimit-Remaining mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-reset'),
    '86400',
    `${label}: 429 RateLimit-Reset mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '10;w=86400',
    `${label}: 429 RateLimit-Policy mismatch`
  );
  assert.ok(
    (res.headers.get('access-control-expose-headers') ?? '').includes(
      'RateLimit-Policy'
    ),
    `${label}: 429 must expose RateLimit-Policy`
  );
}

function stubAuthAndPostgrestFetch(
  postgrestResponder: (
    url: string,
    init?: RequestInit
  ) => Response | Promise<Response>
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/auth/v1/user')) {
      const authHeader =
        init?.headers instanceof Headers
          ? init.headers.get('authorization')
          : typeof init?.headers === 'object' && init.headers !== null
            ? (init.headers as Record<string, string>).Authorization ||
              (init.headers as Record<string, string>).authorization
            : '';
      if (authHeader === `Bearer ${BEARER_TOKEN}`) {
        return new Response(JSON.stringify(ELIGIBLE_USER), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'invalid token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return postgrestResponder(url, init);
  }) as typeof fetch;
}

function makeAuthCookieHeader(): string {
  const session = Buffer.from(
    JSON.stringify({ access_token: BEARER_TOKEN }),
    'utf8'
  ).toString('base64url');
  return `sb-stub-auth-token=base64-${session}`;
}

function makeThrowingGetterEnvelope(prop: 'status' | 'error' | 'data'): object {
  const obj: Record<string, unknown> = {
    data: null,
    error: null,
    status: 200,
  };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function stubPostgrestEnvelopeSequence(
  envelopes: ReadonlyArray<
    { readonly resolve: unknown } | { readonly reject: unknown }
  >
): void {
  let idx = 0;
  PostgrestBuilderProto.then = function (onfulfilled, onrejected) {
    const step = envelopes[Math.min(idx, envelopes.length - 1)]!;
    idx += 1;
    return Promise.resolve().then(() => {
      if ('reject' in step) {
        if (onrejected) {
          return onrejected(step.reject);
        }
        throw step.reject;
      }
      return onfulfilled ? onfulfilled(step.resolve) : step.resolve;
    });
  };
}

function stubPostgrestEnvelope(envelope: unknown): void {
  stubPostgrestEnvelopeSequence([{ resolve: envelope }]);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('bait-report auth propagation & PostgREST envelope hardening (DOS/Rate#5124)', () => {
  const prevPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevUrl = process.env.SUPABASE_URL;
  const prevPublicAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    PostgrestBuilderProto.then = ORIGINAL_POSTGREST_THEN;
  });

  afterEach(() => {
    globalThis.fetch = prevFetch;
    PostgrestBuilderProto.then = ORIGINAL_POSTGREST_THEN;
    if (prevPublicUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicUrl;
    }
    if (prevUrl === undefined) {
      delete process.env.SUPABASE_URL;
    } else {
      process.env.SUPABASE_URL = prevUrl;
    }
    if (prevPublicAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevPublicAnon;
    }
    if (prevAnon === undefined) {
      delete process.env.SUPABASE_ANON_KEY;
    } else {
      process.env.SUPABASE_ANON_KEY = prevAnon;
    }
  });

  describe('authenticateRateRequest rejection propagation', () => {
    it('propagates 500 CONFIG_MISSING on GET and POST with strict CORS, no-store, and POST rate-limit headers', async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

      for (const [label, res, origin, isPost] of [
        [
          'GET with Origin',
          await GET(makeGetReq(), routeCtx()),
          ALLOWED_ORIGIN,
          false,
        ],
        [
          'POST with Origin',
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          ALLOWED_ORIGIN,
          true,
        ],
        [
          'GET without Origin',
          await GET(makeGetReq({ origin: null }), routeCtx()),
          null,
          false,
        ],
        [
          'POST without Origin',
          await POST(
            makePostReq(VALID_REPORT_BODY, { origin: null }),
            routeCtx()
          ),
          null,
          true,
        ],
      ] as const) {
        assert.equal(res.status, 500, `${label}: expected 500 CONFIG_MISSING`);
        assertPrivateNoStore(res, label);
        if (origin) {
          assertAllowedCors(res, origin, label);
        } else {
          assertNoCorsOrigin(res, label);
        }
        if (isPost) {
          assertPostRateLimitHeaders(res, label);
        }
        const json = (await res.json()) as {
          ok: boolean;
          code: string;
          error: string;
        };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'CONFIG_MISSING');
      }
    });

    it('propagates 403 CROSS_SITE on GET and POST with strict CORS, no-store, and POST rate-limit headers', async () => {
      const cookie = makeAuthCookieHeader();

      for (const [label, res, origin, isPost] of [
        [
          'GET cross-site allowlisted Origin',
          await GET(
            makeGetReq({
              origin: CROSS_SITE_ALLOWED_ORIGIN,
              authorization: null,
              cookie,
            }),
            routeCtx()
          ),
          CROSS_SITE_ALLOWED_ORIGIN,
          false,
        ],
        [
          'POST cross-site allowlisted Origin',
          await POST(
            makePostReq(VALID_REPORT_BODY, {
              origin: CROSS_SITE_ALLOWED_ORIGIN,
              authorization: null,
              cookie,
            }),
            routeCtx()
          ),
          CROSS_SITE_ALLOWED_ORIGIN,
          true,
        ],
        [
          'GET cookie without Origin',
          await GET(
            makeGetReq({ origin: null, authorization: null, cookie }),
            routeCtx()
          ),
          null,
          false,
        ],
        [
          'POST cookie without Origin',
          await POST(
            makePostReq(VALID_REPORT_BODY, {
              origin: null,
              authorization: null,
              cookie,
            }),
            routeCtx()
          ),
          null,
          true,
        ],
      ] as const) {
        assert.equal(res.status, 403, `${label}: expected 403 CROSS_SITE`);
        assertPrivateNoStore(res, label);
        if (origin) {
          assertAllowedCors(res, origin, label);
        } else {
          assertNoCorsOrigin(res, label);
        }
        if (isPost) {
          assertPostRateLimitHeaders(res, label);
        }
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'CROSS_SITE');
      }
    });

    it('propagates 401 AUTH_REQUIRED and 401 AUTH_INVALID on GET and POST with strict CORS and POST rate-limit headers', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      for (const [label, res, expectedCode, origin, isPost] of [
        [
          'GET unauthenticated with Origin',
          await GET(makeGetReq({ authorization: null }), routeCtx()),
          'AUTH_REQUIRED',
          ALLOWED_ORIGIN,
          false,
        ],
        [
          'POST unauthenticated with Origin',
          await POST(
            makePostReq(VALID_REPORT_BODY, { authorization: null }),
            routeCtx()
          ),
          'AUTH_REQUIRED',
          ALLOWED_ORIGIN,
          true,
        ],
        [
          'GET unauthenticated without Origin',
          await GET(
            makeGetReq({ origin: null, authorization: null }),
            routeCtx()
          ),
          'AUTH_REQUIRED',
          null,
          false,
        ],
        [
          'POST unauthenticated without Origin',
          await POST(
            makePostReq(VALID_REPORT_BODY, {
              origin: null,
              authorization: null,
            }),
            routeCtx()
          ),
          'AUTH_REQUIRED',
          null,
          true,
        ],
        [
          'GET invalid bearer',
          await GET(
            makeGetReq({ authorization: 'Bearer invalid-token' }),
            routeCtx()
          ),
          'AUTH_INVALID',
          ALLOWED_ORIGIN,
          false,
        ],
        [
          'POST invalid bearer',
          await POST(
            makePostReq(VALID_REPORT_BODY, {
              authorization: 'Bearer invalid-token',
            }),
            routeCtx()
          ),
          'AUTH_INVALID',
          ALLOWED_ORIGIN,
          true,
        ],
      ] as const) {
        assert.equal(res.status, 401, `${label}: expected 401`);
        assertPrivateNoStore(res, label);
        if (origin) {
          assertAllowedCors(res, origin, label);
        } else {
          assertNoCorsOrigin(res, label);
        }
        if (isPost) {
          assertPostRateLimitHeaders(res, label);
        }
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, expectedCode);
      }
    });
  });

  describe('HTTP/fetch PostgREST outages return 503 across GET, POST lookup, and POST write', () => {
    const httpOutageCases: ReadonlyArray<{
      readonly label: string;
      readonly respond: () => Response;
    }> = [
      {
        label: 'transport failure (status 0)',
        respond: () => {
          throw Object.assign(new TypeError('fetch failed'), {
            code: 'ABORT_ERR',
          });
        },
      },
      {
        label: 'HTTP 204 empty response',
        respond: () => new Response(null, { status: 204 }),
      },
      {
        label: 'empty HTTP 404 normalized to 204',
        respond: () => new Response('', { status: 404 }),
      },
      {
        label: 'HTTP 429 upstream rate limit',
        respond: () => jsonRes({ message: 'too many requests' }, 429),
      },
      {
        label: 'HTTP 500 JSON error',
        respond: () =>
          jsonRes({ code: 'XX000', message: 'internal failure' }, 500),
      },
      {
        label: 'HTTP 502 HTML gateway',
        respond: () =>
          new Response('<html>502 Bad Gateway</html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          }),
      },
      {
        label: 'HTTP 503 poisoned with 23505 code',
        respond: () =>
          jsonRes({ code: '23505', message: 'upstream unavailable' }, 503),
      },
      {
        label: 'HTTP 504 empty timeout',
        respond: () => new Response('', { status: 504 }),
      },
      {
        label: 'HTTP 200 HTML proxy page',
        respond: () =>
          new Response('<html>Maintenance</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      },
      {
        label: 'HTTP 200 JSON string payload',
        respond: () => jsonRes('<html>502</html>', 200),
      },
      {
        label: 'HTTP 200 malformed non-null row object',
        respond: () =>
          jsonRes({ id: REPORT_ID, reason: 'invalid_reason' }, 200),
      },
      {
        label: 'HTTP 200 empty object row payload',
        respond: () => jsonRes({}, 200),
      },
    ];

    for (const tc of httpOutageCases) {
      it(`returns 503 SERVICE_UNAVAILABLE for ${tc.label}`, async () => {
        // 1. GET outage and POST initial lookup outage
        stubAuthAndPostgrestFetch(() => tc.respond());

        const getRes = await GET(makeGetReq(), routeCtx());
        const postLookupRes = await POST(
          makePostReq(VALID_REPORT_BODY),
          routeCtx()
        );

        // 2. POST write (insert) outage after clean initial lookup
        stubAuthAndPostgrestFetch((_url, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
            return jsonRes(null, 200);
          }
          return tc.respond();
        });
        const postInsertRes = await POST(
          makePostReq(VALID_REPORT_BODY),
          routeCtx()
        );

        // 3. POST retract outage after clean active lookup
        stubAuthAndPostgrestFetch((_url, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
            return jsonRes(VALID_ACTIVE_ROW, 200);
          }
          return tc.respond();
        });
        const postRetractRes = await POST(
          makePostReq({ action: 'retract' }),
          routeCtx()
        );

        for (const [op, res] of [
          ['GET', getRes],
          ['POST lookup', postLookupRes],
          ['POST insert', postInsertRes],
          ['POST retract', postRetractRes],
        ] as const) {
          assert.equal(
            res.status,
            503,
            `${op} (${tc.label}): expected 503, got ${res.status}`
          );
          assertPrivateNoStore(res, `${op} (${tc.label})`);
          assertAllowedCors(res, ALLOWED_ORIGIN, `${op} (${tc.label})`);
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'SERVICE_UNAVAILABLE');
        }
      });
    }
    it('returns 503 SERVICE_UNAVAILABLE for HTTP 503 writes poisoned with 42501, 22023, and 23503', async () => {
      for (const [code, message] of [
        ['42501', 'dismissed poisoned'],
        ['22023', 'invalid product poisoned'],
        ['23503', 'fk poisoned'],
      ] as const) {
        stubAuthAndPostgrestFetch((_url, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
            return jsonRes(null, 200);
          }
          return jsonRes({ code, message }, 503);
        });
        const res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(
          res.status,
          503,
          `HTTP 503 poisoned ${code}: expected 503`
        );
        assertPrivateNoStore(res, `HTTP 503 poisoned ${code}`);
        assertAllowedCors(res, ALLOWED_ORIGIN, `HTTP 503 poisoned ${code}`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'SERVICE_UNAVAILABLE');
      }
    });
  });

  describe('synthetic malformed PostgREST envelopes return 503', () => {
    const malformedEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly make: () => unknown;
    }> = [
      { label: 'null envelope', make: () => null },
      { label: 'undefined envelope', make: () => undefined },
      { label: 'string envelope', make: () => '<html>503</html>' },
      { label: 'number envelope', make: () => 503 },
      { label: 'boolean envelope', make: () => false },
      { label: 'array envelope', make: () => [] },
      { label: 'empty object envelope', make: () => ({}) },
      { label: 'revoked Proxy envelope', make: () => makeRevokedProxy() },
      {
        label: 'revoked Proxy data',
        make: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
      },
      {
        label: 'throwing status getter',
        make: () => makeThrowingGetterEnvelope('status'),
      },
      {
        label: 'throwing error getter',
        make: () => makeThrowingGetterEnvelope('error'),
      },
      {
        label: 'throwing data getter',
        make: () => makeThrowingGetterEnvelope('data'),
      },
      {
        label: 'error-less status 0',
        make: () => ({ data: null, error: null, status: 0 }),
      },
      {
        label: 'status 0 with poisoned 23505',
        make: () => ({
          data: null,
          error: { code: '23505', message: 'duplicate' },
          status: 0,
        }),
      },
      {
        label: 'status 204 with null data',
        make: () => ({ data: null, error: null, status: 204 }),
      },
      {
        label: 'error-less status 400',
        make: () => ({ data: null, error: null, status: 400 }),
      },
      {
        label: 'error-less status 403',
        make: () => ({ data: null, error: null, status: 403 }),
      },
      {
        label: 'error-less status 404',
        make: () => ({ data: null, error: null, status: 404 }),
      },
      {
        label: 'error-less status 429',
        make: () => ({ data: null, error: null, status: 429 }),
      },
      {
        label: 'error-less status 500',
        make: () => ({ data: null, error: null, status: 500 }),
      },
      {
        label: 'error-less status 503',
        make: () => ({ data: null, error: null, status: 503 }),
      },
      {
        label: 'non-2xx status 302',
        make: () => ({ data: null, error: null, status: 302 }),
      },
      {
        label: 'non-2xx status 100',
        make: () => ({ data: null, error: null, status: 100 }),
      },
      {
        label: 'invalid status 99',
        make: () => ({ data: null, error: null, status: 99 }),
      },
      {
        label: 'invalid status 600',
        make: () => ({ data: null, error: null, status: 600 }),
      },
      {
        label: 'invalid status -0',
        make: () => ({ data: null, error: null, status: -0 }),
      },
      {
        label: 'invalid status NaN',
        make: () => ({ data: null, error: null, status: Number.NaN }),
      },
      {
        label: 'invalid string status abc',
        make: () => ({ data: null, error: null, status: 'abc' }),
      },
      {
        label: 'invalid null status',
        make: () => ({ data: null, error: null, status: null }),
      },
      {
        label: 'missing data field',
        make: () => ({ error: null, status: 200 }),
      },
      {
        label: 'non-object error payload',
        make: () => ({ data: null, error: 'gateway error', status: 400 }),
      },
      {
        label: '2xx status with error',
        make: () => ({
          data: null,
          error: { code: '23503', message: 'bad envelope' },
          status: 200,
        }),
      },
      {
        label: 'array data payload',
        make: () => ({ data: [VALID_ACTIVE_ROW], error: null, status: 200 }),
      },
      {
        label: 'primitive data payload',
        make: () => ({ data: 42, error: null, status: 200 }),
      },
      {
        label: 'non-null malformed row payload',
        make: () => ({
          data: { id: REPORT_ID, status: 'unknown' },
          error: null,
          status: 200,
        }),
      },
      {
        label: 'transient PGRST002 schema cache error',
        make: () => ({
          data: null,
          error: { code: 'PGRST002', message: 'schema cache unavailable' },
          status: 400,
        }),
      },
      {
        label: 'transient 08006 connection failure',
        make: () => ({
          data: null,
          error: { code: '08006', message: 'connection failure' },
          status: 400,
        }),
      },
      {
        label: 'transient 53300 too many connections',
        make: () => ({
          data: null,
          error: { code: '53300', message: 'too many connections' },
          status: 400,
        }),
      },
      {
        label: 'transient 57P01 admin shutdown',
        make: () => ({
          data: null,
          error: { code: '57P01', message: 'terminating connection' },
          status: 400,
        }),
      },
      {
        label: 'transient 58030 io error',
        make: () => ({
          data: null,
          error: { code: '58030', message: 'io error' },
          status: 400,
        }),
      },
    ];

    it('rejects all malformed, invalid-status, and transient envelopes with 503 on GET, POST lookup, and POST write', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      for (const tc of malformedEnvelopes) {
        stubPostgrestEnvelope(tc.make());
        const getRes = await GET(makeGetReq(), routeCtx());
        assert.equal(
          getRes.status,
          503,
          `GET (${tc.label}): expected 503, got ${getRes.status}`
        );
        assertPrivateNoStore(getRes, `GET (${tc.label})`);

        stubPostgrestEnvelope(tc.make());
        const postLookupRes = await POST(
          makePostReq(VALID_REPORT_BODY),
          routeCtx()
        );
        assert.equal(
          postLookupRes.status,
          503,
          `POST lookup (${tc.label}): expected 503, got ${postLookupRes.status}`
        );
        assertPrivateNoStore(postLookupRes, `POST lookup (${tc.label})`);

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: tc.make() },
        ]);
        const postWriteRes = await POST(
          makePostReq(VALID_REPORT_BODY),
          routeCtx()
        );
        assert.equal(
          postWriteRes.status,
          503,
          `POST write (${tc.label}): expected 503, got ${postWriteRes.status}`
        );
        assertPrivateNoStore(postWriteRes, `POST write (${tc.label})`);
      }
    });

    it('returns 503 on rejected PostgREST query promise', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      stubPostgrestEnvelopeSequence([{ reject: new Error('socket hang up') }]);
      const getRes = await GET(makeGetReq(), routeCtx());
      assert.equal(getRes.status, 503);
      assertPrivateNoStore(getRes, 'GET rejected promise');

      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { reject: new Error('socket hang up') },
      ]);
      const postRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(postRes.status, 503);
      assertPrivateNoStore(postRes, 'POST write rejected promise');
    });
  });

  describe('SQLSTATE 54000 rate-limit preservation on HTTP 500, 400, and omitted status', () => {
    it('returns 429 with Retry-After and RateLimit-* headers on POST insert/update HTTP 500 with own 54000', async () => {
      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(null, 200);
        }
        return jsonRes(
          {
            code: '54000',
            message: 'daily merchant bait report limit reached',
          },
          500
        );
      });

      const insertRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assertThrottled429Headers(insertRes, 'POST insert HTTP 500 54000');
      assertAllowedCors(
        insertRes,
        ALLOWED_ORIGIN,
        'POST insert HTTP 500 54000'
      );

      // Existing row update path with HTTP 500 54000
      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(VALID_ACTIVE_ROW, 200);
        }
        return jsonRes(
          {
            code: '54000',
            message: 'daily merchant bait report limit reached',
          },
          500
        );
      });
      const updateRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assertThrottled429Headers(updateRes, 'POST update HTTP 500 54000');

      // HTTP 400 with 54000 also maps to 429
      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(null, 200);
        }
        return jsonRes({ code: '54000', message: 'limit reached' }, 400);
      });
      const res400 = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assertThrottled429Headers(res400, 'POST insert HTTP 400 54000');

      // Omitted status with own 54000 also maps to 429
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '54000', message: 'limit reached' },
          },
        },
      ]);
      const resOmitted = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assertThrottled429Headers(resOmitted, 'POST insert omitted status 54000');
    });

    it('keeps GET, POST lookup, gateway 502/503/504/0, and thrown 54000 as 503 SERVICE_UNAVAILABLE', async () => {
      // GET and POST initial lookup with HTTP 500 54000 stay 503
      stubAuthAndPostgrestFetch(() =>
        jsonRes({ code: '54000', message: 'unexpected read 54000' }, 500)
      );
      const getRes = await GET(makeGetReq(), routeCtx());
      assert.equal(getRes.status, 503);
      assertPrivateNoStore(getRes, 'GET HTTP 500 54000');

      const postLookupRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(postLookupRes.status, 503);
      assertPrivateNoStore(postLookupRes, 'POST lookup HTTP 500 54000');

      // Proxy/gateway 502/503/504 poisoned with 54000 stay 503
      for (const gatewayStatus of [502, 503, 504] as const) {
        stubAuthAndPostgrestFetch((_url, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
            return jsonRes(null, 200);
          }
          return jsonRes(
            { code: '54000', message: 'poisoned gateway' },
            gatewayStatus
          );
        });
        const gwRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(
          gwRes.status,
          503,
          `HTTP ${gatewayStatus} with 54000 must return 503`
        );
        assertPrivateNoStore(gwRes, `HTTP ${gatewayStatus} poisoned 54000`);
        assert.equal(
          ((await gwRes.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }

      // Status 0 with 54000 stays 503
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '54000', message: 'transport status 0' },
            status: 0,
          },
        },
      ]);
      const status0Res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(status0Res.status, 503);

      // Rejected promise with 54000 stays 503
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { reject: { code: '54000', message: 'thrown error' } },
      ]);
      const thrownRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(thrownRes.status, 503);
    });
  });

  describe('POST 23505 duplicate-race retry and post-write conflict lookup outages', () => {
    it('returns 503 (not 400 stale 23505) when 23505 retry findExisting hits an outage or malformed row', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      const retryLookupFailures: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
      }> = [
        {
          label: 'HTTP 503 outage',
          envelope: {
            data: null,
            error: { code: '53300', message: 'unavailable' },
            status: 503,
          },
        },
        {
          label: 'HTTP 204 empty response',
          envelope: { data: null, error: null, status: 204 },
        },
        {
          label: 'malformed non-null row',
          envelope: { data: { id: 'bad' }, error: null, status: 200 },
        },
      ];

      for (const tc of retryLookupFailures) {
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: {
              data: null,
              error: { code: '23505', message: 'duplicate key' },
              status: 409,
            },
          },
          { resolve: tc.envelope },
        ]);
        const res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(
          res.status,
          503,
          `23505 retry lookup (${tc.label}): expected 503, got ${res.status}`
        );
        assertPrivateNoStore(res, `23505 retry lookup (${tc.label})`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }
    });

    it('handles 23505 retry update success, dismissed 403, HTTP 500 54000 -> 429, and retry update outage -> 503', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      // Happy path retry update
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 409,
          },
        },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
      ]);
      const okRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(okRes.status, 200);
      assertPrivateNoStore(okRes, '23505 retry update success');

      // Dismissed report found on retry lookup
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 409,
          },
        },
        { resolve: { data: VALID_DISMISSED_ROW, error: null, status: 200 } },
      ]);
      const dismissedRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(dismissedRes.status, 403);
      assert.equal(
        ((await dismissedRes.json()) as { code: string }).code,
        'REPORT_DISMISSED'
      );

      // Retry update hits HTTP 500 with SQLSTATE 54000 -> 429
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 409,
          },
        },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '54000', message: 'limit reached' },
            status: 500,
          },
        },
      ]);
      const limitRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assertThrottled429Headers(limitRes, '23505 retry update HTTP 500 54000');

      // Retry update hits HTTP 503 outage -> 503
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 409,
          },
        },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        { resolve: { data: null, error: null, status: 503 } },
      ]);
      const outageRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(outageRes.status, 503);
      assert.equal(
        ((await outageRes.json()) as { code: string }).code,
        'SERVICE_UNAVAILABLE'
      );
    });

    it('returns 503 (not false 409) when post-write conflict check findExisting fails with outage', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      for (const [label, latestEnvelope] of [
        ['HTTP 503 outage', { data: null, error: null, status: 503 }],
        ['HTTP 204 empty', { data: null, error: null, status: 204 }],
        [
          'malformed row',
          { data: { corrupted: true }, error: null, status: 200 },
        ],
      ] as const) {
        stubPostgrestEnvelopeSequence([
          { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: latestEnvelope },
        ]);
        const res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(
          res.status,
          503,
          `post-write findExisting (${label}): expected 503, got ${res.status}`
        );
        assertPrivateNoStore(res, `post-write findExisting (${label})`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }
    });

    it('preserves 403 REPORT_DISMISSED and 409 REPORT_CONFLICT when write returns clean null and follow-up lookup succeeds', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      // Follow-up lookup shows report was dismissed concurrently -> 403
      stubPostgrestEnvelopeSequence([
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: VALID_DISMISSED_ROW, error: null, status: 200 } },
      ]);
      const dismissedRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(dismissedRes.status, 403);
      assert.equal(
        ((await dismissedRes.json()) as { code: string }).code,
        'REPORT_DISMISSED'
      );

      // Follow-up lookup succeeds without dismissed status -> 409 REPORT_CONFLICT
      stubPostgrestEnvelopeSequence([
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
      ]);
      const conflictRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(conflictRes.status, 409);
      assert.equal(
        ((await conflictRes.json()) as { code: string }).code,
        'REPORT_CONFLICT'
      );
    });
  });

  describe('prototype-pollution and hostile-getter safety', () => {
    it('ignores prototype-polluted error.code on HTTP 400 and HTTP 500', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      for (const pollutedCode of [
        '23505',
        '54000',
        '42501',
        '22023',
        '23503',
      ] as const) {
        Object.defineProperty(Object.prototype, 'code', {
          value: pollutedCode,
          configurable: true,
          writable: true,
        });
        try {
          stubPostgrestEnvelopeSequence([
            { resolve: { data: null, error: null, status: 200 } },
            {
              resolve: {
                data: null,
                error: { message: 'generic error without own code' },
                status: 400,
              },
            },
          ]);
          const res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
          assert.equal(
            res.status,
            400,
            `polluted Object.prototype.code=${pollutedCode} must not map to domain status`
          );
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'REPORT_REJECTED'
          );
        } finally {
          delete (Object.prototype as Record<string, unknown>).code;
        }
      }

      // HTTP 500 with prototype-polluted 54000 must stay 503
      Object.defineProperty(Object.prototype, 'code', {
        value: '54000',
        configurable: true,
        writable: true,
      });
      try {
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: {
              data: null,
              error: { message: 'internal failure without own code' },
              status: 500,
            },
          },
        ]);
        const res500 = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(res500.status, 503);
        assert.equal(
          ((await res500.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).code;
      }

      // Inherited 54000 and throwing code getter on HTTP 500 must stay 503
      const inheritedErr = Object.create({ code: '54000' }) as Record<
        string,
        unknown
      >;
      inheritedErr.message = 'inherited 54000';
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: null, error: inheritedErr, status: 500 } },
      ]);
      const inheritedRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(inheritedRes.status, 503);

      const throwingCodeErr: Record<string, unknown> = {
        message: 'throwing code',
      };
      Object.defineProperty(throwingCodeErr, 'code', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: null, error: throwingCodeErr, status: 500 } },
      ]);
      const throwingRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(throwingRes.status, 503);
    });

    it('ignores prototype-polluted envelope data/status properties', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));

      Object.defineProperty(Object.prototype, 'data', {
        value: null,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'status', {
        value: 200,
        configurable: true,
        writable: true,
      });
      try {
        stubPostgrestEnvelope({ error: null });
        const res = await GET(makeGetReq(), routeCtx());
        assert.equal(res.status, 503);
        assertPrivateNoStore(res, 'GET polluted envelope');
      } finally {
        delete (Object.prototype as Record<string, unknown>).data;
        delete (Object.prototype as Record<string, unknown>).status;
      }
    });
  });

  describe('preserved domain mappings and happy paths', () => {
    it('preserves GET 200 for existing report and clean null report', async () => {
      stubAuthAndPostgrestFetch(() => jsonRes(VALID_ACTIVE_ROW, 200));
      const foundRes = await GET(makeGetReq(), routeCtx());
      assert.equal(foundRes.status, 200);
      assertPrivateNoStore(foundRes, 'GET existing report');
      const foundJson = (await foundRes.json()) as {
        ok: boolean;
        data: { report: { id: string } | null };
      };
      assert.equal(foundJson.ok, true);
      assert.equal(foundJson.data.report?.id, REPORT_ID);

      stubAuthAndPostgrestFetch(() => jsonRes(null, 200));
      const emptyRes = await GET(
        makeGetReq({ productId: PRODUCT_ID }),
        routeCtx()
      );
      assert.equal(emptyRes.status, 200);
      assertPrivateNoStore(emptyRes, 'GET clean null report');
      const emptyJson = (await emptyRes.json()) as {
        ok: boolean;
        data: { report: unknown };
      };
      assert.equal(emptyJson.ok, true);
      assert.equal(emptyJson.data.report, null);
    });

    it('preserves POST 200 happy paths for report insert and retract', async () => {
      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(null, 200);
        }
        return jsonRes(VALID_ACTIVE_ROW, 201);
      });
      const reportRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(reportRes.status, 200);
      assertPrivateNoStore(reportRes, 'POST report happy path');
      assertPostRateLimitHeaders(reportRes, 'POST report happy path');
      const reportJson = (await reportRes.json()) as {
        ok: boolean;
        data: { report: { id: string }; status: string; changed: boolean };
      };
      assert.equal(reportJson.ok, true);
      assert.equal(reportJson.data.report.id, REPORT_ID);
      assert.equal(reportJson.data.status, 'active');
      assert.equal(reportJson.data.changed, true);

      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(VALID_ACTIVE_ROW, 200);
        }
        return jsonRes(VALID_RETRACTED_ROW, 200);
      });
      const retractRes = await POST(
        makePostReq({ action: 'retract' }),
        routeCtx()
      );
      assert.equal(retractRes.status, 200);
      assertPrivateNoStore(retractRes, 'POST retract happy path');
      const retractJson = (await retractRes.json()) as {
        ok: boolean;
        data: { report: { status: string }; status: string; changed: boolean };
      };
      assert.equal(retractJson.ok, true);
      assert.equal(retractJson.data.status, 'retracted');
      assert.equal(retractJson.data.changed, true);
    });

    it('preserves 42501 -> 403, 22023 -> 400 INVALID_PRODUCT_MERCHANT, and 23503 -> 404 MERCHANT_NOT_FOUND', async () => {
      const domainCases: ReadonlyArray<{
        readonly label: string;
        readonly pgError: { code: string; message: string };
        readonly httpStatus: number;
        readonly expectedStatus: number;
        readonly expectedCode: string;
      }> = [
        {
          label: '42501 dismissed',
          pgError: { code: '42501', message: 'report dismissed by moderation' },
          httpStatus: 403,
          expectedStatus: 403,
          expectedCode: 'REPORT_DISMISSED',
        },
        {
          label: '42501 ineligible',
          pgError: { code: '42501', message: 'rls policy denied' },
          httpStatus: 403,
          expectedStatus: 403,
          expectedCode: 'REPORTER_NOT_ELIGIBLE',
        },
        {
          label: '22023 invalid product merchant',
          pgError: {
            code: '22023',
            message: 'product does not belong to merchant',
          },
          httpStatus: 400,
          expectedStatus: 400,
          expectedCode: 'INVALID_PRODUCT_MERCHANT',
        },
        {
          label: '23503 merchant not found',
          pgError: { code: '23503', message: 'foreign key violation' },
          httpStatus: 409,
          expectedStatus: 404,
          expectedCode: 'MERCHANT_NOT_FOUND',
        },
      ];

      for (const tc of domainCases) {
        stubAuthAndPostgrestFetch((_url, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
            return jsonRes(null, 200);
          }
          return jsonRes(tc.pgError, tc.httpStatus);
        });
        const res = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(
          res.status,
          tc.expectedStatus,
          `${tc.label}: expected ${tc.expectedStatus}, got ${res.status}`
        );
        assertPrivateNoStore(res, tc.label);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, tc.expectedCode);
      }
    });
  });
});
