/**
 * DOS/Rate#5415 (Wave 151): validate PostgREST RPC envelopes, 204-on-POST,
 * non-integer counts, deadlock retry gating, getter-defined thenables,
 * deterministic selectIn chunking / fail-closed row validation, and CLI
 * rate_worker auth + signOut cleanup in `review-values.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  DEADLOCK_ATTEMPTS,
  runReviewValuesJob,
  selectIn,
  storeBatch,
  validateFetchedPlainRows,
  validateWorkerAuthResponse,
  withRateWorkerSession,
  type RateWorkerAuthClient,
  type ReviewValueWrite,
  type ValueListingRow,
  type ValueReviewRow,
} from '../jobs/review-values.js';
import type { RateSupabaseClient } from '../types.js';

const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_ONE = 'a0000000-0000-4000-8000-000000000001';
const REVIEW_1 = 'd0000000-0000-4000-8000-000000000001';

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom on ${key}`);
    },
  });
  return target;
}

function withWriteOnlyAccessor<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    set() {
      // Write-only accessor with undefined getter.
    },
  });
  return target;
}

class CustomEnvelope {
  error: null = null;
  data: unknown = 1;
  status = 200;
}

class CustomRow {
  id = 'l-custom';
  cluster_id = MASTER_ONE;
  origin = 'crawl';
}

class PrototypeAccessorThenable {
  constructor(
    private readonly result: unknown,
    private readonly rejectWith?: unknown
  ) {}

  get then(): (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => void {
    const res = this.result;
    const err = this.rejectWith;
    return (onFulfilled, onRejected) => {
      if (err !== undefined) {
        onRejected(err);
      } else {
        onFulfilled(res);
      }
    };
  }
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

function makeWriteRow(id = REVIEW_1): ReviewValueWrite {
  return {
    id,
    score: 50,
    breakdown: {
      version: 1,
      score: 50,
      tier: 'helpful',
      gated: false,
      depth: 'detailed',
      depthScore: 30,
      completeness: 20,
      weightCompleteness: 20,
      evidence: 0,
      trust: 0,
      gaps: ['photo'],
    } as unknown as ReviewValueWrite['breakdown'],
    edited_at: null,
  };
}

function makeReview(id = REVIEW_1, product_id = 'l-1'): ValueReviewRow {
  return {
    id,
    product_id,
    item_id: null,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    rating_star: 5,
    rating_exact: null,
    comment: 'Pin dung het mot ngay ruoi, man hinh sang ro ngoai nang, camera chup dem on.',
    verdict: null,
    criteria_ratings: null,
    criteria_version: null,
    images: null,
    is_verified_buyer: true,
    upvotes: 0,
    downvotes: 0,
    value_tier: null,
    edited_at: null,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
  };
}

function makeRpcClient(handler: () => unknown): {
  client: RateSupabaseClient;
  getCalls: () => number;
} {
  let calls = 0;
  const client = {
    rpc: () => {
      calls += 1;
      return handler();
    },
  };
  return {
    client: client as unknown as RateSupabaseClient,
    getCalls: () => calls,
  };
}

const HOSTILE_RPC_STATUSES: unknown[] = [
  0,
  -0,
  -1,
  99,
  100,
  101,
  199,
  201,
  202,
  203,
  204,
  205,
  207,
  299,
  300,
  301,
  302,
  304,
  400,
  401,
  403,
  404,
  409,
  422,
  429,
  500,
  502,
  503,
  504,
  200.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  '200',
  null,
  true,
  false,
  {},
];

const INVALID_RPC_COUNTS: unknown[] = [
  null,
  undefined,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  '0',
  '1',
  '',
  true,
  false,
  [],
  [1],
  {},
  { valueOf: () => 42 },
  0n,
  Symbol('count'),
];

const FALSY_NON_NULL_ERRORS: unknown[] = [false, '', 0, -0, Number.NaN, 0n];

describe('review-values Wave 151 PostgREST RPC envelope & deadlock validation (#5415)', () => {
  it('accepts valid RPC envelopes with undefined, 200, or 206 status and strict non-negative safe integers', async () => {
    const validCases: Array<{ envelope: unknown; expected: number }> = [
      { envelope: { data: 0, error: null }, expected: 0 },
      { envelope: { data: 1, error: null, status: undefined }, expected: 1 },
      { envelope: { data: 5, error: null, status: 200 }, expected: 5 },
      { envelope: { data: 12, error: null, status: 206 }, expected: 12 },
      {
        envelope: { data: Number.MAX_SAFE_INTEGER, error: null, status: 200 },
        expected: Number.MAX_SAFE_INTEGER,
      },
      { envelope: { data: 3 }, expected: 3 },
      { envelope: nullProto({ data: 2, error: null, status: 200 }), expected: 2 },
    ];

    await withPollutedObjectPrototype(
      {
        error: { code: '99999', message: 'polluted error' },
        status: 500,
        data: 'polluted',
      },
      async () => {
        for (const tc of validCases) {
          const { client, getCalls } = makeRpcClient(() => Promise.resolve(tc.envelope));
          const count = await storeBatch(client, [makeWriteRow()], async () => {});
          assert.equal(count, tc.expected);
          assert.equal(getCalls(), 1);
        }
      }
    );
  });

  it('fails closed on all hostile HTTP statuses including 204, 205, 1xx, 201-203, 3xx, 4xx, 429, 5xx, 0, -0, and non-integers', async () => {
    for (const status of HOSTILE_RPC_STATUSES) {
      const { client, getCalls } = makeRpcClient(() =>
        Promise.resolve({ data: 1, error: null, status })
      );
      await assert.rejects(
        () => storeBatch(client, [makeWriteRow()], async () => {}),
        /store_review_values \(no code\): PostgREST returned (?:HTTP status|invalid HTTP status)/,
        `expected status ${String(status)} to fail closed`
      );
      assert.equal(getCalls(), 1);
    }
  });

  it('requires data to be a strict non-negative safe integer count instead of coercing null/undefined/NaN/objects to 0', async () => {
    for (const badData of INVALID_RPC_COUNTS) {
      const { client, getCalls } = makeRpcClient(() =>
        Promise.resolve({ data: badData, error: null, status: 200 })
      );
      await assert.rejects(
        () => storeBatch(client, [makeWriteRow()], async () => {}),
        /store_review_values \(no code\): PostgREST RPC returned invalid stored count/,
        `expected invalid data (${typeof badData === 'symbol' ? 'symbol' : String(badData)}) to fail closed`
      );
      assert.equal(getCalls(), 1);
    }
  });

  it('fails closed on malformed, non-plain, empty, own __proto__, Proxy, falsy-error, throwing-getter, and write-only accessor envelopes', async () => {
    const { proxy: revokedProxy, revoke } = Proxy.revocable({ data: 1, error: null }, {});
    revoke();

    const throwingOwnKeysProxy = new Proxy(
      { data: 1, error: null },
      {
        ownKeys() {
          throw new Error('ownKeys exploded');
        },
      }
    );
    const throwingGetProtoProxy = new Proxy(
      { data: 1, error: null },
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf exploded');
        },
      }
    );
    const throwingGetTrapProxy = new Proxy(
      { data: 1, error: null },
      {
        get(target, prop, receiver) {
          if (prop === 'data') throw new Error('get trap exploded');
          return Reflect.get(target, prop, receiver);
        },
      }
    );

    const ownProtoEnvelope = JSON.parse('{"__proto__":{"evil":true},"data":1,"error":null}');

    const hostileEnvelopes: Array<{ label: string; value: unknown; raw?: boolean }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'number', value: 1 },
      { label: 'string', value: 'ok' },
      { label: 'boolean', value: true },
      { label: 'array', value: [1] },
      { label: 'Date', value: new Date() },
      { label: 'Map', value: new Map() },
      { label: 'Set', value: new Set() },
      { label: 'custom class', value: new CustomEnvelope() },
      { label: 'empty object', value: {} },
      { label: 'missing data', value: { error: null, status: 200 } },
      { label: 'own __proto__', value: ownProtoEnvelope },
      { label: 'revoked Proxy', value: revokedProxy, raw: true },
      { label: 'Proxy throwing ownKeys', value: throwingOwnKeysProxy },
      { label: 'Proxy throwing getPrototypeOf', value: throwingGetProtoProxy },
      { label: 'Proxy throwing get(data)', value: throwingGetTrapProxy },
      { label: 'throwing error getter', value: withThrowingGetter({ data: 1 }, 'error') },
      { label: 'throwing data getter', value: withThrowingGetter({ error: null }, 'data') },
      {
        label: 'throwing status getter',
        value: withThrowingGetter({ data: 1, error: null }, 'status'),
      },
      { label: 'write-only error accessor', value: withWriteOnlyAccessor({ data: 1 }, 'error') },
      { label: 'write-only data accessor', value: withWriteOnlyAccessor({ error: null }, 'data') },
      {
        label: 'write-only status accessor',
        value: withWriteOnlyAccessor({ data: 1, error: null }, 'status'),
      },
      ...FALSY_NON_NULL_ERRORS.map(errVal => ({
        label: `falsy error (${Object.is(errVal, -0) ? '-0' : String(errVal)})`,
        value: { data: 1, error: errVal, status: 200 },
      })),
      { label: 'symbol error', value: { data: 1, error: Symbol('err'), status: 200 } },
      { label: 'Date error', value: { data: 1, error: new Date(), status: 500 } },
      { label: 'array error', value: { data: 1, error: ['bad'], status: 500 } },
      {
        label: 'error with details fallback',
        value: { data: null, error: { message: '', details: 'constraint failed' }, status: 400 },
      },
      {
        label: 'error with code fallback',
        value: { data: null, error: { message: '', code: '22023' }, status: 400 },
      },
      {
        label: 'error with write-only message',
        value: { data: null, error: withWriteOnlyAccessor({}, 'message'), status: 500 },
      },
    ];

    await withPollutedObjectPrototype(
      {
        data: 1,
        error: null,
        status: 200,
      },
      async () => {
        for (const item of hostileEnvelopes) {
          const { client, getCalls } = makeRpcClient(() =>
            item.raw ? item.value : Promise.resolve(item.value)
          );
          await assert.rejects(
            () => storeBatch(client, [makeWriteRow()], async () => {}),
            /store_review_values/,
            `expected ${item.label} to fail closed`
          );
          assert.equal(getCalls(), 1, `expected no retry for ${item.label}`);
        }
      }
    );
  });

  it('retries 40P01 deadlock only on valid non-contradictory error envelopes and never on contradictory 2xx/data/malformed envelopes', async () => {
    // Valid deadlock envelopes (status 500, status 400, omitted status, omitted data) retry cleanly.
    for (const validDeadlock of [
      { data: null, error: { code: '40P01', message: 'deadlock detected' }, status: 500 },
      { data: null, error: { code: '40P01', message: 'deadlock detected' }, status: 400 },
      { data: null, error: { code: '40P01', message: 'deadlock detected' } },
      { error: { code: '40P01', message: 'deadlock detected' } },
    ]) {
      let attempt = 0;
      const waits: number[] = [];
      const { client, getCalls } = makeRpcClient(() => {
        attempt += 1;
        return Promise.resolve(attempt < 2 ? validDeadlock : { data: 1, error: null, status: 200 });
      });
      const stored = await storeBatch(client, [makeWriteRow()], async ms => {
        waits.push(ms);
      });
      assert.equal(stored, 1);
      assert.equal(getCalls(), 2);
      assert.deepEqual(waits, [250]);
    }

    // Exhausting DEADLOCK_ATTEMPTS stops after 4 attempts.
    {
      const waits: number[] = [];
      const { client, getCalls } = makeRpcClient(() =>
        Promise.resolve({
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 500,
        })
      );
      await assert.rejects(
        () =>
          storeBatch(client, [makeWriteRow()], async ms => {
            waits.push(ms);
          }),
        /store_review_values \(40P01\): deadlock detected/
      );
      assert.equal(getCalls(), DEADLOCK_ATTEMPTS);
      assert.deepEqual(waits, [250, 500, 1000]);
    }

    // Contradictory or malformed 40P01 envelopes MUST fail immediately with 0 retries.
    const contradictoryDeadlocks: Array<{ label: string; envelope: unknown; pattern: RegExp }> = [
      {
        label: '200 + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 200,
        },
        pattern: /contradictory HTTP 200 with error/,
      },
      {
        label: '206 + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 206,
        },
        pattern: /contradictory HTTP 206 with error/,
      },
      {
        label: '204 + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 204,
        },
        pattern: /contradictory HTTP 204 with error/,
      },
      {
        label: 'non-null data + 40P01 error (with 500)',
        envelope: {
          data: 1,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 500,
        },
        pattern: /contradictory data with error/,
      },
      {
        label: 'non-null data + 40P01 error (no status)',
        envelope: {
          data: 0,
          error: { code: '40P01', message: 'deadlock detected' },
        },
        pattern: /contradictory data with error/,
      },
      {
        label: '302 redirect status + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 302,
        },
        pattern: /invalid error HTTP status/,
      },
      {
        label: '0 status + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: 0,
        },
        pattern: /invalid error HTTP status/,
      },
      {
        label: '-0 status + 40P01 error',
        envelope: {
          data: null,
          error: { code: '40P01', message: 'deadlock detected' },
          status: -0,
        },
        pattern: /invalid error HTTP status/,
      },
      {
        label: 'throwing status getter + 40P01 error',
        envelope: withThrowingGetter(
          { data: null, error: { code: '40P01', message: 'deadlock detected' } },
          'status'
        ),
        pattern: /invalid error HTTP status/,
      },
      {
        label: 'write-only status accessor + 40P01 error',
        envelope: withWriteOnlyAccessor(
          { data: null, error: { code: '40P01', message: 'deadlock detected' } },
          'status'
        ),
        pattern: /invalid error HTTP status/,
      },
      {
        label: 'throwing data getter + 40P01 error',
        envelope: withThrowingGetter(
          { error: { code: '40P01', message: 'deadlock detected' }, status: 500 },
          'data'
        ),
        pattern: /contradictory data with error/,
      },
      {
        label: 'write-only data accessor + 40P01 error',
        envelope: withWriteOnlyAccessor(
          { error: { code: '40P01', message: 'deadlock detected' }, status: 500 },
          'data'
        ),
        pattern: /contradictory data with error/,
      },
      {
        label: 'non-plain Error instance with 40P01',
        envelope: {
          data: null,
          error: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
          status: 500,
        },
        pattern: /40P01.*deadlock detected/,
      },
      {
        label: 'own __proto__ on 40P01 error object',
        envelope: {
          data: null,
          error: JSON.parse('{"__proto__":{},"code":"40P01","message":"deadlock detected"}'),
          status: 500,
        },
        pattern: /40P01.*deadlock detected/,
      },
      {
        label: 'throwing message getter on 40P01 error object',
        envelope: {
          data: null,
          error: withThrowingGetter({ code: '40P01' }, 'message'),
          status: 500,
        },
        pattern: /40P01/,
      },
    ];

    for (const tc of contradictoryDeadlocks) {
      let waited = false;
      const { client, getCalls } = makeRpcClient(() => Promise.resolve(tc.envelope));
      await assert.rejects(
        () =>
          storeBatch(client, [makeWriteRow()], async () => {
            waited = true;
          }),
        tc.pattern,
        `expected ${tc.label} to fail closed without retry`
      );
      assert.equal(getCalls(), 1, `expected 0 retries for ${tc.label}`);
      assert.equal(waited, false, `expected wait not called for ${tc.label}`);
    }
  });

  it('supports getter-defined thenables and isolates resolved envelopes in awaitQueryResult', async () => {
    // Prototype getter-defined thenable resolves cleanly.
    const protoClient = makeRpcClient(
      () => new PrototypeAccessorThenable({ data: 4, error: null, status: 200 })
    );
    assert.equal(await storeBatch(protoClient.client, [makeWriteRow()], async () => {}), 4);

    // Own getter-defined thenable resolves cleanly.
    const ownGetterThenable = {};
    Object.defineProperty(ownGetterThenable, 'then', {
      configurable: true,
      get() {
        return (onFulfilled: (v: unknown) => void) => {
          onFulfilled({ data: 7, error: null, status: 200 });
        };
      },
    });
    const ownClient = makeRpcClient(() => ownGetterThenable);
    assert.equal(await storeBatch(ownClient.client, [makeWriteRow()], async () => {}), 7);

    // Non-thenable plain envelope resolves directly.
    const syncClient = makeRpcClient(() => ({ data: 2, error: null, status: 200 }));
    assert.equal(await storeBatch(syncClient.client, [makeWriteRow()], async () => {}), 2);

    // Throwing then getter fails closed.
    const throwingThen = withThrowingGetter({}, 'then');
    const throwingThenClient = makeRpcClient(() => throwingThen);
    await assert.rejects(
      () => storeBatch(throwingThenClient.client, [makeWriteRow()], async () => {}),
      /malformed response envelope/
    );

    // Write-only then accessor fails closed.
    const writeOnlyThen = withWriteOnlyAccessor({}, 'then');
    const writeOnlyThenClient = makeRpcClient(() => writeOnlyThen);
    await assert.rejects(
      () => storeBatch(writeOnlyThenClient.client, [makeWriteRow()], async () => {}),
      /malformed response envelope/
    );

    // Resolved envelope carrying an accessor then trap fails closed instead of triggering assimilation.
    const trappedEnvelope: Record<string, unknown> = { data: 1, error: null, status: 200 };
    Object.defineProperty(trappedEnvelope, 'then', {
      configurable: true,
      get() {
        return undefined;
      },
    });
    const trappedClient = makeRpcClient(() => Promise.resolve(trappedEnvelope));
    await assert.rejects(
      () => storeBatch(trappedClient.client, [makeWriteRow()], async () => {}),
      /malformed response envelope/
    );

    // Proxy whose getPrototypeOf throws fails closed.
    const hostileThenableProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap exploded');
        },
      }
    );
    const hostileProxyClient = makeRpcClient(() => hostileThenableProxy);
    await assert.rejects(
      () => storeBatch(hostileProxyClient.client, [makeWriteRow()], async () => {}),
      /malformed response envelope/
    );
  });

  it('fails closed with real @supabase/supabase-js on empty-body 404 (rewritten to 204), 204, 205, null/non-integer RPC payloads, and retries real 500 40P01', async () => {
    const runRealRpc = async (
      responder: (attempt: number) => Response
    ): Promise<{ result?: number; error?: unknown; requests: number }> => {
      let requests = 0;
      const client = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () => {
            requests += 1;
            return responder(requests);
          },
        },
      }).schema('rate');
      try {
        const result = await storeBatch(
          client as unknown as RateSupabaseClient,
          [makeWriteRow()],
          async () => {}
        );
        return { result, requests };
      } catch (error) {
        return { error, requests };
      }
    };

    // Empty-body HTTP 404 on POST /rpc/store_review_values (rewritten to status 204 by postgrest-js).
    const empty404 = await runRealRpc(() => new Response('', { status: 404 }));
    assert.ok(empty404.error instanceof Error);
    assert.match(empty404.error.message, /HTTP status 204/);
    assert.equal(empty404.requests, 1);

    // Explicit HTTP 204 on POST /rpc/store_review_values.
    const explicit204 = await runRealRpc(() => new Response(null, { status: 204 }));
    assert.ok(explicit204.error instanceof Error);
    assert.match(explicit204.error.message, /HTTP status 204/);
    assert.equal(explicit204.requests, 1);

    // HTTP 205 Reset Content.
    const status205 = await runRealRpc(() => new Response(null, { status: 205 }));
    assert.ok(status205.error instanceof Error);
    assert.match(status205.error.message, /HTTP status 205/);
    assert.equal(status205.requests, 1);

    // HTTP 200 with null / [] / {} / "1" / -1 / 1.5 JSON bodies.
    for (const body of ['null', '[]', '{}', '"1"', '-1', '1.5']) {
      const badBody = await runRealRpc(
        () =>
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      );
      assert.ok(badBody.error instanceof Error, `expected body ${body} to fail closed`);
      assert.match(badBody.error.message, /invalid stored count/);
      assert.equal(badBody.requests, 1);
    }

    // Real HTTP 500 40P01 deadlock followed by HTTP 200 integer count retries once and succeeds.
    const retried = await runRealRpc(attempt =>
      attempt === 1
        ? new Response(JSON.stringify({ code: '40P01', message: 'deadlock detected' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(JSON.stringify(3), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    );
    assert.equal(retried.error, undefined);
    assert.equal(retried.result, 3);
    assert.equal(retried.requests, 2);

    // Real runReviewValuesJob fails closed when POST /rpc/store_review_values returns empty 404.
    const tables: Record<string, Array<Record<string, unknown>>> = {
      reviews: [makeReview() as unknown as Record<string, unknown>],
      review_points: [],
      review_values: [],
      products: [{ id: 'l-1', cluster_id: MASTER_ONE, origin: 'crawl', item_id: null }],
      master_products: [
        {
          id: MASTER_ONE,
          category_id: CAT_PHONES,
          item_id: null,
          rating_score: null,
          rating_weight_sum: 0,
          criteria_scores: {},
        },
      ],
      categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
    };
    const jobClient = createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async input => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsedUrl = new URL(reqUrl);
          if (parsedUrl.pathname.endsWith('/rpc/store_review_values')) {
            return new Response('', { status: 404 });
          }
          const idParams = [
            ...parsedUrl.searchParams.getAll('id'),
            ...parsedUrl.searchParams.getAll('review_id'),
          ];
          if (idParams.some(v => v.startsWith('gt.'))) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const table = parsedUrl.pathname.split('/').pop() ?? '';
          return new Response(JSON.stringify(tables[table] ?? []), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    }).schema('rate');

    await assert.rejects(
      () => runReviewValuesJob(jobClient as unknown as RateSupabaseClient, { apply: true }),
      /store_review_values \(no code\): PostgREST returned HTTP status 204/
    );
  });
});

describe('review-values Wave 151 selectIn deterministic sorting & fail-closed row validation (#5415)', () => {
  it('deduplicates, filters unsafe control-char/empty IDs, and sorts IDs deterministically across chunks', async () => {
    const rawIds = Array.from({ length: 320 }, (_, i) => `id-${String(320 - i).padStart(4, '0')}`);
    const shuffledInput = [
      rawIds[10]!,
      '',
      'bad\nid',
      'bad\u0000id',
      ...rawIds,
      rawIds[0]!,
      rawIds[319]!,
    ];

    const seenChunks: string[][] = [];
    const mockClient = {
      from: () => {
        let currentIn: string[] = [];
        let hasGt = false;
        const builder = {
          select: () => builder,
          in: (_col: string, vals: string[]) => {
            currentIn = [...vals];
            return builder;
          },
          gt: () => {
            hasGt = true;
            return builder;
          },
          order: () => builder,
          limit: () => {
            if (!hasGt) {
              seenChunks.push(currentIn);
              return Promise.resolve({
                data: currentIn.map(id => ({ id })),
                error: null,
                status: 200,
              });
            }
            return Promise.resolve({ data: [], error: null, status: 200 });
          },
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    const rows = await selectIn<{ id: string }>(mockClient, 'products', 'id', 'id', shuffledInput);

    const expectedSorted = [...new Set(rawIds)].sort();
    assert.deepEqual(
      seenChunks.map(c => c.length),
      [150, 150, 20]
    );
    assert.deepEqual(seenChunks.flat(), expectedSorted);
    assert.deepEqual(
      rows.map(r => r.id),
      expectedSorted
    );
  });

  it('fails closed in selectIn and runReviewValuesJob when fetchByKey returns corrupted or non-plain rows', async () => {
    const validListing: ValueListingRow = {
      id: 'l-1',
      cluster_id: MASTER_ONE,
      origin: 'crawl',
      item_id: null,
    };

    const corruptedRows: Array<{ label: string; badRow: unknown }> = [
      { label: 'Date instance', badRow: new Date() },
      { label: 'null row', badRow: null },
      { label: 'primitive row', badRow: 'not-an-object' },
      { label: 'array row', badRow: ['l-1'] },
      { label: 'custom class instance', badRow: new CustomRow() },
      {
        label: 'own __proto__ row',
        badRow: JSON.parse('{"__proto__":{"polluted":true},"id":"l-0","origin":"crawl"}'),
      },
    ];

    for (const tc of corruptedRows) {
      const client = {
        from: () => {
          let hasGt = false;
          const builder = {
            select: () => builder,
            in: () => builder,
            gt: () => {
              hasGt = true;
              return builder;
            },
            order: () => builder,
            limit: () =>
              Promise.resolve({
                data: hasGt ? [] : [tc.badRow, validListing],
                error: null,
                status: 200,
              }),
          };
          return builder;
        },
      } as unknown as RateSupabaseClient;

      await assert.rejects(
        () => selectIn<ValueListingRow>(client, 'products', 'id', 'id', ['l-1']),
        /products: fetchByKey returned corrupted non-plain row at index 0/,
        `expected selectIn to fail closed on ${tc.label}`
      );
    }

    // End-to-end through runReviewValuesJob when products table returns a Date row.
    const jobTables: Record<string, unknown[]> = {
      reviews: [makeReview()],
      review_points: [],
      review_values: [],
      products: [new Date(), validListing],
      master_products: [
        {
          id: MASTER_ONE,
          category_id: CAT_PHONES,
          item_id: null,
          rating_score: null,
          rating_weight_sum: 0,
          criteria_scores: {},
        },
      ],
      categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
    };
    const jobClient = {
      from: (table: string) => {
        let hasGt = false;
        const builder = {
          select: () => builder,
          in: () => builder,
          is: () => builder,
          gt: () => {
            hasGt = true;
            return builder;
          },
          order: () => builder,
          limit: () =>
            Promise.resolve({
              data: hasGt ? [] : (jobTables[table] ?? []),
              error: null,
              status: 200,
            }),
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    await assert.rejects(
      () => runReviewValuesJob(jobClient),
      /products: fetchByKey returned corrupted non-plain row at index 0/
    );
  });

  it('fails closed on throwing array slots, write-only slots, sparse holes, non-arrays, and oversized arrays returned by fetchByKey', async () => {
    const throwingSlotArray = [{ id: 'ok' }];
    Object.defineProperty(throwingSlotArray, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('slot 0 exploded');
      },
    });

    await assert.rejects(
      () =>
        selectIn(
          {} as unknown as RateSupabaseClient,
          'products',
          'id',
          'id',
          ['l-1'],
          'id',
          q => q,
          async () => throwingSlotArray as never
        ),
      /products: fetchByKey returned throwing row at index 0/
    );

    const writeOnlySlotArray = [{ id: 'ok' }];
    Object.defineProperty(writeOnlySlotArray, 0, {
      configurable: true,
      enumerable: true,
      set() {},
    });
    assert.throws(
      () => validateFetchedPlainRows(writeOnlySlotArray, 'products'),
      /products: fetchByKey returned write-only row at index 0/
    );

    const sparseArray = new Array<Record<string, unknown>>(2);
    sparseArray[1] = { id: 'l-1' };
    assert.throws(
      () => validateFetchedPlainRows(sparseArray, 'products'),
      /products: fetchByKey returned sparse row at index 0/
    );

    assert.throws(
      () => validateFetchedPlainRows({ 0: { id: 'l-1' }, length: 1 }, 'products'),
      /products: fetchByKey returned non-array rows/
    );

    const throwingLengthProxy = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('length exploded');
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.throws(
      () => validateFetchedPlainRows(throwingLengthProxy, 'products'),
      /products: fetchByKey returned unreadable rows length/
    );

    assert.throws(
      () => validateFetchedPlainRows(new Array(2_000_001), 'products'),
      /Catalog array exceeds maximum length 2000000/
    );

    // Valid plain and null-prototype rows pass cleanly.
    const valid = validateFetchedPlainRows<{ id: string }>(
      [{ id: 'a' }, nullProto({ id: 'b' })],
      'products'
    );
    assert.deepEqual(
      valid.map(r => r.id),
      ['a', 'b']
    );
  });
});

describe('review-values Wave 151 CLI rate_worker auth envelope & signOut helper (#5415)', () => {
  it('validateWorkerAuthResponse accepts valid plain and null-prototype rate_worker auth envelopes', async () => {
    await withPollutedObjectPrototype(
      {
        error: { message: 'polluted error' },
        status: 500,
        session: { access_token: 'polluted-token' },
        user: { role: 'rate_worker' },
        role: 'rate_worker',
        access_token: 'polluted-token',
      },
      () => {
        const plain = validateWorkerAuthResponse({
          data: {
            session: { access_token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig' },
            user: { id: 'u1', role: 'rate_worker' },
          },
          error: null,
        });
        assert.equal(plain.role, 'rate_worker');
        assert.equal(plain.session.access_token, 'eyJhbGciOiJIUzI1NiJ9.payload.sig');

        const with200 = validateWorkerAuthResponse({
          data: {
            session: { access_token: 'tok-200' },
            user: { id: 'u2', role: ' rate_worker ' },
          },
          error: null,
          status: 200,
        });
        assert.equal(with200.role, 'rate_worker');

        const with206 = validateWorkerAuthResponse({
          data: {
            session: { access_token: 'tok-206' },
            user: { id: 'u3', role: 'rate_worker' },
          },
          status: 206,
        });
        assert.equal(with206.role, 'rate_worker');

        const np = validateWorkerAuthResponse(
          nullProto({
            data: nullProto({
              session: nullProto({ access_token: 'tok-null-proto' }),
              user: nullProto({ role: 'rate_worker' }),
            }),
            error: null,
          })
        );
        assert.equal(np.role, 'rate_worker');
      }
    );
  });

  it('validateWorkerAuthResponse rejects malformed envelopes, bad statuses, falsy errors, invalid tokens, write-only/throwing accessors, and non-worker roles', async () => {
    const validSession = () => ({ access_token: 'valid.jwt.token' });
    const validUser = () => ({ id: 'u1', role: 'rate_worker' });

    const cases: Array<{ label: string; input: unknown; pattern: RegExp }> = [
      { label: 'null', input: null, pattern: /malformed auth response envelope/ },
      { label: 'array', input: [], pattern: /malformed auth response envelope/ },
      { label: 'Date', input: new Date(), pattern: /malformed auth response envelope/ },
      {
        label: 'custom class',
        input: new CustomEnvelope(),
        pattern: /malformed auth response envelope/,
      },
      {
        label: 'own __proto__ on root',
        input: JSON.parse(
          '{"__proto__":{},"data":{"session":{"access_token":"tok"},"user":{"role":"rate_worker"}},"error":null}'
        ),
        pattern: /malformed auth response envelope/,
      },
      {
        label: 'own __proto__ on data',
        input: {
          data: JSON.parse(
            '{"__proto__":{},"session":{"access_token":"tok"},"user":{"role":"rate_worker"}}'
          ),
          error: null,
        },
        pattern: /malformed auth data/,
      },
      {
        label: 'own __proto__ on session',
        input: {
          data: {
            session: JSON.parse('{"__proto__":{},"access_token":"tok"}'),
            user: validUser(),
          },
          error: null,
        },
        pattern: /no session/,
      },
      {
        label: 'own __proto__ on user',
        input: {
          data: {
            session: validSession(),
            user: JSON.parse('{"__proto__":{},"role":"rate_worker"}'),
          },
          error: null,
        },
        pattern: /missing or malformed auth user/,
      },
      {
        label: 'auth error message',
        input: {
          data: { session: null, user: null },
          error: { message: 'Invalid login credentials' },
        },
        pattern: /Invalid login credentials/,
      },
      ...FALSY_NON_NULL_ERRORS.map(errVal => ({
        label: `falsy error (${Object.is(errVal, -0) ? '-0' : String(errVal)})`,
        input: { data: { session: validSession(), user: validUser() }, error: errVal },
        pattern: /Sign-in as the rate_worker user failed/,
      })),
      {
        label: 'HTTP 204 status',
        input: { data: { session: validSession(), user: validUser() }, error: null, status: 204 },
        pattern: /HTTP status 204/,
      },
      {
        label: 'HTTP 205 status',
        input: { data: { session: validSession(), user: validUser() }, error: null, status: 205 },
        pattern: /HTTP status 205/,
      },
      {
        label: 'HTTP 201 status',
        input: { data: { session: validSession(), user: validUser() }, error: null, status: 201 },
        pattern: /HTTP status 201/,
      },
      {
        label: 'HTTP 500 status',
        input: { data: { session: validSession(), user: validUser() }, error: null, status: 500 },
        pattern: /HTTP status 500/,
      },
      {
        label: 'missing data',
        input: { error: null },
        pattern: /missing auth data/,
      },
      {
        label: 'missing session',
        input: { data: { user: validUser() }, error: null },
        pattern: /no session/,
      },
      {
        label: 'missing access_token',
        input: { data: { session: {}, user: validUser() }, error: null },
        pattern: /missing session access_token/,
      },
      {
        label: 'empty access_token',
        input: { data: { session: { access_token: '' }, user: validUser() }, error: null },
        pattern: /invalid session access_token/,
      },
      {
        label: 'whitespace access_token',
        input: { data: { session: { access_token: '   ' }, user: validUser() }, error: null },
        pattern: /invalid session access_token/,
      },
      {
        label: 'space inside access_token',
        input: { data: { session: { access_token: 'tok en' }, user: validUser() }, error: null },
        pattern: /invalid session access_token/,
      },
      {
        label: 'control char inside access_token',
        input: { data: { session: { access_token: 'tok\nen' }, user: validUser() }, error: null },
        pattern: /invalid session access_token/,
      },
      {
        label: 'lone surrogate inside access_token',
        input: {
          data: { session: { access_token: 'tok\uD800en' }, user: validUser() },
          error: null,
        },
        pattern: /invalid session access_token/,
      },
      {
        label: 'non-string access_token',
        input: { data: { session: { access_token: 12345 }, user: validUser() }, error: null },
        pattern: /invalid session access_token/,
      },
      {
        label: 'missing user',
        input: { data: { session: validSession() }, error: null },
        pattern: /missing or malformed auth user/,
      },
      {
        label: 'authenticated role instead of rate_worker',
        input: { data: { session: validSession(), user: { role: 'authenticated' } }, error: null },
        pattern: /has role 'authenticated', not rate_worker/,
      },
      {
        label: 'empty role',
        input: { data: { session: validSession(), user: { role: '' } }, error: null },
        pattern: /has role '', not rate_worker/,
      },
      {
        label: 'control char in role',
        input: { data: { session: validSession(), user: { role: 'rate_worker\n' } }, error: null },
        pattern: /not rate_worker/,
      },
      {
        label: 'lone surrogate in role',
        input: {
          data: { session: validSession(), user: { role: 'rate_worker\uD800' } },
          error: null,
        },
        pattern: /not rate_worker/,
      },
      {
        label: 'throwing error getter',
        input: withThrowingGetter(
          { data: { session: validSession(), user: validUser() } },
          'error'
        ),
        pattern: /error getter threw/,
      },
      {
        label: 'write-only error accessor',
        input: withWriteOnlyAccessor(
          { data: { session: validSession(), user: validUser() } },
          'error'
        ),
        pattern: /write-only accessor/,
      },
      {
        label: 'throwing data getter',
        input: withThrowingGetter({ error: null }, 'data'),
        pattern: /data getter threw/,
      },
      {
        label: 'write-only data accessor',
        input: withWriteOnlyAccessor({ error: null }, 'data'),
        pattern: /write-only accessor/,
      },
      {
        label: 'throwing session getter',
        input: { data: withThrowingGetter({ user: validUser() }, 'session'), error: null },
        pattern: /session getter threw/,
      },
      {
        label: 'write-only session accessor',
        input: { data: withWriteOnlyAccessor({ user: validUser() }, 'session'), error: null },
        pattern: /write-only accessor/,
      },
      {
        label: 'throwing access_token getter',
        input: {
          data: { session: withThrowingGetter({}, 'access_token'), user: validUser() },
          error: null,
        },
        pattern: /access_token getter threw/,
      },
      {
        label: 'write-only access_token accessor',
        input: {
          data: { session: withWriteOnlyAccessor({}, 'access_token'), user: validUser() },
          error: null,
        },
        pattern: /write-only accessor/,
      },
      {
        label: 'throwing user getter',
        input: { data: withThrowingGetter({ session: validSession() }, 'user'), error: null },
        pattern: /user getter threw/,
      },
      {
        label: 'write-only user accessor',
        input: { data: withWriteOnlyAccessor({ session: validSession() }, 'user'), error: null },
        pattern: /write-only accessor/,
      },
      {
        label: 'throwing role getter',
        input: {
          data: { session: validSession(), user: withThrowingGetter({}, 'role') },
          error: null,
        },
        pattern: /role getter threw/,
      },
      {
        label: 'write-only role accessor',
        input: {
          data: { session: validSession(), user: withWriteOnlyAccessor({}, 'role') },
          error: null,
        },
        pattern: /write-only accessor/,
      },
    ];

    for (const tc of cases) {
      assert.throws(
        () => validateWorkerAuthResponse(tc.input),
        tc.pattern,
        `expected ${tc.label} to throw`
      );
    }
  });

  it('withRateWorkerSession validates signInWithPassword, supports real SupabaseClient and getter-thenables, and always runs signOut cleanup without masking errors', async () => {
    // 1. Happy path with prototype getter-thenable auth methods.
    let signOutCount = 0;
    const getterAuthClient: RateWorkerAuthClient = {
      auth: {
        signInWithPassword: () =>
          new PrototypeAccessorThenable({
            data: {
              session: { access_token: 'tok-ok' },
              user: { id: 'u1', role: 'rate_worker' },
            },
            error: null,
          }),
        signOut: () => {
          signOutCount += 1;
          return new PrototypeAccessorThenable({ error: null });
        },
      },
    };
    const out = await withRateWorkerSession(
      getterAuthClient,
      { email: 'worker@rate.vn', password: 'secret' },
      auth => {
        assert.equal(auth.role, 'rate_worker');
        return 'done';
      }
    );
    assert.equal(out, 'done');
    assert.equal(signOutCount, 1);

    // 2. Wrong role triggers signOut cleanup and preserves the role error even if signOut rejects.
    let wrongRoleSignOuts = 0;
    const wrongRoleClient: RateWorkerAuthClient = {
      auth: {
        signInWithPassword: async () => ({
          data: {
            session: { access_token: 'tok-wrong-role' },
            user: { id: 'u2', role: 'authenticated' },
          },
          error: null,
        }),
        signOut: async () => {
          wrongRoleSignOuts += 1;
          throw new Error('signOut network failed');
        },
      },
    };
    let ranCallback = false;
    await assert.rejects(
      () =>
        withRateWorkerSession(
          wrongRoleClient,
          { email: 'worker@rate.vn', password: 'secret' },
          () => {
            ranCallback = true;
          }
        ),
      /has role 'authenticated', not rate_worker/
    );
    assert.equal(ranCallback, false);
    assert.equal(wrongRoleSignOuts, 1);

    // 3. Callback throw triggers signOut cleanup and preserves the callback error even if signOut throws synchronously.
    let syncThrowSignOuts = 0;
    const syncThrowSignOutClient: RateWorkerAuthClient = {
      auth: {
        signInWithPassword: async () => ({
          data: {
            session: { access_token: 'tok-cb-fail' },
            user: { id: 'u3', role: 'rate_worker' },
          },
          error: null,
        }),
        signOut: () => {
          syncThrowSignOuts += 1;
          throw new Error('sync signOut explosion');
        },
      },
    };
    await assert.rejects(
      () =>
        withRateWorkerSession(
          syncThrowSignOutClient,
          { email: 'worker@rate.vn', password: 'secret' },
          async () => {
            throw new Error('primary job failure');
          }
        ),
      /primary job failure/
    );
    assert.equal(syncThrowSignOuts, 1);

    // 4. Missing signOut / signInWithPassword / auth / credentials fail closed before signInWithPassword.
    let calledSignIn = false;
    await assert.rejects(
      () =>
        withRateWorkerSession(
          {
            auth: {
              signInWithPassword: async () => {
                calledSignIn = true;
                return { data: null, error: null };
              },
            },
          } as unknown as RateWorkerAuthClient,
          { email: 'worker@rate.vn', password: 'secret' },
          () => {}
        ),
      /method "signOut" is not available/
    );
    assert.equal(calledSignIn, false);

    await assert.rejects(
      () => withRateWorkerSession(getterAuthClient, { email: '   ', password: 'secret' }, () => {}),
      /missing credentials/
    );

    await assert.rejects(
      () =>
        withRateWorkerSession(
          getterAuthClient,
          withWriteOnlyAccessor({ email: 'worker@rate.vn' }, 'password') as unknown as {
            email: string;
            password: string;
          },
          () => {}
        ),
      /unreadable credentials/
    );

    // 5. Real @supabase/supabase-js createClient end-to-end signInWithPassword + signOut.
    const authPaths: string[] = [];
    const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async input => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsedUrl = new URL(reqUrl);
          authPaths.push(parsedUrl.pathname);
          if (parsedUrl.pathname.endsWith('/token')) {
            return new Response(
              JSON.stringify({
                access_token: 'real.jwt.token',
                token_type: 'bearer',
                expires_in: 3600,
                refresh_token: 'real-refresh-token',
                user: { id: 'worker-1', role: 'rate_worker', aud: 'authenticated' },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(null, { status: 204 });
        },
      },
    });
    const realOut = await withRateWorkerSession(
      realClient,
      { email: 'worker@rate.vn', password: 'secret' },
      auth => auth.role
    );
    assert.equal(realOut, 'rate_worker');
    assert.ok(authPaths.some(p => p.endsWith('/token')));
    assert.ok(authPaths.some(p => p.endsWith('/logout')));
  });
});
