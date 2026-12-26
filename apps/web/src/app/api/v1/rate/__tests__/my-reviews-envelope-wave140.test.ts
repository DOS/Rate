/**
 * Wave 140 regression tests (DOS/Rate#5271):
 * Verifies that POST /api/v1/rate/reviews/my-ids and
 * POST /api/v1/rate/reviews/my-values:
 * - fail closed (502 READ_FAILED) on HTTP 205 instead of returning 200 OK
 * - evaluate readErrorTransientStatus() even when outer envelope status is
 *   present, parse numeric-string error.status values ('0', '429', '503',
 *   '504'), reject malformed/throwing error.status getters without uncaught
 *   throws or silent 200 fallbacks, and ignore Object.prototype pollution
 * - evaluate isMissingRpcError() only on genuine 4xx PostgREST responses
 *   (never on 5xx, 205, 204, 200, 3xx, 1xx, or non-4xx error.status)
 * - wrap auth.response with ensurePrivateNoStore() so every rejected auth
 *   response carries Cache-Control: private, no-store
 * - preserve Wave 127 invariants: exact Next.js exports ['OPTIONS', 'POST'],
 *   error-less 502 -> 502 READ_FAILED, TRANSIENT_RPC_STATUSES (0, 429, 503,
 *   504) -> 503, 42501/22023 on 4xx -> 403/400, 500 + 42501 -> 502.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SupabaseClient } from '@supabase/supabase-js';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOOD_TOKEN = 'wave140-my-reviews-token';
const BAD_TOKEN = 'wave140-invalid-token';
const USER_ID = '11111111-1111-4111-8111-111111115271';
const REVIEW_1_ID = 'aaaaaaaa-1111-4111-8111-111111115271';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'reviewer140@rate.test',
  email_confirmed_at: '2025-01-01T00:00:00Z',
  created_at: '2025-01-01T00:00:00Z',
  is_anonymous: false,
};

type FetchRpcResponder = (rpcName: string) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;

let fetchRpcResponder: FetchRpcResponder = () =>
  new Response(JSON.stringify([]), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

let directRpcOverride:
  ((rpcName: string) => unknown | Promise<unknown>) | null = null;

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(urlStr);
    if (url.origin !== 'https://stub.supabase.test') {
      return originalFetch(input, init);
    }
    if (url.pathname.endsWith('/auth/v1/user')) {
      const headers = new Headers(init?.headers);
      if (headers.get('authorization') === `Bearer ${GOOD_TOKEN}`) {
        return new Response(JSON.stringify(ELIGIBLE_USER), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'invalid jwt' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname.includes('/rest/v1/rpc/')) {
      const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
      return fetchRpcResponder(rpcName);
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

function installSchemaStub(): void {
  SupabaseClient.prototype.schema = function patchedSchema(
    this: SupabaseClient,
    schemaName: string
  ) {
    if (directRpcOverride) {
      const override = directRpcOverride;
      return {
        rpc(rpcName: string) {
          return Promise.resolve().then(() => override(rpcName));
        },
      } as unknown as ReturnType<typeof originalSchema>;
    }
    return originalSchema.call(this, schemaName);
  } as typeof originalSchema;
}

function makePostRequest(
  path: string,
  options?: {
    ids?: string[];
    token?: string | null;
    headers?: Record<string, string>;
  }
): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...options?.headers,
  };
  const token = options && 'token' in options ? options.token : GOOD_TOKEN;
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return new Request(`https://rate.test${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ids: options?.ids ?? [REVIEW_1_ID] }),
  });
}

function assertPrivateNoStore(res: Response, label: string): void {
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected CORS header`
  );
}

function makeThrowingErrorStatus(
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const err: Record<string, unknown> = { ...(extra ?? {}) };
  Object.defineProperty(err, 'status', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('error.status getter exploded');
    },
  });
  return err;
}

function makeRevokedErrorProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ code: 'PGRST202' }, {});
  revoke();
  return proxy;
}

async function withPollutedObjectPrototype<T>(
  props: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(props);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('Wave 140: my-ids and my-values fail-closed hardening (DOS/Rate#5271)', async () => {
  const [myIdsRoute, myValuesRoute] = await Promise.all([
    import('../reviews/my-ids/route'),
    import('../reviews/my-values/route'),
  ]);

  const ROUTES = [
    {
      name: 'my-ids',
      path: '/api/v1/rate/reviews/my-ids',
      sourcePath: join(HERE, '..', 'reviews', 'my-ids', 'route.ts'),
      unavailableCode: 'REVIEW_OWNERSHIP_UNAVAILABLE',
      post: myIdsRoute.POST,
      mod: myIdsRoute as Record<string, unknown>,
      validRow: { review_id: REVIEW_1_ID },
    },
    {
      name: 'my-values',
      path: '/api/v1/rate/reviews/my-values',
      sourcePath: join(HERE, '..', 'reviews', 'my-values', 'route.ts'),
      unavailableCode: 'REVIEW_VALUES_UNAVAILABLE',
      post: myValuesRoute.POST,
      mod: myValuesRoute as Record<string, unknown>,
      validRow: {
        review_id: REVIEW_1_ID,
        value_score: 82,
        value_breakdown: { tier: 'complete', gaps: ['photo'] },
      },
    },
  ] as const;

  beforeEach(() => {
    directRpcOverride = null;
    fetchRpcResponder = () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    installFetchStub();
    installSchemaStub();
  });

  afterEach(() => {
    directRpcOverride = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
  });

  it('preserves exact Next.js route exports [OPTIONS, POST] only', () => {
    for (const route of ROUTES) {
      const exportedKeys = Object.keys(route.mod).filter(
        (key) => key !== 'default'
      );
      assert.deepEqual(exportedKeys.sort(), ['OPTIONS', 'POST']);
    }
  });

  describe('HTTP 205 Reset Content fails closed', () => {
    for (const route of ROUTES) {
      it(`${route.name}: returns 502 READ_FAILED on real fetch HTTP 205 and direct 205 envelopes`, async () => {
        fetchRpcResponder = () => new Response(null, { status: 205 });
        const fetchRes = await route.post(makePostRequest(route.path));
        assert.equal(fetchRes.status, 502);
        assertPrivateNoStore(fetchRes, `${route.name} fetch 205`);
        const fetchBody = (await fetchRes.json()) as {
          ok: boolean;
          code: string;
        };
        assert.equal(fetchBody.ok, false);
        assert.equal(fetchBody.code, 'READ_FAILED');

        const directCases: Array<{ label: string; value: unknown }> = [
          {
            label: 'error-less 205 with empty array',
            value: { data: [], error: null, status: 205 },
          },
          {
            label: 'error-less 205 with null data',
            value: { data: null, error: null, status: 205 },
          },
          {
            label: 'error-less 205 with populated row',
            value: { data: [route.validRow], error: null, status: 205 },
          },
          {
            label: '205 with PGRST202 error',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'missing function' },
              status: 205,
            },
          },
        ];

        for (const testCase of directCases) {
          directRpcOverride = () => testCase.value;
          const res = await route.post(makePostRequest(route.path));
          assert.equal(
            res.status,
            502,
            `${route.name} (${testCase.label}): expected 502, got ${res.status}`
          );
          assertPrivateNoStore(res, `${route.name} (${testCase.label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'READ_FAILED');
        }
      });
    }

    it('my-ids: fails closed with 502 READ_FAILED on 205 + 42501 instead of mapping 403', async () => {
      directRpcOverride = () => ({
        data: null,
        error: { code: '42501', message: 'forbidden' },
        status: 205,
      });
      const res = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(res.status, 502);
      assertPrivateNoStore(res, 'my-ids 205 + 42501');
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'READ_FAILED');
    });
  });

  describe('readErrorTransientStatus() with outer status, numeric strings, and throwing getters', () => {
    for (const route of ROUTES) {
      it(`${route.name}: returns 503 on numeric and numeric-string error.status outages even when outer status is present`, async () => {
        const cases: Array<{ label: string; value: unknown }> = [
          {
            label: 'outer 500 + numeric error.status 503',
            value: {
              data: null,
              error: { status: 503, message: 'Service Unavailable' },
              status: 500,
            },
          },
          {
            label: 'outer 500 + string error.status "503"',
            value: {
              data: null,
              error: { status: '503', message: 'Service Unavailable' },
              status: 500,
            },
          },
          {
            label: 'outer 502 + string error.status "504"',
            value: {
              data: null,
              error: { status: '504', message: 'Gateway Timeout' },
              status: 502,
            },
          },
          {
            label: 'outer 400 + string error.status "429" with 42501',
            value: {
              data: null,
              error: {
                status: '429',
                code: '42501',
                message: 'Too Many Requests',
              },
              status: 400,
            },
          },
          {
            label: 'outer 404 + string error.status "503" with PGRST202',
            value: {
              data: null,
              error: {
                status: '503',
                code: 'PGRST202',
                message: 'Overloaded',
              },
              status: 404,
            },
          },
          {
            label: 'outer 200 + string error.status "0"',
            value: {
              data: [],
              error: { status: '0', message: 'Network transport failure' },
              status: 200,
            },
          },
          {
            label: 'outer 205 + string error.status "504"',
            value: {
              data: null,
              error: { status: '504', message: 'Gateway Timeout' },
              status: 205,
            },
          },
          {
            label: 'omitted outer status + string error.status "0"',
            value: {
              data: null,
              error: { status: '0', message: 'Transport error' },
            },
          },
          {
            label: 'omitted outer status + string error.status "429"',
            value: {
              data: null,
              error: { status: '429', message: 'Too Many Requests' },
            },
          },
          {
            label: 'omitted outer status + padded string error.status " 503 "',
            value: {
              data: null,
              error: { status: ' 503 ', message: 'Service Unavailable' },
            },
          },
          {
            label: 'omitted outer status + string error.status "504"',
            value: {
              data: null,
              error: { status: '504', message: 'Gateway Timeout' },
            },
          },
        ];

        for (const testCase of cases) {
          directRpcOverride = () => testCase.value;
          const res = await route.post(makePostRequest(route.path));
          assert.equal(
            res.status,
            503,
            `${route.name} (${testCase.label}): expected 503, got ${res.status}`
          );
          assertPrivateNoStore(res, `${route.name} (${testCase.label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, route.unavailableCode);
        }
      });

      it(`${route.name}: fails closed with 502 READ_FAILED on throwing error.status getters, revoked Proxy errors, and malformed error.status values`, async () => {
        const cases: Array<{ label: string; value: unknown }> = [
          {
            label: 'throwing error.status getter on 404 + PGRST202',
            value: {
              data: null,
              error: makeThrowingErrorStatus({ code: 'PGRST202' }),
              status: 404,
            },
          },
          {
            label: 'throwing error.status getter on 400 + 42501',
            value: {
              data: null,
              error: makeThrowingErrorStatus({ code: '42501' }),
              status: 400,
            },
          },
          {
            label: 'throwing error.status getter on 200 with populated data',
            value: {
              data: [route.validRow],
              error: makeThrowingErrorStatus(),
              status: 200,
            },
          },
          {
            label: 'throwing error.status getter with omitted outer status',
            value: {
              data: null,
              error: makeThrowingErrorStatus({ code: 'PGRST202' }),
            },
          },
          {
            label: 'revoked Proxy error on 404',
            value: {
              data: null,
              error: makeRevokedErrorProxy(),
              status: 404,
            },
          },
          {
            label: 'malformed string error.status "+503" on 404 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '+503' },
              status: 404,
            },
          },
          {
            label: 'malformed string error.status "0503" on 404 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '0503' },
              status: 404,
            },
          },
          {
            label: 'malformed string error.status "503.0" on 404 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '503.0' },
              status: 404,
            },
          },
          {
            label: 'control char in error.status "503\\u0000"',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '503\u0000' },
              status: 404,
            },
          },
          {
            label: 'lone surrogate in error.status "503\\uD800"',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '503\uD800' },
              status: 404,
            },
          },
          {
            label: 'non-numeric string error.status "unavailable"',
            value: {
              data: null,
              error: { code: 'PGRST202', status: 'unavailable' },
              status: 404,
            },
          },
          {
            label: 'numeric -0 error.status',
            value: {
              data: null,
              error: { code: 'PGRST202', status: -0 },
              status: 404,
            },
          },
          {
            label: 'numeric NaN error.status',
            value: {
              data: null,
              error: { code: 'PGRST202', status: Number.NaN },
              status: 404,
            },
          },
          {
            label: 'null error.status',
            value: {
              data: null,
              error: { code: 'PGRST202', status: null },
              status: 404,
            },
          },
        ];

        for (const testCase of cases) {
          directRpcOverride = () => testCase.value;
          const res = await route.post(makePostRequest(route.path));
          assert.equal(
            res.status,
            502,
            `${route.name} (${testCase.label}): expected 502, got ${res.status}`
          );
          assertPrivateNoStore(res, `${route.name} (${testCase.label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'READ_FAILED');
        }
      });

      it(`${route.name}: fails closed with 503 when outer status is 503 and error.status getter throws`, async () => {
        directRpcOverride = () => ({
          data: null,
          error: makeThrowingErrorStatus({ message: 'overloaded' }),
          status: 503,
        });
        const res = await route.post(makePostRequest(route.path));
        assert.equal(res.status, 503);
        assertPrivateNoStore(
          res,
          `${route.name} outer 503 + throwing error.status`
        );
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, route.unavailableCode);
      });

      it(`${route.name}: ignores inherited Object.prototype.status when inspecting error.status`, async () => {
        await withPollutedObjectPrototype({ status: '503' }, async () => {
          directRpcOverride = () => ({
            data: null,
            error: { code: 'XX000', message: 'db error' },
            status: 500,
          });
          const res = await route.post(makePostRequest(route.path));
          assert.equal(res.status, 502);
          assertPrivateNoStore(res, `${route.name} polluted error.status 500`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'READ_FAILED');
        });
      });
    }

    it('my-ids: preserves 42501 -> 403 and 22023 -> 400 on 4xx while rejecting 500 + 42501 and non-4xx error.status', async () => {
      directRpcOverride = () => ({
        data: null,
        error: { code: '42501', status: '400', message: 'forbidden' },
        status: 400,
      });
      const ok403 = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(ok403.status, 403);
      assertPrivateNoStore(ok403, 'my-ids 400 + error.status "400" + 42501');

      directRpcOverride = () => ({
        data: null,
        error: { code: '22023', message: 'invalid ids' },
        status: 400,
      });
      const ok400 = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(ok400.status, 400);
      assertPrivateNoStore(ok400, 'my-ids 400 + 22023');

      for (const testCase of [
        {
          label: 'outer 500 + 42501',
          value: {
            data: null,
            error: { code: '42501', message: 'db 500' },
            status: 500,
          },
        },
        {
          label: 'outer 400 + error.status "500" + 42501',
          value: {
            data: null,
            error: { code: '42501', status: '500', message: 'mismatch' },
            status: 400,
          },
        },
        {
          label: 'omitted outer status + error.status 500 + 42501',
          value: {
            data: null,
            error: { code: '42501', status: 500, message: 'server error' },
          },
        },
        {
          label: 'error-less 502',
          value: { data: [], error: null, status: 502 },
        },
      ]) {
        directRpcOverride = () => testCase.value;
        const res = await myIdsRoute.POST(
          makePostRequest('/api/v1/rate/reviews/my-ids')
        );
        assert.equal(
          res.status,
          502,
          `my-ids (${testCase.label}): expected 502, got ${res.status}`
        );
        assertPrivateNoStore(res, `my-ids (${testCase.label})`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'READ_FAILED');
      }
    });
  });

  describe('isMissingRpcError() is suppressed on non-4xx responses', () => {
    for (const route of ROUTES) {
      it(`${route.name}: suppresses isMissingRpcError() on 5xx, 205, 204, 200, 3xx, 1xx, and non-4xx error.status`, async () => {
        const suppressedCases: Array<{ label: string; value: unknown }> = [
          {
            label: 'outer 500 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'not found' },
              status: 500,
            },
          },
          {
            label: 'outer 501 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'not found' },
              status: 501,
            },
          },
          {
            label: 'outer 502 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'bad gateway' },
              status: 502,
            },
          },
          {
            label: 'outer 200 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'weird 200' },
              status: 200,
            },
          },
          {
            label: 'outer 204 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'weird 204' },
              status: 204,
            },
          },
          {
            label: 'outer 205 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'weird 205' },
              status: 205,
            },
          },
          {
            label: 'outer 302 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'redirect' },
              status: 302,
            },
          },
          {
            label: 'outer 100 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'continue' },
              status: 100,
            },
          },
          {
            label: 'omitted outer status + error.status 500 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: 500 },
            },
          },
          {
            label: 'omitted outer status + error.status "502" + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '502' },
            },
          },
          {
            label: 'omitted outer status + error.status "205" + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '205' },
            },
          },
          {
            label: 'outer 404 + conflicting error.status 500 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: 500 },
              status: 404,
            },
          },
        ];

        for (const testCase of suppressedCases) {
          directRpcOverride = () => testCase.value;
          const res = await route.post(makePostRequest(route.path));
          assert.equal(
            res.status,
            502,
            `${route.name} (${testCase.label}): expected 502 READ_FAILED, got ${res.status}`
          );
          assertPrivateNoStore(res, `${route.name} (${testCase.label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'READ_FAILED');
        }
      });

      it(`${route.name}: still maps PGRST202 to 503 on genuine 4xx responses (404, 400, and error.status "404")`, async () => {
        const genuine4xxCases: Array<{ label: string; value: unknown }> = [
          {
            label: 'outer 404 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'Could not find function' },
              status: 404,
            },
          },
          {
            label: 'outer 400 + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', message: 'Could not find function' },
              status: 400,
            },
          },
          {
            label: 'omitted outer status + error.status "404" + PGRST202',
            value: {
              data: null,
              error: { code: 'PGRST202', status: '404' },
            },
          },
        ];

        for (const testCase of genuine4xxCases) {
          directRpcOverride = () => testCase.value;
          const res = await route.post(makePostRequest(route.path));
          assert.equal(
            res.status,
            503,
            `${route.name} (${testCase.label}): expected 503, got ${res.status}`
          );
          assertPrivateNoStore(res, `${route.name} (${testCase.label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, route.unavailableCode);
        }
      });

      it(`${route.name}: handles status 0 with throwing error.code getter on transient path without invoking missing-RPC mapping`, async () => {
        const throwingCodeError: Record<string, unknown> = {
          message: 'network error',
        };
        Object.defineProperty(throwingCodeError, 'code', {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('code getter should not crash transient outage');
          },
        });
        directRpcOverride = () => ({
          data: null,
          error: throwingCodeError,
          status: 0,
        });
        const res = await route.post(makePostRequest(route.path));
        assert.equal(res.status, 503);
        assertPrivateNoStore(res, `${route.name} status 0 transient`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, route.unavailableCode);
      });
    }
  });

  describe('ensurePrivateNoStore() on auth.response', () => {
    for (const route of ROUTES) {
      it(`${route.name}: enforces Cache-Control: private, no-store via ensurePrivateNoStore() on all auth rejections`, async () => {
        const src = readFileSync(route.sourcePath, 'utf8');
        assert.match(
          src,
          /if\s*\(!auth\.ok\)\s*return\s+ensurePrivateNoStore\(auth\.response\);/,
          `${route.name} must wrap auth.response with ensurePrivateNoStore()`
        );

        const setCalls: Array<[string, string]> = [];
        const origHeadersSet = Headers.prototype.set;
        Headers.prototype.set = function patchedSet(
          this: Headers,
          name: string,
          value: string
        ) {
          setCalls.push([name.toLowerCase(), value]);
          return origHeadersSet.call(this, name, value);
        };
        try {
          const unauthRes = await route.post(
            makePostRequest(route.path, { token: null })
          );
          assert.equal(unauthRes.status, 401);
          assertPrivateNoStore(unauthRes, `${route.name} 401 AUTH_REQUIRED`);
          assert.ok(
            setCalls.some(
              ([name, value]) =>
                name === 'cache-control' && value === 'private, no-store'
            ),
            `${route.name}: ensurePrivateNoStore() must explicitly set Cache-Control: private, no-store on auth.response`
          );
        } finally {
          Headers.prototype.set = origHeadersSet;
        }

        const invalidTokenRes = await route.post(
          makePostRequest(route.path, { token: BAD_TOKEN })
        );
        assert.equal(invalidTokenRes.status, 401);
        assertPrivateNoStore(invalidTokenRes, `${route.name} 401 AUTH_INVALID`);

        const crossSiteRes = await route.post(
          makePostRequest(route.path, {
            token: null,
            headers: {
              cookie: 'sb-stub-auth-token=fake-session',
              origin: 'https://evil.example',
            },
          })
        );
        assert.equal(crossSiteRes.status, 403);
        assertPrivateNoStore(crossSiteRes, `${route.name} 403 CROSS_SITE`);

        const prevPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const prevSupabaseUrl = process.env.SUPABASE_URL;
        try {
          process.env.NEXT_PUBLIC_SUPABASE_URL = '';
          process.env.SUPABASE_URL = '';
          const configMissingRes = await route.post(
            makePostRequest(route.path, { token: GOOD_TOKEN })
          );
          assert.equal(configMissingRes.status, 500);
          assertPrivateNoStore(
            configMissingRes,
            `${route.name} 500 CONFIG_MISSING`
          );
        } finally {
          if (prevPublicUrl === undefined) {
            delete process.env.NEXT_PUBLIC_SUPABASE_URL;
          } else {
            process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicUrl;
          }
          if (prevSupabaseUrl === undefined) {
            delete process.env.SUPABASE_URL;
          } else {
            process.env.SUPABASE_URL = prevSupabaseUrl;
          }
        }
      });
    }
  });
});
