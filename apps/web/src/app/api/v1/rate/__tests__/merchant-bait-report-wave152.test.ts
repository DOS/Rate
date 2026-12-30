import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET, POST } from '../merchants/[id]/bait-report/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const ALLOWED_ORIGIN = 'https://rate.vn';
const MERCHANT_ID = '11111111-1111-4111-8111-111111115426';
const OTHER_MERCHANT_ID = '99999999-9999-4999-8999-999999995426';
const PRODUCT_ID = '22222222-2222-4222-8222-222222225426';
const OTHER_PRODUCT_ID = '88888888-8888-4888-8888-888888885426';
const REPORT_ID = '33333333-3333-4333-8333-333333335426';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5426';
const BEARER_TOKEN = 'valid-wave152-token';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'wave152@rate.vn',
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
  updated_at: '2026-12-27T00:00:00.000Z',
};

const VALID_PRODUCT_ROW = {
  ...VALID_ACTIVE_ROW,
  product_id: PRODUCT_ID,
  reason: 'quoted_higher_price',
  quoted_price_vnd: 6_500_000,
};

const VALID_RETRACTED_ROW = {
  ...VALID_ACTIVE_ROW,
  status: 'retracted',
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

class CustomEnvelope {
  data: unknown;
  error: unknown;
  status: number;

  constructor(data: unknown, error: unknown = null, status = 200) {
    this.data = data;
    this.error = error;
    this.status = status;
  }
}

class CustomReportRow {
  id = REPORT_ID;
  merchant_id = MERCHANT_ID;
  product_id = null;
  reason = 'messaged_out_of_stock';
  listed_price_vnd = 5_000_000;
  quoted_price_vnd = null;
  status = 'active';
  updated_at = '2026-12-27T00:00:00.000Z';
}

class CustomErrorObject {
  code: string;
  message: string;

  constructor(code: string, message = 'custom non-Error class') {
    this.code = code;
    this.message = message;
  }
}

function routeCtx(id = MERCHANT_ID) {
  return { params: Promise.resolve({ id }) };
}

function makeGetReq(options?: { productId?: string | null }): NextRequest {
  const query = options?.productId
    ? `?productId=${encodeURIComponent(options.productId)}`
    : '';
  return new NextRequest(
    `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report${query}`,
    {
      method: 'GET',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${BEARER_TOKEN}`,
      },
    }
  );
}

function makePostReq(body: unknown): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report`,
    {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${BEARER_TOKEN}`,
        'Content-Type': 'application/json',
      },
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
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    ALLOWED_ORIGIN,
    `${label}: ACAO mismatch`
  );
}

async function assertServiceUnavailable(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(
    res.status,
    503,
    `${label}: expected 503 SERVICE_UNAVAILABLE, got ${res.status}`
  );
  assertPrivateNoStore(res, label);
  const json = (await res.json()) as { ok: boolean; code: string };
  assert.equal(json.ok, false, `${label}: ok must be false`);
  assert.equal(json.code, 'SERVICE_UNAVAILABLE', `${label}: code mismatch`);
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
      return new Response(JSON.stringify(ELIGIBLE_USER), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return postgrestResponder(url, init);
  }) as typeof fetch;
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

describe('bait-report Wave 152 hardening (DOS/Rate#5426)', () => {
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
    stubAuthAndPostgrestFetch(() => jsonRes(null, 200));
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

  describe('HTTP 205 Reset Content, unexpected 2xx statuses, and strict status parsing', () => {
    it('fails closed 503 on HTTP 205 Reset Content via fetch across GET, POST lookup, POST insert, and POST retract', async () => {
      stubAuthAndPostgrestFetch(() => new Response(null, { status: 205 }));
      await assertServiceUnavailable(
        await GET(makeGetReq(), routeCtx()),
        'GET fetch 205'
      );
      await assertServiceUnavailable(
        await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
        'POST lookup fetch 205'
      );

      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(null, 200);
        }
        return new Response(null, { status: 205 });
      });
      await assertServiceUnavailable(
        await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
        'POST insert fetch 205'
      );

      stubAuthAndPostgrestFetch((_url, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
          return jsonRes(VALID_ACTIVE_ROW, 200);
        }
        return new Response(null, { status: 205 });
      });
      await assertServiceUnavailable(
        await POST(makePostReq({ action: 'retract' }), routeCtx()),
        'POST retract fetch 205'
      );
    });

    it('rejects synthetic 205, unexpected 2xx (202/203/204/206/207/226/299), 401/408, and malformed status strings with 503', async () => {
      const badStatuses: ReadonlyArray<{ label: string; status: unknown }> = [
        { label: 'numeric 205', status: 205 },
        { label: 'string 205', status: '205' },
        { label: 'numeric 204', status: 204 },
        { label: 'string 204', status: '204' },
        { label: 'numeric 202', status: 202 },
        { label: 'numeric 203', status: 203 },
        { label: 'numeric 206', status: 206 },
        { label: 'numeric 207', status: 207 },
        { label: 'numeric 226', status: 226 },
        { label: 'numeric 299', status: 299 },
        { label: 'numeric 102', status: 102 },
        { label: 'numeric 304', status: 304 },
        { label: 'numeric 401', status: 401 },
        { label: 'numeric 408', status: 408 },
        { label: 'newline status string', status: '\n200' },
        { label: 'tab status string', status: '\t200' },
        { label: 'nbsp status string', status: '\u00a0200' },
        { label: 'lone surrogate status string', status: '200\uD800' },
        {
          label: 'overlong whitespace status string',
          status: '                 200',
        },
      ];

      for (const tc of badStatuses) {
        stubPostgrestEnvelope({
          data: VALID_ACTIVE_ROW,
          error: null,
          status: tc.status,
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: VALID_ACTIVE_ROW,
          error: null,
          status: tc.status,
        });
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST lookup (${tc.label})`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: { data: VALID_ACTIVE_ROW, error: null, status: tc.status },
          },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST insert (${tc.label})`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
          {
            resolve: {
              data: VALID_RETRACTED_ROW,
              error: null,
              status: tc.status,
            },
          },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq({ action: 'retract' }), routeCtx()),
          `POST retract (${tc.label})`
        );
      }
    });

    it('rejects HTTP 201 on read queries (GET and POST lookup) while preserving HTTP 201 on POST insert', async () => {
      stubPostgrestEnvelope({
        data: VALID_ACTIVE_ROW,
        error: null,
        status: 201,
      });
      await assertServiceUnavailable(
        await GET(makeGetReq(), routeCtx()),
        'GET unexpected 201'
      );

      stubPostgrestEnvelope({
        data: null,
        error: null,
        status: 201,
      });
      await assertServiceUnavailable(
        await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
        'POST lookup unexpected 201'
      );

      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 201 } },
      ]);
      const okRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(okRes.status, 200);
      assertPrivateNoStore(okRes, 'POST insert 201');
    });

    it('rejects HTTP 205, 401, and 408 even when error carries domain SQLSTATE codes', async () => {
      for (const status of [205, 401, 408] as const) {
        for (const code of [
          '54000',
          '23505',
          '42501',
          '22023',
          '23503',
        ] as const) {
          stubPostgrestEnvelopeSequence([
            { resolve: { data: null, error: null, status: 200 } },
            {
              resolve: {
                data: null,
                error: { code, message: `poisoned ${status}` },
                status,
              },
            },
          ]);
          await assertServiceUnavailable(
            await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
            `POST write status ${status} with ${code}`
          );
        }
      }
    });
  });

  describe('nested error.status outage classification and precedence over 54000 -> 429', () => {
    const outageErrorStatuses: ReadonlyArray<{
      readonly label: string;
      readonly makeError: (code: string) => unknown;
    }> = [
      { label: 'error.status 0', makeError: (code) => ({ code, status: 0 }) },
      {
        label: 'error.status string 0',
        makeError: (code) => ({ code, status: '0' }),
      },
      {
        label: 'error.status 100',
        makeError: (code) => ({ code, status: 100 }),
      },
      {
        label: 'error.status 200',
        makeError: (code) => ({ code, status: 200 }),
      },
      {
        label: 'error.status 201',
        makeError: (code) => ({ code, status: 201 }),
      },
      {
        label: 'error.status 204',
        makeError: (code) => ({ code, status: 204 }),
      },
      {
        label: 'error.status 205',
        makeError: (code) => ({ code, status: 205 }),
      },
      {
        label: 'error.status 302',
        makeError: (code) => ({ code, status: 302 }),
      },
      {
        label: 'error.status 401',
        makeError: (code) => ({ code, status: 401 }),
      },
      {
        label: 'error.status string 401',
        makeError: (code) => ({ code, status: '401' }),
      },
      {
        label: 'error.status 403',
        makeError: (code) => ({ code, status: 403 }),
      },
      {
        label: 'error.status string 403',
        makeError: (code) => ({ code, status: '403' }),
      },
      {
        label: 'error.status 408',
        makeError: (code) => ({ code, status: 408 }),
      },
      {
        label: 'error.status string 408',
        makeError: (code) => ({ code, status: '408' }),
      },
      {
        label: 'error.status 429',
        makeError: (code) => ({ code, status: 429 }),
      },
      {
        label: 'error.status 500',
        makeError: (code) => ({ code, status: 500 }),
      },
      {
        label: 'error.status 502',
        makeError: (code) => ({ code, status: 502 }),
      },
      {
        label: 'error.status 503',
        makeError: (code) => ({ code, status: 503 }),
      },
      {
        label: 'error.status 504',
        makeError: (code) => ({ code, status: 504 }),
      },
      {
        label: 'error.status 599',
        makeError: (code) => ({ code, status: 599 }),
      },
      {
        label: 'error.status string 503',
        makeError: (code) => ({ code, status: '503' }),
      },
      {
        label: 'error.status invalid null',
        makeError: (code) => ({ code, status: null }),
      },
      {
        label: 'error.status invalid string',
        makeError: (code) => ({ code, status: 'unavailable' }),
      },
      {
        label: 'error.status invalid -0',
        makeError: (code) => ({ code, status: -0 }),
      },
      {
        label: 'error.status invalid NaN',
        makeError: (code) => ({ code, status: Number.NaN }),
      },
      {
        label: 'error.status invalid 99',
        makeError: (code) => ({ code, status: 99 }),
      },
      {
        label: 'error.status invalid 600',
        makeError: (code) => ({ code, status: 600 }),
      },
      {
        label: 'error.status newline string',
        makeError: (code) => ({ code, status: '\n400' }),
      },
      {
        label: 'error.status lone surrogate string',
        makeError: (code) => ({ code, status: '400\uD800' }),
      },
      {
        label: 'throwing error.status getter',
        makeError: (code) => {
          const err: Record<string, unknown> = { code };
          Object.defineProperty(err, 'status', {
            enumerable: true,
            configurable: true,
            get() {
              throw new Error('hostile error.status getter');
            },
          });
          return err;
        },
      },
      {
        label: 'write-only error.status setter',
        makeError: (code) => {
          const err: Record<string, unknown> = { code };
          Object.defineProperty(err, 'status', {
            enumerable: true,
            configurable: true,
            set() {},
          });
          return err;
        },
      },
    ];

    it('classifies all outage/invalid/throwing nested error.status values as 503 ahead of 54000 -> 429 and domain mappings', async () => {
      for (const tc of outageErrorStatuses) {
        // Omitted outer status + 54000 -> 503 (never 429)
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: { data: null, error: tc.makeError('54000') } },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write omitted status + 54000 (${tc.label})`
        );

        // Outer status 400 + 54000 -> 503 (never 429)
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: { data: null, error: tc.makeError('54000'), status: 400 },
          },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write outer 400 + 54000 (${tc.label})`
        );

        // Outer status 500 + 54000 -> 503 (never 429)
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: { data: null, error: tc.makeError('54000'), status: 500 },
          },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write outer 500 + 54000 (${tc.label})`
        );

        // Omitted outer status + 23505 -> 503 (never triggers retry)
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: { data: null, error: tc.makeError('23505') } },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write omitted status + 23505 (${tc.label})`
        );

        // Omitted outer status + 22023 -> 503 (never 400)
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: { data: null, error: tc.makeError('22023') } },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write omitted status + 22023 (${tc.label})`
        );
      }
    });

    it('fails closed 503 when outer status 500 contradicts nested error.status 400 on 54000', async () => {
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '54000', status: 400, message: 'contradictory' },
            status: 500,
          },
        },
      ]);
      await assertServiceUnavailable(
        await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
        'outer 500 + nested error.status 400 + 54000'
      );
    });

    it('preserves actionable nested 4xx error.status (400/409), Error instances, and ignores prototype-polluted status', async () => {
      // Nested 400 + 54000 -> 429
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '54000', status: 400, message: 'daily limit' },
          },
        },
      ]);
      const quotaRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(quotaRes.status, 429);
      assert.equal(quotaRes.headers.get('retry-after'), '86400');
      assert.equal(quotaRes.headers.get('ratelimit-limit'), '10');
      assert.equal(quotaRes.headers.get('ratelimit-policy'), '10;w=86400');

      // Nested 409 + 23505 -> triggers retry update and returns 200
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        {
          resolve: {
            data: null,
            error: { code: '23505', status: 409, message: 'duplicate' },
          },
        },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
        { resolve: { data: VALID_ACTIVE_ROW, error: null, status: 200 } },
      ]);
      const retryRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(retryRes.status, 200);

      // Error instance with own code 22023 -> 400 INVALID_PRODUCT_MERCHANT
      const domainError = Object.assign(
        new Error('product does not belong to merchant'),
        { code: '22023' }
      );
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: null, error: domainError, status: 400 } },
      ]);
      const errInstanceRes = await POST(
        makePostReq(VALID_REPORT_BODY),
        routeCtx()
      );
      assert.equal(errInstanceRes.status, 400);
      assert.equal(
        ((await errInstanceRes.json()) as { code: string }).code,
        'INVALID_PRODUCT_MERCHANT'
      );

      // Error instance with own 54000 + status 503 -> 503
      const outageErrorInstance = Object.assign(new Error('upstream down'), {
        code: '54000',
        status: 503,
      });
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: null, error: outageErrorInstance } },
      ]);
      await assertServiceUnavailable(
        await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
        'Error instance with nested status 503'
      );

      // Prototype-polluted status=503 must be ignored when error has no own status
      Object.defineProperty(Object.prototype, 'status', {
        value: 503,
        configurable: true,
        writable: true,
      });
      try {
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: {
              data: null,
              error: { code: '22023', message: 'invalid product' },
              status: 400,
            },
          },
        ]);
        const pollutedRes = await POST(
          makePostReq(VALID_REPORT_BODY),
          routeCtx()
        );
        assert.equal(pollutedRes.status, 400);
        assert.equal(
          ((await pollutedRes.json()) as { code: string }).code,
          'INVALID_PRODUCT_MERCHANT'
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).status;
      }
    });
  });

  describe('strict plain-record enforcement on envelopes, errors, and data rows', () => {
    it('rejects non-plain envelopes (Date, Map, Set, RegExp, custom class, delegated proto, own __proto__, write-only accessors)', async () => {
      const makeWriteOnlyEnvelope = (
        prop: 'status' | 'error' | 'data' | 'extra',
        data: unknown
      ): Record<string, unknown> => {
        const env: Record<string, unknown> = {
          data,
          error: null,
          status: 200,
        };
        Object.defineProperty(env, prop, {
          enumerable: true,
          configurable: true,
          set() {},
        });
        return env;
      };

      const nonPlainEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly make: (data: unknown) => unknown;
      }> = [
        {
          label: 'Date envelope',
          make: (data) =>
            Object.assign(new Date(), { data, error: null, status: 200 }),
        },
        {
          label: 'Map envelope',
          make: (data) =>
            Object.assign(new Map(), { data, error: null, status: 200 }),
        },
        {
          label: 'Set envelope',
          make: (data) =>
            Object.assign(new Set(), { data, error: null, status: 200 }),
        },
        {
          label: 'RegExp envelope',
          make: (data) =>
            Object.assign(/bait/, { data, error: null, status: 200 }),
        },
        {
          label: 'custom class envelope',
          make: (data) => new CustomEnvelope(data, null, 200),
        },
        {
          label: 'prototype-delegated envelope',
          make: (data) =>
            Object.assign(Object.create({ inherited: true }), {
              data,
              error: null,
              status: 200,
            }),
        },
        {
          label: 'own __proto__ envelope',
          make: (data) => {
            const env = JSON.parse(
              '{"__proto__":{},"error":null,"status":200}'
            ) as Record<string, unknown>;
            env.data = data;
            return env;
          },
        },
        {
          label: 'write-only status accessor envelope',
          make: (data) => makeWriteOnlyEnvelope('status', data),
        },
        {
          label: 'write-only error accessor envelope',
          make: (data) => makeWriteOnlyEnvelope('error', data),
        },
        {
          label: 'write-only data accessor envelope',
          make: (data) => makeWriteOnlyEnvelope('data', data),
        },
        {
          label: 'write-only extra accessor envelope',
          make: (data) => makeWriteOnlyEnvelope('extra', data),
        },
      ];

      for (const tc of nonPlainEnvelopes) {
        stubPostgrestEnvelope(tc.make(VALID_ACTIVE_ROW));
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );

        stubPostgrestEnvelope(tc.make(VALID_ACTIVE_ROW));
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST lookup (${tc.label})`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: tc.make(VALID_ACTIVE_ROW) },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST insert (${tc.label})`
        );
      }
    });

    it('rejects non-plain/non-Error error objects, own __proto__, write-only accessors, and throwing code/message getters', async () => {
      const makeWriteOnlyErr = (
        prop: 'code' | 'message'
      ): Record<string, unknown> => {
        const err: Record<string, unknown> = {
          code: '54000',
          message: 'limit',
        };
        Object.defineProperty(err, prop, {
          enumerable: true,
          configurable: true,
          set() {},
        });
        return err;
      };

      const makeThrowingErr = (
        prop: 'code' | 'message'
      ): Record<string, unknown> => {
        const err: Record<string, unknown> = { code: '22023', message: 'bad' };
        Object.defineProperty(err, prop, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`throwing ${prop}`);
          },
        });
        return err;
      };

      const errorWithOwnProto = Object.assign(new Error('bad'), {
        code: '54000',
      });
      Object.defineProperty(errorWithOwnProto, '__proto__', {
        value: {},
        enumerable: true,
        configurable: true,
      });

      const badErrors: ReadonlyArray<{ label: string; err: unknown }> = [
        {
          label: 'Date error',
          err: Object.assign(new Date(), { code: '54000', message: 'limit' }),
        },
        {
          label: 'Map error',
          err: Object.assign(new Map(), { code: '54000', message: 'limit' }),
        },
        {
          label: 'Set error',
          err: Object.assign(new Set(), { code: '54000', message: 'limit' }),
        },
        {
          label: 'RegExp error',
          err: Object.assign(/err/, { code: '54000', message: 'limit' }),
        },
        {
          label: 'custom non-Error class instance',
          err: new CustomErrorObject('54000'),
        },
        {
          label: 'prototype-delegated error',
          err: Object.assign(Object.create({ code: '22023' }), {
            code: '54000',
            message: 'delegated',
          }),
        },
        {
          label: 'plain error with own __proto__',
          err: JSON.parse(
            '{"__proto__":{},"code":"54000","message":"proto"}'
          ) as Record<string, unknown>,
        },
        {
          label: 'Error instance with own __proto__',
          err: errorWithOwnProto,
        },
        {
          label: 'write-only code setter error',
          err: makeWriteOnlyErr('code'),
        },
        {
          label: 'write-only message setter error',
          err: makeWriteOnlyErr('message'),
        },
        {
          label: 'throwing code getter error',
          err: makeThrowingErr('code'),
        },
        {
          label: 'throwing message getter error',
          err: makeThrowingErr('message'),
        },
      ];

      for (const tc of badErrors) {
        for (const outerStatus of [400, 500] as const) {
          stubPostgrestEnvelopeSequence([
            { resolve: { data: null, error: null, status: 200 } },
            { resolve: { data: null, error: tc.err, status: outerStatus } },
          ]);
          await assertServiceUnavailable(
            await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
            `POST write status ${outerStatus} (${tc.label})`
          );
        }
      }

      // Control char or lone surrogate in error.code must not trigger 54000 -> 429
      for (const dirtyCode of [
        '54000\n',
        '54000\u0000',
        '54000\uD800',
      ] as const) {
        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: {
              data: null,
              error: { code: dirtyCode, message: 'dirty code' },
              status: 500,
            },
          },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST write status 500 dirty code ${JSON.stringify(dirtyCode)}`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          {
            resolve: {
              data: null,
              error: { code: dirtyCode, message: 'dirty code' },
              status: 400,
            },
          },
        ]);
        const res400 = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
        assert.equal(res400.status, 400);
        assert.equal(
          ((await res400.json()) as { code: string }).code,
          'REPORT_REJECTED'
        );
      }
    });

    it('rejects non-plain data rows (Date, Map, Set, RegExp, custom class, delegated proto, own __proto__, write-only accessors)', async () => {
      const makeWriteOnlyRow = (field: string): Record<string, unknown> => {
        const row: Record<string, unknown> = { ...VALID_ACTIVE_ROW };
        Object.defineProperty(row, field, {
          enumerable: true,
          configurable: true,
          set() {},
        });
        return row;
      };

      const nonPlainRows: ReadonlyArray<{
        readonly label: string;
        readonly make: () => unknown;
      }> = [
        {
          label: 'Date row',
          make: () => Object.assign(new Date(), VALID_ACTIVE_ROW),
        },
        {
          label: 'Map row',
          make: () => Object.assign(new Map(), VALID_ACTIVE_ROW),
        },
        {
          label: 'Set row',
          make: () => Object.assign(new Set(), VALID_ACTIVE_ROW),
        },
        {
          label: 'RegExp row',
          make: () => Object.assign(/row/, VALID_ACTIVE_ROW),
        },
        {
          label: 'custom class row',
          make: () => new CustomReportRow(),
        },
        {
          label: 'prototype-delegated row',
          make: () => Object.create(VALID_ACTIVE_ROW),
        },
        {
          label: 'own __proto__ row',
          make: () =>
            Object.assign(
              JSON.parse('{"__proto__":{}}') as Record<string, unknown>,
              VALID_ACTIVE_ROW
            ),
        },
        {
          label: 'write-only id setter row',
          make: () => makeWriteOnlyRow('id'),
        },
        {
          label: 'write-only listed_price_vnd setter row',
          make: () => makeWriteOnlyRow('listed_price_vnd'),
        },
        {
          label: 'write-only quoted_price_vnd setter row',
          make: () => makeWriteOnlyRow('quoted_price_vnd'),
        },
        {
          label: 'write-only product_id setter row',
          make: () => makeWriteOnlyRow('product_id'),
        },
        {
          label: 'write-only extra setter row',
          make: () => makeWriteOnlyRow('extra'),
        },
      ];

      for (const tc of nonPlainRows) {
        stubPostgrestEnvelope({ data: tc.make(), error: null, status: 200 });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );

        stubPostgrestEnvelope({ data: tc.make(), error: null, status: 200 });
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST lookup (${tc.label})`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: { data: tc.make(), error: null, status: 201 } },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST insert (${tc.label})`
        );
      }
    });

    it('accepts null-prototype envelopes, rows, and errors', async () => {
      const nullProtoRow = Object.assign(
        Object.create(null) as Record<string, unknown>,
        VALID_ACTIVE_ROW
      );
      const nullProtoEnv = Object.assign(
        Object.create(null) as Record<string, unknown>,
        {
          data: nullProtoRow,
          error: null,
          status: 200,
        }
      );
      stubPostgrestEnvelope(nullProtoEnv);

      const getRes = await GET(makeGetReq(), routeCtx());
      assert.equal(getRes.status, 200);
      assertPrivateNoStore(getRes, 'GET null-proto envelope and row');
      const getJson = (await getRes.json()) as {
        ok: boolean;
        data: { report: Record<string, unknown> };
      };
      assert.equal(getJson.ok, true);
      assert.deepEqual(getJson.data.report, VALID_ACTIVE_ROW);

      const nullProtoErr = Object.assign(
        Object.create(null) as Record<string, unknown>,
        { code: '22023', message: 'invalid product' }
      );
      stubPostgrestEnvelopeSequence([
        { resolve: { data: null, error: null, status: 200 } },
        { resolve: { data: null, error: nullProtoErr, status: 400 } },
      ]);
      const errRes = await POST(makePostReq(VALID_REPORT_BODY), routeCtx());
      assert.equal(errRes.status, 400);
      assert.equal(
        ((await errRes.json()) as { code: string }).code,
        'INVALID_PRODUCT_MERCHANT'
      );
    });
  });

  describe('sanitizeReportRow strict UUID, merchant_id, price, and text validation', () => {
    it('fails closed 503 on corrupted row fields across GET, POST lookup, and POST write', async () => {
      const makeThrowingFieldRow = (field: string): Record<string, unknown> => {
        const row: Record<string, unknown> = { ...VALID_ACTIVE_ROW };
        Object.defineProperty(row, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`throwing getter on ${field}`);
          },
        });
        return row;
      };

      const badRows: ReadonlyArray<{ label: string; row: unknown }> = [
        {
          label: 'non-UUID id',
          row: { ...VALID_ACTIVE_ROW, id: 'not-a-uuid' },
        },
        {
          label: 'control char in id',
          row: { ...VALID_ACTIVE_ROW, id: `${REPORT_ID}\n` },
        },
        {
          label: 'null byte in id',
          row: { ...VALID_ACTIVE_ROW, id: `${REPORT_ID}\u0000` },
        },
        {
          label: 'lone surrogate in id',
          row: { ...VALID_ACTIVE_ROW, id: `${REPORT_ID}\uD800` },
        },
        {
          label: 'padded id',
          row: { ...VALID_ACTIVE_ROW, id: ` ${REPORT_ID} ` },
        },
        {
          label: 'non-UUID merchant_id',
          row: { ...VALID_ACTIVE_ROW, merchant_id: 'not-a-uuid' },
        },
        {
          label: 'cross-merchant mismatch merchant_id',
          row: { ...VALID_ACTIVE_ROW, merchant_id: OTHER_MERCHANT_ID },
        },
        {
          label: 'control char in merchant_id',
          row: { ...VALID_ACTIVE_ROW, merchant_id: `${MERCHANT_ID}\n` },
        },
        {
          label: 'lone surrogate in merchant_id',
          row: { ...VALID_ACTIVE_ROW, merchant_id: `${MERCHANT_ID}\uD800` },
        },
        {
          label: 'non-UUID product_id',
          row: { ...VALID_ACTIVE_ROW, product_id: 'not-a-uuid' },
        },
        {
          label: 'numeric product_id',
          row: { ...VALID_ACTIVE_ROW, product_id: 12345 },
        },
        {
          label: 'explicit undefined product_id',
          row: { ...VALID_ACTIVE_ROW, product_id: undefined },
        },
        {
          label: 'unexpected non-null product_id when null queried',
          row: { ...VALID_ACTIVE_ROW, product_id: PRODUCT_ID },
        },
        {
          label: 'negative listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: -100 },
        },
        {
          label: '-0 listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: -0 },
        },
        {
          label: 'float listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: 5000.5 },
        },
        {
          label: 'NaN listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: Number.NaN },
        },
        {
          label: 'Infinity listed_price_vnd',
          row: {
            ...VALID_ACTIVE_ROW,
            listed_price_vnd: Number.POSITIVE_INFINITY,
          },
        },
        {
          label: 'over-cap listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: 10_000_000_001 },
        },
        {
          label: 'string listed_price_vnd',
          row: { ...VALID_ACTIVE_ROW, listed_price_vnd: '5000000' },
        },
        {
          label: 'negative quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: -1 },
        },
        {
          label: '-0 quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: -0 },
        },
        {
          label: 'float quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: 99.9 },
        },
        {
          label: 'NaN quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: Number.NaN },
        },
        {
          label: 'over-cap quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: 10_000_000_001 },
        },
        {
          label: 'string quoted_price_vnd',
          row: { ...VALID_ACTIVE_ROW, quoted_price_vnd: '6000000' },
        },
        {
          label: 'empty updated_at',
          row: { ...VALID_ACTIVE_ROW, updated_at: '' },
        },
        {
          label: 'whitespace updated_at',
          row: { ...VALID_ACTIVE_ROW, updated_at: '   ' },
        },
        {
          label: 'invalid date updated_at',
          row: { ...VALID_ACTIVE_ROW, updated_at: 'not-a-timestamp' },
        },
        {
          label: 'control char in updated_at',
          row: {
            ...VALID_ACTIVE_ROW,
            updated_at: '2026-12-27T00:00:00.000Z\n',
          },
        },
        {
          label: 'null byte in updated_at',
          row: {
            ...VALID_ACTIVE_ROW,
            updated_at: '2026-12-27T00:00:00.000Z\u0000',
          },
        },
        {
          label: 'lone surrogate in updated_at',
          row: {
            ...VALID_ACTIVE_ROW,
            updated_at: '2026-12-27T00:00:00.000Z\uD800',
          },
        },
        {
          label: 'overlong updated_at',
          row: {
            ...VALID_ACTIVE_ROW,
            updated_at: '2026-12-27T00:00:00.000Z'.padEnd(65, ' '),
          },
        },
        {
          label: 'throwing getter on id',
          row: makeThrowingFieldRow('id'),
        },
        {
          label: 'throwing getter on merchant_id',
          row: makeThrowingFieldRow('merchant_id'),
        },
        {
          label: 'throwing getter on product_id',
          row: makeThrowingFieldRow('product_id'),
        },
        {
          label: 'throwing getter on reason',
          row: makeThrowingFieldRow('reason'),
        },
        {
          label: 'throwing getter on status',
          row: makeThrowingFieldRow('status'),
        },
        {
          label: 'throwing getter on listed_price_vnd',
          row: makeThrowingFieldRow('listed_price_vnd'),
        },
        {
          label: 'throwing getter on quoted_price_vnd',
          row: makeThrowingFieldRow('quoted_price_vnd'),
        },
        {
          label: 'throwing getter on updated_at',
          row: makeThrowingFieldRow('updated_at'),
        },
      ];

      for (const tc of badRows) {
        stubPostgrestEnvelope({ data: tc.row, error: null, status: 200 });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET corrupted row (${tc.label})`
        );

        stubPostgrestEnvelope({ data: tc.row, error: null, status: 200 });
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST lookup corrupted row (${tc.label})`
        );

        stubPostgrestEnvelopeSequence([
          { resolve: { data: null, error: null, status: 200 } },
          { resolve: { data: tc.row, error: null, status: 201 } },
        ]);
        await assertServiceUnavailable(
          await POST(makePostReq(VALID_REPORT_BODY), routeCtx()),
          `POST insert corrupted row (${tc.label})`
        );
      }
    });

    it('rejects product_id mismatch when a specific productId is requested and accepts matching rows with extra fields stripped', async () => {
      // Requesting PRODUCT_ID but DB returns OTHER_PRODUCT_ID -> 503
      stubPostgrestEnvelope({
        data: { ...VALID_PRODUCT_ROW, product_id: OTHER_PRODUCT_ID },
        error: null,
        status: 200,
      });
      await assertServiceUnavailable(
        await GET(makeGetReq({ productId: PRODUCT_ID }), routeCtx()),
        'GET mismatched product_id'
      );

      // Requesting PRODUCT_ID but DB returns null product_id -> 503
      stubPostgrestEnvelope({
        data: VALID_ACTIVE_ROW,
        error: null,
        status: 200,
      });
      await assertServiceUnavailable(
        await GET(makeGetReq({ productId: PRODUCT_ID }), routeCtx()),
        'GET null product_id when productId queried'
      );

      // Matching uppercase/lowercase UUIDs, zero price, and extra field stripping -> 200
      stubPostgrestEnvelope({
        data: {
          ...VALID_PRODUCT_ROW,
          merchant_id: MERCHANT_ID.toUpperCase(),
          product_id: PRODUCT_ID.toUpperCase(),
          listed_price_vnd: 0,
          quoted_price_vnd: 6_500_000,
          unexpected_extra_field: 'must-not-leak',
        },
        error: null,
        status: 200,
      });
      const okRes = await GET(
        makeGetReq({ productId: PRODUCT_ID }),
        routeCtx()
      );
      assert.equal(okRes.status, 200);
      assertPrivateNoStore(okRes, 'GET valid product row');
      const json = (await okRes.json()) as {
        ok: boolean;
        data: { report: Record<string, unknown> };
      };
      assert.equal(json.ok, true);
      assert.deepEqual(json.data.report, {
        ...VALID_PRODUCT_ROW,
        merchant_id: MERCHANT_ID.toUpperCase(),
        product_id: PRODUCT_ID.toUpperCase(),
        listed_price_vnd: 0,
        quoted_price_vnd: 6_500_000,
      });
    });
  });
});
