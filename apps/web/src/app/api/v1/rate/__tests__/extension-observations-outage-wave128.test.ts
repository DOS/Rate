/**
 * Wave 128 regression tests (DOS/Rate#5110):
 * 1. `callObservationRpc` validates explicit PostgREST HTTP statuses:
 *    - allows omitted / `undefined` status for existing test stubs,
 *    - rejects 204/205 on all three data-returning RPCs
 *      (`register_extension_submitter`, `submit_extension_observation`,
 *      `delete_extension_submitter`, which returns an integer count),
 *    - rejects 0, <200, >=300 (including 302, 403, 429, 500, 502, 503, 504),
 *      non-integer/NaN/Infinity/-0/non-number statuses, and throwing getters,
 *    - ignores polluted `Object.prototype.status` and handles null-proto envelopes.
 * 2. `POST`/`DELETE /api/v1/rate/extension/submitter` and
 *    `POST /api/v1/rate/extension/observation` fail closed with 502 PERSIST_FAILED
 *    (never 200 { ok: true }) on error-less outage statuses, 204 (including
 *    postgrest-js rewriting empty 404 -> 204), 404 array-body rewrites,
 *    missing/non-integer `data` from `delete_extension_submitter`, or
 *    missing/non-record `data` from `submit_extension_observation`.
 * 3. `429` responses emit accurate `RateLimit-Limit` (10 on submitter POST/DELETE,
 *    60 on observation POST), `RateLimit-Remaining: 0`, `RateLimit-Reset`, and
 *    `Retry-After` derived from `limiter.check(clientIp)`.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  callObservationRpc,
  type ObservationRpcError,
  type ObservationRpcName,
} from '@/server/rate/extension-observations';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const INGEST_KEY = ['ingest', 'wave128', 'key'].join('-').padEnd(40, 'x');
const NETWORK_SALT = ['salt', 'wave128', 'net'].join('-').padEnd(24, 'y');
const SUBMITTER_ID = '11111111-2222-4333-8444-555555555555';
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

type RpcFetchReply =
  | {
      readonly kind: 'response';
      readonly status: number;
      readonly body: string | null;
      readonly contentType?: string;
    }
  | {
      /**
       * Simulates a proxy/client edge case where PostgREST produces an
       * error-less envelope (`error: null`) with an outage HTTP status
       * (e.g. 0, 403, 429, 503) because `res.ok` is true.
       */
      readonly kind: 'errorless-envelope';
      readonly status: number;
      readonly body: string;
    };

let rpcFetchResponder: (
  rpcName: string,
  body: Record<string, unknown> | null
) => RpcFetchReply = (rpcName) => {
  if (rpcName === 'register_extension_submitter') {
    return {
      kind: 'response',
      status: 200,
      body: JSON.stringify(SUBMITTER_ID),
    };
  }
  if (rpcName === 'delete_extension_submitter') {
    return { kind: 'response', status: 200, body: '0' };
  }
  if (rpcName === 'submit_extension_observation') {
    return {
      kind: 'response',
      status: 200,
      body: JSON.stringify({ status: 'quarantined' }),
    };
  }
  return { kind: 'response', status: 200, body: 'null' };
};

function createStubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlStr);
    if (!url.pathname.includes('/rest/v1/rpc/')) {
      return new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
    let parsedBody: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        parsedBody = null;
      }
    }
    const reply = rpcFetchResponder(rpcName, parsedBody);
    if (reply.kind === 'errorless-envelope') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      return {
        ok: true,
        status: reply.status,
        statusText: `Status ${reply.status}`,
        headers,
        text: async () => reply.body,
        json: async () => (reply.body ? JSON.parse(reply.body) : null),
      } as unknown as Response;
    }
    const headers: Record<string, string> = {};
    if (reply.contentType !== undefined) {
      headers['Content-Type'] = reply.contentType;
    } else if (reply.body !== null) {
      headers['Content-Type'] = 'application/json';
    }
    return new Response(reply.body, { status: reply.status, headers });
  }) as typeof fetch;
}

function makeValidObservation() {
  return {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/iphone-16-i.123.456',
    external_item_id: '456',
    external_shop_id: '123',
    sku_id: '789',
    variant_label: 'Black, 128GB',
    price_vnd: 19_990_000,
    list_price_vnd: 22_990_000,
    stock_state: 'in_stock',
    stock_qty: 12,
    observed_at: new Date(Date.now() - 60_000).toISOString(),
    extractor: { source: 'json_ld', extension_version: '2.1.0' },
  };
}

let ipSeed = 1;
function uniqueIp(): string {
  ipSeed += 1;
  const third = Math.floor(ipSeed / 200) % 250;
  const fourth = (ipSeed % 200) + 10;
  return `198.51.${third}.${fourth}`;
}

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

const origEnv = {
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  RATE_EXTENSION_OBSERVATIONS: process.env.RATE_EXTENSION_OBSERVATIONS,
  RATE_EXTENSION_INGEST_KEY: process.env.RATE_EXTENSION_INGEST_KEY,
  RATE_NETWORK_HASH_SALT: process.env.RATE_NETWORK_HASH_SALT,
};
const origFetch = globalThis.fetch;

function restoreEnv(): void {
  for (const [key, value] of Object.entries(origEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe('extension-observations Wave 128 fail-closed & 429 headers (#5110)', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
    process.env.RATE_EXTENSION_OBSERVATIONS = '1';
    process.env.RATE_EXTENSION_INGEST_KEY = INGEST_KEY;
    process.env.RATE_NETWORK_HASH_SALT = NETWORK_SALT;
    globalThis.fetch = createStubFetch();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    restoreEnv();
  });

  describe('callObservationRpc status validation', () => {
    const ALL_RPCS: readonly ObservationRpcName[] = [
      'register_extension_submitter',
      'submit_extension_observation',
      'delete_extension_submitter',
    ];

    it('preserves omitted and undefined status for existing stubs', async () => {
      for (const fn of ALL_RPCS) {
        const omitted = await callObservationRpc(fn, undefined, {
          async rpc() {
            return { data: { status: 'quarantined' }, error: null };
          },
        });
        assert.equal(omitted.error, null, `${fn} omitted status`);
        assert.deepEqual(omitted.data, { status: 'quarantined' });

        const explicitUndefined = await callObservationRpc(fn, undefined, {
          async rpc() {
            return {
              data: { status: 'quarantined' },
              error: null,
              status: undefined,
            };
          },
        });
        assert.equal(explicitUndefined.error, null, `${fn} undefined status`);
        assert.deepEqual(explicitUndefined.data, { status: 'quarantined' });
      }
    });

    it('allows 200/201 and rejects 204 across all three observation RPCs', async () => {
      for (const fn of ALL_RPCS) {
        for (const okStatus of [200, 201]) {
          const res = await callObservationRpc(fn, undefined, {
            async rpc() {
              return { data: SUBMITTER_ID, error: null, status: okStatus };
            },
          });
          assert.equal(res.error, null, `${fn} status ${okStatus}`);
          assert.equal(res.data, SUBMITTER_ID);
        }

        const res204 = await callObservationRpc(fn, undefined, {
          async rpc() {
            return {
              data:
                fn === 'register_extension_submitter'
                  ? SUBMITTER_ID
                  : fn === 'submit_extension_observation'
                    ? { status: 'quarantined' }
                    : 0,
              error: null,
              status: 204,
            };
          },
        });
        assert.equal(res204.data, null, `${fn} must reject 204`);
        assert.equal(res204.error?.code, 'RPC_BAD_STATUS');
        assert.equal(res204.error?.status, 204);
      }
    });

    it('rejects error-less outage/non-2xx and 205 statuses across all RPCs', async () => {
      const badStatuses = [
        0, 100, 199, 205, 300, 302, 304, 400, 401, 403, 404, 429, 500, 502, 503,
        504,
      ];
      for (const fn of ALL_RPCS) {
        for (const badStatus of badStatuses) {
          const payload =
            fn === 'register_extension_submitter'
              ? SUBMITTER_ID
              : fn === 'submit_extension_observation'
                ? { status: 'quarantined' }
                : 0;
          const res = await callObservationRpc(fn, undefined, {
            async rpc() {
              return { data: payload, error: null, status: badStatus };
            },
          });
          assert.equal(res.data, null, `${fn} status ${badStatus} drops data`);
          assert.equal(res.error?.code, 'RPC_BAD_STATUS');
          assert.equal(res.error?.status, badStatus);
        }
      }
    });

    it('rejects non-integer, NaN, -0, out-of-range, and non-numeric statuses', async () => {
      const malformedStatuses: readonly unknown[] = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        200.5,
        -0,
        -1,
        600,
        '200',
        null,
        true,
        {},
        [],
      ];
      for (const badStatus of malformedStatuses) {
        const res = await callObservationRpc(
          'delete_extension_submitter',
          undefined,
          {
            async rpc() {
              return {
                data: null,
                error: null,
                status: badStatus as number,
              };
            },
          }
        );
        assert.equal(res.data, null);
        assert.equal(res.error?.code, 'RPC_BAD_STATUS');
        assert.equal(res.error?.status, undefined);
      }
    });

    it('handles null-prototype envelopes, throwing getters, and Object.prototype.status pollution', async () => {
      const nullProtoRes = await callObservationRpc(
        'delete_extension_submitter',
        undefined,
        {
          async rpc() {
            return makeNullProto({
              data: null,
              error: null,
              status: 503,
            }) as unknown as {
              data: unknown;
              error: ObservationRpcError | null;
              status?: number;
            };
          },
        }
      );
      assert.equal(nullProtoRes.data, null);
      assert.equal(nullProtoRes.error?.code, 'RPC_BAD_STATUS');
      assert.equal(nullProtoRes.error?.status, 503);

      const throwingStatusEnvelope: Record<string, unknown> = {
        data: null,
        error: null,
      };
      Object.defineProperty(throwingStatusEnvelope, 'status', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile status getter');
        },
      });
      const throwingRes = await callObservationRpc(
        'delete_extension_submitter',
        undefined,
        {
          async rpc() {
            return throwingStatusEnvelope as unknown as {
              data: unknown;
              error: ObservationRpcError | null;
            };
          },
        }
      );
      assert.equal(throwingRes.data, null);
      assert.equal(throwingRes.error?.code, 'INVALID_RPC_RESPONSE');

      await withPollutedObjectPrototype({ status: 503 }, async () => {
        const stubRes = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          {
            async rpc() {
              return { data: { status: 'quarantined' }, error: null };
            },
          }
        );
        assert.equal(
          stubRes.error,
          null,
          'polluted Object.prototype.status must not poison omitted status'
        );
        assert.deepEqual(stubRes.data, { status: 'quarantined' });
      });

      await withPollutedObjectPrototype({ status: 200 }, async () => {
        const outageRes = await callObservationRpc(
          'delete_extension_submitter',
          undefined,
          {
            async rpc() {
              return { data: null, error: null, status: 503 };
            },
          }
        );
        assert.equal(outageRes.data, null);
        assert.equal(outageRes.error?.code, 'RPC_BAD_STATUS');
        assert.equal(outageRes.error?.status, 503);
      });
    });

    it('preserves structured Postgres errors on 4xx/500 and attaches envelope status', async () => {
      const errRes = await callObservationRpc(
        'submit_extension_observation',
        undefined,
        {
          async rpc() {
            return {
              data: null,
              error: { code: '54000', details: 'network' },
              status: 500,
            };
          },
        }
      );
      assert.equal(errRes.data, null);
      assert.deepEqual(errRes.error, {
        code: '54000',
        details: 'network',
        status: 500,
      });
    });
  });

  describe('route fail-closed outage handling', () => {
    it('keeps Next.js App Router export surface intact', async () => {
      const submitterRoute = await import('../extension/submitter/route');
      const observationRoute = await import('../extension/observation/route');
      assert.deepEqual(Object.keys(submitterRoute).sort(), [
        'DELETE',
        'OPTIONS',
        'POST',
      ]);
      assert.deepEqual(Object.keys(observationRoute).sort(), [
        'OPTIONS',
        'POST',
      ]);
    });

    it('DELETE /extension/submitter fails closed on outages, empty/array 404 rewrites, 204, and non-integer data; succeeds on integer count', async () => {
      const submitterRoute = await import('../extension/submitter/route');

      await withQuietConsole(async () => {
        for (const outageStatus of [
          503, 429, 0, 403, 500, 502, 504, 302, 204,
        ]) {
          rpcFetchResponder = () => ({
            kind: 'errorless-envelope',
            status: outageStatus,
            body: '0',
          });
          const res = await submitterRoute.DELETE(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'DELETE',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': uniqueIp(),
              },
              body: JSON.stringify({ submitterId: SUBMITTER_ID }),
            })
          );
          assert.equal(
            res.status,
            502,
            `DELETE /submitter error-less status ${outageStatus} must fail closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            EXT_ORIGIN
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PERSIST_FAILED');
        }

        // Real empty HTTP 503 / 429 / 403 / 404 (rewritten to 204 by postgrest-js)
        // and HTTP 404 with array body `[]` (rewritten to 200 data: [] by postgrest-js)
        // and HTTP 204 all fail closed.
        const badDeleteReplies: readonly RpcFetchReply[] = [
          { kind: 'response', status: 503, body: null },
          { kind: 'response', status: 429, body: null },
          { kind: 'response', status: 403, body: null },
          { kind: 'response', status: 404, body: null },
          { kind: 'response', status: 404, body: '' },
          { kind: 'response', status: 404, body: '[]' },
          { kind: 'response', status: 204, body: null },
          { kind: 'response', status: 200, body: null },
          { kind: 'response', status: 200, body: '' },
          { kind: 'response', status: 200, body: 'null' },
          { kind: 'response', status: 200, body: '[]' },
          { kind: 'response', status: 200, body: '{}' },
          { kind: 'response', status: 200, body: '"0"' },
          { kind: 'response', status: 200, body: '-1' },
          { kind: 'response', status: 200, body: '1.5' },
          { kind: 'response', status: 200, body: 'true' },
        ];
        for (const reply of badDeleteReplies) {
          rpcFetchResponder = () => reply;
          const res = await submitterRoute.DELETE(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'DELETE',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': uniqueIp(),
              },
              body: JSON.stringify({ submitterId: SUBMITTER_ID }),
            })
          );
          assert.equal(
            res.status,
            502,
            `DELETE /submitter reply ${JSON.stringify(reply)} must fail closed`
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PERSIST_FAILED');
        }
      });

      // delete_extension_submitter RETURNS integer (0 for unknown id, >= 0 deleted count).
      for (const countBody of ['0', '3']) {
        rpcFetchResponder = () => ({
          kind: 'response',
          status: 200,
          body: countBody,
        });
        const okDel = await submitterRoute.DELETE(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'DELETE',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': uniqueIp(),
            },
            body: JSON.stringify({ submitterId: SUBMITTER_ID }),
          })
        );
        assert.equal(okDel.status, 200);
        assert.deepEqual(await okDel.json(), { ok: true });
      }
    });

    it('POST /extension/submitter fails closed on error-less 503/429/0/403 and 204', async () => {
      const submitterRoute = await import('../extension/submitter/route');

      await withQuietConsole(async () => {
        for (const outageStatus of [503, 429, 0, 403, 204]) {
          rpcFetchResponder = () => ({
            kind: 'errorless-envelope',
            status: outageStatus,
            body: JSON.stringify(SUBMITTER_ID),
          });
          const res = await submitterRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'x-forwarded-for': uniqueIp(),
              },
            })
          );
          assert.equal(
            res.status,
            502,
            `POST /submitter error-less status ${outageStatus} must fail closed`
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PERSIST_FAILED');
        }
      });
    });

    it('POST /extension/observation fails closed on error-less 503/429/0/403, 204, and missing/non-record data', async () => {
      const observationRoute = await import('../extension/observation/route');

      await withQuietConsole(async () => {
        // Error-less outage statuses fail closed even when a valid record body is present.
        for (const outageStatus of [503, 429, 0, 403, 500, 502, 504, 302]) {
          rpcFetchResponder = () => ({
            kind: 'errorless-envelope',
            status: outageStatus,
            body: JSON.stringify({ status: 'quarantined' }),
          });
          const res = await observationRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/observation', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': uniqueIp(),
              },
              body: JSON.stringify({
                submitterId: SUBMITTER_ID,
                observation: makeValidObservation(),
              }),
            })
          );
          assert.equal(
            res.status,
            502,
            `POST /observation error-less status ${outageStatus} must fail closed`
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PERSIST_FAILED');
        }

        // HTTP 204 No Content on submit_extension_observation fails closed with 502 PERSIST_FAILED.
        rpcFetchResponder = () => ({
          kind: 'response',
          status: 204,
          body: null,
        });
        const res204 = await observationRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/observation', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': uniqueIp(),
            },
            body: JSON.stringify({
              submitterId: SUBMITTER_ID,
              observation: makeValidObservation(),
            }),
          })
        );
        assert.equal(res204.status, 502);
        assert.deepEqual(await res204.json(), {
          ok: false,
          code: 'PERSIST_FAILED',
          error: 'Could not store the observation.',
        });

        // HTTP 200 with missing/null/non-record data fails closed with 502 PERSIST_FAILED.
        for (const badBody of [
          null,
          '',
          'null',
          '[]',
          '["quarantined"]',
          '"quarantined"',
          '123',
          'true',
          'false',
        ]) {
          rpcFetchResponder = () => ({
            kind: 'response',
            status: 200,
            body: badBody,
          });
          const res = await observationRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/observation', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': uniqueIp(),
              },
              body: JSON.stringify({
                submitterId: SUBMITTER_ID,
                observation: makeValidObservation(),
              }),
            })
          );
          assert.equal(
            res.status,
            502,
            `POST /observation 200 with non-record body ${String(badBody)} must fail closed`
          );
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PERSIST_FAILED');
        }

        // PostgREST HTTP 500 with SQLSTATE 54000 still maps to 429 RATE_LIMIT_EXCEEDED.
        rpcFetchResponder = () => ({
          kind: 'response',
          status: 500,
          body: JSON.stringify({ code: '54000', details: 'network' }),
        });
        const res54000 = await observationRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/observation', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': uniqueIp(),
            },
            body: JSON.stringify({
              submitterId: SUBMITTER_ID,
              observation: makeValidObservation(),
            }),
          })
        );
        assert.equal(res54000.status, 429);
        assert.equal(res54000.headers.get('retry-after'), '3600');
        assert.equal(res54000.headers.get('cache-control'), 'no-store');
        assert.equal(res54000.headers.get('ratelimit-limit'), null);
        assert.equal(res54000.headers.get('ratelimit-remaining'), null);
        assert.equal(res54000.headers.get('ratelimit-reset'), null);
        assert.equal(res54000.headers.get('ratelimit-policy'), null);
        assert.equal(
          res54000.headers.get('access-control-expose-headers'),
          'Retry-After'
        );
      });

      // Valid plain record data still returns 200.
      rpcFetchResponder = () => ({
        kind: 'response',
        status: 200,
        body: JSON.stringify({ status: 'quarantined' }),
      });
      const okQuarantined = await observationRoute.POST(
        new Request('https://rate.vn/api/v1/rate/extension/observation', {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': uniqueIp(),
          },
          body: JSON.stringify({
            submitterId: SUBMITTER_ID,
            observation: makeValidObservation(),
          }),
        })
      );
      assert.equal(okQuarantined.status, 200);
      assert.deepEqual(await okQuarantined.json(), {
        ok: true,
        status: 'quarantined',
      });

      rpcFetchResponder = () => ({
        kind: 'response',
        status: 200,
        body: JSON.stringify({}),
      });
      const okReceived = await observationRoute.POST(
        new Request('https://rate.vn/api/v1/rate/extension/observation', {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': uniqueIp(),
          },
          body: JSON.stringify({
            submitterId: SUBMITTER_ID,
            observation: makeValidObservation(),
          }),
        })
      );
      assert.equal(okReceived.status, 200);
      assert.deepEqual(await okReceived.json(), {
        ok: true,
        status: 'received',
      });
    });
  });

  describe('429 rate-limit header alignment', () => {
    it('POST /extension/submitter emits RateLimit-Limit: 10 and accurate reset/Retry-After', async () => {
      const submitterRoute = await import('../extension/submitter/route');
      rpcFetchResponder = () => ({
        kind: 'response',
        status: 200,
        body: JSON.stringify(SUBMITTER_ID),
      });

      const origDateNow = Date.now;
      let fakeNow = origDateNow();
      Date.now = () => fakeNow;
      try {
        const ip = uniqueIp();
        for (let i = 0; i < 10; i += 1) {
          const res = await submitterRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'x-forwarded-for': ip,
              },
            })
          );
          assert.equal(res.status, 200, `request ${i + 1} should succeed`);
        }

        // Advance 23s into the 60s window -> 37s remaining.
        fakeNow += 23_000;
        const limited = await submitterRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'x-forwarded-for': ip,
            },
          })
        );
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('ratelimit-limit'), '10');
        assert.equal(limited.headers.get('ratelimit-remaining'), '0');
        assert.equal(limited.headers.get('ratelimit-reset'), '37');
        assert.equal(limited.headers.get('ratelimit-policy'), '10;w=60');
        assert.equal(limited.headers.get('retry-after'), '37');
        assert.equal(limited.headers.get('cache-control'), 'no-store');
        assert.equal(
          limited.headers.get('access-control-allow-origin'),
          EXT_ORIGIN
        );
        const expose =
          limited.headers.get('access-control-expose-headers') ?? '';
        assert.match(expose, /Retry-After/);
        assert.match(expose, /RateLimit-Limit/);
        assert.match(expose, /RateLimit-Reset/);
        assert.match(expose, /RateLimit-Policy/);
        const body = (await limited.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
      } finally {
        Date.now = origDateNow;
      }
    });

    it('DELETE /extension/submitter emits RateLimit-Limit: 10 and accurate reset/Retry-After', async () => {
      const submitterRoute = await import('../extension/submitter/route');
      rpcFetchResponder = () => ({
        kind: 'response',
        status: 200,
        body: '0',
      });

      const origDateNow = Date.now;
      let fakeNow = origDateNow() + 100_000;
      Date.now = () => fakeNow;
      try {
        const ip = uniqueIp();
        for (let i = 0; i < 10; i += 1) {
          const res = await submitterRoute.DELETE(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'DELETE',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': ip,
              },
              body: JSON.stringify({ submitterId: SUBMITTER_ID }),
            })
          );
          assert.equal(res.status, 200, `delete ${i + 1} should succeed`);
        }

        // Advance 19s into the 60s window -> 41s remaining.
        fakeNow += 19_000;
        const limited = await submitterRoute.DELETE(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'DELETE',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': ip,
            },
            body: JSON.stringify({ submitterId: SUBMITTER_ID }),
          })
        );
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('ratelimit-limit'), '10');
        assert.equal(limited.headers.get('ratelimit-remaining'), '0');
        assert.equal(limited.headers.get('ratelimit-reset'), '41');
        assert.equal(limited.headers.get('ratelimit-policy'), '10;w=60');
        assert.equal(limited.headers.get('retry-after'), '41');
        assert.equal(limited.headers.get('cache-control'), 'no-store');
        assert.equal(
          limited.headers.get('access-control-allow-origin'),
          EXT_ORIGIN
        );
        const expose =
          limited.headers.get('access-control-expose-headers') ?? '';
        assert.match(expose, /RateLimit-Policy/);
        const body = (await limited.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
      } finally {
        Date.now = origDateNow;
      }
    });

    it('POST /extension/observation emits RateLimit-Limit: 60 and accurate reset/Retry-After', async () => {
      const observationRoute = await import('../extension/observation/route');
      rpcFetchResponder = () => ({
        kind: 'response',
        status: 200,
        body: JSON.stringify({ status: 'quarantined' }),
      });

      const origDateNow = Date.now;
      let fakeNow = origDateNow() + 200_000;
      Date.now = () => fakeNow;
      try {
        const ip = uniqueIp();
        const validObs = makeValidObservation();
        for (let i = 0; i < 60; i += 1) {
          const res = await observationRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/observation', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'content-type': 'application/json',
                'x-forwarded-for': ip,
              },
              body: JSON.stringify({
                submitterId: SUBMITTER_ID,
                observation: validObs,
              }),
            })
          );
          assert.equal(res.status, 200, `observation ${i + 1} should succeed`);
        }

        // Advance 15s into the 60s window -> 45s remaining.
        fakeNow += 15_000;
        const limited = await observationRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/observation', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': ip,
            },
            body: JSON.stringify({
              submitterId: SUBMITTER_ID,
              observation: validObs,
            }),
          })
        );
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('ratelimit-limit'), '60');
        assert.equal(limited.headers.get('ratelimit-remaining'), '0');
        assert.equal(limited.headers.get('ratelimit-reset'), '45');
        assert.equal(limited.headers.get('ratelimit-policy'), '60;w=60');
        assert.equal(limited.headers.get('retry-after'), '45');
        assert.equal(limited.headers.get('cache-control'), 'no-store');
        assert.equal(
          limited.headers.get('access-control-allow-origin'),
          EXT_ORIGIN
        );
        const expose =
          limited.headers.get('access-control-expose-headers') ?? '';
        assert.match(expose, /RateLimit-Policy/);
        const body = (await limited.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
      } finally {
        Date.now = origDateNow;
      }
    });

    it('POST /extension/submitter omits RateLimit-* on SQLSTATE 54000 for submitter and network limits', async () => {
      const submitterRoute = await import('../extension/submitter/route');
      const cases = [
        { details: 'submitter', retryAfter: '60' },
        { details: 'network', retryAfter: '3600' },
      ];
      await withQuietConsole(async () => {
        for (const c of cases) {
          rpcFetchResponder = () => ({
            kind: 'response',
            status: 500,
            body: JSON.stringify({ code: '54000', details: c.details }),
          });
          const res = await submitterRoute.POST(
            new Request('https://rate.vn/api/v1/rate/extension/submitter', {
              method: 'POST',
              headers: {
                origin: EXT_ORIGIN,
                'x-forwarded-for': uniqueIp(),
              },
            })
          );
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), c.retryAfter);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('ratelimit-limit'), null);
          assert.equal(res.headers.get('ratelimit-remaining'), null);
          assert.equal(res.headers.get('ratelimit-reset'), null);
          assert.equal(res.headers.get('ratelimit-policy'), null);
          assert.equal(
            res.headers.get('access-control-expose-headers'),
            'Retry-After'
          );
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            EXT_ORIGIN
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Too many requests; try again later.',
            code: 'RATE_LIMIT_EXCEEDED',
          });
        }
      });
    });
  });
});
