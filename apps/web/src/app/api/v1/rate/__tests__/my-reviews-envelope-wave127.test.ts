/**
 * Wave 127 regression tests (DOS/Rate#5092):
 * Verifies that POST /api/v1/rate/reviews/my-ids and
 * POST /api/v1/rate/reviews/my-values fail closed with HTTP 503 / 502 and
 * `Cache-Control: private, no-store` instead of silently returning `200 OK`
 * empty lists when PostgREST RPC calls return:
 * - non-plain envelopes (null, primitives, arrays, Dates, class instances,
 *   prototype-delegated objects, revoked Proxies)
 * - objects missing own `data` or `error` properties (including under
 *   Object.prototype pollution)
 * - throwing getters on `data`, `error`, or `status`
 * - transient outage statuses (`0`, `429`, `503`, `504`, `PGRST202`, or
 *   error-object transient statuses when envelope `status` is omitted)
 * - HTTP `204`, error-less `>= 400`, non-2xx (`100`, `302`), or
 *   non-finite/invalid `status` values (`NaN`, `Infinity`, `-0`, `200.5`,
 *   `99`, `600`, `'200'`, `null`)
 * - non-array or unreadable `data` when `error` is absent
 * - falsy non-null `error` values (`''`, `0`, `false`)
 * - while preserving 200 OK for legitimate empty/populated arrays, mapped
 *   4xx SQLSTATE rejections in my-ids (`42501` -> 403, `22023` -> 400), and
 *   zero non-route Next.js exports.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SupabaseClient } from '@supabase/supabase-js';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const VALID_NEXT_ROUTE_EXPORTS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'runtime',
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'preferredRegion',
  'maxDuration',
]);

const GOOD_TOKEN = 'wave127-my-reviews-token';
const USER_ID = '11111111-1111-4111-8111-111111115092';
const REVIEW_1_ID = 'aaaaaaaa-1111-4111-8111-111111115092';
const REVIEW_2_ID = 'bbbbbbbb-2222-4222-8222-222222225092';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'reviewer@rate.test',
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

function makePostRequest(path: string, ids: string[] = [REVIEW_1_ID]): Request {
  return new Request(`https://rate.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${GOOD_TOKEN}`,
    },
    body: JSON.stringify({ ids }),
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

function makeThrowingEnvelope(prop: 'data' | 'error' | 'status'): unknown {
  const obj: Record<string, unknown> = {
    data: [],
    error: null,
    status: 200,
  };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${prop} exploded`);
    },
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeRevokedDataArrayProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  return proxy;
}

function makeThrowingOwnKeysArrayProxy(): unknown {
  return new Proxy([{ review_id: REVIEW_1_ID }], {
    ownKeys() {
      throw new Error('ownKeys exploded');
    },
  });
}

function makeThrowingLengthArrayProxy(): unknown {
  return new Proxy([{ review_id: REVIEW_1_ID }], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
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

describe('Wave 127: my-ids and my-values RPC envelope validation (DOS/Rate#5092)', async () => {
  const [myIdsRoute, myValuesRoute] = await Promise.all([
    import('../reviews/my-ids/route'),
    import('../reviews/my-values/route'),
  ]);

  const ROUTES = [
    {
      name: 'my-ids',
      path: '/api/v1/rate/reviews/my-ids',
      unavailableCode: 'REVIEW_OWNERSHIP_UNAVAILABLE',
      post: myIdsRoute.POST,
      mod: myIdsRoute as Record<string, unknown>,
      validRow: { review_id: REVIEW_1_ID },
    },
    {
      name: 'my-values',
      path: '/api/v1/rate/reviews/my-values',
      unavailableCode: 'REVIEW_VALUES_UNAVAILABLE',
      post: myValuesRoute.POST,
      mod: myValuesRoute as Record<string, unknown>,
      validRow: {
        review_id: REVIEW_1_ID,
        value_score: 78,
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

  it('exports only valid Next.js route handlers from both route modules', () => {
    for (const route of ROUTES) {
      const exportedKeys = Object.keys(route.mod).filter(
        (key) => key !== 'default'
      );
      assert.deepEqual(exportedKeys.sort(), ['OPTIONS', 'POST']);
      for (const key of exportedKeys) {
        assert.equal(
          VALID_NEXT_ROUTE_EXPORTS.has(key),
          true,
          `${route.name} exported disallowed non-route symbol "${key}"`
        );
      }
    }
  });

  describe('real PostgREST fetch responses', () => {
    for (const route of ROUTES) {
      it(`${route.name}: returns 503 on HTTP 429, 503, 504, network transport failure (status 0), and PGRST202`, async () => {
        const transientCases: Array<{
          label: string;
          responder: FetchRpcResponder;
        }> = [
          {
            label: 'HTTP 429 empty body',
            responder: () => new Response('', { status: 429 }),
          },
          {
            label: 'HTTP 503 empty body',
            responder: () => new Response('', { status: 503 }),
          },
          {
            label: 'HTTP 504 HTML gateway timeout',
            responder: () =>
              new Response('<html>504 Gateway Time-out</html>', {
                status: 504,
                headers: { 'Content-Type': 'text/html' },
              }),
          },
          {
            label: 'network fetch rejection (status 0)',
            responder: () => {
              throw new TypeError('fetch failed');
            },
          },
          {
            label: 'HTTP 404 PGRST202 missing RPC',
            responder: () =>
              new Response(
                JSON.stringify({
                  code: 'PGRST202',
                  message: 'Could not find the function',
                }),
                {
                  status: 404,
                  headers: { 'Content-Type': 'application/json' },
                }
              ),
          },
        ];

        for (const testCase of transientCases) {
          fetchRpcResponder = testCase.responder;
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

      it(`${route.name}: returns 502 on HTTP 204, HTTP 200 non-array JSON, and HTTP 500`, async () => {
        const failCases: Array<{
          label: string;
          responder: FetchRpcResponder;
        }> = [
          {
            label: 'HTTP 204 No Content',
            responder: () => new Response(null, { status: 204 }),
          },
          {
            label: 'HTTP 200 object JSON',
            responder: () =>
              new Response(JSON.stringify({ ids: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
          {
            label: 'HTTP 200 null JSON',
            responder: () =>
              new Response('null', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
          {
            label: 'HTTP 200 string JSON',
            responder: () =>
              new Response(JSON.stringify('ok'), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
          {
            label: 'HTTP 200 number JSON',
            responder: () =>
              new Response('42', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
          {
            label: 'HTTP 200 boolean JSON',
            responder: () =>
              new Response('true', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
          {
            label: 'HTTP 500 XX000 database error',
            responder: () =>
              new Response(
                JSON.stringify({ code: 'XX000', message: 'db failure' }),
                {
                  status: 500,
                  headers: { 'Content-Type': 'application/json' },
                }
              ),
          },
        ];

        for (const testCase of failCases) {
          fetchRpcResponder = testCase.responder;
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

      it(`${route.name}: returns 200 OK for legitimate empty and populated 200 arrays`, async () => {
        fetchRpcResponder = () =>
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const emptyRes = await route.post(makePostRequest(route.path));
        assert.equal(emptyRes.status, 200);
        assertPrivateNoStore(emptyRes, `${route.name} empty 200`);
        const emptyBody = (await emptyRes.json()) as Record<string, unknown>;
        assert.equal(emptyBody.ok, true);

        fetchRpcResponder = () =>
          new Response(JSON.stringify([route.validRow]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const okRes = await route.post(
          makePostRequest(route.path, [REVIEW_1_ID, REVIEW_2_ID])
        );
        assert.equal(okRes.status, 200);
        assertPrivateNoStore(okRes, `${route.name} populated 200`);
        const okBody = (await okRes.json()) as Record<string, unknown>;
        assert.equal(okBody.ok, true);
        if (route.name === 'my-ids') {
          assert.deepEqual(okBody.ids, [REVIEW_1_ID]);
        } else {
          assert.deepEqual(okBody.values, [
            { id: REVIEW_1_ID, score: 78, gaps: ['photo'] },
          ]);
        }
      });
    }
  });

  describe('direct malformed, error-less outage, and adversarial RPC envelopes', () => {
    for (const route of ROUTES) {
      it(`${route.name}: returns 502 for non-plain objects, missing own data/error, and throwing getters`, async () => {
        class CustomEnvelope {
          data = [];
          error = null;
          status = 200;
        }

        const malformedEnvelopes: Array<{ label: string; value: unknown }> = [
          { label: 'null', value: null },
          { label: 'undefined', value: undefined },
          { label: 'string primitive', value: 'ok' },
          { label: 'number primitive', value: 200 },
          { label: 'boolean primitive', value: true },
          { label: 'array envelope', value: [] },
          { label: 'Date instance', value: new Date() },
          { label: 'Error instance', value: new Error('boom') },
          { label: 'Map instance', value: new Map() },
          { label: 'class instance', value: new CustomEnvelope() },
          {
            label: 'prototype-delegated object',
            value: Object.create({ data: [], error: null, status: 200 }),
          },
          { label: 'revoked Proxy envelope', value: makeRevokedProxy() },
          { label: 'empty plain object {}', value: {} },
          { label: 'status-only object', value: { status: 200 } },
          {
            label: 'missing own error property',
            value: { data: [], status: 200 },
          },
          {
            label: 'missing own data property',
            value: { error: null, status: 200 },
          },
          {
            label: 'throwing data getter',
            value: makeThrowingEnvelope('data'),
          },
          {
            label: 'throwing error getter',
            value: makeThrowingEnvelope('error'),
          },
          {
            label: 'throwing status getter',
            value: makeThrowingEnvelope('status'),
          },
        ];

        for (const testCase of malformedEnvelopes) {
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

      it(`${route.name}: returns 503 on error-less transient outage statuses (0, 429, 503, 504) and error.status outages`, async () => {
        const transientEnvelopes: Array<{ label: string; value: unknown }> = [
          {
            label: 'error-less status 0 with []',
            value: { data: [], error: null, status: 0 },
          },
          {
            label: 'error-less status 0 with null data',
            value: { data: null, error: null, status: 0 },
          },
          {
            label: 'error-less status 429 with []',
            value: { data: [], error: null, status: 429 },
          },
          {
            label: 'error-less status 503 with []',
            value: { data: [], error: null, status: 503 },
          },
          {
            label: 'error-less status 504 with []',
            value: { data: [], error: null, status: 504 },
          },
          {
            label: 'status 503 with error payload',
            value: {
              data: null,
              error: { code: '42501', message: 'upstream overloaded' },
              status: 503,
            },
          },
          {
            label: 'omitted envelope status with error.status 503',
            value: {
              data: null,
              error: { status: 503, message: 'Service Unavailable' },
            },
          },
          {
            label: 'omitted envelope status with error.status 429',
            value: {
              data: null,
              error: { status: 429, message: 'Too Many Requests' },
            },
          },
        ];

        for (const testCase of transientEnvelopes) {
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

      it(`${route.name}: returns 502 on status 204, error-less >= 400, non-2xx, and non-finite/invalid statuses`, async () => {
        const badStatusEnvelopes: Array<{ label: string; value: unknown }> = [
          {
            label: 'error-less status 204 with []',
            value: { data: [], error: null, status: 204 },
          },
          {
            label: 'error-less status 204 with null',
            value: { data: null, error: null, status: 204 },
          },
          {
            label: 'error-less status 400 with []',
            value: { data: [], error: null, status: 400 },
          },
          {
            label: 'error-less status 401 with []',
            value: { data: [], error: null, status: 401 },
          },
          {
            label: 'error-less status 403 with []',
            value: { data: [], error: null, status: 403 },
          },
          {
            label: 'error-less status 404 with []',
            value: { data: [], error: null, status: 404 },
          },
          {
            label: 'error-less status 500 with []',
            value: { data: [], error: null, status: 500 },
          },
          {
            label: 'error-less status 502 with []',
            value: { data: [], error: null, status: 502 },
          },
          {
            label: 'error-less status 100 with []',
            value: { data: [], error: null, status: 100 },
          },
          {
            label: 'error-less status 302 with []',
            value: { data: [], error: null, status: 302 },
          },
          {
            label: 'status NaN',
            value: { data: [], error: null, status: Number.NaN },
          },
          {
            label: 'status Infinity',
            value: { data: [], error: null, status: Number.POSITIVE_INFINITY },
          },
          {
            label: 'status -Infinity',
            value: { data: [], error: null, status: Number.NEGATIVE_INFINITY },
          },
          {
            label: 'status -0',
            value: { data: [], error: null, status: -0 },
          },
          {
            label: 'status float 200.5',
            value: { data: [], error: null, status: 200.5 },
          },
          {
            label: 'status out of range 99',
            value: { data: [], error: null, status: 99 },
          },
          {
            label: 'status out of range 600',
            value: { data: [], error: null, status: 600 },
          },
          {
            label: 'status negative -1',
            value: { data: [], error: null, status: -1 },
          },
          {
            label: 'status null',
            value: { data: [], error: null, status: null },
          },
          {
            label: 'status string "200"',
            value: { data: [], error: null, status: '200' },
          },
          {
            label: 'status boolean true',
            value: { data: [], error: null, status: true },
          },
        ];

        for (const testCase of badStatusEnvelopes) {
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

      it(`${route.name}: returns 502 for non-array data, unreadable array Proxies, and falsy non-null errors`, async () => {
        const badDataEnvelopes: Array<{ label: string; value: unknown }> = [
          {
            label: 'data null with error null',
            value: { data: null, error: null, status: 200 },
          },
          {
            label: 'data undefined with error null',
            value: { data: undefined, error: null, status: 200 },
          },
          {
            label: 'data plain object with error null',
            value: { data: {}, error: null, status: 200 },
          },
          {
            label: 'data string with error null',
            value: { data: '[]', error: null, status: 200 },
          },
          {
            label: 'data number with error null',
            value: { data: 0, error: null, status: 200 },
          },
          {
            label: 'data boolean with error null',
            value: { data: false, error: null, status: 200 },
          },
          {
            label: 'revoked Proxy array data',
            value: {
              data: makeRevokedDataArrayProxy(),
              error: null,
              status: 200,
            },
          },
          {
            label: 'array Proxy with throwing ownKeys',
            value: {
              data: makeThrowingOwnKeysArrayProxy(),
              error: null,
              status: 200,
            },
          },
          {
            label: 'array Proxy with throwing length',
            value: {
              data: makeThrowingLengthArrayProxy(),
              error: null,
              status: 200,
            },
          },
          {
            label: 'falsy empty-string error',
            value: { data: [], error: '', status: 200 },
          },
          {
            label: 'falsy numeric 0 error',
            value: { data: [], error: 0, status: 200 },
          },
          {
            label: 'falsy boolean false error',
            value: { data: [], error: false, status: 200 },
          },
        ];

        for (const testCase of badDataEnvelopes) {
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

      it(`${route.name}: ignores inherited Object.prototype data/error/status properties`, async () => {
        await withPollutedObjectPrototype(
          { data: [route.validRow], error: null, status: 200 },
          async () => {
            directRpcOverride = () => ({});
            const missingRes = await route.post(makePostRequest(route.path));
            assert.equal(missingRes.status, 502);
            assertPrivateNoStore(
              missingRes,
              `${route.name} polluted empty object`
            );
          }
        );

        await withPollutedObjectPrototype(
          { status: 503, error: { code: 'XX000' } },
          async () => {
            const nullProtoEnvelope = Object.create(null) as Record<
              string,
              unknown
            >;
            nullProtoEnvelope.data = [route.validRow];
            nullProtoEnvelope.error = null;
            nullProtoEnvelope.status = 200;
            directRpcOverride = () => nullProtoEnvelope;
            const okRes = await route.post(makePostRequest(route.path));
            assert.equal(okRes.status, 200);
            assertPrivateNoStore(okRes, `${route.name} null-proto envelope`);
          }
        );
      });
    }

    it('my-ids: preserves 42501 -> 403 and 22023 -> 400 on 4xx, while never mapping 5xx to 403', async () => {
      directRpcOverride = () => ({
        data: null,
        error: { code: '42501', message: 'forbidden' },
        status: 400,
      });
      const res403 = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(res403.status, 403);
      assertPrivateNoStore(res403, 'my-ids 42501 on 400');

      directRpcOverride = () => ({
        data: null,
        error: { code: '22023', message: 'invalid parameter' },
        status: 400,
      });
      const res400 = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(res400.status, 400);
      assertPrivateNoStore(res400, 'my-ids 22023 on 400');

      directRpcOverride = () => ({
        data: null,
        error: { code: '42501', message: 'unexpected 500' },
        status: 500,
      });
      const res502 = await myIdsRoute.POST(
        makePostRequest('/api/v1/rate/reviews/my-ids')
      );
      assert.equal(res502.status, 502);
      assertPrivateNoStore(res502, 'my-ids 42501 on 500 must not map to 403');
    });
  });
});
