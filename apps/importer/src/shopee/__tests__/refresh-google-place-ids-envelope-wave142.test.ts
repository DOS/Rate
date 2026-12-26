/**
 * DOS/Rate#5299 (Wave 142): `refresh-google-place-ids.ts` must fail closed across PostgREST
 * reads (`listResolved`), pagination, CAS writes (`swapPlaceId`), and Google Place Details HTTP
 * responses (`createGoogleIdCheck`) on non-plain/revoked-proxy envelopes, own `__proto__`,
 * empty envelopes, throwing getters, non-null/falsy/string errors, invalid HTTP statuses
 * (`0`, `-0`, `1xx`, `204`, `205`, `3xx`, `4xx`, `429`, `5xx`, non-integer, string),
 * non-plain/sparse/oversized/throwing `data` arrays, corrupt rows or nested `master_products`,
 * stalled or runaway pagination, multi-row/wrong-ID CAS swaps, and HTTP 204/205 / non-200 2xx /
 * invalid Google API responses.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_REFRESH_PAGES,
  createGoogleIdCheck,
  createSupabaseRefreshStore,
  runRefresh,
} from '../jobs/refresh-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';
const ID_C = 'ChIJLU7jZClu5kcR4PcOOO6p3I0';

interface RecordedCall {
  readonly kind: 'select' | 'update';
  readonly table: string;
  readonly range?: readonly [number, number];
  readonly inValues?: readonly unknown[];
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
      let inValues: unknown[] | undefined;
      let updateValues: Record<string, unknown> | null = null;

      const dispatch = () => {
        const call: RecordedCall = {
          kind: updateValues === null ? 'select' : 'update',
          table,
          ...(range ? { range } : {}),
          ...(inValues ? { inValues } : {}),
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

      const builder: Record<string, unknown> = {
        select() {
          if (updateValues !== null) {
            return dispatch();
          }
          return builder;
        },
        not() {
          return builder;
        },
        eq(col: string, val: unknown) {
          eqConds.push([col, val]);
          return builder;
        },
        order() {
          return builder;
        },
        range(from: number, to: number) {
          range = [from, to];
          const preview: RecordedCall = {
            kind: 'select',
            table,
            range,
            eqConds: [...eqConds],
            callIndex: calls.length,
          };
          if (opts.rawReturnFor?.(preview)) {
            calls.push(preview);
            return respond(preview);
          }
          return builder;
        },
        in(_col: string, vals: readonly unknown[]) {
          inValues = [...vals];
          return builder;
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        then(resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) {
          const out = dispatch();
          if (out && typeof (out as { then?: unknown }).then === 'function') {
            return (out as PromiseLike<unknown>).then(resolve, reject);
          }
          return Promise.resolve(out).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

function validDbRow(
  suffix = 'a',
  googlePlaceId = ID_A,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    master_id: `id-${suffix}`,
    address: '1 Nguyen Hue, Quan 1',
    geo_lat: 10.7769,
    geo_lng: 106.7009,
    google_place_id: googlePlaceId,
    master_products: {
      model_key: `place:${suffix}`,
      name: `Place ${suffix}`,
      status: 'published',
      entity_type: 'place',
    },
    ...overrides,
  };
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

function throwingIndexArray(seed: unknown[] = [validDbRow()]): unknown {
  const arr = [...seed];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

function throwingIndexOwnDescArray(seed: unknown[] = [validDbRow()]): unknown {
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

function makeTrackedStream(bodyText = '{"id":"ChIJN1t_tDeuEmsRUsoyG83frY4"}'): {
  stream: ReadableStream<Uint8Array>;
  isCancelled: () => boolean;
} {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, isCancelled: () => cancelled };
}

const noSearch = async () => {
  throw new Error('search must not run');
};

describe('refresh-google-place-ids PostgREST envelope, row, CAS swap, and HTTP 204/205 hardening (DOS/Rate#5299)', () => {
  it('exports MAX_REFRESH_PAGES as a bounded positive integer', () => {
    assert.equal(MAX_REFRESH_PAGES, 100);
  });

  it('accepts valid 2xx statuses (200, 201, 202, 206), omitted status, undefined status, null-prototype envelopes, and valid row variants', async () => {
    for (const status of [200, 201, 202, 206, undefined, 'omit' as const]) {
      const { client } = makeClient(call => {
        const data =
          call.kind === 'select'
            ? [
                validDbRow('a', ID_A),
                validDbRow('b', ID_B, {
                  address: null,
                  geo_lat: -0,
                  geo_lng: -0,
                  master_products: [{ model_key: 'place:b', name: 'Place b' }],
                }),
              ]
            : [{ master_id: 'id-a' }];
        return status === 'omit' ? { data, error: null } : { data, error: null, status };
      });
      const store = createSupabaseRefreshStore(client);
      const places = await store.listResolved();
      assert.equal(places.length, 2, `status=${String(status)}`);
      assert.equal(places[0]!.masterId, 'id-a');
      assert.equal(places[1]!.address, null);
      assert.equal(Object.is(places[1]!.lat, 0), true);
      assert.equal(Object.is(places[1]!.lng, 0), true);
      assert.equal(await store.swapPlaceId('id-a', ID_A, ID_C), true);
    }

    // Null-prototype envelopes and null-prototype rows/nested master_products succeed.
    const { client: nullProtoClient } = makeClient(call => {
      const env = Object.create(null) as Record<string, unknown>;
      if (call.kind === 'select') {
        const master = Object.assign(Object.create(null), {
          model_key: 'place:a',
          name: 'Place a',
          status: 'published',
          entity_type: 'place',
        });
        const row = Object.assign(Object.create(null), {
          master_id: 'id-a',
          address: null,
          geo_lat: 10.77,
          geo_lng: 106.7,
          google_place_id: ID_A,
          master_products: master,
        });
        env.data = [row];
      } else {
        env.data = [Object.assign(Object.create(null), { master_id: 'id-a' })];
      }
      env.error = null;
      env.status = 200;
      return env;
    });
    const nullProtoStore = createSupabaseRefreshStore(nullProtoClient);
    const listed = await nullProtoStore.listResolved();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.modelKey, 'place:a');
    assert.equal(await nullProtoStore.swapPlaceId('id-a', ID_A, null), true);
  });

  it('preserves missing google_place_id column diagnostic on PostgREST 400 and omitted status', async () => {
    for (const env of [
      {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist', code: '42703' },
        status: 400,
      },
      {
        data: null,
        error: { message: 'column google_place_id does not exist' },
      },
    ]) {
      const { client } = makeClient(() => env);
      const store = createSupabaseRefreshStore(client);
      await assert.rejects(
        store.listResolved(),
        /rate\.place_details\.google_place_id does not exist: the DOS-Me migration is not applied here/
      );
    }
  });

  it('listResolved and swapPlaceId fail closed on malformed, hostile, and empty PostgREST envelopes', async () => {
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
      const readClient = makeClient(() => makeEnv(), rawReturn ? { rawReturnFor: () => true } : {});
      const readStore = createSupabaseRefreshStore(readClient.client);
      await assert.rejects(
        readStore.listResolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listResolved must fail closed on ${label}`
      );

      const writeClient = makeClient(
        () => makeEnv(),
        rawReturn ? { rawReturnFor: () => true } : {}
      );
      const writeStore = createSupabaseRefreshStore(writeClient.client);
      await assert.rejects(
        writeStore.swapPlaceId('id-a', ID_A, ID_B),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `swapPlaceId must fail closed on ${label}`
      );
    }
  });

  it('preserves string/structured errors and fails closed on falsy/weird error values', async () => {
    const strClient = makeClient(() => ({ data: null, error: 'connection reset' }));
    const strStore = createSupabaseRefreshStore(strClient.client);
    await assert.rejects(strStore.listResolved(), /place read failed: connection reset/);
    await assert.rejects(
      strStore.swapPlaceId('id-a', ID_A, ID_B),
      /place id write failed: connection reset/
    );

    const structuredClient = makeClient(() => ({
      data: null,
      error: {
        message: 'db\u0000timeout',
        code: '57014',
        details: 'statement canceled',
        hint: 'retry later',
      },
    }));
    const structuredStore = createSupabaseRefreshStore(structuredClient.client);
    await assert.rejects(
      structuredStore.listResolved(),
      /place read failed: db timeout; code 57014; details: statement canceled; hint: retry later/
    );

    const errorInstanceClient = makeClient(() => ({
      data: null,
      error: new Error('socket hang up'),
    }));
    const errorInstanceStore = createSupabaseRefreshStore(errorInstanceClient.client);
    await assert.rejects(errorInstanceStore.listResolved(), /place read failed: socket hang up/);

    const falsyErrors: ReadonlyArray<readonly [string, unknown]> = [
      ['false', false],
      ['0', 0],
      ['empty string', ''],
      ['whitespace string', '  \n\t '],
      ['NaN', Number.NaN],
      ['empty array', []],
      ['empty object', {}],
      ['throwing message getter inside error', throwingGetter('message')],
    ];
    for (const [label, rawError] of falsyErrors) {
      const c = makeClient(() => ({ data: [{ master_id: 'id-a' }], error: rawError, status: 200 }));
      const s = createSupabaseRefreshStore(c.client);
      await assert.rejects(
        s.listResolved(),
        /place read failed: unknown error/,
        `listResolved must fail closed on error=${label}`
      );
      await assert.rejects(
        s.swapPlaceId('id-a', ID_A, ID_B),
        /place id write failed: unknown error/,
        `swapPlaceId must fail closed on error=${label}`
      );
    }
  });

  it('rejects invalid and non-2xx HTTP statuses in listResolved and swapPlaceId (including 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx)', async () => {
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
      ['boolean true', true, /invalid HTTP status \(boolean\)/],
      ['object', {}, /invalid HTTP status \(object\)/],
    ];

    for (const [label, status, expected] of badStatuses) {
      const readClient = makeClient(() => ({ data: [validDbRow()], error: null, status }));
      await assert.rejects(
        createSupabaseRefreshStore(readClient.client).listResolved(),
        expected,
        `listResolved status=${label}`
      );

      const writeClient = makeClient(() => ({ data: [], error: null, status }));
      await assert.rejects(
        createSupabaseRefreshStore(writeClient.client).swapPlaceId('id-a', ID_A, ID_B),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.match(err.message, expected);
          return true;
        },
        `swapPlaceId status=${label}`
      );
    }
  });

  it('rejects non-array, null, non-plain, sparse, oversized, and throwing data arrays in listResolved and swapPlaceId', async () => {
    const sparse = new Array<unknown>(2);
    sparse[0] = validDbRow('a');
    const nullProtoArr = Object.setPrototypeOf([validDbRow('a')], null);
    const subArr = new CustomArray<Record<string, unknown>>();
    subArr.push(validDbRow('a'));

    const badDataCases: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null data', () => null],
      ['plain object data', () => ({})],
      ['string data', () => '[]'],
      ['number data', () => 0],
      ['subclass array', () => subArr],
      ['null-prototype array', () => nullProtoArr],
      ['array with own __proto__', () => ownProtoArray([validDbRow('a')])],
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
      const readClient = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
      await assert.rejects(
        createSupabaseRefreshStore(readClient.client).listResolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listResolved must reject ${label}`
      );

      const writeClient = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
      await assert.rejects(
        createSupabaseRefreshStore(writeClient.client).swapPlaceId('id-a', ID_A, ID_B),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `swapPlaceId must reject ${label}`
      );
    }

    // Oversized page (> PAGE_SIZE = 1000) fails closed.
    const oversizedPage = Array.from({ length: 1001 }, (_, i) =>
      validDbRow(`p${i}`, `ChIJplace${String(i).padStart(12, '0')}`)
    );
    const oversizedClient = makeClient(() => ({ data: oversizedPage, error: null, status: 200 }));
    await assert.rejects(
      createSupabaseRefreshStore(oversizedClient.client).listResolved(),
      /place read failed: PostgREST returned array data exceeding maximum length \(1000\)/
    );
  });

  it('listResolved fails closed on corrupt rows and malformed nested master_products instead of silently dropping rows', async () => {
    const sparseMasterArr = new Array<unknown>(1);
    const subMasterArr = new CustomArray<Record<string, unknown>>();
    subMasterArr.push({ model_key: 'place:a', name: 'Place a' });

    const corruptRows: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null row', () => null],
      ['primitive row', () => 'bad'],
      ['array row', () => []],
      ['Date row', () => new Date()],
      ['row with own __proto__', () => ownProtoEnvelope(validDbRow())],
      ['row with throwing ownKeys', () => throwingOwnKeysProxy(validDbRow())],
      ['throwing master_id getter', () => throwingGetter('master_id', validDbRow())],
      ['throwing google_place_id getter', () => throwingGetter('google_place_id', validDbRow())],
      ['throwing geo_lat getter', () => throwingGetter('geo_lat', validDbRow())],
      ['throwing master_products getter', () => throwingGetter('master_products', validDbRow())],
      ['missing master_id', () => validDbRow('a', ID_A, { master_id: undefined })],
      ['empty master_id', () => validDbRow('a', ID_A, { master_id: '' })],
      ['whitespace master_id', () => validDbRow('a', ID_A, { master_id: '   ' })],
      ['numeric master_id', () => validDbRow('a', ID_A, { master_id: 42 })],
      ['control char master_id', () => validDbRow('a', ID_A, { master_id: 'id-a\n' })],
      ['oversized master_id', () => validDbRow('a', ID_A, { master_id: 'x'.repeat(129) })],
      ['null google_place_id', () => validDbRow('a', ID_A, { google_place_id: null })],
      ['empty google_place_id', () => validDbRow('a', ID_A, { google_place_id: '' })],
      ['whitespace google_place_id', () => validDbRow('a', ID_A, { google_place_id: '  ' })],
      ['numeric google_place_id', () => validDbRow('a', ID_A, { google_place_id: 123 })],
      [
        'control char google_place_id',
        () => validDbRow('a', ID_A, { google_place_id: `${ID_A}\u0000` }),
      ],
      ['NaN geo_lat', () => validDbRow('a', ID_A, { geo_lat: Number.NaN })],
      ['Infinity geo_lat', () => validDbRow('a', ID_A, { geo_lat: Number.POSITIVE_INFINITY })],
      ['-Infinity geo_lng', () => validDbRow('a', ID_A, { geo_lng: Number.NEGATIVE_INFINITY })],
      ['string geo_lat', () => validDbRow('a', ID_A, { geo_lat: '10.77' })],
      ['null geo_lng', () => validDbRow('a', ID_A, { geo_lng: null })],
      ['out-of-range geo_lat > 90', () => validDbRow('a', ID_A, { geo_lat: 90.1 })],
      ['out-of-range geo_lat < -90', () => validDbRow('a', ID_A, { geo_lat: -90.1 })],
      ['out-of-range geo_lng > 180', () => validDbRow('a', ID_A, { geo_lng: 180.1 })],
      ['out-of-range geo_lng < -180', () => validDbRow('a', ID_A, { geo_lng: -180.1 })],
      ['undefined address', () => validDbRow('a', ID_A, { address: undefined })],
      ['numeric address', () => validDbRow('a', ID_A, { address: 123 })],
      ['object address', () => validDbRow('a', ID_A, { address: {} })],
      ['NUL byte in address', () => validDbRow('a', ID_A, { address: '1 Nguyen\u0000Hue' })],
      ['null master_products', () => validDbRow('a', ID_A, { master_products: null })],
      ['undefined master_products', () => validDbRow('a', ID_A, { master_products: undefined })],
      ['primitive master_products', () => validDbRow('a', ID_A, { master_products: 'place:a' })],
      ['Date master_products', () => validDbRow('a', ID_A, { master_products: new Date() })],
      [
        'own __proto__ master_products',
        () =>
          validDbRow('a', ID_A, {
            master_products: ownProtoEnvelope({ model_key: 'place:a', name: 'Place a' }),
          }),
      ],
      [
        'throwing getter inside master_products',
        () =>
          validDbRow('a', ID_A, {
            master_products: throwingGetter('model_key', { name: 'Place a' }),
          }),
      ],
      ['empty master_products array', () => validDbRow('a', ID_A, { master_products: [] })],
      [
        '2-element master_products array',
        () =>
          validDbRow('a', ID_A, {
            master_products: [
              { model_key: 'place:a', name: 'Place a' },
              { model_key: 'place:b', name: 'Place b' },
            ],
          }),
      ],
      [
        'sparse master_products array',
        () => validDbRow('a', ID_A, { master_products: sparseMasterArr }),
      ],
      [
        'subclass master_products array',
        () => validDbRow('a', ID_A, { master_products: subMasterArr }),
      ],
      [
        'own __proto__ master_products array',
        () =>
          validDbRow('a', ID_A, {
            master_products: ownProtoArray([{ model_key: 'place:a', name: 'Place a' }]),
          }),
      ],
      [
        'throwing length master_products array',
        () => validDbRow('a', ID_A, { master_products: throwingLengthArray() }),
      ],
      [
        'throwing index master_products array',
        () =>
          validDbRow('a', ID_A, {
            master_products: throwingIndexArray([{ model_key: 'place:a', name: 'Place a' }]),
          }),
      ],
      [
        'master_products array with null element',
        () => validDbRow('a', ID_A, { master_products: [null] }),
      ],
      [
        'master_products array with throwing getter element',
        () =>
          validDbRow('a', ID_A, {
            master_products: [throwingGetter('name', { model_key: 'place:a' })],
          }),
      ],
      ['missing model_key', () => validDbRow('a', ID_A, { master_products: { name: 'Place a' } })],
      [
        'empty model_key',
        () => validDbRow('a', ID_A, { master_products: { model_key: '', name: 'Place a' } }),
      ],
      [
        'control char model_key',
        () =>
          validDbRow('a', ID_A, { master_products: { model_key: 'place:a\t', name: 'Place a' } }),
      ],
      ['missing name', () => validDbRow('a', ID_A, { master_products: { model_key: 'place:a' } })],
      [
        'whitespace name',
        () => validDbRow('a', ID_A, { master_products: { model_key: 'place:a', name: '   ' } }),
      ],
      [
        'control char name',
        () =>
          validDbRow('a', ID_A, { master_products: { model_key: 'place:a', name: 'Place\u0007' } }),
      ],
      [
        'unexpected master_products.status',
        () =>
          validDbRow('a', ID_A, {
            master_products: {
              model_key: 'place:a',
              name: 'Place a',
              status: 'draft',
              entity_type: 'place',
            },
          }),
      ],
      [
        'unexpected master_products.entity_type',
        () =>
          validDbRow('a', ID_A, {
            master_products: {
              model_key: 'place:a',
              name: 'Place a',
              status: 'published',
              entity_type: 'product',
            },
          }),
      ],
    ];

    for (const [label, makeRow] of corruptRows) {
      const { client } = makeClient(() => ({ data: [makeRow()], error: null, status: 200 }));
      await assert.rejects(
        createSupabaseRefreshStore(client).listResolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listResolved must fail closed on corrupt row (${label})`
      );
    }
  });

  it('listResolved enforces duplicate-in-page, stalled pagination, MAX_REFRESH_PAGES, mid-pagination outage, and allows valid boundary overlap', async () => {
    // 1. Duplicate master_id within a single page fails closed.
    const dupClient = makeClient(() => ({
      data: [validDbRow('a', ID_A), validDbRow('a', ID_A)],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      createSupabaseRefreshStore(dupClient.client).listResolved(),
      /place read failed: PostgREST returned duplicate master_id id-a on page 0/
    );

    // 2. Stalled full page (0 newly seen IDs) aborts immediately on page 1.
    const fullPage = Array.from({ length: 1000 }, (_, i) =>
      validDbRow(`p${String(i).padStart(4, '0')}`, `ChIJplace${String(i).padStart(12, '0')}`)
    );
    let stalledCalls = 0;
    const stalledClient = makeClient(() => {
      stalledCalls += 1;
      return { data: fullPage, error: null, status: 200 };
    });
    await assert.rejects(
      createSupabaseRefreshStore(stalledClient.client).listResolved(),
      /place read failed: PostgREST pagination stalled \(full page 1 yielded 0 new rows\)/
    );
    assert.equal(stalledCalls, 2);

    // 3. Slow-trickle sliding window hits MAX_REFRESH_PAGES.
    const pool = Array.from({ length: 1000 + MAX_REFRESH_PAGES + 5 }, (_, i) =>
      validDbRow(`t${String(i).padStart(4, '0')}`, `ChIJtrick${String(i).padStart(12, '0')}`)
    );
    let tricklePage = 0;
    const trickleClient = makeClient(() => {
      const start = tricklePage;
      tricklePage += 1;
      return { data: pool.slice(start, start + 1000), error: null, status: 200 };
    });
    await assert.rejects(
      createSupabaseRefreshStore(trickleClient.client).listResolved(),
      new RegExp(
        `place read failed: exceeded maximum pagination limit \\(${MAX_REFRESH_PAGES} pages\\)`
      )
    );
    assert.equal(tricklePage, MAX_REFRESH_PAGES);

    // 4. Mid-pagination outage (status 503 or null data on page 1) fails closed instead of truncating.
    for (const page1Env of [
      { data: null, error: null, status: 503 },
      { data: null, error: null, status: 200 },
    ]) {
      let page = 0;
      const outageClient = makeClient(() => {
        const p = page;
        page += 1;
        return p === 0 ? { data: fullPage, error: null, status: 200 } : page1Env;
      });
      await assert.rejects(
        createSupabaseRefreshStore(outageClient.client).listResolved(),
        /place read failed:/
      );
    }

    // 5. Valid partial boundary overlap across pages (including terminating partial page) succeeds.
    const allRows = Array.from({ length: 1002 }, (_, i) =>
      validDbRow(`o${String(i).padStart(4, '0')}`, `ChIJoverl${String(i).padStart(12, '0')}`)
    );
    let overlapPage = 0;
    const overlapClient = makeClient(() => {
      const p = overlapPage;
      overlapPage += 1;
      if (p === 0) return { data: allRows.slice(0, 1000), error: null, status: 200 };
      return { data: allRows.slice(999, 1002), error: null, status: 200 }; // 1 overlap + 2 new
    });
    const overlapped = await createSupabaseRefreshStore(overlapClient.client).listResolved();
    assert.equal(overlapped.length, 1002);

    // 6. Exact 1000-row table with 1 overlapping row on the terminating partial page succeeds.
    let exactPage = 0;
    const exactClient = makeClient(() => {
      const p = exactPage;
      exactPage += 1;
      if (p === 0) return { data: fullPage, error: null, status: 200 };
      return { data: [fullPage[999]!], error: null, status: 200 };
    });
    const exact = await createSupabaseRefreshStore(exactClient.client).listResolved();
    assert.equal(exact.length, 1000);
  });

  it('swapPlaceId rejects multi-row, wrong-master_id, and malformed rows, while runRefresh throws instead of silently skipping on outage', async () => {
    const badSwapPayloads: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
      [
        '2 rows matching master_id',
        () => ({ data: [{ master_id: 'id-b' }, { master_id: 'id-b' }], error: null, status: 200 }),
        /updated 2 rows for master_id id-b/,
      ],
      [
        '2 rows with mixed master_id',
        () => ({
          data: [{ master_id: 'id-b' }, { master_id: 'id-other' }],
          error: null,
          status: 200,
        }),
        /updated 2 rows for master_id id-b/,
      ],
      [
        'wrong master_id',
        () => ({ data: [{ master_id: 'id-other' }], error: null, status: 200 }),
        /updated unexpected master_id id-other \(expected id-b\)/,
      ],
      [
        'missing master_id',
        () => ({ data: [{}], error: null, status: 200 }),
        /missing or invalid master_id/,
      ],
      [
        'empty master_id',
        () => ({ data: [{ master_id: '' }], error: null, status: 200 }),
        /missing or invalid master_id/,
      ],
      [
        'numeric master_id',
        () => ({ data: [{ master_id: 123 }], error: null, status: 200 }),
        /missing or invalid master_id/,
      ],
      [
        'control char master_id',
        () => ({ data: [{ master_id: 'id-b\n' }], error: null, status: 200 }),
        /missing or invalid master_id/,
      ],
      [
        'non-plain null row',
        () => ({ data: [null], error: null, status: 200 }),
        /malformed row at index 0/,
      ],
      [
        'non-plain primitive row',
        () => ({ data: ['id-b'], error: null, status: 200 }),
        /malformed row at index 0/,
      ],
      [
        'throwing master_id getter',
        () => ({ data: [throwingGetter('master_id')], error: null, status: 200 }),
        /unreadable row at index 0/,
      ],
      [
        '503 outage with empty data',
        () => ({ data: [], error: null, status: 503 }),
        /HTTP status 503/,
      ],
      [
        '204 no content with null data',
        () => ({ data: null, error: null, status: 204 }),
        /HTTP status 204/,
      ],
    ];

    for (const [label, makeSwapResponse, expected] of badSwapPayloads) {
      let updateIdx = 0;
      const { client } = makeClient(call => {
        if (call.kind === 'select') {
          return {
            data: [
              validDbRow('a', ID_A, { master_products: { model_key: 'a', name: 'Place a' } }),
              validDbRow('b', ID_B, { master_products: { model_key: 'b', name: 'Place b' } }),
            ],
            error: null,
            status: 200,
          };
        }
        updateIdx += 1;
        if (updateIdx === 1) return { data: [{ master_id: 'id-a' }], error: null, status: 200 };
        return makeSwapResponse();
      });
      const store = createSupabaseRefreshStore(client);
      await assert.rejects(
        runRefresh(store, async () => ({ kind: 'moved', id: ID_C }), noSearch, {
          apply: true,
          expect: 2,
          maxCalls: 10,
        }),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, expected);
          assert.match(err.message, /after 1 id\(s\) written; stopped at b/);
          assert.match(err.message, new RegExp(`written so far:\\n  a  ${ID_A} -> ${ID_C}`));
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `runRefresh must abort (not skip) on swapPlaceId ${label}`
      );
    }

    // Legitimate CAS miss (valid 200 empty array) still returns false and is recorded in skipped.
    const { client: casClient } = makeClient(call => {
      if (call.kind === 'select') {
        return {
          data: [validDbRow('a', ID_A, { master_products: { model_key: 'a', name: 'Place a' } })],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    const casResult = await runRefresh(
      createSupabaseRefreshStore(casClient),
      async () => ({ kind: 'moved', id: ID_C }),
      noSearch,
      { apply: true, expect: 1, maxCalls: 10 }
    );
    assert.equal(casResult.written, 0);
    assert.deepEqual(casResult.skipped, ['a (changed since the plan)']);
  });

  it('createGoogleIdCheck handles HTTP 204/205 and non-200 2xx explicitly, releases body, and never reads JSON', async () => {
    // 1. Real Response(null, { status: 204 | 205 }) fails closed with clear error.
    for (const status of [204, 205]) {
      const check = createGoogleIdCheck(
        'test-key',
        (async () => new Response(null, { status })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check(ID_A), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
    }

    // 2. Mock 204/205 response with stream body cancels stream and never calls text()/json().
    for (const status of [204, 205]) {
      const tracked = makeTrackedStream();
      let bodyReadAttempted = false;
      const mockResponse = {
        status,
        ok: true,
        body: tracked.stream,
        text: async () => {
          bodyReadAttempted = true;
          return '';
        },
        json: async () => {
          bodyReadAttempted = true;
          return {};
        },
      };
      const check = createGoogleIdCheck(
        'test-key',
        (async () => mockResponse) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check(ID_A), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
      assert.equal(bodyReadAttempted, false, `HTTP ${status} must not read body`);
    }

    // 3. Non-200 2xx (201, 202, 203, 206) cancels unread stream and fails closed with Google answered <status>.
    for (const status of [201, 202, 203, 206]) {
      const tracked = makeTrackedStream();
      const check = createGoogleIdCheck(
        'test-key',
        (async () =>
          new Response(tracked.stream, {
            status,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check(ID_A), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
    }

    // 4. 3xx redirect/not-modified responses also cancel body and fail closed.
    for (const status of [301, 302, 304]) {
      const tracked = makeTrackedStream();
      const mockRes = { status, ok: false, body: tracked.stream };
      const check = createGoogleIdCheck(
        'test-key',
        (async () => mockRes) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check(ID_A), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
    }
  });

  it('createGoogleIdCheck fails closed on invalid response objects, bad status/ok values, and own __proto__ JSON bodies', async () => {
    const invalidResponses: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null', () => null],
      ['undefined', () => undefined],
      ['string primitive', () => 'ok'],
      ['number primitive', () => 200],
      ['array', () => []],
      ['self-revoking proxy', () => selfRevokingEnvelopeProxy()],
      ['throwing status getter', () => throwingGetter('status')],
      ['status 0', () => ({ status: 0, ok: false })],
      ['status -0', () => ({ status: -0, ok: false })],
      ['status 99', () => ({ status: 99, ok: false })],
      ['status 600', () => ({ status: 600, ok: false })],
      ['status 200.5', () => ({ status: 200.5, ok: true })],
      ['status NaN', () => ({ status: Number.NaN, ok: false })],
      ['status string "200"', () => ({ status: '200', ok: true })],
      ['status 200 with ok: false', () => ({ status: 200, ok: false })],
      ['status 200 with throwing ok getter', () => throwingGetter('ok', { status: 200 })],
    ];

    for (const [label, makeResponse] of invalidResponses) {
      const check = createGoogleIdCheck(
        'test-key',
        (async () => makeResponse()) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(
        check(ID_A),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Google returned an invalid HTTP response/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `createGoogleIdCheck must fail closed on invalid response (${label})`
      );
    }

    // Invalid response with attached stream still cancels the stream.
    const trackedInvalid = makeTrackedStream();
    const checkInvalidStream = createGoogleIdCheck(
      'test-key',
      (async () => ({
        status: 0,
        ok: false,
        body: trackedInvalid.stream,
      })) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(checkInvalidStream(ID_A), /Google returned an invalid HTTP response/);
    assert.equal(trackedInvalid.isCancelled(), true);

    const trackedBadOk = makeTrackedStream();
    const checkBadOkStream = createGoogleIdCheck(
      'test-key',
      (async () => ({
        status: 200,
        ok: false,
        body: trackedBadOk.stream,
      })) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(checkBadOkStream(ID_A), /Google returned an invalid HTTP response/);
    assert.equal(trackedBadOk.isCancelled(), true);

    // Own __proto__ on 200 and 404 JSON payloads fails closed.
    const checkProto200 = createGoogleIdCheck(
      'test-key',
      (async () =>
        new Response(`{"id":"${ID_A}","__proto__":{}}`, {
          status: 200,
        })) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(checkProto200(ID_A), /without a usable id/);

    const checkProto404 = createGoogleIdCheck(
      'test-key',
      (async () =>
        new Response('{"error":{"status":"NOT_FOUND"},"__proto__":{}}', {
          status: 404,
        })) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(checkProto404(ID_A), /Google answered 404 without NOT_FOUND/);
  });
});
