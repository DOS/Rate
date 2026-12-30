import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET, POST } from '../products/[slug]/social-link/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const ALLOWED_ORIGIN = 'https://rate.vn';
const PRODUCT_ID = '11111111-1111-4111-8111-111111115399';
const SUBMISSION_ID = '22222222-2222-4222-8222-222222225399';
const OTHER_SUBMISSION_ID = '33333333-3333-4333-8333-333333335399';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5399';
const BEARER_TOKEN = 'valid-wave150-token';
const VALID_SOCIAL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const VALID_CANONICAL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'wave150@rate.vn',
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

class CustomSubmissionRow {
  id = SUBMISSION_ID;
  source_platform = 'youtube';
  canonical_url = VALID_CANONICAL_URL;
  status = 'pending';
  created_at = '2026-12-26T08:00:00.000Z';
}

class CustomRetractRow {
  id = SUBMISSION_ID;
  status = 'removed';
}

class CustomArray<T> extends Array<T> {}

function routeCtx(slug = PRODUCT_ID) {
  return { params: Promise.resolve({ slug }) };
}

function makeGetReq(): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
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
    `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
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

function stubPostgrestEnvelope(envelope: unknown): void {
  PostgrestBuilderProto.then = function (onfulfilled) {
    return Promise.resolve().then(() => {
      if (onfulfilled) {
        onfulfilled(envelope);
      }
    });
  };
}

describe('social-link Wave 150 hardening (DOS/Rate#5399)', () => {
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
    stubAuthAndPostgrestFetch(
      () => new Response(JSON.stringify([]), { status: 200 })
    );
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

  describe('HTTP 205 Reset Content and strict status parsing', () => {
    it('fails closed 503 on HTTP 205 Reset Content via fetch across GET, retract, and submit', async () => {
      stubAuthAndPostgrestFetch(() => new Response(null, { status: 205 }));

      await assertServiceUnavailable(
        await GET(makeGetReq(), routeCtx()),
        'GET fetch 205'
      );
      await assertServiceUnavailable(
        await POST(
          makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
          routeCtx()
        ),
        'POST retract fetch 205'
      );
      await assertServiceUnavailable(
        await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
        'POST submit fetch 205'
      );
    });

    it('fails closed 503 on synthetic 205, 204, 1xx, 3xx, and control/surrogate status strings', async () => {
      const badStatuses: ReadonlyArray<{ label: string; status: unknown }> = [
        { label: 'numeric 205', status: 205 },
        { label: 'string 205', status: '205' },
        { label: 'numeric 204', status: 204 },
        { label: 'string 204', status: '204' },
        { label: 'numeric 102', status: 102 },
        { label: 'numeric 304', status: 304 },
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
          data: [VALID_SUBMISSION_ROW],
          error: null,
          status: tc.status,
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: VALID_RETRACT_ROW,
          error: null,
          status: tc.status,
        });
        await assertServiceUnavailable(
          await POST(
            makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
            routeCtx()
          ),
          `POST retract (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: VALID_SUBMISSION_ROW,
          error: null,
          status: tc.status,
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit (${tc.label})`
        );
      }
    });

    it('rejects HTTP 205 even when error carries code 54000 or 23505', async () => {
      for (const code of ['54000', '23505', '42501'] as const) {
        stubPostgrestEnvelope({
          data: null,
          error: { code, message: 'poisoned 205' },
          status: 205,
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit 205 with ${code}`
        );
      }
    });
  });

  describe('plain-record envelope, data, and dense array enforcement', () => {
    it('rejects non-plain envelopes (Date, Map, Set, RegExp, custom class, delegated proto, own __proto__, write-only setter)', async () => {
      const makeWriteOnlyStatusEnvelope = (): Record<string, unknown> => {
        const env: Record<string, unknown> = {
          data: [VALID_SUBMISSION_ROW],
          error: null,
        };
        Object.defineProperty(env, 'status', {
          enumerable: true,
          configurable: true,
          set() {},
        });
        return env;
      };

      const nonPlainEnvelopes: ReadonlyArray<{
        label: string;
        make: (data: unknown) => unknown;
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
            Object.assign(/abc/, { data, error: null, status: 200 }),
        },
        {
          label: 'custom class envelope',
          make: (data) => new CustomEnvelope(data, null, 200),
        },
        {
          label: 'custom prototype envelope',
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
          label: 'write-only status setter envelope',
          make: () => makeWriteOnlyStatusEnvelope(),
        },
      ];

      for (const tc of nonPlainEnvelopes) {
        stubPostgrestEnvelope(tc.make([VALID_SUBMISSION_ROW]));
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );

        stubPostgrestEnvelope(tc.make(VALID_RETRACT_ROW));
        await assertServiceUnavailable(
          await POST(
            makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
            routeCtx()
          ),
          `POST retract (${tc.label})`
        );

        stubPostgrestEnvelope(tc.make(VALID_SUBMISSION_ROW));
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit (${tc.label})`
        );
      }
    });

    it('rejects non-plain data objects and array elements (Date, Map, Set, RegExp, custom prototype, own __proto__)', async () => {
      const nonPlainSubmissionObjects: ReadonlyArray<{
        label: string;
        make: () => unknown;
      }> = [
        {
          label: 'Date row',
          make: () => Object.assign(new Date(), VALID_SUBMISSION_ROW),
        },
        {
          label: 'Map row',
          make: () => Object.assign(new Map(), VALID_SUBMISSION_ROW),
        },
        {
          label: 'Set row',
          make: () => Object.assign(new Set(), VALID_SUBMISSION_ROW),
        },
        {
          label: 'RegExp row',
          make: () => Object.assign(/social/, VALID_SUBMISSION_ROW),
        },
        {
          label: 'custom class row',
          make: () => new CustomSubmissionRow(),
        },
        {
          label: 'prototype-delegated row',
          make: () => Object.create(VALID_SUBMISSION_ROW),
        },
        {
          label: 'own __proto__ row',
          make: () =>
            Object.assign(
              JSON.parse('{"__proto__":{}}') as Record<string, unknown>,
              VALID_SUBMISSION_ROW
            ),
        },
      ];

      for (const tc of nonPlainSubmissionObjects) {
        stubPostgrestEnvelope({
          data: [tc.make()],
          error: null,
          status: 200,
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET array element (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: tc.make(),
          error: null,
          status: 201,
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit data (${tc.label})`
        );
      }

      const nonPlainRetractObjects: ReadonlyArray<{
        label: string;
        make: () => unknown;
      }> = [
        {
          label: 'Date retract row',
          make: () => Object.assign(new Date(), VALID_RETRACT_ROW),
        },
        {
          label: 'Map retract row',
          make: () => Object.assign(new Map(), VALID_RETRACT_ROW),
        },
        {
          label: 'Set retract row',
          make: () => Object.assign(new Set(), VALID_RETRACT_ROW),
        },
        {
          label: 'RegExp retract row',
          make: () => Object.assign(/retract/, VALID_RETRACT_ROW),
        },
        {
          label: 'custom class retract row',
          make: () => new CustomRetractRow(),
        },
        {
          label: 'prototype-delegated retract row',
          make: () => Object.create(VALID_RETRACT_ROW),
        },
        {
          label: 'own __proto__ retract row',
          make: () =>
            Object.assign(
              JSON.parse('{"__proto__":{}}') as Record<string, unknown>,
              VALID_RETRACT_ROW
            ),
        },
      ];

      for (const tc of nonPlainRetractObjects) {
        stubPostgrestEnvelope({
          data: tc.make(),
          error: null,
          status: 200,
        });
        await assertServiceUnavailable(
          await POST(
            makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
            routeCtx()
          ),
          `POST retract data (${tc.label})`
        );
      }
    });

    it('rejects sparse, non-enumerable, subclassed, throwing-index, and own-__proto__ GET arrays', async () => {
      const makeNonEnumerableArray = (): unknown[] => {
        const arr: unknown[] = [];
        Object.defineProperty(arr, 0, {
          value: VALID_SUBMISSION_ROW,
          enumerable: false,
          configurable: true,
        });
        arr.length = 1;
        return arr;
      };

      const makeThrowingElementArray = (): unknown[] => {
        const arr: unknown[] = [VALID_SUBMISSION_ROW];
        Object.defineProperty(arr, 0, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('throwing element getter');
          },
        });
        return arr;
      };

      const makeWriteOnlyElementArray = (): unknown[] => {
        const arr: unknown[] = [VALID_SUBMISSION_ROW];
        Object.defineProperty(arr, 0, {
          enumerable: true,
          configurable: true,
          set() {},
        });
        return arr;
      };

      const makeProtoKeyArray = (): unknown[] => {
        const arr: unknown[] = [VALID_SUBMISSION_ROW];
        Object.defineProperty(arr, '__proto__', {
          value: {},
          enumerable: true,
          configurable: true,
        });
        return arr;
      };

      const sparseHole = new Array<unknown>(1);
      const sparseMixed: unknown[] = [];
      sparseMixed[1] = VALID_SUBMISSION_ROW;
      const customSubArray = new CustomArray<unknown>(VALID_SUBMISSION_ROW);

      const badArrays: ReadonlyArray<{ label: string; value: unknown }> = [
        { label: 'sparse length-1 array', value: sparseHole },
        { label: 'sparse hole at index 0', value: sparseMixed },
        { label: 'non-enumerable index 0', value: makeNonEnumerableArray() },
        { label: 'throwing element getter', value: makeThrowingElementArray() },
        {
          label: 'write-only element setter',
          value: makeWriteOnlyElementArray(),
        },
        { label: 'array with own __proto__', value: makeProtoKeyArray() },
        { label: 'CustomArray subclass', value: customSubArray },
      ];

      for (const tc of badArrays) {
        stubPostgrestEnvelope({
          data: tc.value,
          error: null,
          status: 200,
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );
      }
    });

    it('accepts null-prototype envelopes and null-prototype valid row objects', async () => {
      const nullProtoRow = Object.assign(
        Object.create(null) as Record<string, unknown>,
        VALID_SUBMISSION_ROW
      );
      const nullProtoEnv = Object.assign(
        Object.create(null) as Record<string, unknown>,
        {
          data: [nullProtoRow],
          error: null,
          status: 200,
        }
      );
      stubPostgrestEnvelope(nullProtoEnv);

      const res = await GET(makeGetReq(), routeCtx());
      assert.equal(res.status, 200);
      assertPrivateNoStore(res, 'GET null-proto envelope');
      const json = (await res.json()) as {
        ok: boolean;
        data: { submissions: Array<{ id: string }> };
      };
      assert.equal(json.ok, true);
      assert.equal(json.data.submissions.length, 1);
      assert.equal(json.data.submissions[0]?.id, SUBMISSION_ID);
    });
  });

  describe('nested error.status outage classification when top-level status is omitted', () => {
    const outageErrorStatuses: ReadonlyArray<{
      label: string;
      makeError: (code: string) => unknown;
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

    it('treats all outage/invalid/throwing error.status values as 503 across GET, retract, and submit (and never maps 54000 to 429)', async () => {
      for (const tc of outageErrorStatuses) {
        stubPostgrestEnvelope({
          data: null,
          error: tc.makeError('54000'),
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit 54000 (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: null,
          error: tc.makeError('23505'),
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit 23505 (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: null,
          error: tc.makeError('22P02'),
        });
        await assertServiceUnavailable(
          await POST(
            makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
            routeCtx()
          ),
          `POST retract (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: null,
          error: tc.makeError('22P02'),
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET (${tc.label})`
        );
      }
    });

    it('preserves actionable 4xx error.status when top-level status is omitted and ignores prototype-polluted status', async () => {
      stubPostgrestEnvelope({
        data: null,
        error: { code: '23505', status: 409, message: 'duplicate' },
      });
      const dupRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(dupRes.status, 409);
      assert.equal(
        ((await dupRes.json()) as { code: string }).code,
        'DUPLICATE_LINK'
      );

      stubPostgrestEnvelope({
        data: null,
        error: { code: '54000', status: 400, message: 'daily limit' },
      });
      const quotaRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(quotaRes.status, 429);
      assert.equal(quotaRes.headers.get('retry-after'), '86400');
      assert.equal(quotaRes.headers.get('ratelimit-limit'), '10');
      assert.equal(quotaRes.headers.get('ratelimit-policy'), '10;w=86400');

      stubPostgrestEnvelope({
        data: null,
        error: { code: '22P02', status: 400, message: 'invalid syntax' },
      });
      const retract409Res = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(retract409Res.status, 409);
      assert.equal(
        ((await retract409Res.json()) as { code: string }).code,
        'RETRACT_FAILED'
      );

      Object.defineProperty(Object.prototype, 'status', {
        value: 503,
        configurable: true,
        writable: true,
      });
      try {
        stubPostgrestEnvelope({
          data: null,
          error: { code: '23505', message: 'duplicate without own status' },
        });
        const pollutedRes = await POST(
          makePostReq({ url: VALID_SOCIAL_URL }),
          routeCtx()
        );
        assert.equal(pollutedRes.status, 409);
        assert.equal(
          ((await pollutedRes.json()) as { code: string }).code,
          'DUPLICATE_LINK'
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).status;
      }
    });

    it('fails closed 503 when top-level status is 500 with 54000 but error.status indicates 503 or throws', async () => {
      stubPostgrestEnvelope({
        data: null,
        error: { code: '54000', status: 503, message: 'gateway outage' },
        status: 500,
      });
      await assertServiceUnavailable(
        await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
        'top-level 500 + error.status 503 + 54000'
      );

      const throwingErr: Record<string, unknown> = { code: '54000' };
      Object.defineProperty(throwingErr, 'status', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('boom');
        },
      });
      stubPostgrestEnvelope({
        data: null,
        error: throwingErr,
        status: 500,
      });
      await assertServiceUnavailable(
        await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
        'top-level 500 + throwing error.status + 54000'
      );
    });

    it('rejects built-in error instances (Date/Map/Set/RegExp) as 503 and ignores control-char error.code', async () => {
      for (const builtInErr of [
        Object.assign(new Date(), { code: '23505' }),
        Object.assign(new Map(), { code: '23505' }),
        Object.assign(new Set(), { code: '23505' }),
        Object.assign(/err/, { code: '23505' }),
      ]) {
        stubPostgrestEnvelope({
          data: null,
          error: builtInErr,
          status: 400,
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          'built-in error instance'
        );
      }

      stubPostgrestEnvelope({
        data: null,
        error: { code: '54000\n', message: 'control char code' },
        status: 400,
      });
      const ctrlRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(ctrlRes.status, 400);
      assert.equal(
        ((await ctrlRes.json()) as { code: string }).code,
        'SUBMIT_FAILED'
      );
    });
  });

  describe('returned row shape validation', () => {
    it('fails closed 503 on malformed GET and POST submit rows', async () => {
      const makeThrowingFieldRow = (field: string): Record<string, unknown> => {
        const row: Record<string, unknown> = { ...VALID_SUBMISSION_ROW };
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
          label: 'missing id',
          row: {
            source_platform: 'youtube',
            canonical_url: VALID_CANONICAL_URL,
            status: 'pending',
          },
        },
        {
          label: 'non-UUID id',
          row: { ...VALID_SUBMISSION_ROW, id: 'not-a-uuid' },
        },
        {
          label: 'numeric id',
          row: { ...VALID_SUBMISSION_ROW, id: 12345 },
        },
        {
          label: 'missing status',
          row: {
            id: SUBMISSION_ID,
            source_platform: 'youtube',
            canonical_url: VALID_CANONICAL_URL,
          },
        },
        {
          label: 'empty status',
          row: { ...VALID_SUBMISSION_ROW, status: '   ' },
        },
        {
          label: 'HTML status',
          row: { ...VALID_SUBMISSION_ROW, status: '<script>x</script>' },
        },
        {
          label: 'missing source_platform',
          row: {
            id: SUBMISSION_ID,
            canonical_url: VALID_CANONICAL_URL,
            status: 'pending',
          },
        },
        {
          label: 'unknown source_platform',
          row: { ...VALID_SUBMISSION_ROW, source_platform: 'unknown_net' },
        },
        {
          label: 'missing canonical_url',
          row: {
            id: SUBMISSION_ID,
            source_platform: 'youtube',
            status: 'pending',
          },
        },
        {
          label: 'http canonical_url',
          row: {
            ...VALID_SUBMISSION_ROW,
            canonical_url: 'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        },
        {
          label: 'javascript canonical_url',
          row: {
            ...VALID_SUBMISSION_ROW,
            canonical_url: 'javascript:alert(1)',
          },
        },
        {
          label: 'localhost canonical_url',
          row: {
            ...VALID_SUBMISSION_ROW,
            canonical_url: 'https://localhost/watch?v=1',
          },
        },
        {
          label: 'credentials in canonical_url',
          row: {
            ...VALID_SUBMISSION_ROW,
            canonical_url: 'https://user:pass@www.youtube.com/watch?v=1',
          },
        },
        {
          label: 'control char in canonical_url',
          row: {
            ...VALID_SUBMISSION_ROW,
            canonical_url: `${VALID_CANONICAL_URL}\u0000`,
          },
        },
        {
          label: 'invalid created_at date',
          row: { ...VALID_SUBMISSION_ROW, created_at: 'not-a-timestamp' },
        },
        {
          label: 'numeric created_at',
          row: { ...VALID_SUBMISSION_ROW, created_at: 1735200000000 },
        },
        {
          label: 'throwing getter on id',
          row: makeThrowingFieldRow('id'),
        },
        {
          label: 'throwing getter on status',
          row: makeThrowingFieldRow('status'),
        },
        {
          label: 'throwing getter on source_platform',
          row: makeThrowingFieldRow('source_platform'),
        },
        {
          label: 'throwing getter on canonical_url',
          row: makeThrowingFieldRow('canonical_url'),
        },
        {
          label: 'throwing getter on created_at',
          row: makeThrowingFieldRow('created_at'),
        },
      ];

      for (const tc of badRows) {
        stubPostgrestEnvelope({
          data: [tc.row],
          error: null,
          status: 200,
        });
        await assertServiceUnavailable(
          await GET(makeGetReq(), routeCtx()),
          `GET malformed row (${tc.label})`
        );

        stubPostgrestEnvelope({
          data: tc.row,
          error: null,
          status: 201,
        });
        await assertServiceUnavailable(
          await POST(makePostReq({ url: VALID_SOCIAL_URL }), routeCtx()),
          `POST submit malformed row (${tc.label})`
        );
      }
    });

    it('fails closed 503 on malformed POST retract rows while preserving null -> 404', async () => {
      const makeThrowingRetract = (field: string): Record<string, unknown> => {
        const row: Record<string, unknown> = { ...VALID_RETRACT_ROW };
        Object.defineProperty(row, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`throwing getter on ${field}`);
          },
        });
        return row;
      };

      const badRetractRows: ReadonlyArray<{ label: string; row: unknown }> = [
        { label: 'missing id', row: { status: 'removed' } },
        { label: 'non-UUID id', row: { id: 'bad-id', status: 'removed' } },
        {
          label: 'mismatched submission id',
          row: { id: OTHER_SUBMISSION_ID, status: 'removed' },
        },
        { label: 'missing status', row: { id: SUBMISSION_ID } },
        {
          label: 'non-removed status',
          row: { id: SUBMISSION_ID, status: 'pending' },
        },
        { label: 'numeric status', row: { id: SUBMISSION_ID, status: 200 } },
        {
          label: 'throwing getter on id',
          row: makeThrowingRetract('id'),
        },
        {
          label: 'throwing getter on status',
          row: makeThrowingRetract('status'),
        },
      ];

      for (const tc of badRetractRows) {
        stubPostgrestEnvelope({
          data: tc.row,
          error: null,
          status: 200,
        });
        await assertServiceUnavailable(
          await POST(
            makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
            routeCtx()
          ),
          `POST retract malformed row (${tc.label})`
        );
      }

      stubPostgrestEnvelope({
        data: null,
        error: null,
        status: 200,
      });
      const notFoundRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(
        ((await notFoundRes.json()) as { code: string }).code,
        'NOT_FOUND'
      );
    });

    it('returns sanitized validated rows on valid GET, POST submit, and POST retract', async () => {
      stubPostgrestEnvelope({
        data: [
          {
            ...VALID_SUBMISSION_ROW,
            unexpected_extra_field: 'must-not-leak',
          },
        ],
        error: null,
        status: 200,
      });
      const getRes = await GET(makeGetReq(), routeCtx());
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as {
        ok: boolean;
        data: { submissions: Array<Record<string, unknown>> };
      };
      assert.equal(getJson.ok, true);
      assert.deepEqual(getJson.data.submissions, [VALID_SUBMISSION_ROW]);

      stubPostgrestEnvelope({
        data: {
          ...VALID_SUBMISSION_ROW,
          unexpected_extra_field: 'must-not-leak',
        },
        error: null,
        status: 201,
      });
      const postRes = await POST(
        makePostReq({ url: VALID_SOCIAL_URL }),
        routeCtx()
      );
      assert.equal(postRes.status, 201);
      const postJson = (await postRes.json()) as {
        ok: boolean;
        data: { submission: Record<string, unknown> };
      };
      assert.equal(postJson.ok, true);
      assert.deepEqual(postJson.data.submission, VALID_SUBMISSION_ROW);

      stubPostgrestEnvelope({
        data: {
          id: SUBMISSION_ID.toUpperCase(),
          status: 'removed',
          unexpected_extra_field: 'must-not-leak',
        },
        error: null,
        status: 200,
      });
      const retractRes = await POST(
        makePostReq({ action: 'retract', submission_id: SUBMISSION_ID }),
        routeCtx()
      );
      assert.equal(retractRes.status, 200);
      const retractJson = (await retractRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(retractJson.ok, true);
      assert.deepEqual(retractJson.data, {
        id: SUBMISSION_ID.toUpperCase(),
        status: 'removed',
      });
    });
  });

  describe('write-side URL guard parity', () => {
    it('rejects malformed-dot hosts with 400 INVALID_URL before sending an insert query', async () => {
      let postgrestCalls = 0;
      stubAuthAndPostgrestFetch(() => {
        postgrestCalls += 1;
        return new Response(JSON.stringify(VALID_SUBMISSION_ROW), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      for (const badUrl of [
        'https://voz.vn../t/1',
        'https://.voz.vn/t/1',
      ] as const) {
        const res = await POST(makePostReq({ url: badUrl }), routeCtx());
        assert.equal(res.status, 400, `${badUrl}: expected 400 INVALID_URL`);
        assertPrivateNoStore(res, `POST malformed host ${badUrl}`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'INVALID_URL');
      }
      assert.equal(
        postgrestCalls,
        0,
        'malformed-dot host must be rejected before hitting PostgREST'
      );
    });
  });

  describe('deterministic GET ordering tie-breaker', () => {
    it('requests created_at.desc followed by id.desc tie-breaker on GET', async () => {
      const seenUrls: string[] = [];
      stubAuthAndPostgrestFetch((url) => {
        seenUrls.push(url);
        return new Response(JSON.stringify([VALID_SUBMISSION_ROW]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const res = await GET(makeGetReq(), routeCtx());
      assert.equal(res.status, 200);
      assertPrivateNoStore(res, 'GET deterministic order');
      assert.equal(seenUrls.length, 1);

      const parsedUrl = new URL(seenUrls[0]!);
      assert.equal(
        parsedUrl.searchParams.get('order'),
        'created_at.desc,id.desc'
      );
      assert.equal(parsedUrl.searchParams.get('limit'), '10');
    });
  });
});
