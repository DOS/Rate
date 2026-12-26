/**
 * DOS/Rate#5231 (Wave 137): `refresh-item-rollups.ts` must fail closed across `readAll` (items +
 * variants) and `rpc('refresh_item_stats')` on malformed/non-plain envelopes, revoked proxies,
 * throwing `error`/`data`/`status` own-property getters, empty `{}` envelopes, invalid or outage
 * HTTP statuses (0, 1xx, 204 on reads, 205, 3xx, 4xx, 5xx, -0, NaN, non-integers, non-numbers),
 * non-array/unreadable `data` on reads, and `MAX_ROLLUP_PAGES` pagination overflow, while
 * preserving HTTP 200/201/206 reads, HTTP 204 void RPCs, status-omitted unit mocks, structured
 * PostgREST error formatting (`code`/`details`/`hint`), and partial-progress reporting.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  MAX_ROLLUP_PAGES,
  findStaleItemRollups,
  repairItemRollupsWith,
} from '../jobs/refresh-item-rollups.js';
import type { RateSupabaseClient } from '../types.js';

interface RecordedCall {
  readonly kind: 'table' | 'rpc';
  readonly target: string;
  readonly range?: readonly [number, number];
  readonly rpcArgs?: unknown;
  readonly callIndex: number;
}

type Responder = (call: RecordedCall) => unknown;

function makeClient(respond: Responder, opts?: { readonly syncReturn?: boolean }) {
  const calls: RecordedCall[] = [];
  const syncReturn = opts?.syncReturn === true;

  const client = {
    from(table: string) {
      let range: [number, number] | undefined;
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'gt', 'not', 'order']) {
        chain[name] = () => chain;
      }
      chain.range = (from: number, to: number) => {
        range = [from, to];
        const call: RecordedCall = {
          kind: 'table',
          target: table,
          range,
          callIndex: calls.length,
        };
        calls.push(call);
        if (syncReturn) {
          return respond(call);
        }
        return Promise.resolve().then(() => respond(call));
      };
      return chain;
    },
    rpc(name: string, rpcArgs?: unknown) {
      const call: RecordedCall = {
        kind: 'rpc',
        target: name,
        rpcArgs,
        callIndex: calls.length,
      };
      calls.push(call);
      if (syncReturn) {
        return respond(call);
      }
      return Promise.resolve().then(() => respond(call));
    },
  };

  return { client: client as unknown as RateSupabaseClient, calls };
}

const VALID_ITEMS = [
  { id: 'item-1', slug: 'slug-1', min_price: 0, max_price: 0, price_variant_count: 0 },
  { id: 'item-2', slug: 'slug-2', min_price: 0, max_price: 0, price_variant_count: 0 },
];

const VALID_VARIANTS = [
  { id: 'var-1', item_id: 'item-1', min_price: 100, max_price: 200 },
  { id: 'var-2', item_id: 'item-2', min_price: 300, max_price: 400 },
];

function makeStaleReadsResponder(onRpc: (call: RecordedCall) => unknown): Responder {
  return call => {
    if (call.kind === 'table' && call.target === 'items') {
      return { data: VALID_ITEMS, error: null, status: 200 };
    }
    if (call.kind === 'table' && call.target === 'master_products') {
      return { data: VALID_VARIANTS, error: null, status: 200 };
    }
    return onRpc(call);
  };
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function selfRevokingEnvelopeProxy(): unknown {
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

function unreadableProxy(): unknown {
  const refuse = () => {
    throw new TypeError('SECRET_PROXY_TRAP');
  };
  return new Proxy(
    {},
    { get: () => undefined, getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse }
  );
}

function throwingOwnDescProxy(): unknown {
  return new Proxy(
    {},
    {
      getPrototypeOf: () => Object.prototype,
      getOwnPropertyDescriptor: () => {
        throw new TypeError('SECRET_OWN_DESC_TRAP');
      },
    }
  );
}

function throwingLengthArray(): unknown {
  return new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LENGTH_GETTER');
      return undefined;
    },
  });
}

function throwingOwnKeysArray(): unknown {
  return new Proxy([] as unknown[], {
    ownKeys() {
      throw new Error('SECRET_OWN_KEYS_TRAP');
    },
  });
}

class CustomEnvelope {
  data: unknown[] = [];
  error: null = null;
  status = 200;
}

function ownProtoEnvelope(data: unknown): Record<string, unknown> {
  return Object.defineProperty({ data, error: null, status: 200 }, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
}

test('MAX_ROLLUP_PAGES is exported as 1_000', () => {
  assert.equal(MAX_ROLLUP_PAGES, 1_000);
});

test('readAll fails closed on null, primitives, arrays, non-plain envelopes, own __proto__, revoked proxies, and empty envelopes (items and variants)', async () => {
  const malformedEnvelopes: Array<{ readonly name: string; readonly make: () => unknown }> = [
    { name: 'null', make: () => null },
    { name: 'undefined', make: () => undefined },
    { name: 'string primitive', make: () => 'ok' },
    { name: 'number primitive', make: () => 200 },
    { name: 'boolean primitive', make: () => true },
    { name: 'array envelope', make: () => [] },
    { name: 'Date instance', make: () => new Date() },
    { name: 'Map instance', make: () => new Map() },
    { name: 'class instance', make: () => new CustomEnvelope() },
    { name: 'own __proto__ envelope', make: () => ownProtoEnvelope([]) },
    {
      name: 'JSON.parse __proto__ envelope',
      make: () => JSON.parse('{"__proto__":{},"data":[],"error":null}') as unknown,
    },
    { name: 'self-revoking proxy', make: () => selfRevokingEnvelopeProxy() },
    { name: 'unreadable proxy', make: () => unreadableProxy() },
    { name: 'throwing getOwnPropertyDescriptor proxy', make: () => throwingOwnDescProxy() },
    { name: 'empty object {}', make: () => ({}) },
    { name: 'status-only object { status: 200 }', make: () => ({ status: 200 }) },
    {
      name: 'undefined data+error { data: undefined, error: undefined }',
      make: () => ({ data: undefined, error: undefined }),
    },
    { name: 'throwing then getter', make: () => throwingGetter('then', { data: [], error: null }) },
  ];

  for (const target of ['items', 'master_products'] as const) {
    const label = target === 'items' ? 'items' : 'variants';
    for (const sample of malformedEnvelopes) {
      const { client } = makeClient(
        call => {
          if (call.target === target) return sample.make();
          return { data: [], error: null, status: 200 };
        },
        { syncReturn: sample.name === 'throwing then getter' }
      );
      await assert.rejects(
        () => findStaleItemRollups(client),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, new RegExp(`^Failed to read ${label}: `));
          assert.equal(err.message.includes('SECRET_'), false);
          return true;
        },
        `${label} must reject ${sample.name}`
      );
    }

    // Synchronous direct return of a revoked Proxy (must NOT be converted to null in awaitQueryResult).
    const { client: syncRevokedClient } = makeClient(
      call => {
        if (call.target === target) return revokedProxy();
        return { data: [], error: null, status: 200 };
      },
      { syncReturn: true }
    );
    await assert.rejects(
      () => findStaleItemRollups(syncRevokedClient),
      new RegExp(
        `^Error: Failed to read ${label}: PostgREST returned a malformed response envelope$`
      ),
      `${label} must fail closed on direct revoked proxy`
    );
  }
});

test('readAll fails closed on throwing error, data, and status own-property getters without leaking getter exceptions', async () => {
  const getterCases: Array<{
    readonly name: string;
    readonly envelope: Record<string, unknown>;
    readonly expected: RegExp;
  }> = [
    {
      name: 'throwing error getter',
      envelope: throwingGetter('error', { data: [] }),
      expected: /unknown error/,
    },
    {
      name: 'throwing data getter',
      envelope: throwingGetter('data', { error: null, status: 200 }),
      expected: /PostgREST response data getter threw/,
    },
    {
      name: 'throwing status getter',
      envelope: throwingGetter('status', { data: [], error: null }),
      expected: /PostgREST response status getter threw/,
    },
  ];

  for (const sample of getterCases) {
    const { client } = makeClient(() => sample.envelope);
    await assert.rejects(
      () => findStaleItemRollups(client),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Failed to read items: /);
        assert.match(err.message, sample.expected);
        assert.equal(err.message.includes('SECRET_'), false);
        return true;
      },
      `items read must reject ${sample.name}`
    );
  }
});

test('readAll validates HTTP status strictly (rejects 0, 1xx, 204, 205, 3xx, 4xx, 5xx, -0, NaN, non-integers, non-numbers; accepts 200/201/206/omitted)', async () => {
  const badStatuses: Array<{
    readonly name: string;
    readonly status: unknown;
    readonly match: RegExp;
  }> = [
    { name: '0', status: 0, match: /HTTP status 0/ },
    { name: '-1', status: -1, match: /HTTP status -1/ },
    { name: '100', status: 100, match: /HTTP status 100/ },
    { name: '199', status: 199, match: /HTTP status 199/ },
    { name: '204 on read', status: 204, match: /HTTP status 204/ },
    { name: '205', status: 205, match: /HTTP status 205/ },
    { name: '300', status: 300, match: /HTTP status 300/ },
    { name: '302', status: 302, match: /HTTP status 302/ },
    { name: '304', status: 304, match: /HTTP status 304/ },
    { name: '399', status: 399, match: /HTTP status 399/ },
    { name: '400', status: 400, match: /HTTP status 400/ },
    { name: '404', status: 404, match: /HTTP status 404/ },
    { name: '429', status: 429, match: /HTTP status 429/ },
    { name: '500', status: 500, match: /HTTP status 500/ },
    { name: '503', status: 503, match: /HTTP status 503/ },
    { name: '-0', status: -0, match: /invalid HTTP status \(-0\)/ },
    { name: 'NaN', status: Number.NaN, match: /invalid HTTP status \(NaN\)/ },
    {
      name: 'Infinity',
      status: Number.POSITIVE_INFINITY,
      match: /invalid HTTP status \(Infinity\)/,
    },
    { name: 'float 200.5', status: 200.5, match: /invalid HTTP status \(200\.5\)/ },
    { name: 'string "200"', status: '200', match: /invalid HTTP status \(string\)/ },
    { name: 'null', status: null, match: /invalid HTTP status \(null\)/ },
    { name: 'boolean true', status: true, match: /invalid HTTP status \(boolean\)/ },
    { name: 'object {}', status: {}, match: /invalid HTTP status \(object\)/ },
  ];

  for (const sample of badStatuses) {
    const { client } = makeClient(() => ({ data: [], error: null, status: sample.status }));
    await assert.rejects(
      () => findStaleItemRollups(client),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Failed to read items: /);
        assert.match(err.message, sample.match);
        return true;
      },
      `readAll must reject status=${sample.name}`
    );
  }

  for (const okStatus of [undefined, 200, 201, 206]) {
    const { client } = makeClient(call => {
      const base =
        call.target === 'items'
          ? { data: [VALID_ITEMS[0]], error: null }
          : { data: [VALID_VARIANTS[0]], error: null };
      return okStatus === undefined ? base : { ...base, status: okStatus };
    });
    const res = await findStaleItemRollups(client);
    assert.equal(res.scanned, 1);
    assert.equal(res.stale.length, 1);
  }
});

test('readAll requires Array data and fails closed on null, primitive, plain object, missing data, or unreadable array proxies', async () => {
  const nonArrayCases: Array<{
    readonly name: string;
    readonly envelope: unknown;
    readonly match: RegExp;
  }> = [
    {
      name: 'data: null',
      envelope: { data: null, error: null, status: 200 },
      match: /non-array data/,
    },
    {
      name: 'data: string',
      envelope: { data: '[]', error: null, status: 200 },
      match: /non-array data/,
    },
    {
      name: 'data: plain object',
      envelope: { data: { rows: [] }, error: null, status: 200 },
      match: /non-array data/,
    },
    {
      name: 'data: number',
      envelope: { data: 0, error: null, status: 200 },
      match: /non-array data/,
    },
    {
      name: 'missing data ({ error: null })',
      envelope: { error: null, status: 200 },
      match: /without data/,
    },
    {
      name: 'data: undefined',
      envelope: { data: undefined, error: null, status: 200 },
      match: /without data/,
    },
    {
      name: 'throwing length array proxy',
      envelope: { data: throwingLengthArray(), error: null, status: 200 },
      match: /unreadable array data/,
    },
    {
      name: 'throwing ownKeys array proxy',
      envelope: { data: throwingOwnKeysArray(), error: null, status: 200 },
      match: /unreadable array data/,
    },
  ];

  for (const sample of nonArrayCases) {
    const { client } = makeClient(call => {
      if (call.target === 'master_products') return sample.envelope;
      return { data: VALID_ITEMS, error: null, status: 200 };
    });
    await assert.rejects(
      () => findStaleItemRollups(client),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Failed to read variants: /);
        assert.match(err.message, sample.match);
        assert.equal(err.message.includes('SECRET_'), false);
        return true;
      },
      `variants read must reject ${sample.name}`
    );
  }

  // Error primitives like false, 0, '' must fail closed rather than silently succeeding.
  for (const falsyErr of [false, 0, '']) {
    const { client } = makeClient(() => ({ data: [], error: falsyErr, status: 200 }));
    await assert.rejects(
      () => findStaleItemRollups(client),
      /^Error: Failed to read items: unknown error$/
    );
  }
});

test('readAll enforces MAX_ROLLUP_PAGES = 1_000 on both items and variants pagination', async () => {
  const fullItemPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `item-${i}`,
    slug: `slug-${i}`,
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
  }));
  const fullVariantPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `var-${i}`,
    item_id: `item-${i}`,
    min_price: 100,
    max_price: 200,
  }));

  // Items pagination overflow stops after exactly MAX_ROLLUP_PAGES requests.
  const itemsOverflow = makeClient(() => ({ data: fullItemPage, error: null, status: 200 }));
  await assert.rejects(
    () => findStaleItemRollups(itemsOverflow.client),
    /Failed to read items: exceeded maximum pagination limit \(1000 pages\)/
  );
  assert.equal(itemsOverflow.calls.length, MAX_ROLLUP_PAGES);

  // Variants pagination overflow stops after exactly MAX_ROLLUP_PAGES variant requests.
  const variantsOverflow = makeClient(call => {
    if (call.target === 'items') return { data: [], error: null, status: 200 };
    return { data: fullVariantPage, error: null, status: 200 };
  });
  await assert.rejects(
    () => findStaleItemRollups(variantsOverflow.client),
    /Failed to read variants: exceeded maximum pagination limit \(1000 pages\)/
  );
  assert.equal(
    variantsOverflow.calls.filter(c => c.target === 'master_products').length,
    MAX_ROLLUP_PAGES
  );

  // Exactly MAX_ROLLUP_PAGES where the final (1000th) page is partial succeeds.
  let itemPages = 0;
  const exactMaxClient = makeClient(call => {
    if (call.target === 'master_products') return { data: [], error: null, status: 200 };
    itemPages += 1;
    if (itemPages < MAX_ROLLUP_PAGES) {
      return { data: fullItemPage, error: null, status: 200 };
    }
    return {
      data: [
        { id: 'last-item', slug: 'last-slug', min_price: 0, max_price: 0, price_variant_count: 0 },
      ],
      error: null,
      status: 200,
    };
  });
  const okRes = await findStaleItemRollups(exactMaxClient.client);
  assert.equal(itemPages, MAX_ROLLUP_PAGES);
  assert.equal(okRes.scanned, (MAX_ROLLUP_PAGES - 1) * 1000 + 1);
});

test('refresh_item_stats RPC allows 200, 204 (void), { data: null }, and { error: null }, and fails closed on outages, malformed envelopes, and 204-with-data while preserving partial-progress counts', async () => {
  // Valid void RPC responses succeed.
  for (const okRpc of [
    { data: null, error: null, status: 204 },
    { data: null, error: null, status: 200 },
    { data: null },
    { error: null },
    Object.assign(Object.create(null) as Record<string, unknown>, {
      data: null,
      error: null,
      status: 204,
    }),
  ]) {
    const { client } = makeClient(makeStaleReadsResponder(() => okRpc));
    const res = await repairItemRollupsWith(client, { apply: true, expect: 2 });
    assert.equal(res.refreshed, 2);
  }

  // Real @supabase/supabase-js client returning HTTP 204 for refresh_item_stats succeeds.
  const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async input => {
        const url = new URL(typeof input === 'string' ? input : (input as Request).url);
        if (url.pathname.endsWith('/rpc/refresh_item_stats')) {
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/items')) {
          return new Response(JSON.stringify(VALID_ITEMS), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(VALID_VARIANTS), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  }).schema('rate');
  const realRes = await repairItemRollupsWith(realClient as unknown as RateSupabaseClient, {
    apply: true,
    expect: 2,
  });
  assert.equal(realRes.refreshed, 2);

  // Failing RPC on the second item reports (1 refreshed before it).
  const badRpcCases: Array<{
    readonly name: string;
    readonly envelope: unknown;
    readonly match: RegExp;
    readonly syncReturn?: boolean;
  }> = [
    { name: 'null envelope', envelope: null, match: /malformed response envelope/ },
    { name: 'array envelope', envelope: [], match: /malformed response envelope/ },
    { name: 'Date envelope', envelope: new Date(), match: /malformed response envelope/ },
    { name: 'Map envelope', envelope: new Map(), match: /malformed response envelope/ },
    {
      name: 'class instance',
      envelope: new CustomEnvelope(),
      match: /malformed response envelope/,
    },
    {
      name: 'own __proto__ envelope',
      envelope: ownProtoEnvelope(null),
      match: /malformed response envelope/,
    },
    {
      name: 'self-revoking proxy',
      envelope: selfRevokingEnvelopeProxy(),
      match: /malformed response envelope/,
    },
    {
      name: 'direct revoked proxy',
      envelope: revokedProxy(),
      match: /malformed response envelope/,
      syncReturn: true,
    },
    { name: 'empty object {}', envelope: {}, match: /empty response envelope/ },
    {
      name: 'status-only { status: 204 }',
      envelope: { status: 204 },
      match: /empty response envelope/,
    },
    {
      name: '204 with unexpected data',
      envelope: { data: { ok: true }, error: null, status: 204 },
      match: /HTTP status 204 with unexpected data/,
    },
    { name: 'status 0', envelope: { data: null, error: null, status: 0 }, match: /HTTP status 0/ },
    {
      name: 'status 100',
      envelope: { data: null, error: null, status: 100 },
      match: /HTTP status 100/,
    },
    {
      name: 'status 205',
      envelope: { data: null, error: null, status: 205 },
      match: /HTTP status 205/,
    },
    {
      name: 'status 302',
      envelope: { data: null, error: null, status: 302 },
      match: /HTTP status 302/,
    },
    {
      name: 'status 401',
      envelope: { data: null, error: null, status: 401 },
      match: /HTTP status 401/,
    },
    {
      name: 'status 502',
      envelope: { data: null, error: null, status: 502 },
      match: /HTTP status 502/,
    },
    {
      name: 'status -0',
      envelope: { data: null, error: null, status: -0 },
      match: /invalid HTTP status \(-0\)/,
    },
    {
      name: 'status NaN',
      envelope: { data: null, error: null, status: Number.NaN },
      match: /invalid HTTP status \(NaN\)/,
    },
    {
      name: 'throwing status getter',
      envelope: throwingGetter('status', { data: null, error: null }),
      match: /status getter threw/,
    },
    {
      name: 'throwing data getter',
      envelope: throwingGetter('data', { error: null, status: 200 }),
      match: /data getter threw/,
    },
    {
      name: 'throwing error getter',
      envelope: throwingGetter('error', { data: null }),
      match: /unknown error/,
    },
  ];

  for (const sample of badRpcCases) {
    let rpcIdx = 0;
    const { client } = makeClient(
      makeStaleReadsResponder(() => {
        rpcIdx += 1;
        if (rpcIdx === 1) return { data: null, error: null, status: 204 };
        return sample.envelope;
      }),
      { syncReturn: sample.syncReturn }
    );
    await assert.rejects(
      () => repairItemRollupsWith(client, { apply: true, expect: 2 }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^refresh_item_stats failed for slug-2: /);
        assert.match(err.message, sample.match);
        assert.match(err.message, /\(1 refreshed before it\)$/);
        assert.equal(err.message.includes('SECRET_'), false);
        return true;
      },
      `RPC must fail closed on ${sample.name}`
    );
  }
});

test('readSupabaseErrorMessage includes structured code, details, and hint while falling back to unknown error', async () => {
  const errorCases: Array<{ readonly error: unknown; readonly expected: string }> = [
    {
      error: { message: '', code: 'PGRST301', details: 'JWT expired', hint: 'Refresh token' },
      expected: 'code PGRST301; details: JWT expired; hint: Refresh token',
    },
    {
      error: { code: '42501' },
      expected: 'code 42501',
    },
    {
      error: {
        message: 'permission denied',
        code: '42501',
        details: 'table items',
        hint: 'check RLS',
      },
      expected: 'permission denied; code 42501; details: table items; hint: check RLS',
    },
    {
      error: { details: 'connection reset\nby peer', hint: 'retry' },
      expected: 'details: connection reset by peer; hint: retry',
    },
    {
      error: { message: '   ', code: '   ', details: null, hint: undefined },
      expected: 'unknown error',
    },
    {
      error: {},
      expected: 'unknown error',
    },
    {
      error: throwingGetter('message', { code: '57014' }),
      expected: 'code 57014',
    },
  ];

  for (const sample of errorCases) {
    const { client } = makeClient(() => ({ data: null, error: sample.error, status: 400 }));
    await assert.rejects(
      () => findStaleItemRollups(client),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Failed to read items: ${sample.expected}`);
        return true;
      }
    );
  }
});

test('status, code, details, and hint ignore prototype pollution on envelopes and errors', async () => {
  const prevStatus = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
  const prevCode = Object.getOwnPropertyDescriptor(Object.prototype, 'code');
  const prevDetails = Object.getOwnPropertyDescriptor(Object.prototype, 'details');
  const prevHint = Object.getOwnPropertyDescriptor(Object.prototype, 'hint');
  Object.defineProperty(Object.prototype, 'status', {
    value: 500,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(Object.prototype, 'code', {
    value: 'POLLUTED_CODE',
    configurable: true,
    writable: true,
  });
  Object.defineProperty(Object.prototype, 'details', {
    value: 'POLLUTED_DETAILS',
    configurable: true,
    writable: true,
  });
  Object.defineProperty(Object.prototype, 'hint', {
    value: 'POLLUTED_HINT',
    configurable: true,
    writable: true,
  });
  try {
    // Omitted own status must ignore polluted Object.prototype.status = 500.
    const { client: okClient } = makeClient(call => {
      if (call.kind === 'rpc') return { data: null };
      if (call.target === 'items') return { data: [VALID_ITEMS[0]], error: null };
      return { data: [VALID_VARIANTS[0]], error: null };
    });
    const res = await repairItemRollupsWith(okClient, { apply: true, expect: 1 });
    assert.equal(res.refreshed, 1);

    // Empty error object must ignore polluted Object.prototype.code/details/hint.
    const { client: errClient } = makeClient(() => ({ data: null, error: {} }));
    await assert.rejects(
      () => findStaleItemRollups(errClient),
      /^Error: Failed to read items: unknown error$/
    );
  } finally {
    for (const [key, prev] of [
      ['status', prevStatus],
      ['code', prevCode],
      ['details', prevDetails],
      ['hint', prevHint],
    ] as const) {
      if (prev) Object.defineProperty(Object.prototype, key, prev);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
});
