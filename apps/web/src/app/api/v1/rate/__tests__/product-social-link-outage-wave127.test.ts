import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET, POST } from '../products/[slug]/social-link/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const ALLOWED_ORIGIN = 'https://rate.vn';
const CROSS_SITE_ALLOWED_ORIGIN = 'https://www.rate.vn';
const PRODUCT_ID = '11111111-1111-4111-8111-111111115091';
const SUBMISSION_ID = '22222222-2222-4222-8222-222222225091';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5091';
const BEARER_TOKEN = 'valid-wave127-token';
const VALID_SOCIAL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const VALID_CANONICAL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'tester@rate.vn',
  is_anonymous: false,
  email_confirmed_at: '2025-01-01T00:00:00.000Z',
  created_at: '2025-01-01T00:00:00.000Z',
};

const VALID_SUBMISSION_ROW = {
  id: SUBMISSION_ID,
  source_platform: 'youtube',
  canonical_url: VALID_CANONICAL_URL,
  status: 'pending',
  created_at: '2026-12-26T08:00:00.000Z',
};

const VALID_RETRACT_ROW = {
  id: SUBMISSION_ID,
  status: 'removed',
};

const PostgrestBuilderProto = Object.getPrototypeOf(
  Object.getPrototypeOf(
    createClient(SUPABASE_URL, ANON_KEY)
      .schema('rate')
      .from('social_reviews')
      .select('id')
  )
) as {
  then: (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null
  ) => Promise<unknown>;
};

const ORIGINAL_POSTGREST_THEN = PostgrestBuilderProto.then;

function routeCtx(slug = PRODUCT_ID) {
  return { params: Promise.resolve({ slug }) };
}

function makeGetReq(options?: {
  origin?: string | null;
  authorization?: string | null;
  cookie?: string | null;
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
  return new NextRequest(
    `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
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
    `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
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
    data: [],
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

function stubPostgrestEnvelope(envelope: unknown): void {
  PostgrestBuilderProto.then = function (onfulfilled) {
    return Promise.resolve().then(() => {
      if (onfulfilled) {
        onfulfilled(envelope);
      }
    });
  };
}

describe('social-link auth propagation & PostgREST envelope hardening (DOS/Rate#5091)', () => {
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
    it('propagates 500 CONFIG_MISSING on GET and POST with private no-store and strict CORS', async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

      for (const [label, res, origin] of [
        [
          'GET with Origin',
          await GET(makeGetReq(), routeCtx()),
          ALLOWED_ORIGIN,
        ],
        [
          'POST with Origin',
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          ALLOWED_ORIGIN,
        ],
        [
          'GET without Origin',
          await GET(makeGetReq({ origin: null }), routeCtx()),
          null,
        ],
        [
          'POST without Origin',
          await POST(
            makePostReq({ url: VALID_SOCIAL_URL }, { origin: null }),
            routeCtx()
          ),
          null,
        ],
      ] as const) {
        assert.equal(res.status, 500, `${label}: expected 500 CONFIG_MISSING`);
        assertPrivateNoStore(res, label);
        if (origin) {
          assertAllowedCors(res, origin, label);
        } else {
          assertNoCorsOrigin(res, label);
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

    it('propagates 403 CROSS_SITE on GET and POST with private no-store and CORS headers', async () => {
      const cookie = makeAuthCookieHeader();

      for (const [label, res, origin] of [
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
        ],
        [
          'POST cross-site allowlisted Origin',
          await POST(
            makePostReq(
              { url: VALID_SOCIAL_URL },
              {
                origin: CROSS_SITE_ALLOWED_ORIGIN,
                authorization: null,
                cookie,
              }
            ),
            routeCtx()
          ),
          CROSS_SITE_ALLOWED_ORIGIN,
        ],
        [
          'GET cookie without Origin',
          await GET(
            makeGetReq({ origin: null, authorization: null, cookie }),
            routeCtx()
          ),
          null,
        ],
        [
          'POST cookie without Origin',
          await POST(
            makePostReq(
              { url: VALID_SOCIAL_URL },
              { origin: null, authorization: null, cookie }
            ),
            routeCtx()
          ),
          null,
        ],
      ] as const) {
        assert.equal(res.status, 403, `${label}: expected 403 CROSS_SITE`);
        assertPrivateNoStore(res, label);
        if (origin) {
          assertAllowedCors(res, origin, label);
        } else {
          assertNoCorsOrigin(res, label);
        }
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'CROSS_SITE');
      }
    });

    it('propagates 401 AUTH_REQUIRED and 401 AUTH_INVALID on GET and POST', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      for (const [label, res, expectedCode] of [
        [
          'GET unauthenticated',
          await GET(makeGetReq({ authorization: null }), routeCtx()),
          'AUTH_REQUIRED',
        ],
        [
          'POST unauthenticated',
          await POST(
            makePostReq({ url: VALID_SOCIAL_URL }, { authorization: null }),
            routeCtx()
          ),
          'AUTH_REQUIRED',
        ],
        [
          'GET invalid bearer',
          await GET(
            makeGetReq({ authorization: 'Bearer invalid-token' }),
            routeCtx()
          ),
          'AUTH_INVALID',
        ],
        [
          'POST invalid bearer',
          await POST(
            makePostReq(
              { url: VALID_SOCIAL_URL },
              { authorization: 'Bearer invalid-token' }
            ),
            routeCtx()
          ),
          'AUTH_INVALID',
        ],
      ] as const) {
        assert.equal(res.status, 401, `${label}: expected 401`);
        assertPrivateNoStore(res, label);
        assertAllowedCors(res, ALLOWED_ORIGIN, label);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, expectedCode);
      }
    });
  });

  describe('HTTP/fetch PostgREST outages return 503 across GET, retract, and submit', () => {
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
        respond: () =>
          new Response(JSON.stringify({ message: 'too many requests' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: 'HTTP 500 JSON error',
        respond: () =>
          new Response(
            JSON.stringify({ code: 'XX000', message: 'internal failure' }),
            {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            }
          ),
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
          new Response(
            JSON.stringify({ code: '23505', message: 'upstream unavailable' }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }
          ),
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
        respond: () =>
          new Response(JSON.stringify('<html>502</html>'), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    ];

    for (const tc of httpOutageCases) {
      it(`returns 503 SERVICE_UNAVAILABLE for ${tc.label}`, async () => {
        stubAuthAndPostgrestFetch(() => tc.respond());

        const getRes = await GET(makeGetReq(), routeCtx());
        const retractRes = await POST(
          makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
          routeCtx()
        );
        const submitRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );

        for (const [op, res] of [
          ['GET', getRes],
          ['POST retract', retractRes],
          ['POST submit', submitRes],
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

    it('rejects wrong-shape 200 JSON data on GET, retract, and submit with 503', async () => {
      for (const badGetBody of [{}, null, 42, true]) {
        stubAuthAndPostgrestFetch(
          () =>
            new Response(JSON.stringify(badGetBody), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        );
        const res = await GET(makeGetReq(), routeCtx());
        assert.equal(
          res.status,
          503,
          `GET with JSON ${JSON.stringify(badGetBody)} must return 503`
        );
        assertPrivateNoStore(res, 'GET wrong-shape');
      }

      for (const badRetractBody of [42, true, 'str']) {
        stubAuthAndPostgrestFetch(
          () =>
            new Response(JSON.stringify(badRetractBody), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        );
        const res = await POST(
          makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
          routeCtx()
        );
        assert.equal(
          res.status,
          503,
          `POST retract with JSON ${JSON.stringify(badRetractBody)} must return 503`
        );
        assertPrivateNoStore(res, 'POST retract wrong-shape');
      }

      for (const badSubmitBody of [[], null, 42, true]) {
        stubAuthAndPostgrestFetch(
          () =>
            new Response(JSON.stringify(badSubmitBody), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            })
        );
        const res = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(
          res.status,
          503,
          `POST submit with JSON ${JSON.stringify(badSubmitBody)} must return 503`
        );
        assertPrivateNoStore(res, 'POST submit wrong-shape');
      }
    });
  });

  describe('synthetic malformed PostgREST envelopes return 503', () => {
    const sharedMalformedEnvelopes: ReadonlyArray<{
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
        make: () => ({ data: [], error: null, status: 302 }),
      },
      {
        label: 'non-2xx status 100',
        make: () => ({ data: [], error: null, status: 100 }),
      },
      {
        label: 'invalid status 99',
        make: () => ({ data: [], error: null, status: 99 }),
      },
      {
        label: 'invalid status 600',
        make: () => ({ data: [], error: null, status: 600 }),
      },
      {
        label: 'invalid status -0',
        make: () => ({ data: [], error: null, status: -0 }),
      },
      {
        label: 'invalid status NaN',
        make: () => ({ data: [], error: null, status: Number.NaN }),
      },
      {
        label: 'invalid string status abc',
        make: () => ({ data: [], error: null, status: 'abc' }),
      },
      {
        label: 'invalid null status',
        make: () => ({ data: [], error: null, status: null }),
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
    ];

    it('rejects all malformed and invalid-status envelopes with 503 across GET, retract, and submit', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      for (const tc of sharedMalformedEnvelopes) {
        stubPostgrestEnvelope(tc.make());
        const getRes = await GET(makeGetReq(), routeCtx());
        assert.equal(
          getRes.status,
          503,
          `GET (${tc.label}): expected 503, got ${getRes.status}`
        );
        assertPrivateNoStore(getRes, `GET (${tc.label})`);

        stubPostgrestEnvelope(tc.make());
        const retractRes = await POST(
          makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
          routeCtx()
        );
        assert.equal(
          retractRes.status,
          503,
          `POST retract (${tc.label}): expected 503, got ${retractRes.status}`
        );
        assertPrivateNoStore(retractRes, `POST retract (${tc.label})`);

        stubPostgrestEnvelope(tc.make());
        const submitRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(
          submitRes.status,
          503,
          `POST submit (${tc.label}): expected 503, got ${submitRes.status}`
        );
        assertPrivateNoStore(submitRes, `POST submit (${tc.label})`);
      }
    });

    it('rejects array data on POST retract and POST submit with 503', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      stubPostgrestEnvelope({
        data: [VALID_RETRACT_ROW],
        error: null,
        status: 200,
      });
      const retractRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(retractRes.status, 503);
      assertPrivateNoStore(retractRes, 'POST retract array data');

      stubPostgrestEnvelope({
        data: [VALID_SUBMISSION_ROW],
        error: null,
        status: 201,
      });
      const submitRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(submitRes.status, 503);
      assertPrivateNoStore(submitRes, 'POST submit array data');
    });
  });

  describe('prototype-pollution safety for error.code and envelope properties', () => {
    it('ignores prototype-polluted error.code on POST submit (Object.hasOwn)', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      for (const pollutedCode of ['23505', '54000', '42501'] as const) {
        Object.defineProperty(Object.prototype, 'code', {
          value: pollutedCode,
          configurable: true,
          writable: true,
        });
        try {
          stubPostgrestEnvelope({
            data: null,
            error: { message: 'generic constraint error without own code' },
            status: 400,
          });
          const res = await POST(
            makePostReq({ url: VALID_SOCIAL_URL }),
            routeCtx()
          );
          assert.equal(
            res.status,
            400,
            `polluted Object.prototype.code=${pollutedCode} must not map to domain status`
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.code, 'SUBMIT_FAILED');
        } finally {
          delete (Object.prototype as Record<string, unknown>).code;
        }
      }
    });

    it('keeps HTTP 500 as 503 SERVICE_UNAVAILABLE when code 54000 is prototype-polluted or inherited', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      Object.defineProperty(Object.prototype, 'code', {
        value: '54000',
        configurable: true,
        writable: true,
      });
      try {
        stubPostgrestEnvelope({
          data: null,
          error: { message: 'internal server error without own code' },
          status: 500,
        });
        const pollutedRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(pollutedRes.status, 503);
        assertPrivateNoStore(pollutedRes, 'HTTP 500 polluted 54000');
        assert.equal(
          ((await pollutedRes.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );

        stubPostgrestEnvelope({
          data: null,
          error: null,
          status: 500,
        });
        const errorlessRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(errorlessRes.status, 503);
        assertPrivateNoStore(errorlessRes, 'HTTP 500 errorless polluted 54000');
        assert.equal(
          ((await errorlessRes.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).code;
      }

      const inheritedError = Object.create({ code: '54000' }) as Record<
        string,
        unknown
      >;
      inheritedError.message = 'inherited 54000 only';
      stubPostgrestEnvelope({
        data: null,
        error: inheritedError,
        status: 500,
      });
      const inheritedRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(inheritedRes.status, 503);
      assertPrivateNoStore(inheritedRes, 'HTTP 500 inherited 54000');
      assert.equal(
        ((await inheritedRes.json()) as { code: string }).code,
        'SERVICE_UNAVAILABLE'
      );

      const throwingCodeError: Record<string, unknown> = {
        message: 'throwing 54000 getter',
      };
      Object.defineProperty(throwingCodeError, 'code', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      stubPostgrestEnvelope({
        data: null,
        error: throwingCodeError,
        status: 500,
      });
      const throwingRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(throwingRes.status, 503);
      assertPrivateNoStore(throwingRes, 'HTTP 500 throwing code getter');
      assert.equal(
        ((await throwingRes.json()) as { code: string }).code,
        'SERVICE_UNAVAILABLE'
      );
    });

    it('ignores inherited error.code and survives throwing error.code getter', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      const inheritedError = Object.create({ code: '23505' }) as Record<
        string,
        unknown
      >;
      inheritedError.message = 'inherited code only';
      stubPostgrestEnvelope({
        data: null,
        error: inheritedError,
        status: 400,
      });
      const inheritedRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(inheritedRes.status, 400);
      assert.equal(
        ((await inheritedRes.json()) as { code: string }).code,
        'SUBMIT_FAILED'
      );

      const throwingCodeError: Record<string, unknown> = {
        message: 'throwing code getter',
      };
      Object.defineProperty(throwingCodeError, 'code', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      stubPostgrestEnvelope({
        data: null,
        error: throwingCodeError,
        status: 400,
      });
      const throwingRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(throwingRes.status, 400);
      assert.equal(
        ((await throwingRes.json()) as { code: string }).code,
        'SUBMIT_FAILED'
      );
    });

    it('ignores prototype-polluted envelope data/status properties', async () => {
      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );

      Object.defineProperty(Object.prototype, 'data', {
        value: [],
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
    it('preserves GET 200 submissions list and POST 201 submit success', async () => {
      stubAuthAndPostgrestFetch((_url, init) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify(VALID_SUBMISSION_ROW), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([VALID_SUBMISSION_ROW]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const getRes = await GET(makeGetReq(), routeCtx());
      assert.equal(getRes.status, 200);
      assertPrivateNoStore(getRes, 'GET happy path');
      const getJson = (await getRes.json()) as {
        ok: boolean;
        data: { submissions: unknown[] };
      };
      assert.equal(getJson.ok, true);
      assert.equal(getJson.data.submissions.length, 1);

      const postRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(postRes.status, 201);
      assertPrivateNoStore(postRes, 'POST submit happy path');
      const postJson = (await postRes.json()) as {
        ok: boolean;
        data: { submission: { id: string } };
      };
      assert.equal(postJson.ok, true);
      assert.equal(postJson.data.submission.id, SUBMISSION_ID);
    });

    it('preserves 23505 -> 409, 54000 -> 429 with Retry-After, 42501 -> 403, and 4xx -> 400 SUBMIT_FAILED', async () => {
      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '23505', message: 'duplicate key' }),
            {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const dupRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(dupRes.status, 409);
      assertPrivateNoStore(dupRes, '23505 duplicate');
      assert.equal(
        ((await dupRes.json()) as { code: string }).code,
        'DUPLICATE_LINK'
      );

      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '54000', message: 'daily limit reached' }),
            {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const limit500Res = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(limit500Res.status, 429);
      assertPrivateNoStore(limit500Res, '54000 rate limit on HTTP 500');
      assert.equal(limit500Res.headers.get('retry-after'), '86400');
      assert.equal(limit500Res.headers.get('ratelimit-limit'), '10');
      assert.equal(limit500Res.headers.get('ratelimit-policy'), '10;w=86400');
      assert.ok(
        (
          limit500Res.headers.get('access-control-expose-headers') ?? ''
        ).includes('RateLimit-Policy'),
        '54000 rate limit on HTTP 500: expose RateLimit-Policy'
      );
      assertAllowedCors(
        limit500Res,
        ALLOWED_ORIGIN,
        '54000 rate limit on HTTP 500'
      );

      // GET and POST retract still treat HTTP 500 with 54000 as 503 outage.
      const get500With54000 = await GET(makeGetReq(), routeCtx());
      assert.equal(get500With54000.status, 503);
      assertPrivateNoStore(get500With54000, 'GET HTTP 500 54000');

      const retract500With54000 = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(retract500With54000.status, 503);
      assertPrivateNoStore(retract500With54000, 'POST retract HTTP 500 54000');

      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '54000', message: 'daily limit reached' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const limit400Res = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(limit400Res.status, 429);
      assertPrivateNoStore(limit400Res, '54000 rate limit on HTTP 400');
      assert.equal(limit400Res.headers.get('retry-after'), '86400');
      assert.equal(limit400Res.headers.get('ratelimit-limit'), '10');
      assert.equal(limit400Res.headers.get('ratelimit-policy'), '10;w=86400');
      assertAllowedCors(
        limit400Res,
        ALLOWED_ORIGIN,
        '54000 rate limit on HTTP 400'
      );

      // Omitted status with own 54000 still maps to 429.
      stubPostgrestEnvelope({
        data: null,
        error: { code: '54000', message: 'daily limit reached' },
      });
      const limitOmittedStatusRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(limitOmittedStatusRes.status, 429);
      assertPrivateNoStore(
        limitOmittedStatusRes,
        '54000 rate limit on omitted status'
      );
      assert.equal(limitOmittedStatusRes.headers.get('retry-after'), '86400');
      assert.equal(limitOmittedStatusRes.headers.get('ratelimit-limit'), '10');
      assert.equal(
        limitOmittedStatusRes.headers.get('ratelimit-policy'),
        '10;w=86400'
      );
      PostgrestBuilderProto.then = ORIGINAL_POSTGREST_THEN;

      // Non-PostgREST proxy/gateway outages (502/503/504/0) and thrown errors stay 503 even with 54000.
      for (const gatewayStatus of [502, 503, 504] as const) {
        stubAuthAndPostgrestFetch(
          () =>
            new Response(
              JSON.stringify({ code: '54000', message: 'poisoned gateway' }),
              {
                status: gatewayStatus,
                headers: { 'Content-Type': 'application/json' },
              }
            )
        );
        const gwRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(
          gwRes.status,
          503,
          `HTTP ${gatewayStatus} with code 54000 must return 503`
        );
        assertPrivateNoStore(gwRes, `HTTP ${gatewayStatus} poisoned 54000`);
        assert.equal(
          ((await gwRes.json()) as { code: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }

      stubAuthAndPostgrestFetch(
        () => new Response(JSON.stringify([]), { status: 200 })
      );
      stubPostgrestEnvelope({
        data: null,
        error: { code: '54000', message: 'transport status 0' },
        status: 0,
      });
      const status0Res = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(status0Res.status, 503);
      assertPrivateNoStore(status0Res, 'status 0 poisoned 54000');
      assert.equal(
        ((await status0Res.json()) as { code: string }).code,
        'SERVICE_UNAVAILABLE'
      );

      PostgrestBuilderProto.then = function (_onfulfilled, onrejected) {
        return Promise.resolve().then(() => {
          if (onrejected) {
            onrejected({ code: '54000', message: 'thrown error' });
          }
        });
      };
      const thrownRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(thrownRes.status, 503);
      assertPrivateNoStore(thrownRes, 'thrown error poisoned 54000');
      assert.equal(
        ((await thrownRes.json()) as { code: string }).code,
        'SERVICE_UNAVAILABLE'
      );
      PostgrestBuilderProto.then = ORIGINAL_POSTGREST_THEN;

      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '42501', message: 'rls policy denied' }),
            {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const rlsRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(rlsRes.status, 403);
      assertPrivateNoStore(rlsRes, '42501 ineligible');
      assert.equal(
        ((await rlsRes.json()) as { code: string }).code,
        'ACCOUNT_INELIGIBLE'
      );

      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '23503', message: 'foreign key violation' }),
            {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const fkRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(fkRes.status, 400);
      assertPrivateNoStore(fkRes, '23503 submit failed');
      assert.equal(
        ((await fkRes.json()) as { code: string }).code,
        'SUBMIT_FAILED'
      );
    });

    it('preserves POST retract 200 match, genuine empty maybeSingle -> 404, and genuine 4xx -> 409 RETRACT_FAILED', async () => {
      stubAuthAndPostgrestFetch(
        () =>
          new Response(JSON.stringify([VALID_RETRACT_ROW]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );
      const okRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(okRes.status, 200);
      assertPrivateNoStore(okRes, 'retract match');
      const okJson = (await okRes.json()) as {
        ok: boolean;
        data: { id: string; status: string };
      };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.data.id, SUBMISSION_ID);
      assert.equal(okJson.data.status, 'removed');

      stubAuthAndPostgrestFetch(
        () =>
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );
      const emptyRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(emptyRes.status, 404);
      assertPrivateNoStore(emptyRes, 'retract empty maybeSingle');
      assert.equal(
        ((await emptyRes.json()) as { code: string }).code,
        'NOT_FOUND'
      );

      stubAuthAndPostgrestFetch(
        () =>
          new Response(
            JSON.stringify({ code: '22P02', message: 'invalid input syntax' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      );
      const errRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(errRes.status, 409);
      assertPrivateNoStore(errRes, 'retract genuine 4xx error');
      assert.equal(
        ((await errRes.json()) as { code: string }).code,
        'RETRACT_FAILED'
      );
    });
  });
});
