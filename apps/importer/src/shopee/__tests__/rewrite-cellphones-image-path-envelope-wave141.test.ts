/**
 * DOS/Rate#5285 (Wave 141): `rewrite-cellphones-image-path.ts` must fail closed across PostgREST
 * reads (`readAllRows` in `planRewrite`, chunked reads in `planRevert`), pagination, and updates
 * (`updateRow`) on non-plain/revoked-proxy envelopes, own `__proto__`, throwing
 * `Object.getOwnPropertyNames(raw)`, empty envelopes, throwing `data`/`error`/`status` getters,
 * non-null/falsy/string errors, invalid HTTP statuses (`0`, `-0`, `1xx`, `204`, `205`, `3xx`,
 * `4xx`, `429`, `5xx`, non-integer, string), non-plain/sparse/oversized/throwing `data` arrays,
 * non-plain/corrupt rows, infinite/stalled pagination loops, and malformed or wrong-ID update
 * results.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  MAX_REWRITE_PAGES,
  buildSnapshot,
  planRevert,
  planRewrite,
  rewriteCellphonesImagePathWith,
  type RewriteArgs,
  type RowChange,
  type SnapshotWriter,
} from '../jobs/rewrite-cellphones-image-path.js';
import type { RateSupabaseClient } from '../types.js';

const CDN = 'https://cdn2.cellphones.com.vn';
const oldUrl = (f: string) => `${CDN}/media/catalog/product/${f}`;
const newUrl = (f: string) => `${CDN}/x/media/catalog/product/${f}`;

const probe: ImageProbe = async url =>
  url.includes('/x/media/catalog/') ? { verdict: 'ok' } : { verdict: 'dead', reason: 'http 404' };

interface RecordedCall {
  readonly kind: 'select' | 'update';
  readonly table: string;
  readonly range?: readonly [number, number];
  readonly inIds?: readonly unknown[];
  readonly eqConds: ReadonlyArray<readonly [string, unknown]>;
  readonly callIndex: number;
}

type CallResponder = (call: RecordedCall) => unknown;

function makeClient(
  respond: CallResponder,
  opts: { rawReturnFor?: (c: RecordedCall) => boolean } = {}
) {
  const calls: RecordedCall[] = [];
  const client = {
    from(table: string) {
      const eqConds: Array<readonly [string, unknown]> = [];
      let range: [number, number] | undefined;
      let inIds: unknown[] | undefined;
      let updateValues: Record<string, unknown> | null = null;

      const dispatch = () => {
        const call: RecordedCall = {
          kind: updateValues === null ? 'select' : 'update',
          table,
          ...(range ? { range } : {}),
          ...(inIds ? { inIds } : {}),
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
        order(_col: string) {
          return builder;
        },
        range(from: number, to: number) {
          range = [from, to];
          return dispatch();
        },
        in(_col: string, vals: readonly unknown[]) {
          inIds = [...vals];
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
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';

const applyArgs = (expect = 2, over: Partial<RewriteArgs> = {}): RewriteArgs => ({
  apply: true,
  expect,
  ...over,
});

function validMasterRow(id = 'm1', file = 'a/b/one.png'): Record<string, unknown> {
  return {
    id,
    thumbnail: oldUrl(file),
    images: [oldUrl(file)],
  };
}

function validProductRow(id = 'p1', file = 'c/d/two.png'): Record<string, unknown> {
  return {
    id,
    images: [oldUrl(file)],
  };
}

function defaultResponder(call: RecordedCall): unknown {
  if (call.kind === 'select') {
    if (call.table === 'master_products') {
      return { data: [validMasterRow()], error: null, status: 200 };
    }
    if (call.table === 'items') {
      return { data: [], error: null, status: 200 };
    }
    if (call.table === 'products') {
      return { data: [validProductRow()], error: null, status: 200 };
    }
  }
  if (call.kind === 'update') {
    const id = call.eqConds.find(([c]) => c === 'id')?.[1];
    return { data: [{ id }], error: null, status: 200 };
  }
  return { data: [], error: null, status: 200 };
}

const sampleRevertRows: readonly RowChange[] = [
  {
    table: 'master_products',
    id: 'm1',
    thumbnail: { from: oldUrl('a/b/one.png'), to: newUrl('a/b/one.png') },
    images: { from: [oldUrl('a/b/one.png')], to: [newUrl('a/b/one.png')] },
  },
];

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

function throwingOwnKeysProxy(
  target: Record<string, unknown> = { data: [], error: null }
): unknown {
  return new Proxy(target, {
    ownKeys() {
      throw new TypeError('SECRET_OWN_KEYS_TRAP');
    },
  });
}

function throwingOwnDescProxy(target: Record<string, unknown> = {}): unknown {
  return new Proxy(target, {
    getPrototypeOf: () => Object.prototype,
    getOwnPropertyDescriptor: () => {
      throw new TypeError('SECRET_OWN_DESC_TRAP');
    },
  });
}

function ownProtoEnvelope(extra: Record<string, unknown> = { data: [], error: null }): unknown {
  const obj: Record<string, unknown> = { ...extra };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  return obj;
}

function nullProtoOwnProtoEnvelope(): unknown {
  const obj = Object.create(null) as Record<string, unknown>;
  obj.data = [];
  obj.error = null;
  obj['__proto__'] = { polluted: true };
  return obj;
}

class CustomArray<T> extends Array<T> {}

function ownProtoArray(items: unknown[] = []): unknown {
  const arr = [...items];
  Object.defineProperty(arr, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  return arr;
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

function throwingIndexOwnDescArray(seed: unknown[] = [validMasterRow()]): unknown {
  return new Proxy(seed, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') throw new TypeError('SECRET_INDEX_DESC_TRAP');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

class CustomEnvelope {
  data: unknown[] = [];
  error: null = null;
}

/* ------------------------------------------------------------------------------------------ */
/* 1. Constants and valid envelope baselines                                                  */
/* ------------------------------------------------------------------------------------------ */

test('MAX_REWRITE_PAGES is exported as a bounded positive integer', () => {
  assert.equal(MAX_REWRITE_PAGES, 21);
});

test('accepts valid 2xx statuses (200, 201, 202, 206), omitted status, undefined status, and null-prototype envelopes', async () => {
  for (const status of [200, 201, 202, 206, undefined, 'omit' as const]) {
    const { client } = makeClient(call => {
      const base = defaultResponder(call) as Record<string, unknown>;
      const env: Record<string, unknown> =
        status === 'omit'
          ? { data: base.data, error: null }
          : { data: base.data, error: null, status };
      return env;
    });
    const res = await rewriteCellphonesImagePathWith(client, applyArgs(2), {
      probe,
      writeSnapshot: memoryWriter,
    });
    assert.equal(res.written, 2, `status=${String(status)}`);
  }

  // Null-prototype envelopes and null-prototype rows work cleanly.
  const { client: nullProtoClient } = makeClient(call => {
    const base = defaultResponder(call) as { data: Record<string, unknown>[] };
    const env = Object.create(null) as Record<string, unknown>;
    env.data = base.data.map(r => Object.assign(Object.create(null), r));
    env.error = null;
    env.status = 200;
    return env;
  });
  const res = await rewriteCellphonesImagePathWith(nullProtoClient, applyArgs(2), {
    probe,
    writeSnapshot: memoryWriter,
  });
  assert.equal(res.written, 2);
});

/* ------------------------------------------------------------------------------------------ */
/* 2. Malformed envelopes, proxies, own __proto__, empty envelopes, and throwing getters      */
/* ------------------------------------------------------------------------------------------ */

test('readAllRows, planRevert, and updateRow fail closed on malformed/hostile/empty envelopes', async () => {
  const cases: ReadonlyArray<readonly [string, () => unknown, boolean?]> = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['string primitive', () => 'ok'],
    ['number primitive', () => 200],
    ['boolean primitive', () => true],
    ['array envelope', () => []],
    ['Date instance', () => new Date()],
    ['Map instance', () => new Map()],
    ['CustomEnvelope class instance', () => new CustomEnvelope()],
    ['custom prototype envelope', () => Object.create({ data: [], error: null })],
    ['revoked proxy (raw return)', () => revokedProxy(), true],
    ['self-revoking proxy', () => selfRevokingEnvelopeProxy()],
    ['unreadable proxy', () => unreadableProxy()],
    ['throwing Object.getOwnPropertyNames proxy', () => throwingOwnKeysProxy()],
    ['throwing getOwnPropertyDescriptor proxy', () => throwingOwnDescProxy()],
    ['own __proto__ via defineProperty', () => ownProtoEnvelope()],
    ['own __proto__ via JSON.parse', () => JSON.parse('{"data":[],"error":null,"__proto__":{}}')],
    ['null-proto with own __proto__', () => nullProtoOwnProtoEnvelope()],
    ['empty envelope {}', () => ({})],
    ['status-only empty envelope', () => ({ status: 200 })],
    ['undefined data and error', () => ({ data: undefined, error: undefined })],
    ['missing data with null error', () => ({ error: null })],
    ['undefined data with null error', () => ({ data: undefined, error: null })],
    ['throwing error getter', () => throwingGetter('error', { data: [] })],
    ['throwing data getter', () => throwingGetter('data', { error: null })],
    ['throwing status getter', () => throwingGetter('status', { data: [], error: null })],
    [
      'throwing then getter (raw return)',
      () => throwingGetter('then', { data: [], error: null }),
      true,
    ],
  ];

  for (const [label, makeEnv, rawReturn] of cases) {
    // 1. readAllRows (via planRewrite on products table after master_products succeeds)
    const readClient = makeClient(
      call => (call.table === 'products' ? makeEnv() : defaultResponder(call)),
      rawReturn ? { rawReturnFor: call => call.table === 'products' } : {}
    );
    await assert.rejects(
      planRewrite(readClient.client, probe),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `planRewrite should fail closed on ${label}`
    );

    // 2. planRevert
    const revertClient = makeClient(() => makeEnv(), rawReturn ? { rawReturnFor: () => true } : {});
    await assert.rejects(
      planRevert(revertClient.client, sampleRevertRows),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read master_products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `planRevert should fail closed on ${label}`
    );

    // 3. updateRow (fail on second update so written count = 1, must NOT misdiagnose as CAS conflict)
    const updateClient = makeClient(
      call => {
        if (call.kind === 'update' && call.table === 'products') {
          return makeEnv();
        }
        return defaultResponder(call);
      },
      rawReturn ? { rawReturnFor: call => call.kind === 'update' && call.table === 'products' } : {}
    );
    await assert.rejects(
      rewriteCellphonesImagePathWith(updateClient.client, applyArgs(2), {
        probe,
        writeSnapshot: memoryWriter,
      }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Updating products p1 failed:.*\(1 written before it\)/);
        assert.doesNotMatch(err.message, /changed 0 row\(s\)/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `updateRow should fail closed (not CAS conflict) on ${label}`
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 3. Error extraction: preserve string errors & reject falsy/structured errors               */
/* ------------------------------------------------------------------------------------------ */

test('preserves string rawError messages and fails closed on falsy and structured rawError values', async () => {
  // String error preserved verbatim across all 3 paths.
  const readStr = makeClient(call =>
    call.table === 'items' ? { data: null, error: 'connection reset' } : defaultResponder(call)
  );
  await assert.rejects(
    planRewrite(readStr.client, probe),
    /Failed to read items: connection reset/
  );

  const revertStr = makeClient(() => ({ data: null, error: 'connection reset' }));
  await assert.rejects(
    planRevert(revertStr.client, sampleRevertRows),
    /Failed to read master_products: connection reset/
  );

  const updateStr = makeClient(call =>
    call.kind === 'update' && call.table === 'products'
      ? { data: null, error: 'connection reset' }
      : defaultResponder(call)
  );
  await assert.rejects(
    rewriteCellphonesImagePathWith(updateStr.client, applyArgs(2), {
      probe,
      writeSnapshot: memoryWriter,
    }),
    /Updating products p1 failed: connection reset \(1 written before it\)/
  );

  // Structured PostgREST error fields (message, code, details, hint) preserved; control chars stripped.
  const structured = makeClient(call =>
    call.table === 'master_products'
      ? {
          data: null,
          error: {
            message: 'db\u0000timeout',
            code: '57014',
            details: 'statement canceled',
            hint: 'retry later',
          },
        }
      : defaultResponder(call)
  );
  await assert.rejects(
    planRewrite(structured.client, probe),
    /Failed to read master_products: db timeout; code 57014; details: statement canceled; hint: retry later/
  );

  // Code-only error (no message) preserves code instead of collapsing to unknown error.
  const codeOnly = makeClient(call =>
    call.table === 'master_products'
      ? { data: null, error: { code: 'PGRST301' } }
      : defaultResponder(call)
  );
  await assert.rejects(
    planRewrite(codeOnly.client, probe),
    /Failed to read master_products: code PGRST301/
  );

  // Error instance preserves message.
  const errorInstance = makeClient(call =>
    call.table === 'master_products'
      ? { data: null, error: new Error('socket hang up') }
      : defaultResponder(call)
  );
  await assert.rejects(
    planRewrite(errorInstance.client, probe),
    /Failed to read master_products: socket hang up/
  );

  // Falsy and empty/weird rawError values fail closed instead of being ignored.
  const falsyErrors: ReadonlyArray<readonly [string, unknown]> = [
    ['false', false],
    ['0', 0],
    ['empty string', ''],
    ['whitespace string', '   \n\t  '],
    ['NaN', Number.NaN],
    ['empty array', []],
    ['empty object', {}],
    ['throwing message getter inside error', throwingGetter('message')],
  ];
  for (const [label, rawError] of falsyErrors) {
    const c1 = makeClient(call =>
      call.table === 'products' ? { data: [], error: rawError } : defaultResponder(call)
    );
    await assert.rejects(
      planRewrite(c1.client, probe),
      /Failed to read products: unknown error/,
      `planRewrite must fail closed on error=${label}`
    );

    const c2 = makeClient(call =>
      call.kind === 'update' && call.table === 'products'
        ? { data: [{ id: 'p1' }], error: rawError }
        : defaultResponder(call)
    );
    await assert.rejects(
      rewriteCellphonesImagePathWith(c2.client, applyArgs(2), {
        probe,
        writeSnapshot: memoryWriter,
      }),
      /Updating products p1 failed: unknown error \(1 written before it\)/,
      `updateRow must fail closed on error=${label}`
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 4. HTTP status validation across all 3 paths                                               */
/* ------------------------------------------------------------------------------------------ */

test('rejects invalid and non-2xx HTTP statuses (including 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx, float, string)', async () => {
  const badStatuses: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ['0', 0, /HTTP status 0/],
    ['-0', -0, /invalid HTTP status \(-0\)/],
    ['-200', -200, /HTTP status -200/],
    ['100', 100, /HTTP status 100/],
    ['199', 199, /HTTP status 199/],
    ['204', 204, /HTTP status 204/],
    ['205', 205, /HTTP status 205/],
    ['300', 300, /HTTP status 300/],
    ['304', 304, /HTTP status 304/],
    ['400', 400, /HTTP status 400/],
    ['401', 401, /HTTP status 401/],
    ['403', 403, /HTTP status 403/],
    ['404', 404, /HTTP status 404/],
    ['429', 429, /HTTP status 429/],
    ['500', 500, /HTTP status 500/],
    ['502', 502, /HTTP status 502/],
    ['503', 503, /HTTP status 503/],
    ['504', 504, /HTTP status 504/],
    ['200.5 float', 200.5, /invalid HTTP status \(200\.5\)/],
    ['NaN', Number.NaN, /invalid HTTP status \(NaN\)/],
    ['Infinity', Number.POSITIVE_INFINITY, /invalid HTTP status \(Infinity\)/],
    ['null', null, /invalid HTTP status \(null\)/],
    ['string "200"', '200', /invalid HTTP status \(string\)/],
    ['string "ok"', 'ok', /invalid HTTP status \(string\)/],
    ['empty string', '', /invalid HTTP status \(string\)/],
    ['boolean true', true, /invalid HTTP status \(boolean\)/],
    ['object', {}, /invalid HTTP status \(object\)/],
  ];

  for (const [label, status, expected] of badStatuses) {
    // 1. readAllRows
    const readClient = makeClient(call =>
      call.table === 'master_products'
        ? { data: [validMasterRow()], error: null, status }
        : defaultResponder(call)
    );
    await assert.rejects(planRewrite(readClient.client, probe), expected, `read status=${label}`);

    // 2. planRevert
    const revertClient = makeClient(() => ({
      data: [{ id: 'm1', thumbnail: newUrl('a/b/one.png'), images: [newUrl('a/b/one.png')] }],
      error: null,
      status,
    }));
    await assert.rejects(
      planRevert(revertClient.client, sampleRevertRows),
      expected,
      `planRevert status=${label}`
    );

    // 3. updateRow (must surface status failure, NOT CAS conflict)
    const updateClient = makeClient(call =>
      call.kind === 'update' && call.table === 'products'
        ? { data: [], error: null, status }
        : defaultResponder(call)
    );
    await assert.rejects(
      rewriteCellphonesImagePathWith(updateClient.client, applyArgs(2), {
        probe,
        writeSnapshot: memoryWriter,
      }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Updating products p1 failed:/);
        assert.match(err.message, expected);
        assert.doesNotMatch(err.message, /changed 0 row\(s\)/);
        return true;
      },
      `updateRow status=${label}`
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 5. Data array & row validation in readAllRows() and planRevert()                           */
/* ------------------------------------------------------------------------------------------ */

test('readAllRows and planRevert reject non-array, non-plain, sparse, oversized, and throwing data arrays', async () => {
  const sparse = new Array<unknown>(2);
  sparse[0] = validMasterRow('m1');
  // index 1 is a hole

  const nullProtoArr = Object.setPrototypeOf([validMasterRow('m1')], null);
  const subArr = new CustomArray<Record<string, unknown>>();
  subArr.push(validMasterRow('m1'));

  const badDataCases: ReadonlyArray<readonly [string, () => unknown]> = [
    ['null data', () => null],
    ['plain object data', () => ({})],
    ['string data', () => '[]'],
    ['number data', () => 0],
    ['subclass array (CustomArray)', () => subArr],
    ['null-prototype array', () => nullProtoArr],
    ['array with own __proto__', () => ownProtoArray([validMasterRow('m1')])],
    ['sparse array', () => sparse],
    ['throwing array length getter', () => throwingLengthArray()],
    ['fake negative length array', () => fakeLengthArray(-1)],
    ['fake -0 length array', () => fakeLengthArray(-0)],
    ['fake float length array', () => fakeLengthArray(1.5)],
    ['fake NaN length array', () => fakeLengthArray(Number.NaN)],
    ['throwing index getter', () => throwingIndexArray()],
    ['throwing index descriptor proxy', () => throwingIndexOwnDescArray()],
  ];

  for (const [label, makeData] of badDataCases) {
    const readClient = makeClient(call =>
      call.table === 'master_products'
        ? { data: makeData(), error: null, status: 200 }
        : defaultResponder(call)
    );
    await assert.rejects(
      planRewrite(readClient.client, probe),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read master_products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `readAllRows must reject ${label}`
    );

    const revertClient = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
    await assert.rejects(
      planRevert(revertClient.client, sampleRevertRows),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read master_products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `planRevert must reject ${label}`
    );
  }

  // Oversized page in readAllRows (> PAGE_SIZE = 500) fails closed instead of truncating.
  const oversizedPage = Array.from({ length: 501 }, (_, i) => validProductRow(`p${i}`));
  const oversizedReadClient = makeClient(call =>
    call.table === 'products'
      ? { data: oversizedPage, error: null, status: 200 }
      : { data: [], error: null, status: 200 }
  );
  await assert.rejects(
    planRewrite(oversizedReadClient.client, probe),
    /Failed to read products: PostgREST returned array data exceeding maximum length \(500\)/
  );

  // Oversized chunk response in planRevert (> IN_CHUNK = 50) fails closed instead of truncating.
  const oversizedChunk = Array.from({ length: 51 }, (_, i) => validMasterRow(`m${i}`));
  const oversizedRevertClient = makeClient(() => ({
    data: oversizedChunk,
    error: null,
    status: 200,
  }));
  await assert.rejects(
    planRevert(oversizedRevertClient.client, sampleRevertRows),
    /Failed to read master_products: PostgREST returned array data exceeding maximum length \(50\)/
  );
});

test('readAllRows and planRevert fail closed on non-plain or corrupt rows instead of dropping them', async () => {
  const corruptRows: ReadonlyArray<readonly [string, () => unknown]> = [
    ['primitive string row', () => 'garbage'],
    ['null row', () => null],
    ['array row', () => []],
    ['Date row', () => new Date()],
    ['row with own __proto__', () => ownProtoEnvelope({ id: 'm1', images: [] })],
    ['row with throwing ownKeys', () => throwingOwnKeysProxy({ id: 'm1', images: [] })],
    ['missing id', () => ({ images: [oldUrl('a/b/one.png')], thumbnail: oldUrl('a/b/one.png') })],
    ['empty id', () => ({ id: '', images: [oldUrl('a/b/one.png')] })],
    ['null id', () => ({ id: null, images: [oldUrl('a/b/one.png')] })],
    ['numeric id', () => ({ id: 123, images: [oldUrl('a/b/one.png')] })],
    ['id with control character', () => ({ id: 'm1\u0000', images: [] })],
    ['id with newline', () => ({ id: 'm1\nbad', images: [] })],
    ['id exceeding 100 chars', () => ({ id: 'x'.repeat(101), images: [] })],
    ['throwing id getter', () => throwingGetter('id', { images: [] })],
    ['throwing images getter', () => throwingGetter('images', { id: 'm1' })],
    ['throwing thumbnail getter', () => throwingGetter('thumbnail', { id: 'm1', images: [] })],
    ['throwing images length getter', () => ({ id: 'm1', images: throwingLengthArray() })],
    ['throwing images element getter', () => ({ id: 'm1', images: throwingIndexArray() })],
    ['revoked proxy images', () => ({ id: 'm1', images: revokedProxy() })],
    ['non-string thumbnail number', () => ({ id: 'm1', images: [], thumbnail: 42 })],
    ['non-string thumbnail object', () => ({ id: 'm1', images: [], thumbnail: {} })],
  ];

  for (const [label, makeRow] of corruptRows) {
    const readClient = makeClient(call =>
      call.table === 'master_products'
        ? { data: [makeRow()], error: null, status: 200 }
        : { data: [], error: null, status: 200 }
    );
    await assert.rejects(
      planRewrite(readClient.client, probe),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read master_products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `readAllRows must fail closed on corrupt row (${label})`
    );

    const revertClient = makeClient(() => ({ data: [makeRow()], error: null, status: 200 }));
    await assert.rejects(
      planRevert(revertClient.client, sampleRevertRows),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to read master_products:/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `planRevert must fail closed on corrupt row (${label}) instead of reporting row not found`
    );
  }

  // planRevert also rejects duplicate row IDs returned in the same chunk.
  const dupRevertClient = makeClient(() => ({
    data: [
      { id: 'm1', thumbnail: newUrl('a/b/one.png'), images: [newUrl('a/b/one.png')] },
      { id: 'm1', thumbnail: newUrl('a/b/one.png'), images: [newUrl('a/b/one.png')] },
    ],
    error: null,
    status: 200,
  }));
  await assert.rejects(
    planRevert(dupRevertClient.client, sampleRevertRows),
    /Failed to read master_products: PostgREST returned duplicate row id m1/
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 6. Pagination loop guards in readAllRows()                                                 */
/* ------------------------------------------------------------------------------------------ */

test('readAllRows fails closed when a full page yields 0 newly seen IDs (stalled pagination)', async () => {
  const samePage = Array.from({ length: 500 }, (_, i) =>
    validProductRow(`p${String(i).padStart(4, '0')}`)
  );
  let productCalls = 0;
  const { client } = makeClient(call => {
    if (call.table !== 'products') return { data: [], error: null, status: 200 };
    productCalls += 1;
    return { data: samePage.map(r => ({ ...r })), error: null, status: 200 };
  });
  await assert.rejects(
    planRewrite(client, probe),
    /Failed to read products: PostgREST pagination stalled \(full page 1 yielded 0 new rows\)/
  );
  assert.equal(productCalls, 2, 'must abort immediately on first stalled full page');
});

test('readAllRows fails closed on duplicate IDs within a single page', async () => {
  const { client } = makeClient(call =>
    call.table === 'products'
      ? {
          data: [validProductRow('p1'), validProductRow('p1')],
          error: null,
          status: 200,
        }
      : { data: [], error: null, status: 200 }
  );
  await assert.rejects(
    planRewrite(client, probe),
    /Failed to read products: PostgREST returned duplicate row id p1 on page 0/
  );
});

test('readAllRows enforces MAX_REWRITE_PAGES on slow-trickle overlapping pagination', async () => {
  // Sliding window of 500 distinct IDs advancing by 1 new ID per page:
  // never hits stalled-page (newlySeen=1) or MAX_ROWS (520 <= 5000), must hit MAX_REWRITE_PAGES.
  let productPages = 0;
  const { client } = makeClient(call => {
    if (call.table !== 'products') return { data: [], error: null, status: 200 };
    const start = productPages;
    productPages += 1;
    const rows = Array.from({ length: 500 }, (_, i) =>
      validProductRow(`p${String(start + i).padStart(4, '0')}`)
    );
    return { data: rows, error: null, status: 200 };
  });
  await assert.rejects(
    planRewrite(client, probe),
    new RegExp(
      `Failed to read products: exceeded maximum pagination limit \\(${MAX_REWRITE_PAGES} pages\\)`
    )
  );
  assert.equal(productPages, MAX_REWRITE_PAGES);
});

test('readAllRows still allows valid partial boundary overlap across pages (repeatAcrossPages)', async () => {
  // 1001 rows across 3 pages where each subsequent page repeats the last row of the prior page.
  const allRows = Array.from({ length: 1001 }, (_, i) => ({
    id: `p${String(i).padStart(4, '0')}`,
    images: i % 500 === 0 ? [oldUrl(`a/b/f${i}.png`)] : [newUrl(`a/b/f${i}.png`)],
  }));
  let productPage = 0;
  const { client } = makeClient(call => {
    if (call.table !== 'products') return { data: [], error: null, status: 200 };
    const p = productPage;
    productPage += 1;
    if (p === 0) return { data: allRows.slice(0, 500), error: null, status: 200 };
    if (p === 1) return { data: allRows.slice(499, 999), error: null, status: 200 }; // 1 overlap + 499 new
    return { data: allRows.slice(998, 1001), error: null, status: 200 }; // 1 overlap + 2 new
  });
  const plan = await planRewrite(client, probe);
  assert.equal(plan.counts.products.scanned, 1001);
  assert.deepEqual(
    plan.changes.map(c => c.id),
    ['p0000', 'p0500', 'p1000']
  );

  // Exact 500-row table with 1 overlapping row on the terminating partial page (< PAGE_SIZE) succeeds.
  const exact500 = Array.from({ length: 500 }, (_, i) => ({
    id: `p${String(i).padStart(4, '0')}`,
    images: i === 0 ? [oldUrl('a/b/f0.png')] : [newUrl(`a/b/f${i}.png`)],
  }));
  let exactPage = 0;
  const { client: exactClient } = makeClient(call => {
    if (call.table !== 'products') return { data: [], error: null, status: 200 };
    const p = exactPage;
    exactPage += 1;
    if (p === 0) return { data: exact500, error: null, status: 200 };
    return { data: [exact500[499]!], error: null, status: 200 }; // partial page with 0 new rows -> terminates
  });
  const exactPlan = await planRewrite(exactClient, probe);
  assert.equal(exactPlan.counts.products.scanned, 500);
  assert.deepEqual(
    exactPlan.changes.map(c => c.id),
    ['p0000']
  );
});

test('readAllRows fails closed on mid-pagination outage instead of truncating scan', async () => {
  const firstPage = Array.from({ length: 500 }, (_, i) =>
    validProductRow(`p${String(i).padStart(4, '0')}`)
  );
  let productPage = 0;
  const { client } = makeClient(call => {
    if (call.table !== 'products') return { data: [], error: null, status: 200 };
    const p = productPage;
    productPage += 1;
    if (p === 0) return { data: firstPage, error: null, status: 200 };
    return { data: null, error: null, status: 503 };
  });
  await assert.rejects(
    planRewrite(client, probe),
    /Failed to read products: PostgREST returned HTTP status 503/
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 7. updateRow() target verification and CAS conflict distinction                            */
/* ------------------------------------------------------------------------------------------ */

test('updateRow rejects non-plain/sparse/wrong-ID/malformed returned rows while preserving CAS conflict handling', async () => {
  const sparseUpdate = new Array<unknown>(2);
  sparseUpdate[1] = { id: 'p1' };
  const subArrUpdate = new CustomArray<Record<string, unknown>>();
  subArrUpdate.push({ id: 'p1' });

  const badUpdatePayloads: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    [
      'garbage string element',
      () => ({ data: ['garbage'], error: null, status: 200 }),
      /malformed row at index 0/,
    ],
    [
      'null element',
      () => ({ data: [null], error: null, status: 200 }),
      /malformed row at index 0/,
    ],
    ['empty object row', () => ({ data: [{}], error: null, status: 200 }), /missing or invalid id/],
    [
      'empty string id',
      () => ({ data: [{ id: '' }], error: null, status: 200 }),
      /missing or invalid id/,
    ],
    [
      'numeric id',
      () => ({ data: [{ id: 123 }], error: null, status: 200 }),
      /missing or invalid id/,
    ],
    [
      'control char id',
      () => ({ data: [{ id: 'p1\n' }], error: null, status: 200 }),
      /missing or invalid id/,
    ],
    [
      'wrong id',
      () => ({ data: [{ id: 'wrong-id' }], error: null, status: 200 }),
      /unexpected row id wrong-id \(expected p1\)/,
    ],
    [
      'second row has wrong id',
      () => ({ data: [{ id: 'p1' }, { id: 'wrong-id' }], error: null, status: 200 }),
      /unexpected row id wrong-id \(expected p1\)/,
    ],
    [
      'throwing id getter',
      () => ({ data: [throwingGetter('id')], error: null, status: 200 }),
      /unreadable row at index 0/,
    ],
    [
      'sparse update array',
      () => ({ data: sparseUpdate, error: null, status: 200 }),
      /sparse array at index 0/,
    ],
    ['subclass array', () => ({ data: subArrUpdate, error: null, status: 200 }), /non-array data/],
    [
      'own __proto__ array',
      () => ({ data: ownProtoArray([{ id: 'p1' }]), error: null, status: 200 }),
      /non-array data/,
    ],
    ['null data', () => ({ data: null, error: null, status: 200 }), /non-array data/],
  ];

  for (const [label, makePayload, expected] of badUpdatePayloads) {
    const { client } = makeClient(call =>
      call.kind === 'update' && call.table === 'products' ? makePayload() : defaultResponder(call)
    );
    await assert.rejects(
      rewriteCellphonesImagePathWith(client, applyArgs(2), {
        probe,
        writeSnapshot: memoryWriter,
      }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Updating products p1 failed:.*\(1 written before it\)/);
        assert.match(err.message, expected);
        assert.doesNotMatch(err.message, /changed 0 row\(s\)/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `updateRow must reject ${label}`
    );
  }

  // Legitimate CAS conflict (valid empty array) still reports changed 0 row(s).
  const casClient = makeClient(call =>
    call.kind === 'update' && call.table === 'products'
      ? { data: [], error: null, status: 200 }
      : defaultResponder(call)
  );
  await assert.rejects(
    rewriteCellphonesImagePathWith(casClient.client, applyArgs(2), {
      probe,
      writeSnapshot: memoryWriter,
    }),
    /Updating products p1 changed 0 row\(s\), not 1: it was edited since the read \(1 written before it\)/
  );

  // Two rows matching the same id reports changed 2 row(s), not 1.
  const multiClient = makeClient(call =>
    call.kind === 'update' && call.table === 'products'
      ? { data: [{ id: 'p1' }, { id: 'p1' }], error: null, status: 200 }
      : defaultResponder(call)
  );
  await assert.rejects(
    rewriteCellphonesImagePathWith(multiClient.client, applyArgs(2), {
      probe,
      writeSnapshot: memoryWriter,
    }),
    /Updating products p1 changed 2 row\(s\), not 1: it was edited since the read \(1 written before it\)/
  );

  // Revert apply also enforces updateRow target validation.
  const snapJson = JSON.stringify(buildSnapshot({ changes: sampleRevertRows }));
  const badRevertApply = makeClient(call => {
    if (call.kind === 'select') {
      return {
        data: [{ id: 'm1', thumbnail: newUrl('a/b/one.png'), images: [newUrl('a/b/one.png')] }],
        error: null,
        status: 200,
      };
    }
    return { data: [{ id: 'wrong-master' }], error: null, status: 200 };
  });
  await assert.rejects(
    rewriteCellphonesImagePathWith(
      badRevertApply.client,
      { revert: 'snap.json', apply: true, expect: 1 },
      { readSnapshotFile: async () => snapJson, writeSnapshot: memoryWriter }
    ),
    /Updating master_products m1 failed: PostgREST updated unexpected row id wrong-master \(expected m1\) \(0 written before it\)/
  );
});
