/**
 * DOS/Rate#5260 (Wave 139): `set-master-status.ts` must fail closed across PostgREST reads
 * (`readChunked`) and updates (`updateRows`) on non-plain envelopes, empty envelopes, non-null
 * errors (including falsy values like `false`, `0`, `""`), invalid/0/-0/1xx/204/205/3xx/4xx/5xx
 * HTTP statuses, throwing getters, revoked proxies, missing/non-array/sparse/oversized `data`,
 * and non-plain, own-`__proto__`, or throwing-getter row elements.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  planStatusChanges,
  setMasterStatusWith,
  type SetStatusArgs,
  type SnapshotWriter,
} from '../jobs/set-master-status.js';
import type { RateSupabaseClient } from '../types.js';

interface RecordedQuery {
  readonly kind: 'select' | 'update';
  readonly table: string;
  readonly selectCols: string;
  readonly inCol?: string;
  readonly inVals?: readonly unknown[];
  readonly eqConds: ReadonlyArray<readonly [string, unknown]>;
  readonly callIndex: number;
}

type QueryResponder = (query: RecordedQuery) => unknown;

function makeClient(respond: QueryResponder) {
  const calls: RecordedQuery[] = [];
  const client = {
    from(table: string) {
      const eqConds: Array<readonly [string, unknown]> = [];
      let updateValues: Record<string, unknown> | null = null;
      let selectCols = '';

      const dispatch = (inCol?: string, inVals?: readonly unknown[]) => {
        const query: RecordedQuery = {
          kind: updateValues === null ? 'select' : 'update',
          table,
          selectCols,
          ...(inCol !== undefined ? { inCol } : {}),
          ...(inVals !== undefined ? { inVals } : {}),
          eqConds: [...eqConds],
          callIndex: calls.length,
        };
        calls.push(query);
        return {
          then(resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) {
            try {
              resolve(respond(query));
            } catch (err) {
              reject?.(err);
            }
          },
        };
      };

      const builder = {
        select(cols: string) {
          selectCols = cols;
          if (updateValues !== null) {
            return dispatch();
          }
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          return dispatch(col, vals);
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        eq(col: string, val: unknown) {
          eqConds.push([col, val]);
          return builder;
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

const baseArgs = (over: Partial<SetStatusArgs> = {}): SetStatusArgs => ({
  slugs: ['hotel-a'],
  status: 'draft',
  expectStatus: 'published',
  apply: false,
  ...over,
});

const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';

function validMasterRow() {
  return { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' };
}

function validItemRow() {
  return { id: 'i1', status: 'published' };
}

function validPlaceRow(provinceCode = 'vn') {
  return { master_id: 'm1', province_code: provinceCode };
}

/** Serves valid default responses for every query in `planStatusChanges` + `setMasterStatusWith`. */
function defaultResponder(query: RecordedQuery): unknown {
  if (query.kind === 'select') {
    if (query.table === 'place_details' && query.inCol === 'province_code') {
      return { data: [{ master_id: 'm9', province_code: 'hcm' }], error: null, status: 200 };
    }
    if (query.table === 'master_products' && query.inCol === 'slug') {
      return { data: [validMasterRow()], error: null, status: 200 };
    }
    if (query.table === 'items') {
      return { data: [validItemRow()], error: null, status: 200 };
    }
    if (query.table === 'master_products' && query.inCol === 'item_id') {
      return { data: [validMasterRow()], error: null, status: 200 };
    }
    if (query.table === 'place_details' && query.inCol === 'master_id') {
      return { data: [validPlaceRow('vn')], error: null, status: 200 };
    }
  }
  if (query.kind === 'update') {
    if (query.table === 'master_products') {
      return { data: [{ id: 'm1' }], error: null, status: 200 };
    }
    if (query.table === 'place_details') {
      return { data: [{ master_id: 'm1' }], error: null, status: 200 };
    }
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
  return new Proxy([validMasterRow()], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') throw new TypeError('SECRET_INDEX_DESC_TRAP');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function sparseArray(): unknown[] {
  return new Array<unknown>(1);
}

function trailingHoleArray(): unknown[] {
  const arr: unknown[] = [validMasterRow()];
  arr.length = 2;
  return arr;
}

function throwingRowProp(key: string): Record<string, unknown> {
  return Object.defineProperty(validMasterRow(), key, {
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
  id = 'm1';
  slug = 'hotel-a';
  status = 'published';
  item_id = 'i1';
}

const BAD_STATUS_CASES: ReadonlyArray<{ label: string; status: unknown; pattern: RegExp }> = [
  { label: 'status 0', status: 0, pattern: /HTTP status 0/ },
  { label: 'status -1', status: -1, pattern: /HTTP status -1/ },
  { label: 'status 100', status: 100, pattern: /HTTP status 100/ },
  { label: 'status 199', status: 199, pattern: /HTTP status 199/ },
  { label: 'status 204', status: 204, pattern: /HTTP status 204/ },
  { label: 'status 205', status: 205, pattern: /HTTP status 205/ },
  { label: 'status 300', status: 300, pattern: /HTTP status 300/ },
  { label: 'status 302', status: 302, pattern: /HTTP status 302/ },
  { label: 'status 400', status: 400, pattern: /HTTP status 400/ },
  { label: 'status 403', status: 403, pattern: /HTTP status 403/ },
  { label: 'status 404', status: 404, pattern: /HTTP status 404/ },
  { label: 'status 429', status: 429, pattern: /HTTP status 429/ },
  { label: 'status 500', status: 500, pattern: /HTTP status 500/ },
  { label: 'status 503', status: 503, pattern: /HTTP status 503/ },
  { label: 'status 999', status: 999, pattern: /HTTP status 999/ },
  { label: 'status -0', status: -0, pattern: /invalid HTTP status \(-0\)/ },
  { label: 'status null', status: null, pattern: /invalid HTTP status \(null\)/ },
  { label: 'status string', status: '200', pattern: /invalid HTTP status \(string\)/ },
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

const BAD_ENVELOPE_CASES: ReadonlyArray<{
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
    label: 'missing data with error null',
    make: () => ({ error: null, status: 200 }),
    pattern: /response without data/,
  },
  {
    label: 'undefined data with error null',
    make: () => ({ data: undefined, error: null, status: 200 }),
    pattern: /response without data/,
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
    label: 'non-null boolean false error',
    make: () => ({ data: [validMasterRow()], error: false, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'non-null zero error',
    make: () => ({ data: [validMasterRow()], error: 0, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'non-null empty string error',
    make: () => ({ data: [validMasterRow()], error: '', status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'non-null control-only string error',
    make: () => ({ data: [validMasterRow()], error: '\r\n\t\x00', status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'non-null array error',
    make: () => ({ data: [validMasterRow()], error: ['boom'], status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'non-null empty object error',
    make: () => ({ data: [validMasterRow()], error: {}, status: 200 }),
    pattern: /unknown error/,
  },
  {
    label: 'revoked proxy error',
    make: () => ({ data: [validMasterRow()], error: revokedProxy(), status: 200 }),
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

const BAD_ARRAY_DATA_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null data', make: () => null, pattern: /non-array data/ },
  { label: 'object data', make: () => validMasterRow(), pattern: /non-array data/ },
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
    label: 'sparse array at index 0',
    make: () => sparseArray(),
    pattern: /sparse array at index 0/,
  },
  {
    label: 'sparse array trailing hole',
    make: () => trailingHoleArray(),
    pattern: /sparse array at index 1/,
  },
  {
    label: 'throwing index array',
    make: () => throwingIndexArray(),
    pattern: /unreadable row at index 0/,
  },
  {
    label: 'throwing index descriptor array',
    make: () => throwingIndexOwnDescArray(),
    pattern: /unreadable row at index 0/,
  },
  { label: 'null row', make: () => [null], pattern: /malformed row at index 0/ },
  { label: 'undefined row', make: () => [undefined], pattern: /malformed row at index 0/ },
  { label: 'primitive string row', make: () => ['row'], pattern: /malformed row at index 0/ },
  { label: 'primitive number row', make: () => [1], pattern: /malformed row at index 0/ },
  { label: 'array row', make: () => [[]], pattern: /malformed row at index 0/ },
  { label: 'Date row', make: () => [new Date(0)], pattern: /malformed row at index 0/ },
  { label: 'Map row', make: () => [new Map()], pattern: /malformed row at index 0/ },
  { label: 'RegExp row', make: () => [/row/], pattern: /malformed row at index 0/ },
  {
    label: 'class instance row',
    make: () => [new CustomRow()],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'inherited prototype row',
    make: () => [Object.create(validMasterRow())],
    pattern: /malformed row at index 0/,
  },
  { label: 'revoked proxy row', make: () => [revokedProxy()], pattern: /malformed row at index 0/ },
  {
    label: 'own __proto__ row',
    make: () => [ownProtoRow(validMasterRow())],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'null-prototype own __proto__ row',
    make: () => [nullProtoWithOwnProtoRow(validMasterRow())],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'valid row followed by malformed row (must not silently filter)',
    make: () => [validMasterRow(), 'malformed'],
    pattern: /malformed row at index 1/,
  },
  {
    label: 'throwing slug getter on row',
    make: () => [throwingRowProp('slug')],
    pattern: /unreadable row at index 0/,
  },
  {
    label: 'throwing extra getter on row',
    make: () => [throwingRowProp('extra')],
    pattern: /unreadable row at index 0/,
  },
];

async function assertRejectsNoSecret(
  fn: () => Promise<unknown>,
  pattern: RegExp,
  label: string
): Promise<void> {
  await assert.rejects(
    fn,
    err => {
      assert.ok(err instanceof Error, `${label}: expected Error`);
      assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
      assert.ok(!err.message.includes('SECRET_'), `${label}: leaked secret getter message`);
      return true;
    },
    label
  );
}

/* -------------------------------------------------------------------------- */
/* Compatibility: valid statuses and null-prototype envelopes                 */
/* -------------------------------------------------------------------------- */

test('#5260 preserves mock compatibility for omitted/undefined status, 2xx (excl 204/205), and null-proto envelopes', async () => {
  for (const status of [undefined, 200, 201, 202, 206, 299]) {
    const { client } = makeClient(query => {
      const base = defaultResponder(query) as { data: unknown[]; error: null; status: number };
      if (status === undefined) {
        return { data: base.data, error: null };
      }
      return { data: base.data, error: null, status };
    });
    const res = await setMasterStatusWith(
      client,
      baseArgs({ province: 'hcm', apply: true, expect: 1 }),
      memoryWriter
    );
    assert.equal(res.written, 1, `status ${String(status)} should succeed`);
  }

  // Explicit `status: undefined` property and null-prototype envelopes/rows are also accepted.
  const { client } = makeClient(query => {
    const base = defaultResponder(query) as { data: Record<string, unknown>[]; error: null };
    const env = Object.create(null) as Record<string, unknown>;
    env.data = base.data.map(row => Object.assign(Object.create(null), row));
    env.error = null;
    env.status = undefined;
    return env;
  });
  const res = await setMasterStatusWith(
    client,
    baseArgs({ province: 'hcm', apply: true, expect: 1 }),
    memoryWriter
  );
  assert.equal(res.written, 1);
});

/* -------------------------------------------------------------------------- */
/* readChunked: all 5 planning read sites fail closed                         */
/* -------------------------------------------------------------------------- */

test('#5260 readChunked(master_products): fails closed on bad statuses, envelopes, and array data', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [validMasterRow()]]) {
      const { client } = makeClient(query => {
        if (query.table === 'master_products' && query.inCol === 'slug') {
          return { data: payload, error: null, status: tc.status };
        }
        return defaultResponder(query);
      });
      await assertRejectsNoSecret(
        () => planStatusChanges(client, baseArgs()),
        new RegExp(`Failed to read master_products: .*${tc.pattern.source}`),
        `master_products ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(query => {
      if (query.table === 'master_products' && query.inCol === 'slug') {
        return tc.make();
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () => planStatusChanges(client, baseArgs()),
      new RegExp(`Failed to read master_products: .*${tc.pattern.source}`),
      `master_products ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(query => {
      if (query.table === 'master_products' && query.inCol === 'slug') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () => planStatusChanges(client, baseArgs()),
      new RegExp(`Failed to read master_products: .*${tc.pattern.source}`),
      `master_products ${tc.label}`
    );
  }
});

test('#5260 readChunked: fails closed on province check, items, shared masters, and place_details reads', async () => {
  const sites: ReadonlyArray<{
    label: string;
    expectedPrefix: string;
    args: SetStatusArgs;
    match: (q: RecordedQuery) => boolean;
  }> = [
    {
      label: 'province check',
      expectedPrefix: 'Failed to read place_details \\(province check\\):',
      args: baseArgs({ province: 'hcm' }),
      match: q => q.kind === 'select' && q.table === 'place_details' && q.inCol === 'province_code',
    },
    {
      label: 'items',
      expectedPrefix: 'Failed to read items:',
      args: baseArgs(),
      match: q => q.kind === 'select' && q.table === 'items',
    },
    {
      label: 'shared masters',
      expectedPrefix: 'Failed to read master_products \\(items shared\\):',
      args: baseArgs(),
      match: q => q.kind === 'select' && q.table === 'master_products' && q.inCol === 'item_id',
    },
    {
      label: 'place_details',
      expectedPrefix: 'Failed to read place_details:',
      args: baseArgs(),
      match: q => q.kind === 'select' && q.table === 'place_details' && q.inCol === 'master_id',
    },
  ];

  const probes: ReadonlyArray<{ name: string; make: () => unknown; pattern: RegExp }> = [
    {
      name: 'status 204',
      make: () => ({ data: [], error: null, status: 204 }),
      pattern: /HTTP status 204/,
    },
    {
      name: 'status 429',
      make: () => ({ data: [], error: null, status: 429 }),
      pattern: /HTTP status 429/,
    },
    {
      name: 'status 500',
      make: () => ({ data: [], error: null, status: 500 }),
      pattern: /HTTP status 500/,
    },
    { name: 'empty envelope', make: () => ({}), pattern: /empty response envelope/ },
    {
      name: 'false error',
      make: () => ({ data: [], error: false, status: 200 }),
      pattern: /unknown error/,
    },
    {
      name: 'sparse data',
      make: () => ({ data: sparseArray(), error: null, status: 200 }),
      pattern: /sparse array at index 0/,
    },
    {
      name: 'primitive row',
      make: () => ({ data: ['bad'], error: null, status: 200 }),
      pattern: /malformed row at index 0/,
    },
    {
      name: 'own __proto__ row',
      make: () => ({ data: [ownProtoRow({ id: 'x' })], error: null, status: 200 }),
      pattern: /malformed row at index 0/,
    },
  ];

  for (const site of sites) {
    for (const probe of probes) {
      const { client } = makeClient(query => {
        if (site.match(query)) return probe.make();
        return defaultResponder(query);
      });
      await assertRejectsNoSecret(
        () => planStatusChanges(client, site.args),
        new RegExp(`${site.expectedPrefix} .*${probe.pattern.source}`),
        `${site.label} / ${probe.name}`
      );
    }
  }
});

/* -------------------------------------------------------------------------- */
/* updateRows: master_products and place_details updates fail closed          */
/* -------------------------------------------------------------------------- */

test('#5260 updateRows(master_products): fails closed and never counts invalid rows as written', async () => {
  for (const tc of BAD_STATUS_CASES) {
    const { client } = makeClient(query => {
      if (query.kind === 'update' && query.table === 'master_products') {
        return { data: [{ id: 'm1' }], error: null, status: tc.status };
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () => setMasterStatusWith(client, baseArgs({ apply: true, expect: 1 }), memoryWriter),
      new RegExp(
        `Updating master hotel-a failed: .*${tc.pattern.source}.*\\(0 written before it\\)`
      ),
      `update master_products ${tc.label}`
    );
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(query => {
      if (query.kind === 'update' && query.table === 'master_products') {
        return tc.make();
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () => setMasterStatusWith(client, baseArgs({ apply: true, expect: 1 }), memoryWriter),
      new RegExp(
        `Updating master hotel-a failed: .*${tc.pattern.source}.*\\(0 written before it\\)`
      ),
      `update master_products ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(query => {
      if (query.kind === 'update' && query.table === 'master_products') {
        return { data: tc.make(), error: null, status: 200 };
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () => setMasterStatusWith(client, baseArgs({ apply: true, expect: 1 }), memoryWriter),
      new RegExp(
        `Updating master hotel-a failed: .*${tc.pattern.source}.*\\(0 written before it\\)`
      ),
      `update master_products ${tc.label}`
    );
  }
});

test('#5260 updateRows(place_details): fails closed on malformed envelopes, statuses, and non-plain rows', async () => {
  const probes: ReadonlyArray<{ name: string; make: () => unknown; pattern: RegExp }> = [
    {
      name: 'status 204',
      make: () => ({ data: [{ master_id: 'm1' }], error: null, status: 204 }),
      pattern: /HTTP status 204/,
    },
    {
      name: 'status 205',
      make: () => ({ data: [{ master_id: 'm1' }], error: null, status: 205 }),
      pattern: /HTTP status 205/,
    },
    {
      name: 'status 503',
      make: () => ({ data: [{ master_id: 'm1' }], error: null, status: 503 }),
      pattern: /HTTP status 503/,
    },
    {
      name: 'non-null false error',
      make: () => ({ data: [{ master_id: 'm1' }], error: false, status: 200 }),
      pattern: /unknown error/,
    },
    {
      name: 'primitive update row',
      make: () => ({ data: ['m1'], error: null, status: 200 }),
      pattern: /malformed row at index 0/,
    },
    {
      name: 'null update row',
      make: () => ({ data: [null], error: null, status: 200 }),
      pattern: /malformed row at index 0/,
    },
    {
      name: 'sparse update array',
      make: () => ({ data: sparseArray(), error: null, status: 200 }),
      pattern: /sparse array at index 0/,
    },
    {
      name: 'own __proto__ update row',
      make: () => ({ data: [ownProtoRow({ master_id: 'm1' })], error: null, status: 200 }),
      pattern: /malformed row at index 0/,
    },
    {
      name: 'throwing getter update row',
      make: () => ({ data: [throwingRowProp('master_id')], error: null, status: 200 }),
      pattern: /unreadable row at index 0/,
    },
  ];

  for (const probe of probes) {
    const { client } = makeClient(query => {
      if (query.kind === 'update' && query.table === 'place_details') {
        return probe.make();
      }
      return defaultResponder(query);
    });
    await assertRejectsNoSecret(
      () =>
        setMasterStatusWith(
          client,
          baseArgs({ province: 'hcm', apply: true, expect: 1 }),
          memoryWriter
        ),
      new RegExp(
        `Updating province of hotel-a failed: .*${probe.pattern.source}.*\\(master written, 0 written before it\\)`
      ),
      `update place_details / ${probe.name}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Sanitization, bounded error messages, readback safety, and direct returns  */
/* -------------------------------------------------------------------------- */

test('#5260 sanitizes control characters and bounds long/surrogate error messages', async () => {
  const longMessage = `${'a'.repeat(499)}\u{1F600}tail\r\n\x00ignored`;
  const { client } = makeClient(query => {
    if (query.table === 'master_products' && query.inCol === 'slug') {
      return { data: null, error: { message: longMessage }, status: 500 };
    }
    return defaultResponder(query);
  });

  await assert.rejects(
    () => planStatusChanges(client, baseArgs()),
    err => {
      assert.ok(err instanceof Error);
      const prefix = 'Failed to read master_products: ';
      assert.ok(err.message.startsWith(prefix));
      const detail = err.message.slice(prefix.length);
      assert.ok(detail.length <= 500, `expected <= 500 UTF-16 code units, got ${detail.length}`);
      assert.equal(detail, 'a'.repeat(499));
      assert.ok(!/\p{Cc}/u.test(detail), 'error message must not contain control characters');
      return true;
    }
  );
});

test('#5260 rejects direct non-Promise revoked/throwing-then query results cleanly', async () => {
  const directResults: ReadonlyArray<{ label: string; make: () => unknown }> = [
    { label: 'direct revoked proxy', make: () => revokedProxy() },
    {
      label: 'direct throwing then getter',
      make: () => throwingGetter('then', { data: [], error: null, status: 200 }),
    },
  ];

  for (const tc of directResults) {
    const client = {
      from: () => ({
        select: () => ({
          in: () => tc.make(),
        }),
      }),
    } as unknown as RateSupabaseClient;
    await assertRejectsNoSecret(
      () => planStatusChanges(client, baseArgs()),
      /Failed to read master_products: PostgREST returned a malformed response envelope/,
      tc.label
    );
  }
});

test('#5260 post-write item readback error is caught and logged without failing an already-applied write', async () => {
  let itemSelectCount = 0;
  const { client } = makeClient(query => {
    if (query.kind === 'select' && query.table === 'items') {
      itemSelectCount += 1;
      if (itemSelectCount === 2) {
        return { data: null, error: null, status: 503 };
      }
    }
    return defaultResponder(query);
  });

  const res = await setMasterStatusWith(client, baseArgs({ apply: true, expect: 1 }), memoryWriter);
  assert.equal(res.written, 1);
  assert.equal(itemSelectCount, 2);
});

test('#5260 setMasterStatusWith rejects non-plain and own-__proto__ args objects', async () => {
  const { client } = makeClient(defaultResponder);
  const protoArgs = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  Object.assign(protoArgs, baseArgs());

  for (const badArgs of [protoArgs, new Date(0), new Map(), revokedProxy()]) {
    await assert.rejects(
      () => setMasterStatusWith(client, badArgs as unknown as SetStatusArgs, memoryWriter),
      /requires a plain args object/
    );
  }
});
