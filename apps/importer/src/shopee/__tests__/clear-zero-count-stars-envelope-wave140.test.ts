/**
 * DOS/Rate#5273 (Wave 140): `clear-zero-count-stars.ts` must fail closed across PostgREST reads
 * (`products`, `items`), planning (duplicate listing IDs), updates (`updateListing`), and void
 * RPCs (`refresh_master_market_stats`, `refresh_item_stats`) on non-plain envelopes, empty
 * envelopes, non-null errors (including falsy values like `false`, `0`, `""`), invalid HTTP
 * statuses (`0`, `-0`, `1xx`, `204` on reads/updates, `205` everywhere, `3xx`, `4xx`, `5xx`,
 * strings/floats/NaN), throwing getters, revoked proxies, missing/non-array/sparse/oversized
 * `data`, non-plain/throwing/wrong-ID rows, and duplicate listing IDs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearZeroCountStarsWith,
  planClearStars,
  type ClearStarsArgs,
  type SnapshotWriter,
} from '../jobs/clear-zero-count-stars.js';
import type { RateSupabaseClient } from '../types.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface RecordedCall {
  readonly kind: 'select' | 'update' | 'rpc';
  readonly target: string;
  readonly eqConds: ReadonlyArray<readonly [string, unknown]>;
  readonly rpcParams?: Record<string, string>;
  readonly callIndex: number;
}

type CallResponder = (call: RecordedCall) => unknown;

function makeClient(
  respond: CallResponder,
  opts: { rawReturnFor?: (c: RecordedCall) => boolean } = {}
) {
  const calls: RecordedCall[] = [];
  const client = {
    rpc(name: string, params: Record<string, string>) {
      const call: RecordedCall = {
        kind: 'rpc',
        target: name,
        eqConds: [],
        rpcParams: { ...params },
        callIndex: calls.length,
      };
      calls.push(call);
      if (opts.rawReturnFor?.(call)) {
        return respond(call);
      }
      return {
        then(resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) {
          try {
            resolve(respond(call));
          } catch (err) {
            reject?.(err);
          }
        },
      };
    },
    from(table: string) {
      const eqConds: Array<readonly [string, unknown]> = [];
      let updateValues: Record<string, unknown> | null = null;

      const dispatch = () => {
        const call: RecordedCall = {
          kind: updateValues === null ? 'select' : 'update',
          target: table,
          eqConds: [...eqConds],
          callIndex: calls.length,
        };
        calls.push(call);
        if (opts.rawReturnFor?.(call)) {
          return respond(call);
        }
        return {
          then(resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) {
            try {
              resolve(respond(call));
            } catch (err) {
              reject?.(err);
            }
          },
        };
      };

      const builder = {
        select(_cols: string) {
          if (updateValues !== null) {
            return dispatch();
          }
          return builder;
        },
        in(_col: string, _vals: readonly unknown[]) {
          return dispatch();
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        eq(col: string, val: unknown) {
          eqConds.push([col, val]);
          return builder;
        },
        gt(_col: string, _val: unknown) {
          return builder;
        },
        order(_col: string, _opts: unknown) {
          return builder;
        },
        limit(_n: number) {
          return dispatch();
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

const applyArgs = (expect = 1, over: Partial<ClearStarsArgs> = {}): ClearStarsArgs => ({
  apply: true,
  expect,
  ...over,
});

const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';

function validProductRow(n = 1, masterN = 101, itemN = 201): Record<string, unknown> {
  return {
    id: U(n),
    origin: 'crawl',
    rating_star: '5.00',
    rating_count: 0,
    cluster_id: U(masterN),
    item_id: U(itemN),
  };
}

function validItemRow(itemN = 201, slug = 'item-one'): Record<string, unknown> {
  return { id: U(itemN), slug };
}

function defaultResponder(call: RecordedCall): unknown {
  if (call.kind === 'select') {
    if (call.target === 'products') {
      return { data: [validProductRow()], error: null, status: 200 };
    }
    if (call.target === 'items') {
      return { data: [validItemRow()], error: null, status: 200 };
    }
  }
  if (call.kind === 'update' && call.target === 'products') {
    const id = call.eqConds.find(([c]) => c === 'id')?.[1];
    return { data: [{ id }], error: null, status: 200 };
  }
  if (call.kind === 'rpc') {
    return { data: null, error: null, status: 204 };
  }
  return { data: [], error: null, status: 200 };
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): unknown {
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

function fakeLengthArray(lengthValue: unknown): unknown {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return lengthValue;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function throwingIndexArray(): unknown {
  const arr: unknown[] = [{}];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

function throwingIndexOwnDescArray(): unknown {
  return new Proxy([validProductRow()], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') throw new TypeError('SECRET_INDEX_DESC_TRAP');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function sparseArray(): unknown[] {
  return new Array<unknown>(1);
}

function trailingHoleArray(first: unknown): unknown[] {
  const arr: unknown[] = [first];
  arr.length = 2;
  return arr;
}

function throwingRowProp(base: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.defineProperty({ ...base }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_ROW_${key}_GETTER`);
    },
  });
}

function throwingErrorObject(): Record<string, unknown> {
  return Object.defineProperty({}, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ERROR_MSG_GETTER');
    },
  });
}

function throwingErrorInstance(): Error {
  const err = new Error('ignored');
  Object.defineProperty(err, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ERROR_INSTANCE_MSG_GETTER');
    },
  });
  return err;
}

function ownProtoEnvelope(data: unknown = []): unknown {
  const obj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  obj.data = data;
  obj.error = null;
  obj.status = 200;
  return obj;
}

function nullProtoWithOwnProtoEnvelope(data: unknown = []): unknown {
  const obj = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  obj.data = data;
  obj.error = null;
  obj.status = 200;
  return obj;
}

function ownProtoRow(fields: Record<string, unknown>): Record<string, unknown> {
  const row = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  Object.assign(row, fields);
  return row;
}

function nullProtoWithOwnProtoRow(fields: Record<string, unknown>): Record<string, unknown> {
  const row = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(row, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  Object.assign(row, fields);
  return row;
}

class CustomEnvelope {
  data: unknown[] = [];
  error = null;
  status = 200;
}

class CustomRow {
  id = U(1);
  origin = 'crawl';
  rating_star = '5.00';
  rating_count = 0;
  cluster_id = U(101);
  item_id = U(201);
}

const COMMON_BAD_STATUS_CASES: ReadonlyArray<{
  label: string;
  status: unknown;
  pattern: RegExp;
}> = [
  { label: 'status 0', status: 0, pattern: /HTTP status 0/ },
  { label: 'status -1', status: -1, pattern: /HTTP status -1/ },
  { label: 'status 100', status: 100, pattern: /HTTP status 100/ },
  { label: 'status 199', status: 199, pattern: /HTTP status 199/ },
  { label: 'status 205', status: 205, pattern: /HTTP status 205/ },
  { label: 'status 300', status: 300, pattern: /HTTP status 300/ },
  { label: 'status 302', status: 302, pattern: /HTTP status 302/ },
  { label: 'status 400', status: 400, pattern: /HTTP status 400/ },
  { label: 'status 401', status: 401, pattern: /HTTP status 401/ },
  { label: 'status 403', status: 403, pattern: /HTTP status 403/ },
  { label: 'status 404', status: 404, pattern: /HTTP status 404/ },
  { label: 'status 429', status: 429, pattern: /HTTP status 429/ },
  { label: 'status 500', status: 500, pattern: /HTTP status 500/ },
  { label: 'status 503', status: 503, pattern: /HTTP status 503/ },
  { label: 'status 999', status: 999, pattern: /HTTP status 999/ },
  { label: 'status -0', status: -0, pattern: /invalid HTTP status \(-0\)/ },
  { label: 'status null', status: null, pattern: /invalid HTTP status \(null\)/ },
  { label: 'status string 200', status: '200', pattern: /invalid HTTP status \(string\)/ },
  { label: 'status string 204', status: '204', pattern: /invalid HTTP status \(string\)/ },
  { label: 'status empty string', status: '', pattern: /invalid HTTP status \(string\)/ },
  { label: 'status float', status: 200.5, pattern: /invalid HTTP status \(200\.5\)/ },
  { label: 'status NaN', status: Number.NaN, pattern: /invalid HTTP status \(NaN\)/ },
  { label: 'status Infinity', status: Number.POSITIVE_INFINITY, pattern: /invalid HTTP status/ },
  { label: 'status -Infinity', status: Number.NEGATIVE_INFINITY, pattern: /invalid HTTP status/ },
  { label: 'status boolean true', status: true, pattern: /invalid HTTP status \(boolean\)/ },
  { label: 'status boolean false', status: false, pattern: /invalid HTTP status \(boolean\)/ },
  { label: 'status object', status: {}, pattern: /invalid HTTP status \(object\)/ },
  { label: 'status array', status: [200], pattern: /invalid HTTP status \(object\)/ },
  { label: 'status bigint', status: 200n, pattern: /invalid HTTP status \(bigint\)/ },
];

const ARRAY_BAD_STATUS_CASES = [
  ...COMMON_BAD_STATUS_CASES,
  { label: 'status 204 on array query', status: 204, pattern: /HTTP status 204/ },
] as const;

const COMMON_BAD_ENVELOPE_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null envelope', make: () => null, pattern: /malformed response envelope/ },
  { label: 'undefined envelope', make: () => undefined, pattern: /malformed response envelope/ },
  {
    label: 'string envelope',
    make: () => '503 Service Unavailable',
    pattern: /malformed response envelope/,
  },
  { label: 'number envelope', make: () => 503, pattern: /malformed response envelope/ },
  { label: 'boolean envelope', make: () => true, pattern: /malformed response envelope/ },
  { label: 'array envelope', make: () => [], pattern: /malformed response envelope/ },
  { label: 'Date envelope', make: () => new Date(0), pattern: /malformed response envelope/ },
  { label: 'Map envelope', make: () => new Map(), pattern: /malformed response envelope/ },
  { label: 'RegExp envelope', make: () => /ok/, pattern: /malformed response envelope/ },
  {
    label: 'class instance envelope',
    make: () => new CustomEnvelope(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'inherited prototype envelope',
    make: () => Object.create({ data: [], error: null, status: 200 }),
    pattern: /malformed response envelope/,
  },
  {
    label: 'own __proto__ envelope',
    make: () => ownProtoEnvelope([]),
    pattern: /malformed response envelope/,
  },
  {
    label: 'null-prototype own __proto__ envelope',
    make: () => nullProtoWithOwnProtoEnvelope([]),
    pattern: /malformed response envelope/,
  },
  {
    label: 'self-revoking proxy envelope',
    make: () => selfRevokingEnvelopeProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'unreadable proxy envelope',
    make: () => unreadableProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'throwing ownPropDesc proxy',
    make: () => throwingOwnDescProxy(),
    pattern: /malformed response envelope/,
  },
  { label: 'empty object envelope', make: () => ({}), pattern: /empty response envelope/ },
  {
    label: 'status-only 200 envelope',
    make: () => ({ status: 200 }),
    pattern: /empty response envelope/,
  },
  {
    label: 'undefined data and undefined error envelope',
    make: () => ({ data: undefined, error: undefined, status: 200 }),
    pattern: /empty response envelope/,
  },
  {
    label: 'plain db error object',
    make: () => ({
      data: [],
      error: { message: 'db down', code: '57P01', details: 'conn lost', hint: 'retry' },
      status: 200,
    }),
    pattern: /db down; code 57P01; details: conn lost; hint: retry/,
  },
  {
    label: 'Error instance error',
    make: () => ({ data: [], error: new Error('upstream reset'), status: 200 }),
    pattern: /upstream reset/,
  },
  {
    label: 'string error',
    make: () => ({ data: [], error: '502 Bad Gateway', status: 200 }),
    pattern: /502 Bad Gateway/,
  },
  {
    label: 'falsy boolean false error',
    make: () => ({ data: [validProductRow()], error: false, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'falsy zero error',
    make: () => ({ data: [validProductRow()], error: 0, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'falsy empty string error',
    make: () => ({ data: [validProductRow()], error: '', status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'control-only string error',
    make: () => ({ data: [validProductRow()], error: '\r\n\t\x00', status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'array error',
    make: () => ({ data: [validProductRow()], error: ['boom'], status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'empty object error',
    make: () => ({ data: [validProductRow()], error: {}, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'revoked proxy error',
    make: () => ({ data: [validProductRow()], error: revokedProxy(), status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'throwing error object',
    make: () => ({ data: [], error: throwingErrorObject(), status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'throwing Error instance',
    make: () => ({ data: [], error: throwingErrorInstance(), status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'throwing error getter',
    make: () => throwingGetter('error', { data: [], status: 200 }),
    pattern: /error getter threw/,
  },
  {
    label: 'throwing status getter',
    make: () => throwingGetter('status', { data: [], error: null }),
    pattern: /status getter threw/,
  },
  {
    label: 'throwing data getter',
    make: () => throwingGetter('data', { error: null, status: 200 }),
    pattern: /data getter threw/,
  },
];

const ARRAY_ONLY_BAD_ENVELOPE_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  {
    label: 'missing data with error null',
    make: () => ({ error: null, status: 200 }),
    pattern: /response without data/,
  },
  {
    label: 'undefined data with error null',
    make: () => ({ data: undefined, error: null, status: 200 }),
    pattern: /response without data/,
  },
];

const BAD_ARRAY_DATA_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null data', make: () => null, pattern: /non-array data/ },
  { label: 'object data', make: () => validProductRow(), pattern: /non-array data/ },
  { label: 'string data', make: () => '[]', pattern: /non-array data/ },
  { label: 'number data', make: () => 42, pattern: /non-array data/ },
  { label: 'boolean data', make: () => false, pattern: /non-array data/ },
  { label: 'Map data', make: () => new Map(), pattern: /non-array data/ },
  { label: 'revoked proxy data', make: () => revokedProxy(), pattern: /non-array data/ },
  {
    label: 'throwing length array',
    make: () => throwingLengthArray(),
    pattern: /unreadable array data/,
  },
  {
    label: 'float length array',
    make: () => fakeLengthArray(1.5),
    pattern: /unreadable array data/,
  },
  {
    label: 'negative length array',
    make: () => fakeLengthArray(-1),
    pattern: /unreadable array data/,
  },
  {
    label: 'NaN length array',
    make: () => fakeLengthArray(Number.NaN),
    pattern: /unreadable array data/,
  },
  {
    label: 'Infinity length array',
    make: () => fakeLengthArray(Number.POSITIVE_INFINITY),
    pattern: /unreadable array data/,
  },
  {
    label: 'negative zero length array',
    make: () => fakeLengthArray(-0),
    pattern: /unreadable array data/,
  },
  {
    label: 'oversized length array',
    make: () => fakeLengthArray(50_001),
    pattern: /exceeding maximum length/,
  },
  {
    label: 'sparse hole at index 0',
    make: () => sparseArray(),
    pattern: /sparse array at index 0/,
  },
  {
    label: 'trailing sparse hole at index 1',
    make: () => trailingHoleArray(validProductRow()),
    pattern: /sparse array at index 1/,
  },
  {
    label: 'throwing index getter',
    make: () => throwingIndexArray(),
    pattern: /unreadable row at index 0/,
  },
  {
    label: 'throwing index ownPropDesc',
    make: () => throwingIndexOwnDescArray(),
    pattern: /unreadable row at index 0/,
  },
];

function makeBadRowCases(base: Record<string, unknown>, propToThrow: string) {
  return [
    { label: 'null row', make: () => [null], pattern: /malformed row at index 0/ },
    { label: 'undefined row', make: () => [undefined], pattern: /malformed row at index 0/ },
    { label: 'string junk row', make: () => ['junk'], pattern: /malformed row at index 0/ },
    { label: 'number row', make: () => [123], pattern: /malformed row at index 0/ },
    { label: 'boolean row', make: () => [true], pattern: /malformed row at index 0/ },
    { label: 'array row', make: () => [[]], pattern: /malformed row at index 0/ },
    { label: 'Date row', make: () => [new Date(0)], pattern: /malformed row at index 0/ },
    {
      label: 'class instance row',
      make: () => [new CustomRow()],
      pattern: /malformed row at index 0/,
    },
    {
      label: 'inherited prototype row',
      make: () => [Object.create(base)],
      pattern: /malformed row at index 0/,
    },
    {
      label: 'own __proto__ row',
      make: () => [ownProtoRow(base)],
      pattern: /malformed row at index 0/,
    },
    {
      label: 'null-prototype own __proto__ row',
      make: () => [nullProtoWithOwnProtoRow(base)],
      pattern: /malformed row at index 0/,
    },
    {
      label: 'revoked proxy row',
      make: () => [revokedProxy()],
      pattern: /malformed row at index 0/,
    },
    {
      label: `throwing row getter (${propToThrow})`,
      make: () => [throwingRowProp(base, propToThrow)],
      pattern: /unreadable row at index 0/,
    },
  ] as const;
}

/* -------------------------------------------------------------------------- */
/* 1. planClearStars reads: products + items                                   */
/* -------------------------------------------------------------------------- */

test('planClearStars fails closed on malformed envelopes, falsy errors, and bad statuses on products read', async () => {
  for (const tc of [...COMMON_BAD_ENVELOPE_CASES, ...ARRAY_ONLY_BAD_ENVELOPE_CASES]) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') return tc.make();
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read products:/);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `products read should reject ${tc.label}`
    );
  }

  for (const tc of ARRAY_BAD_STATUS_CASES) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return { data: [validProductRow()], error: null, status: tc.status };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read products:/);
        assert.match(err.message, tc.pattern);
        return true;
      },
      `products read should reject ${tc.label}`
    );
  }
});

test('planClearStars fails closed on non-array, sparse, oversized, and non-plain rows on products read', async () => {
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read products:/);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `products read should reject ${tc.label}`
    );
  }

  for (const tc of makeBadRowCases(validProductRow(), 'rating_star')) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read products:/);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `products read should reject ${tc.label}`
    );
  }
});

test('planClearStars fails closed on synchronous revoked proxy and throwing-then accessor', async () => {
  for (const make of [
    () => revokedProxy(),
    () => throwingGetter('then', { data: [], error: null, status: 200 }),
  ]) {
    const { client } = makeClient(
      call => (call.target === 'products' ? make() : defaultResponder(call)),
      { rawReturnFor: call => call.target === 'products' }
    );
    await assert.rejects(
      planClearStars(client),
      /Failed to read products:.*malformed response envelope/
    );
  }
});

test('planClearStars fails closed on malformed envelopes, bad statuses, and bad rows on items read', async () => {
  for (const tc of [...COMMON_BAD_ENVELOPE_CASES, ...ARRAY_ONLY_BAD_ENVELOPE_CASES]) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'items') return tc.make();
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read items:/);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `items read should reject ${tc.label}`
    );
  }

  for (const tc of ARRAY_BAD_STATUS_CASES) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'items') {
        return { data: [validItemRow()], error: null, status: tc.status };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read items:/);
        assert.match(err.message, tc.pattern);
        return true;
      },
      `items read should reject ${tc.label}`
    );
  }

  for (const tc of [...BAD_ARRAY_DATA_CASES, ...makeBadRowCases(validItemRow(), 'slug')]) {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'items') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read items:/);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `items read should reject ${tc.label}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 2. planClearStars: duplicate listing ID rejection & plan.skipped contract   */
/* -------------------------------------------------------------------------- */

test('planClearStars rejects duplicate listing IDs instead of double-planning them', async () => {
  // Exact duplicate ID
  {
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return {
          data: [validProductRow(1, 101, 201), validProductRow(1, 101, 201)],
          error: null,
          status: 200,
        };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      new RegExp(`Failed to read products: PostgREST returned duplicate listing id ${U(1)}`)
    );
  }

  // Case-variant duplicate UUID
  {
    const hexId = '00000000-0000-4000-8000-0000000000ab';
    const lowerRow = { ...validProductRow(1, 101, 201), id: hexId };
    const upperRow = { ...validProductRow(1, 101, 201), id: hexId.toUpperCase() };
    assert.notEqual(lowerRow.id, upperRow.id);
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return {
          data: [lowerRow, upperRow],
          error: null,
          status: 200,
        };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      /Failed to read products: PostgREST returned duplicate listing id/
    );
  }

  // Duplicate where first row had bad rating_star (skipped) and second is valid
  {
    const badStarRow = { ...validProductRow(1, 101, 201), rating_star: '123.456789' };
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return {
          data: [badStarRow, validProductRow(1, 101, 201)],
          error: null,
          status: 200,
        };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      planClearStars(client),
      new RegExp(`Failed to read products: PostgREST returned duplicate listing id ${U(1)}`)
    );
  }

  // Apply writes nothing and takes no snapshot when duplicate IDs are returned
  {
    let snapshots = 0;
    const { client, calls } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return {
          data: [validProductRow(1, 101, 201), validProductRow(1, 101, 201)],
          error: null,
          status: 200,
        };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(2), async () => {
        snapshots += 1;
        return '/memory/snap.json';
      }),
      /duplicate listing id/
    );
    assert.equal(snapshots, 0);
    assert.equal(calls.filter(c => c.kind === 'update' || c.kind === 'rpc').length, 0);
  }
});

test('planClearStars preserves plan.skipped contract for plain rows with bad rating_star', async () => {
  const { client } = makeClient(call => {
    if (call.kind === 'select' && call.target === 'products') {
      return {
        data: [
          validProductRow(1, 101, 201),
          {
            id: U(7),
            origin: 'crawl',
            rating_star: '123.456789',
            rating_count: 0,
            cluster_id: null,
            item_id: null,
          },
        ],
        error: null,
        status: 200,
      };
    }
    return defaultResponder(call);
  });
  const plan = await planClearStars(client);
  assert.equal(plan.listings.length, 1);
  assert.deepEqual(plan.skipped, [{ id: U(7), reason: 'rating_star is not a plain number' }]);
});

/* -------------------------------------------------------------------------- */
/* 3. updateListing validation                                                 */
/* -------------------------------------------------------------------------- */

test('updateListing fails closed on malformed envelopes, falsy errors, bad statuses, and non-array data', async () => {
  for (const tc of [...COMMON_BAD_ENVELOPE_CASES, ...ARRAY_ONLY_BAD_ENVELOPE_CASES]) {
    const { client } = makeClient(call => {
      if (call.kind === 'update') return tc.make();
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`Updating listing ${U(1)} failed:`));
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `updateListing should reject ${tc.label}`
    );
  }

  for (const tc of ARRAY_BAD_STATUS_CASES) {
    const { client } = makeClient(call => {
      if (call.kind === 'update') {
        return { data: [{ id: U(1) }], error: null, status: tc.status };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`Updating listing ${U(1)} failed:`));
        assert.match(err.message, tc.pattern);
        return true;
      },
      `updateListing should reject ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call => {
      if (call.kind === 'update') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`Updating listing ${U(1)} failed:`));
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `updateListing should reject ${tc.label}`
    );
  }
});

test('updateListing rejects non-plain rows, missing/invalid IDs, wrong-ID rows, and duplicate updated rows', async () => {
  const badUpdateRowCases: ReadonlyArray<{
    label: string;
    make: () => unknown[];
    pattern: RegExp;
  }> = [
    ...makeBadRowCases({ id: U(1) }, 'id'),
    {
      label: 'empty plain object row',
      make: () => [{}],
      pattern: /malformed updated row at index 0 \(missing or invalid id\)/,
    },
    {
      label: 'null id row',
      make: () => [{ id: null }],
      pattern: /malformed updated row at index 0 \(missing or invalid id\)/,
    },
    {
      label: 'numeric id row',
      make: () => [{ id: 123 }],
      pattern: /malformed updated row at index 0 \(missing or invalid id\)/,
    },
    {
      label: 'non-UUID string id row',
      make: () => [{ id: 'not-a-uuid' }],
      pattern: /malformed updated row at index 0 \(missing or invalid id\)/,
    },
    {
      label: 'control-char id row',
      make: () => [{ id: `${U(1)}\n` }],
      pattern: /malformed updated row at index 0 \(missing or invalid id\)/,
    },
    {
      label: 'wrong listing ID row',
      make: () => [{ id: U(999) }],
      pattern: new RegExp(`updated unexpected listing id ${U(999)} \\(expected ${U(1)}\\)`),
    },
    {
      label: 'two rows where second has wrong ID',
      make: () => [{ id: U(1) }, { id: U(999) }],
      pattern: new RegExp(`updated unexpected listing id ${U(999)} \\(expected ${U(1)}\\)`),
    },
    {
      label: 'two rows matching expected ID',
      make: () => [{ id: U(1) }, { id: U(1) }],
      pattern: /changed since the read \(2 row\(s\) updated, expected 1\): stopped/,
    },
  ];

  for (const tc of badUpdateRowCases) {
    const { client } = makeClient(call => {
      if (call.kind === 'update') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, tc.pattern);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `updateListing should reject ${tc.label}`
    );
  }

  // Case-mismatched UUID with hex letters is also rejected.
  {
    const hexId = '00000000-0000-4000-8000-0000000000ab';
    const upperHexId = hexId.toUpperCase();
    assert.notEqual(hexId, upperHexId);
    const { client } = makeClient(call => {
      if (call.kind === 'select' && call.target === 'products') {
        return { data: [{ ...validProductRow(1, 101, 201), id: hexId }], error: null, status: 200 };
      }
      if (call.kind === 'update') {
        return { data: [{ id: upperHexId }], error: null, status: 200 };
      }
      return defaultResponder(call);
    });
    await assert.rejects(
      clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
      new RegExp(`updated unexpected listing id ${upperHexId} \\(expected ${hexId}\\)`)
    );
  }
});

test('updateListing validation failure on second listing still refreshes first cleared listing', async () => {
  const { client, calls } = makeClient(call => {
    if (call.kind === 'select' && call.target === 'products') {
      return {
        data: [validProductRow(1, 101, 201), validProductRow(2, 102, 202)],
        error: null,
        status: 200,
      };
    }
    if (call.kind === 'select' && call.target === 'items') {
      return {
        data: [validItemRow(201, 'item-one'), validItemRow(202, 'item-two')],
        error: null,
        status: 200,
      };
    }
    if (call.kind === 'update') {
      const id = call.eqConds.find(([c]) => c === 'id')?.[1];
      if (id === U(1)) return { data: [{ id: U(1) }], error: null, status: 200 };
      return { data: ['junk'], error: null, status: 200 };
    }
    return defaultResponder(call);
  });

  await assert.rejects(
    clearZeroCountStarsWith(client, applyArgs(2), memoryWriter),
    new RegExp(
      `Updating listing ${U(2)} failed: PostgREST returned a malformed row at index 0 \\(1 written before it, snapshot /memory/snapshot\\.json; refreshed the masters and Items of those 1\\)`
    )
  );
  const rpcCalls = calls
    .filter(c => c.kind === 'rpc')
    .map(c => `${c.target}(${Object.values(c.rpcParams ?? {}).join(',')})`);
  assert.deepEqual(rpcCalls, [
    `refresh_master_market_stats(${U(101)})`,
    `refresh_item_stats(${U(201)})`,
  ]);
});

/* -------------------------------------------------------------------------- */
/* 4. callRpc validation: refresh_master_market_stats & refresh_item_stats     */
/* -------------------------------------------------------------------------- */

for (const rpcName of ['refresh_master_market_stats', 'refresh_item_stats'] as const) {
  test(`callRpc (${rpcName}) fails closed on malformed envelopes, falsy errors, bad statuses, and 204 with data`, async () => {
    for (const tc of COMMON_BAD_ENVELOPE_CASES) {
      const { client, calls } = makeClient(call => {
        if (call.kind === 'rpc' && call.target === rpcName) return tc.make();
        return defaultResponder(call);
      });
      await assert.rejects(
        clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /1 refresh\(es\) failed/);
          assert.match(err.message, new RegExp(`${rpcName}\\(`));
          assert.match(err.message, tc.pattern);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `${rpcName} should reject ${tc.label}`
      );
      // Both RPCs must still be attempted even when the first fails.
      assert.equal(calls.filter(c => c.kind === 'rpc').length, 2);
    }

    for (const tc of COMMON_BAD_STATUS_CASES) {
      const { client } = makeClient(call => {
        if (call.kind === 'rpc' && call.target === rpcName) {
          return { data: null, error: null, status: tc.status };
        }
        return defaultResponder(call);
      });
      await assert.rejects(
        clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /1 refresh\(es\) failed/);
          assert.match(err.message, new RegExp(`${rpcName}\\(`));
          assert.match(err.message, tc.pattern);
          return true;
        },
        `${rpcName} should reject ${tc.label}`
      );
    }

    // Status-only 204 (empty envelope without data or error) must fail closed.
    {
      const { client } = makeClient(call => {
        if (call.kind === 'rpc' && call.target === rpcName) {
          return { status: 204 };
        }
        return defaultResponder(call);
      });
      await assert.rejects(
        clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
        new RegExp(`${rpcName}\\(.*empty response envelope`)
      );
    }

    // HTTP 204 with unexpected non-null data must fail closed.
    for (const badData of [[], { ok: true }, '', 0, false]) {
      const { client } = makeClient(call => {
        if (call.kind === 'rpc' && call.target === rpcName) {
          return { data: badData, error: null, status: 204 };
        }
        return defaultResponder(call);
      });
      await assert.rejects(
        clearZeroCountStarsWith(client, applyArgs(1), memoryWriter),
        new RegExp(`${rpcName}\\(.*HTTP status 204 with unexpected data`)
      );
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 5. Valid 2xx statuses, 204 on void RPCs, and null-prototype records         */
/* -------------------------------------------------------------------------- */

test('valid 2xx statuses, 204 on void RPCs, and null-prototype envelopes/rows succeed cleanly', async () => {
  for (const status of [200, 201, 202, 203, 206, 299, undefined]) {
    const { client } = makeClient(call => {
      const env = Object.create(null) as Record<string, unknown>;
      env.error = null;
      if (status !== undefined) env.status = status;
      if (call.kind === 'select' && call.target === 'products') {
        const row = Object.assign(
          Object.create(null) as Record<string, unknown>,
          validProductRow()
        );
        env.data = [row];
        return env;
      }
      if (call.kind === 'select' && call.target === 'items') {
        const row = Object.assign(Object.create(null) as Record<string, unknown>, validItemRow());
        env.data = [row];
        return env;
      }
      if (call.kind === 'update') {
        const row = Object.assign(Object.create(null) as Record<string, unknown>, { id: U(1) });
        env.data = [row];
        return env;
      }
      env.data = null;
      return env;
    });

    const result = await clearZeroCountStarsWith(client, applyArgs(1), memoryWriter);
    assert.equal(result.written, 1);
    assert.equal(result.refreshed, 2);
  }

  // Explicit 204 with null, undefined, or omitted data on void RPCs succeeds.
  for (const rpcEnvelope of [
    { data: null, error: null, status: 204 },
    { data: undefined, error: null, status: 204 },
    { error: null, status: 204 },
  ]) {
    const { client } = makeClient(call => {
      if (call.kind === 'rpc') return rpcEnvelope;
      return defaultResponder(call);
    });
    const result = await clearZeroCountStarsWith(client, applyArgs(1), memoryWriter);
    assert.equal(result.written, 1);
    assert.equal(result.refreshed, 2);
  }
});
