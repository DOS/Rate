/**
 * DOS/Rate#5312 (Wave 143): `resolve-google-place-ids.ts` must fail closed across PostgREST
 * reads (`listUnresolved`), pagination, CAS writes (`setPlaceId`), partial-write `runResolve`
 * errors, and Google Text Search HTTP responses (`createGoogleSearch`) on non-plain/revoked-proxy
 * envelopes, own `__proto__`, empty envelopes, throwing getters, non-null/falsy/string errors,
 * invalid HTTP statuses (`0`, `-0`, `1xx`, `204`, `205`, `3xx`, `4xx`, `429`, `5xx`, non-integer,
 * string), non-plain/sparse/oversized/throwing `data` arrays, corrupt rows or nested
 * `master_products`, stalled or runaway pagination, invalid `masterId`/`googlePlaceId` inputs,
 * multi-row/wrong-ID CAS updates, HTTP 204/205 / non-200 2xx / invalid Google API responses,
 * and non-finite / out-of-bounds coordinates.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_RESOLVE_PAGES,
  createGoogleSearch,
  createSupabasePlaceIdStore,
  runResolve,
  type PlaceRow,
  type SearchCandidate,
} from '../jobs/resolve-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';

const SAMPLE_PLACE: PlaceRow = {
  masterId: 'id-a',
  modelKey: 'place:a',
  name: 'Highlands Coffee',
  address: '1 Nguyen Hue, Quan 1',
  lat: 10.7769,
  lng: 106.7009,
};

interface RecordedCall {
  readonly kind: 'select' | 'update';
  readonly table: string;
  readonly range?: readonly [number, number];
  readonly inValues?: readonly unknown[];
  readonly eqConds: ReadonlyArray<readonly [string, unknown]>;
  readonly isConds: ReadonlyArray<readonly [string, unknown]>;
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
      const isConds: Array<readonly [string, unknown]> = [];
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
          isConds: [...isConds],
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
        is(col: string, val: unknown) {
          isConds.push([col, val]);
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
            isConds: [...isConds],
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

function validUnresolvedRow(
  suffix = 'a',
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    master_id: `id-${suffix}`,
    address: '1 Nguyen Hue, Quan 1',
    geo_lat: 10.7769,
    geo_lng: 106.7009,
    google_place_id: null,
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

function throwingIndexArray(seed: unknown[] = [validUnresolvedRow()]): unknown {
  const arr = [...seed];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

function throwingIndexOwnDescArray(seed: unknown[] = [validUnresolvedRow()]): unknown {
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

function makeTrackedStream(bodyText = '{"places":[]}'): {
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

describe('resolve-google-place-ids PostgREST envelope, paging, CAS write, and Google Search hardening (DOS/Rate#5312)', () => {
  it('exports MAX_RESOLVE_PAGES as a bounded positive integer', () => {
    assert.equal(MAX_RESOLVE_PAGES, 100);
  });

  it('accepts valid 2xx statuses (200, 201, 202, 206), omitted status, undefined status, null-prototype envelopes, and valid row variants', async () => {
    for (const status of [200, 201, 202, 206, undefined, 'omit' as const]) {
      const { client } = makeClient(call => {
        const data =
          call.kind === 'select'
            ? [
                validUnresolvedRow('a'),
                validUnresolvedRow('b', {
                  address: null,
                  geo_lat: -0,
                  geo_lng: -0,
                  google_place_id: undefined,
                  master_products: [{ model_key: 'place:b', name: 'Place b' }],
                }),
              ]
            : [{ master_id: 'id-a' }];
        return status === 'omit' ? { data, error: null } : { data, error: null, status };
      });
      const store = createSupabasePlaceIdStore(client);
      const places = await store.listUnresolved();
      assert.equal(places.length, 2, `status=${String(status)}`);
      assert.equal(places[0]!.masterId, 'id-a');
      assert.equal(places[1]!.address, null);
      assert.equal(Object.is(places[1]!.lat, 0), true);
      assert.equal(Object.is(places[1]!.lng, 0), true);
      assert.equal(await store.setPlaceId('id-a', ID_A), true);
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
          google_place_id: null,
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
    const nullProtoStore = createSupabasePlaceIdStore(nullProtoClient);
    const listed = await nullProtoStore.listUnresolved();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.modelKey, 'place:a');
    assert.equal(await nullProtoStore.setPlaceId('id-a', ID_A), true);
  });

  it('preserves missing google_place_id column diagnostic on non-outage 400 / omitted status, and does not misclassify outages', async () => {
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
      {
        data: null,
        error: { message: 'column google_place_id does not exist' },
        status: undefined,
      },
    ]) {
      const { client } = makeClient(() => env);
      const store = createSupabasePlaceIdStore(client);
      await assert.rejects(
        store.listUnresolved(),
        /rate\.place_details\.google_place_id does not exist: the DOS-Me migration is not applied here/
      );
    }

    // Outage statuses (5xx, 429, 0, -0) or throwing status getter must NOT trigger missing-migration error.
    for (const env of [
      {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist' },
        status: 503,
      },
      {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist' },
        status: 500,
      },
      {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist' },
        status: 429,
      },
      {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist' },
        status: 0,
      },
      throwingGetter('status', {
        data: null,
        error: { message: 'column place_details.google_place_id does not exist' },
      }),
    ]) {
      const { client } = makeClient(() => env);
      const store = createSupabasePlaceIdStore(client);
      await assert.rejects(store.listUnresolved(), err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /place read failed:/);
        assert.doesNotMatch(err.message, /DOS-Me migration/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      });
    }
  });

  it('listUnresolved and setPlaceId fail closed on malformed, hostile, and empty PostgREST envelopes', async () => {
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
      const readStore = createSupabasePlaceIdStore(readClient.client);
      await assert.rejects(
        readStore.listUnresolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listUnresolved must fail closed on ${label}`
      );

      const writeClient = makeClient(
        () => makeEnv(),
        rawReturn ? { rawReturnFor: () => true } : {}
      );
      const writeStore = createSupabasePlaceIdStore(writeClient.client);
      await assert.rejects(
        writeStore.setPlaceId('id-a', ID_A),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `setPlaceId must fail closed on ${label}`
      );
    }
  });

  it('preserves string/structured errors and fails closed on falsy/weird error values', async () => {
    const strClient = makeClient(() => ({ data: null, error: 'connection reset' }));
    const strStore = createSupabasePlaceIdStore(strClient.client);
    await assert.rejects(strStore.listUnresolved(), /place read failed: connection reset/);
    await assert.rejects(
      strStore.setPlaceId('id-a', ID_A),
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
    const structuredStore = createSupabasePlaceIdStore(structuredClient.client);
    await assert.rejects(
      structuredStore.listUnresolved(),
      /place read failed: db timeout; code 57014; details: statement canceled; hint: retry later/
    );

    const errorInstanceClient = makeClient(() => ({
      data: null,
      error: new Error('socket hang up'),
    }));
    const errorInstanceStore = createSupabasePlaceIdStore(errorInstanceClient.client);
    await assert.rejects(errorInstanceStore.listUnresolved(), /place read failed: socket hang up/);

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
      const s = createSupabasePlaceIdStore(c.client);
      await assert.rejects(
        s.listUnresolved(),
        /place read failed: unknown error/,
        `listUnresolved must fail closed on error=${label}`
      );
      await assert.rejects(
        s.setPlaceId('id-a', ID_A),
        /place id write failed: unknown error/,
        `setPlaceId must fail closed on error=${label}`
      );
    }
  });

  it('rejects invalid and non-2xx HTTP statuses in listUnresolved and setPlaceId (including 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx)', async () => {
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
      const readClient = makeClient(() => ({ data: [validUnresolvedRow()], error: null, status }));
      await assert.rejects(
        createSupabasePlaceIdStore(readClient.client).listUnresolved(),
        expected,
        `listUnresolved status=${label}`
      );

      const writeClient = makeClient(() => ({ data: [], error: null, status }));
      await assert.rejects(
        createSupabasePlaceIdStore(writeClient.client).setPlaceId('id-a', ID_A),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.match(err.message, expected);
          return true;
        },
        `setPlaceId status=${label}`
      );
    }
  });

  it('rejects non-array, null, non-plain, sparse, oversized, and throwing data arrays in listUnresolved and setPlaceId', async () => {
    const sparse = new Array<unknown>(2);
    sparse[0] = validUnresolvedRow('a');
    const nullProtoArr = Object.setPrototypeOf([validUnresolvedRow('a')], null);
    const subArr = new CustomArray<Record<string, unknown>>();
    subArr.push(validUnresolvedRow('a'));

    const badDataCases: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null data', () => null],
      ['plain object data', () => ({})],
      ['string data', () => '[]'],
      ['number data', () => 0],
      ['subclass array', () => subArr],
      ['null-prototype array', () => nullProtoArr],
      ['array with own __proto__', () => ownProtoArray([validUnresolvedRow('a')])],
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
        createSupabasePlaceIdStore(readClient.client).listUnresolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listUnresolved must reject ${label}`
      );

      const writeClient = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
      await assert.rejects(
        createSupabasePlaceIdStore(writeClient.client).setPlaceId('id-a', ID_A),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place id write failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `setPlaceId must reject ${label}`
      );
    }

    // Oversized page (> PAGE_SIZE = 1000) fails closed.
    const oversizedPage = Array.from({ length: 1001 }, (_, i) => validUnresolvedRow(`p${i}`));
    const oversizedClient = makeClient(() => ({ data: oversizedPage, error: null, status: 200 }));
    await assert.rejects(
      createSupabasePlaceIdStore(oversizedClient.client).listUnresolved(),
      /place read failed: PostgREST returned array data exceeding maximum length \(1000\)/
    );
  });

  it('listUnresolved fails closed on corrupt rows and malformed embedded master_products instead of silently dropping rows', async () => {
    const sparseMasterArr = new Array<unknown>(1);
    const subMasterArr = new CustomArray<Record<string, unknown>>();
    subMasterArr.push({ model_key: 'place:a', name: 'Place a' });

    const corruptRows: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null row', () => null],
      ['primitive row', () => 'bad'],
      ['array row', () => []],
      ['Date row', () => new Date()],
      ['row with own __proto__', () => ownProtoEnvelope(validUnresolvedRow())],
      ['row with throwing ownKeys', () => throwingOwnKeysProxy(validUnresolvedRow())],
      ['throwing master_id getter', () => throwingGetter('master_id', validUnresolvedRow())],
      ['throwing geo_lat getter', () => throwingGetter('geo_lat', validUnresolvedRow())],
      [
        'throwing master_products getter',
        () => throwingGetter('master_products', validUnresolvedRow()),
      ],
      ['missing master_id', () => validUnresolvedRow('a', { master_id: undefined })],
      ['empty master_id', () => validUnresolvedRow('a', { master_id: '' })],
      ['whitespace master_id', () => validUnresolvedRow('a', { master_id: '   ' })],
      ['numeric master_id', () => validUnresolvedRow('a', { master_id: 42 })],
      ['control char master_id', () => validUnresolvedRow('a', { master_id: 'id-a\n' })],
      ['oversized master_id', () => validUnresolvedRow('a', { master_id: 'x'.repeat(129) })],
      [
        'unexpected non-null google_place_id',
        () => validUnresolvedRow('a', { google_place_id: ID_A }),
      ],
      ['NaN geo_lat', () => validUnresolvedRow('a', { geo_lat: Number.NaN })],
      ['Infinity geo_lat', () => validUnresolvedRow('a', { geo_lat: Number.POSITIVE_INFINITY })],
      ['-Infinity geo_lng', () => validUnresolvedRow('a', { geo_lng: Number.NEGATIVE_INFINITY })],
      ['string geo_lat', () => validUnresolvedRow('a', { geo_lat: '10.77' })],
      ['null geo_lng', () => validUnresolvedRow('a', { geo_lng: null })],
      ['out-of-range geo_lat > 90', () => validUnresolvedRow('a', { geo_lat: 90.1 })],
      ['out-of-range geo_lat < -90', () => validUnresolvedRow('a', { geo_lat: -90.1 })],
      ['out-of-range geo_lng > 180', () => validUnresolvedRow('a', { geo_lng: 180.1 })],
      ['out-of-range geo_lng < -180', () => validUnresolvedRow('a', { geo_lng: -180.1 })],
      ['undefined address', () => validUnresolvedRow('a', { address: undefined })],
      ['numeric address', () => validUnresolvedRow('a', { address: 123 })],
      ['object address', () => validUnresolvedRow('a', { address: {} })],
      ['NUL byte in address', () => validUnresolvedRow('a', { address: '1 Nguyen\u0000Hue' })],
      ['null master_products', () => validUnresolvedRow('a', { master_products: null })],
      ['undefined master_products', () => validUnresolvedRow('a', { master_products: undefined })],
      ['primitive master_products', () => validUnresolvedRow('a', { master_products: 'place:a' })],
      ['Date master_products', () => validUnresolvedRow('a', { master_products: new Date() })],
      [
        'own __proto__ master_products',
        () =>
          validUnresolvedRow('a', {
            master_products: ownProtoEnvelope({ model_key: 'place:a', name: 'Place a' }),
          }),
      ],
      [
        'throwing getter inside master_products',
        () =>
          validUnresolvedRow('a', {
            master_products: throwingGetter('model_key', { name: 'Place a' }),
          }),
      ],
      ['empty master_products array', () => validUnresolvedRow('a', { master_products: [] })],
      [
        '2-element master_products array',
        () =>
          validUnresolvedRow('a', {
            master_products: [
              { model_key: 'place:a', name: 'Place a' },
              { model_key: 'place:b', name: 'Place b' },
            ],
          }),
      ],
      [
        'sparse master_products array',
        () => validUnresolvedRow('a', { master_products: sparseMasterArr }),
      ],
      [
        'subclass master_products array',
        () => validUnresolvedRow('a', { master_products: subMasterArr }),
      ],
      [
        'own __proto__ master_products array',
        () =>
          validUnresolvedRow('a', {
            master_products: ownProtoArray([{ model_key: 'place:a', name: 'Place a' }]),
          }),
      ],
      [
        'throwing length master_products array',
        () => validUnresolvedRow('a', { master_products: throwingLengthArray() }),
      ],
      [
        'throwing index master_products array',
        () =>
          validUnresolvedRow('a', {
            master_products: throwingIndexArray([{ model_key: 'place:a', name: 'Place a' }]),
          }),
      ],
      [
        'master_products array with null element',
        () => validUnresolvedRow('a', { master_products: [null] }),
      ],
      [
        'master_products array with throwing getter element',
        () =>
          validUnresolvedRow('a', {
            master_products: [throwingGetter('name', { model_key: 'place:a' })],
          }),
      ],
      [
        'missing model_key',
        () => validUnresolvedRow('a', { master_products: { name: 'Place a' } }),
      ],
      [
        'empty model_key',
        () => validUnresolvedRow('a', { master_products: { model_key: '', name: 'Place a' } }),
      ],
      [
        'control char model_key',
        () =>
          validUnresolvedRow('a', { master_products: { model_key: 'place:a\t', name: 'Place a' } }),
      ],
      [
        'missing name',
        () => validUnresolvedRow('a', { master_products: { model_key: 'place:a' } }),
      ],
      [
        'whitespace name',
        () => validUnresolvedRow('a', { master_products: { model_key: 'place:a', name: '   ' } }),
      ],
      [
        'control char name',
        () =>
          validUnresolvedRow('a', {
            master_products: { model_key: 'place:a', name: 'Place\u0007' },
          }),
      ],
      [
        'unexpected master_products.status',
        () =>
          validUnresolvedRow('a', {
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
          validUnresolvedRow('a', {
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
        createSupabasePlaceIdStore(client).listUnresolved(),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /place read failed:/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `listUnresolved must fail closed on corrupt row (${label})`
      );
    }
  });

  it('listUnresolved enforces duplicate-in-page, stalled pagination, MAX_RESOLVE_PAGES, mid-pagination outage, and allows valid boundary overlap', async () => {
    // 1. Duplicate master_id within a single page fails closed.
    const dupClient = makeClient(() => ({
      data: [validUnresolvedRow('a'), validUnresolvedRow('a')],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      createSupabasePlaceIdStore(dupClient.client).listUnresolved(),
      /place read failed: PostgREST returned duplicate master_id id-a on page 0/
    );

    // 2. Stalled full page (0 newly seen IDs) aborts immediately on page 1.
    const fullPage = Array.from({ length: 1000 }, (_, i) =>
      validUnresolvedRow(`p${String(i).padStart(4, '0')}`)
    );
    let stalledCalls = 0;
    const stalledClient = makeClient(() => {
      stalledCalls += 1;
      return { data: fullPage, error: null, status: 200 };
    });
    await assert.rejects(
      createSupabasePlaceIdStore(stalledClient.client).listUnresolved(),
      /place read failed: PostgREST pagination stalled \(full page 1 yielded 0 new rows\)/
    );
    assert.equal(stalledCalls, 2);

    // 3. Slow-trickle sliding window hits MAX_RESOLVE_PAGES.
    const pool = Array.from({ length: 1000 + MAX_RESOLVE_PAGES + 5 }, (_, i) =>
      validUnresolvedRow(`t${String(i).padStart(4, '0')}`)
    );
    let tricklePage = 0;
    const trickleClient = makeClient(() => {
      const start = tricklePage;
      tricklePage += 1;
      return { data: pool.slice(start, start + 1000), error: null, status: 200 };
    });
    await assert.rejects(
      createSupabasePlaceIdStore(trickleClient.client).listUnresolved(),
      new RegExp(
        `place read failed: exceeded maximum pagination limit \\(${MAX_RESOLVE_PAGES} pages\\)`
      )
    );
    assert.equal(tricklePage, MAX_RESOLVE_PAGES);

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
        createSupabasePlaceIdStore(outageClient.client).listUnresolved(),
        /place read failed:/
      );
    }

    // 5. Valid partial boundary overlap across pages (including terminating partial page) succeeds.
    const allRows = Array.from({ length: 1002 }, (_, i) =>
      validUnresolvedRow(`o${String(i).padStart(4, '0')}`)
    );
    let overlapPage = 0;
    const overlapClient = makeClient(() => {
      const p = overlapPage;
      overlapPage += 1;
      if (p === 0) return { data: allRows.slice(0, 1000), error: null, status: 200 };
      return { data: allRows.slice(999, 1002), error: null, status: 200 };
    });
    const overlapped = await createSupabasePlaceIdStore(overlapClient.client).listUnresolved();
    assert.equal(overlapped.length, 1002);

    // 6. Exact 1000-row table with 1 overlapping row on the terminating partial page succeeds.
    let exactPage = 0;
    const exactClient = makeClient(() => {
      const p = exactPage;
      exactPage += 1;
      if (p === 0) return { data: fullPage, error: null, status: 200 };
      return { data: [fullPage[999]!], error: null, status: 200 };
    });
    const exact = await createSupabasePlaceIdStore(exactClient.client).listUnresolved();
    assert.equal(exact.length, 1000);
  });

  it('setPlaceId validates masterId and googlePlaceId before issuing any PostgREST update', async () => {
    const { client, calls } = makeClient(() => ({
      data: [{ master_id: 'id-a' }],
      error: null,
      status: 200,
    }));
    const store = createSupabasePlaceIdStore(client);

    for (const badMasterId of ['', '   ', 'id-a\n', 'id-a\u0000', 'x'.repeat(129)]) {
      await assert.rejects(
        store.setPlaceId(badMasterId, ID_A),
        /place id write failed: invalid masterId/
      );
    }
    for (const badPlaceId of [
      '',
      'short',
      '   ',
      'ChIJ bad space 123',
      'ChIJN1t_tDeuEmsRUsoyG83frY4\n',
      'ChIJ/invalid/chars',
      'a'.repeat(256),
    ]) {
      await assert.rejects(
        store.setPlaceId('id-a', badPlaceId),
        /place id write failed: invalid googlePlaceId/
      );
    }
    assert.equal(calls.length, 0, 'invalid inputs must fail closed before calling PostgREST');
  });

  it('setPlaceId rejects multi-row, wrong-master_id, and outage writes, while runResolve surfaces partial-write context cleanly', async () => {
    const badWritePayloads: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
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

    const matchingSearch = async (p: PlaceRow): Promise<readonly SearchCandidate[]> => [
      {
        id: p.modelKey === 'a' ? ID_A : ID_B,
        name: p.name,
        lat: p.lat,
        lng: p.lng,
      },
    ];

    for (const [label, makeWriteResponse, expected] of badWritePayloads) {
      let updateIdx = 0;
      const { client } = makeClient(call => {
        if (call.kind === 'select') {
          return {
            data: [
              validUnresolvedRow('a', { master_products: { model_key: 'a', name: 'Place a' } }),
              validUnresolvedRow('b', { master_products: { model_key: 'b', name: 'Place b' } }),
            ],
            error: null,
            status: 200,
          };
        }
        updateIdx += 1;
        if (updateIdx === 1) return { data: [{ master_id: 'id-a' }], error: null, status: 200 };
        return makeWriteResponse();
      });
      const store = createSupabasePlaceIdStore(client);
      await assert.rejects(
        runResolve(store, matchingSearch, {
          apply: true,
          expect: 2,
          maxCalls: 10,
        }),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, expected);
          assert.match(err.message, /after 1 of 2 place\(s\) written; stopped at b:/);
          assert.match(
            err.message,
            new RegExp(
              `written so far:\\n  a  ${ID_A}\\n  UNCONFIRMED \\(write threw; verify DB\\): b  ${ID_B}`
            )
          );
          assert.doesNotMatch(err.message, /SECRET_/);
          assert.equal('cause' in err, false);
          return true;
        },
        `runResolve must abort with partial-write context on setPlaceId ${label}`
      );
    }

    // Failure on the first write (written === 0) reports 0 written and emits an UNCONFIRMED recovery line.
    const { client: firstFailClient } = makeClient(call => {
      if (call.kind === 'select') {
        return {
          data: [
            validUnresolvedRow('a', { master_products: { model_key: 'a', name: 'Place a' } }),
            validUnresolvedRow('b', { master_products: { model_key: 'b', name: 'Place b' } }),
          ],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 503 };
    });
    await assert.rejects(
      runResolve(createSupabasePlaceIdStore(firstFailClient), matchingSearch, {
        apply: true,
        expect: 2,
        maxCalls: 10,
      }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP status 503/);
        assert.match(err.message, /^after 0 of 2 place\(s\) written; stopped at a:/);
        assert.match(
          err.message,
          new RegExp(`written so far:\\n  UNCONFIRMED \\(write threw; verify DB\\): a  ${ID_A}`)
        );
        assert.equal('cause' in err, false);
        return true;
      }
    );

    // Legitimate partial CAS miss returns { dryRun: false, plan, written: 1, skipped: [...] }.
    let partialUpdateIdx = 0;
    const { client: partialCasClient } = makeClient(call => {
      if (call.kind === 'select') {
        return {
          data: [
            validUnresolvedRow('a', { master_products: { model_key: 'a', name: 'Place a' } }),
            validUnresolvedRow('b', { master_products: { model_key: 'b', name: 'Place b' } }),
          ],
          error: null,
          status: 200,
        };
      }
      partialUpdateIdx += 1;
      return partialUpdateIdx === 1
        ? { data: [{ master_id: 'id-a' }], error: null, status: 200 }
        : { data: [], error: null, status: 200 };
    });
    const partialResult = await runResolve(
      createSupabasePlaceIdStore(partialCasClient),
      matchingSearch,
      { apply: true, expect: 2, maxCalls: 10 }
    );
    assert.equal(partialResult.dryRun, false);
    assert.equal(partialResult.written, 1);
    assert.deepEqual(partialResult.skipped, ['b (changed since the plan)']);

    // All-miss CAS (every update returns valid 200 []) still throws /0 of 1 place(s) were written/.
    const { client: allMissClient } = makeClient(call => {
      if (call.kind === 'select') {
        return {
          data: [validUnresolvedRow('a', { master_products: { model_key: 'a', name: 'Place a' } })],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    await assert.rejects(
      runResolve(createSupabasePlaceIdStore(allMissClient), matchingSearch, {
        apply: true,
        expect: 1,
        maxCalls: 10,
      }),
      /0 of 1 place\(s\) were written/
    );
  });

  it('createGoogleSearch handles HTTP 204/205 and non-200 2xx/3xx explicitly, releases body, and never reads JSON', async () => {
    // 1. Real Response(null, { status: 204 | 205 }) fails closed cleanly.
    for (const status of [204, 205]) {
      const search = createGoogleSearch(
        'test-key',
        (async () => new Response(null, { status })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(search(SAMPLE_PLACE), (err: unknown) => {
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
      const search = createGoogleSearch(
        'test-key',
        (async () => mockResponse) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(search(SAMPLE_PLACE), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
      assert.equal(bodyReadAttempted, false, `HTTP ${status} must not read body`);
    }

    // 3. Non-200 2xx (201, 202, 203, 206) cancels unread stream and fails closed.
    for (const status of [201, 202, 203, 206]) {
      const tracked = makeTrackedStream();
      const search = createGoogleSearch(
        'test-key',
        (async () =>
          new Response(tracked.stream, {
            status,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(search(SAMPLE_PLACE), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
    }

    // 4. 3xx responses cancel body and fail closed.
    for (const status of [301, 302, 304]) {
      const tracked = makeTrackedStream();
      const mockRes = { status, ok: false, body: tracked.stream };
      const search = createGoogleSearch(
        'test-key',
        (async () => mockRes) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(search(SAMPLE_PLACE), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `Google answered ${status}`);
        return true;
      });
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} stream must be cancelled`);
    }
  });

  it('createGoogleSearch fails closed on invalid HTTP responses, own __proto__ payloads, and invalid coordinates', async () => {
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
      const search = createGoogleSearch(
        'test-key',
        (async () => makeResponse()) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(
        search(SAMPLE_PLACE),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Google returned an invalid HTTP response/);
          assert.doesNotMatch(err.message, /SECRET_/);
          return true;
        },
        `createGoogleSearch must fail closed on invalid response (${label})`
      );
    }

    // Invalid response with attached stream still cancels the stream.
    const trackedInvalid = makeTrackedStream();
    await assert.rejects(
      createGoogleSearch(
        'test-key',
        (async () => ({
          status: 0,
          ok: false,
          body: trackedInvalid.stream,
        })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      )(SAMPLE_PLACE),
      /Google returned an invalid HTTP response/
    );
    assert.equal(trackedInvalid.isCancelled(), true);

    const trackedBadOk = makeTrackedStream();
    await assert.rejects(
      createGoogleSearch(
        'test-key',
        (async () => ({
          status: 200,
          ok: false,
          body: trackedBadOk.stream,
        })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      )(SAMPLE_PLACE),
      /Google returned an invalid HTTP response/
    );
    assert.equal(trackedBadOk.isCancelled(), true);

    // Own __proto__ on 200 JSON payload fails closed.
    await assert.rejects(
      createGoogleSearch(
        'test-key',
        (async () =>
          new Response('{"places":[],"__proto__":{}}', { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      )(SAMPLE_PLACE),
      /Google Places Text Search returned non-object JSON payload/
    );

    // Outgoing place with non-finite or out-of-bounds coordinates rejects before calling fetch.
    let fetchCalls = 0;
    const guardedSearch = createGoogleSearch(
      'test-key',
      (async () => {
        fetchCalls += 1;
        return Response.json({ places: [] });
      }) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    for (const [lat, lng] of [
      [Number.NaN, 106.7],
      [10.7, Number.NaN],
      [Number.POSITIVE_INFINITY, 106.7],
      [10.7, Number.NEGATIVE_INFINITY],
      [90.0001, 106.7],
      [-90.0001, 106.7],
      [10.7, 180.0001],
      [10.7, -180.0001],
    ] as const) {
      await assert.rejects(
        guardedSearch({ ...SAMPLE_PLACE, lat, lng }),
        /requires finite in-range place coordinates/
      );
    }
    assert.equal(fetchCalls, 0);

    // Candidate entries with non-finite or out-of-range coordinates are filtered out cleanly;
    // valid boundary coordinates and -0 are preserved (with -0 normalized to 0).
    const mockJsonResponse = {
      status: 200,
      ok: true,
      json: async () => ({
        places: [
          {
            id: ID_A,
            displayName: { text: 'NaN Lat' },
            location: { latitude: Number.NaN, longitude: 106.7 },
          },
          {
            id: ID_A,
            displayName: { text: 'Inf Lng' },
            location: { latitude: 10.7, longitude: Number.POSITIVE_INFINITY },
          },
          {
            id: ID_A,
            displayName: { text: 'Neg Inf Lat' },
            location: { latitude: Number.NEGATIVE_INFINITY, longitude: 106.7 },
          },
          {
            id: ID_A,
            displayName: { text: 'Lat > 90' },
            location: { latitude: 90.1, longitude: 106.7 },
          },
          {
            id: ID_A,
            displayName: { text: 'Lat < -90' },
            location: { latitude: -90.1, longitude: 106.7 },
          },
          {
            id: ID_A,
            displayName: { text: 'Lng > 180' },
            location: { latitude: 10.7, longitude: 180.1 },
          },
          {
            id: ID_A,
            displayName: { text: 'Lng < -180' },
            location: { latitude: 10.7, longitude: -180.1 },
          },
          {
            id: ID_A,
            displayName: { text: 'Valid Pole' },
            location: { latitude: -90, longitude: 180 },
          },
          {
            id: ID_B,
            displayName: { text: 'Valid NegZero' },
            location: { latitude: -0, longitude: -0 },
          },
        ],
      }),
    };
    const filtered = await createGoogleSearch(
      'test-key',
      (async () => mockJsonResponse) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    )(SAMPLE_PLACE);
    assert.equal(filtered.length, 2);
    assert.deepEqual(filtered[0], { id: ID_A, name: 'Valid Pole', lat: -90, lng: 180 });
    assert.deepEqual(filtered[1], { id: ID_B, name: 'Valid NegZero', lat: 0, lng: 0 });
    assert.equal(Object.is(filtered[1]!.lat, 0), true);
    assert.equal(Object.is(filtered[1]!.lng, 0), true);
  });
});
